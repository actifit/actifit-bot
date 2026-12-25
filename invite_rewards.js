/**
 * Sleigh Bell (holiday 2026, Web #216): when an invited account finishes its FIRST official
 * Arena challenge, the invitee and the inviter each get a free copy of the reward-only
 * Sleigh Bell gadget.
 *
 * Rules:
 * - invitee: a `signup_transactions` row (account_created, date >= `since`) whose `referrer`
 *   or `earned_code_owner` names the inviter;
 * - the finish: an OFFICIAL, public, individual round with a verified score (never a
 *   self-reported check-in round: those never lead to AFIT), settled on chain, by the
 *   finisher-badge rule (arena_spotlight.finishersOf). Rounds are taken oldest first;
 *   the first one an invitee finishes is theirs, once ever (invite_rewards, _id = invitee);
 * - the inviter: at most `maxPerInviterMonth` (3) per UTC calendar month of the finish; the
 *   invitee's copy is not capped;
 * - banned, phishing-listed and excluded (test/internal) accounts get nothing, on either side;
 *   then, for an age-restricted (18+) side, the copy it would have got (the inviter's only
 *   within the monthly cap, and none already granted) is recorded as held
 *   (o.holdIfRestricted, age_gate.js) and nobody gets one, as for a refused side. A copy with
 *   a held item is never granted here (support grants it by hand).
 *
 * A granted copy is a normal user_gadgets row with source 'reward', reward 'sleigh_bell',
 * reward_ref and a unique reward_key, so every step can be re-run after a crash without a
 * second copy. It starts active when the user is under the active cap and has no active copy
 * (decided under their gadget-activate lock; busy = it waits as bought).
 *
 * OFF unless enabled (config `sleigh_bell_enabled`) and `sleigh_bell_product_id` names a
 * product with reward_only: true.
 */

const { ObjectId } = require('mongodb');
const arenaVerify = require('./arena_verify');
const arenaSpotlight = require('./arena_spotlight');
const gadgetRules = require('./gadget_rules');
const { giftFriend: hiveAccount } = require('./gadget_extras');
const ageGate = require('./age_gate');

const REWARD = 'sleigh_bell';
const RESOLUTIONS = 'challenge_resolutions';
const CLAIMS = 'invite_rewards';
const CAPS = 'invite_reward_caps';
const ROUNDS = 'invite_reward_rounds';
const DAY = 24 * 3600 * 1000;
const DEFAULTS = {
	since: '2026-12-23T00:00:00Z',
	maxPerInviterMonth: 3,
	lookbackDays: 14,
};

const isOn = (v) => v === true || v === 'true';
const accountKey = (v) => String(v == null ? '' : v).trim().replace(/^@/, '').toLowerCase();

/** Options from config.json (tolerant of string numbers). */
function optionsFromConfig(config = {}) {
	const max = Number(config.sleigh_bell_max_per_inviter_month);
	const look = Number(config.sleigh_bell_lookback_days);
	return {
		enabled: isOn(config.sleigh_bell_enabled),
		productId: config.sleigh_bell_product_id,
		since: typeof config.sleigh_bell_since === 'string' ? config.sleigh_bell_since : DEFAULTS.since,
		maxPerInviterMonth: Number.isInteger(max) && max >= 0 ? max : DEFAULTS.maxPerInviterMonth,
		lookbackDays: Number.isFinite(look) && look > 0 ? look : DEFAULTS.lookbackDays,
		maxActive: parseInt(config.gadget_max_active_per_user),
		exclude: arenaSpotlight.excludedAccounts(config),
	};
}

/** A round whose finishers can earn a Sleigh Bell. */
function qualifies(ch) {
	if (!ch || !ch.id || (ch.participants_kind || 'user') !== 'user') return false;
	if ((ch.visibility || 'public') !== 'public' || ch.origin_tier !== 'official') return false;
	// a daily round is too cheap a finish for a reward that sock accounts could farm
	if (arenaSpotlight.isDaily(ch)) return false;
	return !arenaVerify.isSelfReportedMetric(ch.scoring && ch.scoring.metric);
}

