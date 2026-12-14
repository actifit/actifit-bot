/**
 * Earned free-signup links: a user with enough newly rewarded Actifit reports claims a
 * batch of single-use signup codes to hand to friends (redeemed through the normal promo
 * signup path, which atomically claims one entry per code).
 *
 * Claim rules (all server-side; the caller only says who they are, through the session):
 *   - OFF unless config.earned_signups_enabled is true, and only while the signup settings
 *     doc has signups and promo codes on (a code nobody can redeem must not use a claim);
 *   - the claimer must not be actively banned or on the phishing list, must be at least
 *     earned_signups_min_account_age_days old on Hive (fails closed when unreadable), and
 *     must not have been created with a promo code itself (no account farms that grow
 *     from their own codes);
 *   - one batch of CODES_PER_CLAIM codes per COOLDOWN_MS (rolling, from the last claim);
 *   - more than MIN_REWARDED_POSTS - 1 reports rewarded STRICTLY AFTER the later of the
 *     last claim and earned_signups_recent_days ago, counted from the stored claim date,
 *     never from request parameters;
 *   - no unused, unexpired EARNED code still assigned to them (codes from the retired
 *     route are not counted: they can no longer be redeemed);
 *   - the claim is taken atomically on a per-user lock document (_id = user), so two
 *     requests at once can never both create a batch; a failed code insert releases it,
 *     and a claim that crashed before writing any code is recoverable after RECOVER_MS.
 *
 * Codes expire after CODE_TTL_MS and carry a delegation and a signup reward of
 * earned_signups_signup_afit AFIT; the referrer reward only when
 * config.earned_signups_referrer_reward is true (default off).
 *
 * Redemption (createRedemptionGuard, used by signup_with_keys.js): an earned code is
 * refused while the feature is off or its owner is banned / phishing-listed, and is
 * capped per UTC day overall (earned_signups_daily_cap) and per owner
 * (earned_signups_owner_daily_cap), separately from the moderators' promo_daily_cap.
 *
 * Load-time safe: no config or network at require; db and checks are injected.
 */

const crypto = require('crypto');
const { promoNotExpired } = require('./signup_with_keys');

const DAY_MS = 24 * 60 * 60 * 1000;
const COOLDOWN_MS = 30 * DAY_MS;
const CODE_TTL_MS = 30 * DAY_MS;
const RECOVER_MS = 10 * 60 * 1000; // a lock this old with no code written is a crashed claim
const CODES_PER_CLAIM = 5;
const MIN_REWARDED_POSTS = 6; // "more than 5"
const FIRST_CLAIM_START = new Date('2024-01-10T00:00:00Z'); // the original first-claim start

const DEFAULTS = Object.freeze({
	minAccountAgeDays: 90,
	recentDays: 60,
	signupAfit: 20,
	dailyCap: 5,
	ownerDailyCap: 2,
});

const LOCKS = 'earned_signup_claims';
const LEGACY_CLAIMS = 'last_signups_claimed';
const PROMOS = 'signup_promo_codes';
const CAPS = 'earned_signup_caps';
const SIGNUP_SETTINGS_ID = 'signup_with_keys';

/** The limits from config.json (tolerant of string numbers; negatives fall back). */
function limitsFromConfig(config = {}) {
	const num = (v, d) => {
		const n = Number(v);
		return v === undefined || v === null || v === '' || !Number.isFinite(n) || n < 0 ? d : n;
	};
	return {
		minAccountAgeDays: num(config.earned_signups_min_account_age_days, DEFAULTS.minAccountAgeDays),
		recentDays: num(config.earned_signups_recent_days, DEFAULTS.recentDays),
		signupAfit: num(config.earned_signups_signup_afit, DEFAULTS.signupAfit),
		dailyCap: Math.floor(num(config.earned_signups_daily_cap, DEFAULTS.dailyCap)),
		ownerDailyCap: Math.floor(num(config.earned_signups_owner_daily_cap, DEFAULTS.ownerDailyCap)),
	};
}

/** A stored claim date (Date, ISO string or the legacy 'YYYYMMDD'), or null. */
function toDate(v) {
	if (v === null || v === undefined || v === '') return null;
	if (typeof v === 'string' && /^\d{8}$/.test(v)) v = v.slice(0, 4) + '-' + v.slice(4, 6) + '-' + v.slice(6) + 'T00:00:00Z';
	const d = v instanceof Date ? v : new Date(v);
	return Number.isNaN(d.getTime()) ? null : d;
}

