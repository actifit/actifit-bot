/**
 * Spotlight Star (holiday 2026, Web #216): every Arena Spotlight winner (arena_spotlight.js:
 * a candidate whose vote went through, status 'voted') gets a free copy of the reward-only
 * Spotlight Star gadget, one per round they win.
 *
 * - only wins voted since max(`since`, now - lookbackDays): wins before `since` are never
 *   paid, and turning it on later pays the wins of the last lookbackDays;
 * - never for a round with a self-reported (check-in) metric: a free check-in is too cheap a
 *   finish for a reward sock accounts could farm (as Sleigh Bell);
 * - banned, phishing-listed and excluded (test/internal) accounts get nothing (Spotlight
 *   already leaves them out of the draw; this re-checks at grant time);
 * - a copy is a user_gadgets row with source 'reward', reward 'spotlight_star', reward_ref
 *   (the round) and the unique reward_key 'spotlight_star:<round>:<user>', granted through
 *   invite_rewards.grantCopy, so a re-run or a crash never makes a second copy. It starts
 *   active when the user is under the active cap and has no active copy.
 *
 * OFF unless enabled (config `spotlight_star_enabled`) and `spotlight_star_product_id` names
 * a product with reward_only: true.
 */

const arenaSpotlight = require('./arena_spotlight');
const arenaVerify = require('./arena_verify');
const inviteRewards = require('./invite_rewards');
const { giftFriend: hiveAccount } = require('./gadget_extras');

const REWARD = 'spotlight_star';
const SPOTLIGHT = 'arena_spotlight';
const DAY = 24 * 3600 * 1000;
const DEFAULTS = {
	since: '2026-12-24T00:00:00Z',
	lookbackDays: 14,
};
const { isOn, accountKey } = inviteRewards;

/** Options from config.json (tolerant of string numbers). */
function optionsFromConfig(config = {}) {
	const look = Number(config.spotlight_star_lookback_days);
	return {
		enabled: isOn(config.spotlight_star_enabled),
		productId: config.spotlight_star_product_id,
		since: typeof config.spotlight_star_since === 'string' ? config.spotlight_star_since : DEFAULTS.since,
		lookbackDays: Number.isFinite(look) && look > 0 ? look : DEFAULTS.lookbackDays,
		maxActive: parseInt(config.gadget_max_active_per_user),
		exclude: arenaSpotlight.excludedAccounts(config),
	};
}

function noticeText(product, ref, active) {
	const span = parseInt(product.benefits.time_span);
	return 'You were drawn in the Arena Spotlight. You get a ' + product.name + ': ' + (active
		? 'it is active now, for your next ' + span + ' reports.'
		: 'it is waiting in your gadgets, switch it on for your next ' + span + ' reports.');
}

/** One sweep over recent Spotlight wins. Safe to re-run at any point. */
async function runSpotlightStar(db, opts = {}) {
	if (!isOn(opts.enabled)) return { ok: true, disabled: true };
	const o = Object.assign({ nowMs: Date.now(), log: () => {}, isBlocked: async () => false,
		lookbackDays: DEFAULTS.lookbackDays, since: DEFAULTS.since, exclude: new Set() }, opts,
		{ reward: REWARD, noticeText, label: 'spotlight star' });
	const product = await inviteRewards.rewardProduct(db, o.productId);
	if (!product) return { ok: false, reason: 'spotlight_star_product_id is not a reward_only product' };
	// isBlocked fails open until the phishing list has loaded once: wait for it (next tick)
	if (o.blockListReady && !o.blockListReady()) return { ok: true, waiting: 'phishing list not loaded yet' };
	await inviteRewards.ensureIndexes(db);
	const sinceMs = Date.parse(o.since);
	if (!Number.isFinite(sinceMs)) return { ok: false, reason: 'bad since' };
	const fromMs = Math.max(sinceMs, o.nowMs - o.lookbackDays * DAY);
	const fromIso = new Date(fromMs).toISOString();
	const banned = new Set((await db.collection('banned_accounts')
		.find({ ban_status: 'active' }, { projection: { user: 1, _id: 0 } }).toArray())
		.map((b) => accountKey(b && b.user)));
	const exclude = new Set([...o.exclude].map(accountKey));

	const docs = await db.collection(SPOTLIGHT).find(
		{ candidates: { $elemMatch: { status: 'voted', voted_at: { $gte: fromIso } } } },
		{ projection: { challenge_id: 1, candidates: 1 } }).toArray();
	const summary = { ok: true, rounds: docs.length, granted: 0, refused: 0, held: 0 };
	for (const doc of docs) {
		// one bad round is logged and retried next tick; it never holds back the others
		try {
			const ch = await db.collection('challenges').findOne({ id: doc.challenge_id }, { projection: { scoring: 1 } });
			if (!ch || arenaVerify.isSelfReportedMetric(ch.scoring && ch.scoring.metric)) continue;
			for (const c of doc.candidates || []) {
				if (!c || c.status !== 'voted' || typeof c.voted_at !== 'string' || !(Date.parse(c.voted_at) >= fromMs)) continue;
				const user = hiveAccount(c.username);
				if (!user) continue;
				if (exclude.has(user) || banned.has(user) || await o.isBlocked(user)) { summary.refused++; continue; }
				const key = REWARD + ':' + doc.challenge_id + ':' + user;
				// age assurance (18+), after the checks above: the copy is recorded as held
				// (o.holdIfRestricted), not granted; a copy already granted is not held
				if (o.holdIfRestricted && await o.holdIfRestricted(user, inviteRewards.heldCopy(product, key, doc.challenge_id))) { summary.held++; continue; }
				if (await inviteRewards.grantCopy(db, product, user, key, doc.challenge_id, o)) summary.granted++;
			}
		} catch (e) {
			summary.failed = (summary.failed || 0) + 1;
			o.log('spotlight star: round ' + doc.challenge_id + ' failed: ' + (e && e.message));
		}
	}
	return summary;
}

module.exports = { REWARD, DEFAULTS, optionsFromConfig, noticeText, runSpotlightStar };