/** The inviter named on a signup row, or null (none, not a Hive name, or the invitee). */
function inviterOf(signup) {
	if (!signup) return null;
	const invitee = accountKey(signup.account_name);
	for (const v of [signup.referrer, signup.earned_code_owner]) {
		const name = hiveAccount(v);
		if (name && name !== invitee) return name;
	}
	return null;
}

/** 'YYYY-MM' of a time, UTC. */
function monthOf(ms) {
	return new Date(ms).toISOString().slice(0, 7);
}

let indexes = null;
function ensureIndexes(db) {
	if (!indexes) {
		indexes = db.collection('user_gadgets').createIndex({ reward_key: 1 },
			{ unique: true, partialFilterExpression: { reward_key: { $exists: true } }, name: 'reward_key_unique' })
			.catch((err) => { indexes = null; throw err; });
	}
	return indexes;
}

/**
 * Gives `user` one copy of the product, keyed on rewardKey (a repeat never makes a second).
 * true when this call made it. Never when the copy has a held item (age assurance: support
 * grants it by hand). Shared with other reward gadgets (spotlight_star.js): o.reward,
 * o.noticeText(product, ref, active) and o.label override the Sleigh Bell defaults.
 */
async function grantCopy(db, product, user, rewardKey, ref, o, both = true) {
	if (await db.collection('user_gadgets').findOne({ reward_key: rewardKey }, { projection: { _id: 1 } })) return false;
	if (await ageGate.heldExists(db, rewardKey)) return false;
	const lock = o.lock ? await o.lock(user) : null;
	let active = false;
	try {
		if (lock) {
			const cap = await gadgetRules.activeCapCheck(db, user, 1, o.maxActive);
			const twin = await db.collection('user_gadgets').findOne(
				{ user: { $in: [user, '@' + user] }, gadget: product._id, status: 'active' }, { projection: { _id: 1 } });
			active = cap.ok && !twin;
		}
		const now = new Date(o.nowMs);
		const r = await db.collection('user_gadgets').updateOne({ reward_key: rewardKey }, {
			$setOnInsert: {
				user, gadget: product._id, product_type: product.type,
				gadget_name: product.name, gadget_level: product.level,
				status: active ? 'active' : 'bought',
				span: parseInt(product.benefits.time_span), span_unit: product.benefits.time_unit,
				consumed: 0, posts_consumed: [], date_bought: now, last_updated: now,
				source: 'reward', reward: o.reward || REWARD, reward_ref: ref,
				note: 'Reward: ' + product.name + ' Level ' + product.level,
			},
		}, { upsert: true });
		if (r.upsertedCount !== 1) return false;
	} catch (err) {
		if (err && err.code === 11000) return false;
		throw err;
	} finally {
		if (lock) await lock.release();
	}
	if (o.notify) {
		try {
			const text = o.noticeText ? o.noticeText(product, ref, active) : noticeText(product, ref, active, both);
			await o.notify(user, text, 'https://actifit.io/market');
		} catch (e) {
			o.log((o.label || 'sleigh bell') + ': notice to ' + user + ' failed: ' + (e && e.message));
		}
	}
	return true;
}

// both: the inviter got one too (not when they were over their monthly cap)
function noticeText(product, ref, active, both = true) {
	const why = ref.startsWith('invitee:')
		? '@' + ref.slice(8) + ', who you invited, finished their first Arena challenge.'
		: 'You finished your first Arena challenge.';
	const span = parseInt(product.benefits.time_span);
	return why + (both ? ' You both get a ' : ' You get a ') + product.name + ': ' + (active
		? 'it is active now, for your next ' + span + ' reports.'
		: 'it is waiting in your gadgets, switch it on for your next ' + span + ' reports.');
}