/** When the user last claimed: { at, lock } from the lock document, else the pre-lock history. */
async function lastClaim(db, user) {
	const lock = await db.collection(LOCKS).findOne({ _id: user });
	if (lock && toDate(lock.last_claim)) return { at: toDate(lock.last_claim), lock };
	const legacy = await db.collection(LEGACY_CLAIMS).findOne({ user });
	return { at: legacy ? toDate(legacy.claimDate) : null, lock: null };
}

async function signupsOpen(db) {
	const s = await db.collection('settings').findOne({ _id: SIGNUP_SETTINGS_ID });
	return !!(s && s.enabled === true && s.promo_enabled === true);
}

/**
 * Whether the account was itself created with a promo code: its signup record, or the
 * signup claim itself (a created promo signup whose record failed to write has only that).
 */
async function promoCreated(db, user) {
	if (await db.collection('signup_transactions').findOne({
		account_name: user, $or: [{ promo_used: { $in: [true, 'true'] } }, { promo_code: { $type: 'string', $nin: ['', 'undefined'] } }],
	}, { projection: { _id: 1 } })) return true;
	return !!(await db.collection('signup_claims').findOne({ new_account: user, path: 'promo', status: 'created' }, { projection: { _id: 1 } }));
}

/**
 * Whether `user` may claim now: { eligible, reason, rewarded, needed, next_claim_at }.
 * reason: 'signups_closed' | 'banned' | 'blocked' | 'account_unverified' | 'account_too_new'
 *   | 'promo_account' | 'cooldown' | 'unused_codes' | 'not_enough_reports' | null.
 * `getAccountCreated(user)` returns the Hive account's creation time (Date/string) or throws.
 */
async function eligibility(db, user, { nowMs = Date.now(), isBlocked = () => false, getAccountCreated, limits = DEFAULTS } = {}) {
	const out = { eligible: false, reason: null, rewarded: 0, needed: MIN_REWARDED_POSTS, next_claim_at: null };
	const no = (reason, extra = {}) => Object.assign(out, { reason }, extra);
	if (!(await signupsOpen(db))) return no('signups_closed');
	if (await db.collection('banned_accounts').findOne({ user, ban_status: 'active' })) return no('banned');
	if (await isBlocked(user)) return no('blocked');

	let created = null;
	try {
		created = typeof getAccountCreated === 'function' ? toDate(await getAccountCreated(user)) : null;
	} catch (_) { created = null; }
	if (!created) return no('account_unverified'); // fail closed
	if (nowMs - created.getTime() < limits.minAccountAgeDays * DAY_MS) return no('account_too_new');
	if (await promoCreated(db, user)) return no('promo_account');

	const { at: last, lock } = await lastClaim(db, user);
	if (last && nowMs - last.getTime() < COOLDOWN_MS) {
		// a claim that took the lock and crashed before writing a single code gets its turn back
		const crashed = lock && lock.claim_id && nowMs - last.getTime() >= RECOVER_MS
			&& (await db.collection(PROMOS).countDocuments({ claim_id: lock.claim_id })) === 0;
		if (!crashed) return no('cooldown', { next_claim_at: new Date(last.getTime() + COOLDOWN_MS).toISOString() });
		out.recover = { claim_id: lock.claim_id, last_claim: lock.last_claim, previous: lock.previous_claim || null };
	}
	const unused = await db.collection(PROMOS).countDocuments({ assigned_user: user, source: 'earned', entries: { $gt: 0 }, ...promoNotExpired(nowMs) });
	if (unused > 0) return no('unused_codes');
	const recentFrom = new Date(nowMs - limits.recentDays * DAY_MS);
	const prior = out.recover ? toDate(out.recover.previous) : last;
	const since = new Date(Math.max((prior || FIRST_CLAIM_START).getTime(), recentFrom.getTime()));
	out.rewarded = await db.collection('token_transactions').countDocuments({ reward_activity: 'Post', user, date: { $gt: since } });
	if (out.rewarded < MIN_REWARDED_POSTS) return no('not_enough_reports');
	out.eligible = true;
	return out;
}

/**
 * Claims one batch for `user`: { status: 'success', codes } or { error, reason }.
 * Eligibility is checked first, then the per-user lock is taken atomically: the update
 * only matches a lock with no claim inside the cooldown (or the exact crashed claim being
 * recovered), and when it matches nothing the upsert's insert collides on _id (E11000),
 * so a concurrent second claim is refused.
 */
