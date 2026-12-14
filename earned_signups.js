/**
 * Earned free-signup links: a user with enough newly rewarded Actifit reports claims a
 * batch of single-use signup codes to hand to friends (redeemed through the normal promo
 * signup path, which atomically claims one entry per code).
 *
 * Rules (all server-side; the caller only says who they are, through the session token):
 *   - OFF unless config.earned_signups_enabled is true;
 *   - the claimer must not be actively banned or on the phishing list;
 *   - one batch of CODES_PER_CLAIM codes per COOLDOWN_MS (rolling, from the last claim);
 *   - more than MIN_REWARDED_POSTS - 1 reports rewarded STRICTLY AFTER the last claim
 *     (FIRST_CLAIM_START for a first claim), counted here from the stored claim date and
 *     never from request parameters;
 *   - no unused, unexpired code still assigned to them;
 *   - the claim is taken atomically on a per-user lock document (_id = user), so two
 *     requests at once can never both create a batch; a failed code insert releases it.
 *
 * Codes expire after CODE_TTL_MS. They carry delegation + signup reward; the referrer
 * reward only when config.earned_signups_referrer_reward is true (default off), and the
 * signup path pins the referrer of an earned code to the code's owner.
 *
 * Load-time safe: no config or network at require; db and checks are injected.
 */

const crypto = require('crypto');
const { promoNotExpired } = require('./signup_with_keys');

const DAY_MS = 24 * 60 * 60 * 1000;
const COOLDOWN_MS = 30 * DAY_MS;
const CODE_TTL_MS = 30 * DAY_MS;
const CODES_PER_CLAIM = 5;
const MIN_REWARDED_POSTS = 6; // "more than 5"
const FIRST_CLAIM_START = new Date('2024-01-10T00:00:00Z'); // the original first-claim start

const LOCKS = 'earned_signup_claims';
const LEGACY_CLAIMS = 'last_signups_claimed';
const PROMOS = 'signup_promo_codes';

/** A stored claim date (Date, ISO string or the legacy 'YYYYMMDD'), or null. */
function toDate(v) {
	if (v === null || v === undefined || v === '') return null;
	if (typeof v === 'string' && /^\d{8}$/.test(v)) v = v.slice(0, 4) + '-' + v.slice(4, 6) + '-' + v.slice(6) + 'T00:00:00Z';
	const d = v instanceof Date ? v : new Date(v);
	return Number.isNaN(d.getTime()) ? null : d;
}

/** When the user last claimed: the lock document, else the pre-lock history, else null. */
async function lastClaim(db, user) {
	const lock = await db.collection(LOCKS).findOne({ _id: user });
	if (lock && toDate(lock.last_claim)) return toDate(lock.last_claim);
	const legacy = await db.collection(LEGACY_CLAIMS).findOne({ user });
	return legacy ? toDate(legacy.claimDate) : null;
}

/**
 * Whether `user` may claim now: { eligible, reason, rewarded, needed, next_claim_at }.
 * reason: 'banned' | 'blocked' | 'cooldown' | 'unused_codes' | 'not_enough_reports' | null.
 */
async function eligibility(db, user, { nowMs = Date.now(), isBlocked = () => false } = {}) {
	const out = { eligible: false, reason: null, rewarded: 0, needed: MIN_REWARDED_POSTS, next_claim_at: null };
	if (await db.collection('banned_accounts').findOne({ user, ban_status: 'active' })) return Object.assign(out, { reason: 'banned' });
	if (await isBlocked(user)) return Object.assign(out, { reason: 'blocked' });
	const last = await lastClaim(db, user);
	if (last && nowMs - last.getTime() < COOLDOWN_MS) {
		return Object.assign(out, { reason: 'cooldown', next_claim_at: new Date(last.getTime() + COOLDOWN_MS).toISOString() });
	}
	const unused = await db.collection(PROMOS).countDocuments({ assigned_user: user, entries: { $gt: 0 }, ...promoNotExpired(nowMs) });
	if (unused > 0) return Object.assign(out, { reason: 'unused_codes' });
	out.rewarded = await db.collection('token_transactions').countDocuments({
		reward_activity: 'Post', user, date: { $gt: last || FIRST_CLAIM_START },
	});
	if (out.rewarded < MIN_REWARDED_POSTS) return Object.assign(out, { reason: 'not_enough_reports' });
	out.eligible = true;
	return out;
}