/** Reserves one of the inviter's monthly slots for this invitee (idempotent). */
async function reserveSlot(db, inviter, month, invitee, max) {
	const _id = inviter + ':' + month;
	const caps = db.collection(CAPS);
	if (await caps.findOne({ _id, invitees: invitee }, { projection: { _id: 1 } })) return true;
	if (max <= 0) return false;
	try {
		const r = await caps.updateOne({ _id, n: { $lt: max } },
			{ $addToSet: { invitees: invitee }, $inc: { n: 1 } }, { upsert: true });
		return r.modifiedCount === 1 || r.upsertedCount === 1;
	} catch (err) {
		if (err && err.code === 11000) return false; // full: the doc exists, n >= max
		throw err;
	}
}

/** The held item (age assurance) for a reward copy that was not granted. */
function heldCopy(product, rewardKey, ref) {
	return { id: rewardKey, kind: 'gadget_copy', amount: 1, currency: 'gadget:' + String(product._id), ref: { reward_ref: ref, gadget_name: product.name } };
}

/** One invitee's finish of round ch. Returns a short outcome for the summary. */
async function rewardInvitee(db, product, ch, finishMs, invitee, inviter, o) {
	const claims = db.collection(CLAIMS);
	await claims.updateOne({ _id: invitee },
		{ $setOnInsert: { inviter, challenge_id: ch.id, month: monthOf(finishMs), at: new Date(o.nowMs) } },
		{ upsert: true });
	const claim = await claims.findOne({ _id: invitee });
	if (!claim || claim.challenge_id !== ch.id) return 'earlier';
	if (claim.refused) return 'refused';
	const refuse = async (out) => { await claims.updateOne({ _id: invitee }, { $set: { refused: true } }); return out; };
	if (await o.isRefused(invitee) || await o.isRefused(claim.inviter)) return refuse('refused');
	let inviterOk = claim.inviter_slot;
	const slot = async () => {
		if (inviterOk === undefined) {
			inviterOk = await reserveSlot(db, claim.inviter, claim.month, invitee, o.maxPerInviterMonth);
			await claims.updateOne({ _id: invitee }, { $set: { inviter_slot: inviterOk } });
		}
		return inviterOk;
	};
	// age assurance (18+), after the checks above: each flagged side's copy is held (the
	// inviter's only within the monthly cap); a copy already granted is not held again
	if (o.holdIfRestricted) {
		const selfHeld = await o.holdIfRestricted(invitee, heldCopy(product, REWARD + ':self:' + invitee, ch.id));
		const inviterHeld = await o.holdIfRestricted(claim.inviter,
			async () => ((await slot()) ? heldCopy(product, REWARD + ':inviter:' + invitee, 'invitee:' + invitee) : null));
		if (selfHeld || inviterHeld) return refuse('held');
	}
	await slot();
	await grantCopy(db, product, invitee, REWARD + ':self:' + invitee, ch.id, o, inviterOk);
	if (inviterOk) await grantCopy(db, product, claim.inviter, REWARD + ':inviter:' + invitee, 'invitee:' + invitee, o);
	return inviterOk ? 'both' : 'invitee_only';
}

async function rewardProduct(db, productId) {
	if (typeof productId !== 'string' || !/^[0-9a-f]{24}$/.test(productId)) return null;
	const p = await db.collection('products').findOne({ _id: new ObjectId(productId) });
	// never a gift_pair: switching a copy on with a friend would hand out a second free copy
	if (!p || p.reward_only !== true || p.gift_pair === true || !p.benefits || !Number.isFinite(parseInt(p.benefits.time_span))) return null;
	return p;
}

/**
 * One sweep: rounds settled since max(since, now - lookbackDays), oldest first, each done
 * once (invite_reward_rounds). Safe to re-run at any point.
 */