async function claim(db, user, { nowMs = Date.now(), isBlocked, getAccountCreated, limits = DEFAULTS, referrerReward = false, log = console.log } = {}) {
	const e = await eligibility(db, user, { nowMs, isBlocked, getAccountCreated, limits });
	if (!e.eligible) return { error: 'not eligible', reason: e.reason, next_claim_at: e.next_claim_at };

	const locks = db.collection(LOCKS);
	const now = new Date(nowMs);
	const claimId = crypto.randomBytes(12).toString('hex');
	const free = [{ last_claim: { $exists: false } }, { last_claim: { $lte: new Date(nowMs - COOLDOWN_MS) } }];
	if (e.recover) free.push({ claim_id: e.recover.claim_id, last_claim: e.recover.last_claim });
	let before;
	try {
		before = await locks.findOneAndUpdate(
			{ _id: user, $or: free },
			[{ $set: {
				// the claim before this one, kept so a recovered crash still counts reports from it
				previous_claim: e.recover ? { $literal: e.recover.previous } : { $ifNull: ['$last_claim', null] },
				last_claim: now, claim_id: claimId,
			} }],
			{ upsert: true, returnDocument: 'before', includeResultMetadata: false },
		);
	} catch (err) {
		if (err && err.code === 11000) return { error: 'not eligible', reason: 'cooldown' };
		throw err;
	}

	const codes = [];
	for (let i = 0; i < CODES_PER_CLAIM; i++) {
		codes.push({
			code: crypto.randomBytes(12).toString('base64url'),
			entries: 1,
			delegation: true,
			signup_reward: true,
			signup_reward_amount: limits.signupAfit,
			referrer_reward: referrerReward === true,
			assigned_user: user,
			source: 'earned',
			claim_id: claimId,
			date: now,
			expires_at: new Date(nowMs + CODE_TTL_MS),
		});
	}
	const dropCodes = () => db.collection(PROMOS).deleteMany({ claim_id: claimId }).then(() => true,
		(x) => { log('earned signups: removing codes of failed claim ' + claimId + ' failed - ' + (x && x.message)); return false; });
	try {
		await db.collection(PROMOS).insertMany(codes);
	} catch (err) {
		// give the claim back: drop any codes that did land, then restore the lock as it was.
		// If the codes could not be removed, keep the lock: the cooldown holds and, with
		// codes present, no recovery hands out a second batch.
		if (await dropCodes()) {
			const restore = before && before.last_claim
				? locks.updateOne({ _id: user, claim_id: claimId }, { $set: { last_claim: before.last_claim, claim_id: before.claim_id || null, previous_claim: before.previous_claim || null } })
				: locks.deleteOne({ _id: user, claim_id: claimId });
			await restore.catch((x) => log('earned signups: releasing claim lock for ' + user + ' failed - ' + (x && x.message)));
		}
		throw err;
	}
	// The insert may have stalled past RECOVER_MS while a recovery took the lock over: then
	// this batch is not the user's and is withdrawn.
	if (!(await locks.findOne({ _id: user, claim_id: claimId }, { projection: { _id: 1 } }))) {
		await dropCodes();
		log('earned signups: claim ' + claimId + ' for ' + user + ' lost its lock while writing; codes withdrawn');
		return { error: 'not eligible', reason: 'cooldown' };
	}
	// history only (the lock above is authoritative); a failure here must not undo the claim
	await db.collection(LEGACY_CLAIMS).updateOne({ user }, { $set: { user, claimDate: now } }, { upsert: true })
		.catch((x) => log('earned signups: claim history for ' + user + ' not updated - ' + (x && x.message)));
	return { status: 'success', codes: codes.map((c) => ({ code: c.code, expires_at: c.expires_at.toISOString() })) };
}

/**
 * Redemption-side checks for signup_with_keys.js (injected as deps.earned):
 *   check(promo)  -> null, or why an earned code may not be used now;
 *   reserve(owner) -> { ok, keys } holding one slot of the day's overall and per-owner caps
 *     (atomic $inc on a counter, undone when over the cap);
 *   release(keys)  -> gives the slots back (a redemption that broadcast nothing).
 */