/**
 * Claims one batch for `user`: { status: 'success', codes } or { error, reason }.
 * Eligibility is checked first, then the per-user lock is taken atomically: the update
 * only matches a lock with no claim inside the cooldown, and when it matches nothing the
 * upsert's insert collides on _id (E11000), so a concurrent second claim is refused.
 */
async function claim(db, user, { nowMs = Date.now(), isBlocked, referrerReward = false, log = console.log } = {}) {
	const e = await eligibility(db, user, { nowMs, isBlocked });
	if (!e.eligible) return { error: 'not eligible', reason: e.reason, next_claim_at: e.next_claim_at };

	const locks = db.collection(LOCKS);
	const now = new Date(nowMs);
	const claimId = crypto.randomBytes(12).toString('hex');
	let before;
	try {
		before = await locks.findOneAndUpdate(
			{ _id: user, $or: [{ last_claim: { $exists: false } }, { last_claim: { $lte: new Date(nowMs - COOLDOWN_MS) } }] },
			{ $set: { last_claim: now, claim_id: claimId } },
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
			referrer_reward: referrerReward === true,
			assigned_user: user,
			source: 'earned',
			claim_id: claimId,
			date: now,
			expires_at: new Date(nowMs + CODE_TTL_MS),
		});
	}
	try {
		await db.collection(PROMOS).insertMany(codes);
	} catch (err) {
		// give the claim back: drop any codes that did land, restore the lock as it was
		await db.collection(PROMOS).deleteMany({ claim_id: claimId })
			.catch((x) => log('earned signups: removing codes of failed claim ' + claimId + ' failed - ' + (x && x.message)));
		const restore = before && before.last_claim
			? locks.updateOne({ _id: user, claim_id: claimId }, { $set: { last_claim: before.last_claim, claim_id: before.claim_id || null } })
			: locks.deleteOne({ _id: user, claim_id: claimId });
		await restore.catch((x) => log('earned signups: releasing claim lock for ' + user + ' failed - ' + (x && x.message)));
		throw err;
	}
	// history only (the lock above is authoritative); a failure here must not undo the claim
	await db.collection(LEGACY_CLAIMS).updateOne({ user }, { $set: { user, claimDate: now } }, { upsert: true })
		.catch((x) => log('earned signups: claim history for ' + user + ' not updated - ' + (x && x.message)));
	return { status: 'success', codes: codes.map((c) => ({ code: c.code, expires_at: c.expires_at.toISOString() })) };
}

/** The route handlers; `getConfig()` is read per request. */
function createHandlers({ getDb, getConfig, isBlocked = () => false, log = console.log }) {
	const enabled = () => getConfig().earned_signups_enabled === true;
	// sameUserParam has already tied req.params.user to the session.
	async function claimable(req, res) {
		if (!enabled()) return res.send({ status: false, reason: 'disabled' });
		try {
			const e = await eligibility(getDb(), req.user._id, { isBlocked });
			res.send({ status: e.eligible, reason: e.reason, rewarded: e.rewarded, needed: e.needed, next_claim_at: e.next_claim_at });
		} catch (err) {
			log('earned signups: eligibility check failed - ' + (err && err.message));
			res.status(500).send({ error: 'Internal Server Error' });
		}
	}
	async function claimCodes(req, res) {
		if (!enabled()) return res.status(403).send({ error: 'free signup links are disabled' });
		try {
			const out = await claim(getDb(), req.user._id, { isBlocked, referrerReward: getConfig().earned_signups_referrer_reward === true, log });
			if (out.error) return res.status(400).send(out);
			res.send(out);
		} catch (err) {
			log('earned signups: claim failed - ' + (err && err.message));
			res.status(500).send({ error: 'Internal Server Error' });
		}
	}
	return { claimable, claimCodes };
}

module.exports = {
	createHandlers, eligibility, claim, lastClaim, toDate,
	COOLDOWN_MS, CODE_TTL_MS, CODES_PER_CLAIM, MIN_REWARDED_POSTS, FIRST_CLAIM_START, LOCKS,
};