async function runInviteRewards(db, opts = {}) {
	if (!isOn(opts.enabled)) return { ok: true, disabled: true };
	const o = Object.assign({ nowMs: Date.now(), log: () => {}, isBlocked: async () => false,
		maxPerInviterMonth: DEFAULTS.maxPerInviterMonth, lookbackDays: DEFAULTS.lookbackDays,
		since: DEFAULTS.since, exclude: new Set() }, opts);
	const product = await rewardProduct(db, o.productId);
	if (!product) return { ok: false, reason: 'sleigh_bell_product_id is not a reward_only product' };
	// isBlocked fails open until the phishing list has loaded once: wait for it (next tick)
	if (o.blockListReady && !o.blockListReady()) return { ok: true, waiting: 'phishing list not loaded yet' };
	await ensureIndexes(db);
	const sinceMs = Date.parse(o.since);
	if (!Number.isFinite(sinceMs)) return { ok: false, reason: 'bad since' };
	const fromMs = Math.max(sinceMs, o.nowMs - o.lookbackDays * DAY);
	const banned = new Set((await db.collection('banned_accounts')
		.find({ ban_status: 'active' }, { projection: { user: 1, _id: 0 } }).toArray())
		.map((b) => accountKey(b && b.user)));
	const exclude = new Set([...o.exclude].map(accountKey));
	o.isRefused = async (u) => exclude.has(u) || banned.has(u) || !!(await o.isBlocked(u));

	const recent = (await db.collection(RESOLUTIONS)
		.find({ at: { $gte: new Date(fromMs).toISOString() }, settle_trx: { $exists: true } }).toArray())
		.filter((r) => r && r.challenge_id && r.settle_trx);
	const done = new Set((await db.collection(ROUNDS).find({ _id: { $in: recent.map((r) => r.challenge_id) } },
		{ projection: { _id: 1 } }).toArray()).map((d) => d._id));
	const resolutions = recent.filter((r) => !done.has(r.challenge_id))
		.sort((a, b) => String(a.at).localeCompare(String(b.at)));
	const summary = { ok: true, rounds: 0, both: 0, invitee_only: 0, refused: 0, held: 0 };
	for (const res of resolutions) {
		// one bad round is logged and retried next tick; it never holds back the others
		try {
			await sweepRound(db, product, res, sinceMs, o, summary);
		} catch (e) {
			summary.failed = (summary.failed || 0) + 1;
			o.log('sleigh bell: round ' + res.challenge_id + ' failed: ' + (e && e.message));
		}
	}
	return summary;
}

async function sweepRound(db, product, res, sinceMs, o, summary) {
	const ch = await db.collection('challenges').findOne({ id: res.challenge_id });
	const finishMs = Date.parse(ch && ch.window && ch.window.end);
	if (qualifies(ch) && Number.isFinite(finishMs)) {
		const finishers = arenaSpotlight.finishersOf(ch, res);
		const signups = finishers.length ? await db.collection('signup_transactions').find({
			account_name: { $in: finishers }, account_created: true, date: { $gte: new Date(sinceMs) },
		}).toArray() : [];
		for (const s of signups) {
			const invitee = accountKey(s.account_name);
			const inviter = inviterOf(s);
			if (!inviter) continue;
			const out = await rewardInvitee(db, product, ch, finishMs, invitee, inviter, o);
			if (summary[out] !== undefined) summary[out]++;
		}
	}
	await db.collection(ROUNDS).updateOne({ _id: res.challenge_id },
		{ $setOnInsert: { at: new Date(o.nowMs) } }, { upsert: true });
	summary.rounds++;
}

function resetForTests() { indexes = null; }

module.exports = {
	REWARD, DEFAULTS, isOn, accountKey, optionsFromConfig, qualifies, inviterOf, monthOf, noticeText,
	reserveSlot, grantCopy, heldCopy, rewardProduct, ensureIndexes, runInviteRewards, resetForTests,
};