function createRedemptionGuard({ getDb, getConfig, isBlocked = () => false, now = Date.now, log = console.log }) {
	const caps = () => getDb().collection(CAPS);
	const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
	async function bump(key, by, nowMs) {
		const doc = await caps().findOneAndUpdate({ _id: key },
			{ $inc: { n: by }, $setOnInsert: { expires_at: new Date(nowMs + 2 * DAY_MS) } },
			{ upsert: true, returnDocument: 'after', includeResultMetadata: false });
		return doc ? doc.n : 0;
	}
	async function check(promo) {
		if (getConfig().earned_signups_enabled !== true) return 'earned_disabled';
		const owner = promo && promo.assigned_user;
		if (typeof owner !== 'string' || !owner) return 'earned_invalid';
		if (await getDb().collection('banned_accounts').findOne({ user: owner, ban_status: 'active' })) return 'owner_banned';
		if (await isBlocked(owner)) return 'owner_blocked';
		return null;
	}
	async function release(keys) {
		for (const k of keys || []) {
			await caps().updateOne({ _id: k }, { $inc: { n: -1 } })
				.catch((x) => log('earned signups: releasing cap slot ' + k + ' failed - ' + (x && x.message)));
		}
	}
	async function reserve(owner) {
		const nowMs = now();
		const l = limitsFromConfig(getConfig());
		const day = dayKey(nowMs);
		const keys = [];
		for (const [key, max] of [['day:' + day, l.dailyCap], ['owner:' + owner + ':' + day, l.ownerDailyCap]]) {
			const n = await bump(key, 1, nowMs);
			keys.push(key);
			if (n > max) { await release(keys); return { ok: false }; }
		}
		return { ok: true, keys };
	}
	return { check, reserve, release };
}

/** The route handlers; `getConfig()` is read per request. */
function createHandlers({ getDb, getConfig, isBlocked = () => false, getAccountCreated, log = console.log }) {
	const enabled = () => getConfig().earned_signups_enabled === true;
	const opts = () => ({ isBlocked, getAccountCreated, limits: limitsFromConfig(getConfig()) });
	// sameUserParam has already tied req.params.user to the session.
	async function claimable(req, res) {
		if (!enabled()) return res.send({ status: false, reason: 'disabled' });
		try {
			const e = await eligibility(getDb(), req.user._id, opts());
			res.send({ status: e.eligible, reason: e.reason, rewarded: e.rewarded, needed: e.needed, next_claim_at: e.next_claim_at });
		} catch (err) {
			log('earned signups: eligibility check failed - ' + (err && err.message));
			res.status(500).send({ error: 'Internal Server Error' });
		}
	}
	async function claimCodes(req, res) {
		if (!enabled()) return res.status(403).send({ error: 'free signup links are disabled', reason: 'disabled' });
		try {
			const out = await claim(getDb(), req.user._id, Object.assign(opts(), { referrerReward: getConfig().earned_signups_referrer_reward === true, log }));
			if (out.error) return res.status(400).send(out);
			res.send(out);
		} catch (err) {
			log('earned signups: claim failed - ' + (err && err.message));
			res.status(500).send({ error: 'Internal Server Error' });
		}
	}
	/** The session user's earned codes that can still be redeemed (no internal fields). */
	async function myLinks(req, res) {
		try {
			const rows = await getDb().collection(PROMOS).find(
				{ assigned_user: req.user._id, source: 'earned', entries: { $gt: 0 }, ...promoNotExpired(Date.now()) },
				{ projection: { _id: 0, code: 1, expires_at: 1, date: 1 }, sort: { date: -1 }, limit: 20 }).toArray();
			if (!rows.length) return res.send({ error: 'no current free signup links' });
			res.send({ result: rows });
		} catch (err) {
			log('earned signups: listing links failed - ' + (err && err.message));
			res.status(500).send({ error: 'Internal Server Error' });
		}
	}
	return { claimable, claimCodes, myLinks };
}

/** Indexes the checks rely on. Idempotent; never throws. */
async function ensureEarnedSignupIndexes(db, log = () => {}) {
	try {
		await db.collection(CAPS).createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, name: 'earned_caps_ttl' });
		await db.collection(PROMOS).createIndex({ assigned_user: 1, source: 1 }, { name: 'promo_assigned_source' });
		await db.collection(PROMOS).createIndex({ claim_id: 1 }, { sparse: true, name: 'promo_claim_id' });
	} catch (err) {
		log('earned signups: index creation failed - ' + (err && err.message));
	}
}

module.exports = {
	createHandlers, createRedemptionGuard, ensureEarnedSignupIndexes, eligibility, claim, lastClaim, toDate,
	limitsFromConfig, DEFAULTS,
	COOLDOWN_MS, CODE_TTL_MS, RECOVER_MS, CODES_PER_CLAIM, MIN_REWARDED_POSTS, FIRST_CLAIM_START, LOCKS, CAPS,
};
