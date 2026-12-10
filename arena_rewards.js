/**
 * Challenge Engine — official-contest AFIT reward schedules (epic #171, §7.5).
 *
 * The six OFFICIAL default contests are rewarded in off-chain AFIT, system-funded
 * from the treasury and bounded by the per-user daily cap (see arena_afit.js).
 * Amounts are a starting draft, tunable to the weekly challenge budget.
 *
 * IMPORTANT — no system emission for user-created challenges. Only the def_*
 * official contests carry a schedule here. A user-created challenge earns AFIT
 * ONLY from its creator-funded pool (handled in the pools module), never minted
 * by the system — that's what stops a real-value farm via alt-created challenges.
 *
 * Load-time safe: pure, requires nothing.
 */

'use strict';

// Load-time safe (requires nothing): only isSelfReportedMetric is used.
const arenaVerify = require('./arena_verify');

// Per-official-contest AFIT schedule. `flat` (if > 0) pays EVERY qualifying
// finisher the same amount and ignores rank (goal/participation contests).
// Otherwise `top` pays the named ranks and `participation` pays every other
// qualifying finisher. AFIT amounts.
const SCHEDULES = {
	// Raised 5 -> 50 (2026-10-02). At 5 AFIT the daily was not worth entering: it
	// ran 8 times and paid 5 AFIT in total, to one person. Note the prize is only
	// half the story - def_daily_focus scores goal_hit/threshold at 10,000 steps in
	// a SINGLE day, which almost no current participant clears, so most entrants
	// score 0 and earn nothing regardless of the prize. See the threshold note in
	// docs/arena-launch-runbook.md.
	def_daily_focus:        { flat: 50 },
	def_weekly_step_league: { top: { 1: 100, 2: 60, 3: 40 }, participation: 10 },
	def_season_ladder:      { top: { 1: 250, 2: 150, 3: 100 }, participation: 20 },
	def_weekly_top_n:       { top: { 1: 80, 2: 60, 3: 45, 4: 25, 5: 25, 6: 25, 7: 25, 8: 25, 9: 25, 10: 25 }, participation: 10 },
	def_weekend_warrior:    { top: { 1: 50, 2: 35, 3: 25 }, participation: 8 },
	def_monthly_liveops:    { top: { 1: 400, 2: 250, 3: 150 }, participation: 25 },
};

/**
 * The AFIT schedule for a challenge, or null if it has none.
 *
 * System AFIT emission is OFFICIAL-only. The origin_tier check is the security
 * gate: it is set at ingest from the op SIGNER's authority (only @actifit can
 * create an official challenge — arena.indexArenaOp rejects an official create by
 * any other signer), so a user CANNOT reach an official schedule by spoofing a
 * client-set `parent_id: "def_monthly_liveops"` on a friendly challenge. A
 * legitimate recurrence instance is broadcast by @actifit as origin_tier:'official'
 * with parent_id chaining to its base def_* id.
 */
function scheduleFor(challenge) {
	if (!challenge) return null;
	if (challenge.origin_tier !== 'official') return null; // only official contests system-emit
	const base = challenge.parent_id || challenge.id;
	if (base && SCHEDULES[base]) return SCHEDULES[base];
	if (challenge.id && SCHEDULES[challenge.id]) return SCHEDULES[challenge.id];
	return null; // official but not a scheduled default → no system emission
}

/** AFIT for a finishing rank under a schedule (0 if none). */
function afitForRank(schedule, rank) {
	if (!schedule) return 0;
	if (Number(schedule.flat) > 0) return Number(schedule.flat);
	if (schedule.top && schedule.top[rank] != null) return Number(schedule.top[rank]) || 0;
	return Number(schedule.participation) || 0;
}

/**
 * Build the rank-keyed AFIT prize table for resolveChallenge from an OFFICIAL
 * contest's schedule and the ranks present in its verified standings. Returns []
 * for a challenge with no schedule (user-created) — no system emission. A
 * finisher with a non-positive verified score earns nothing (no reward for zero
 * effort — also blocks farming via an empty alt).
 * @param {object} challenge
 * @param {Array<{entity, rank, score_verified}>} standings
 * @returns {Array<{rank, afit}>}
 */
function prizesForStandings(challenge, standings) {
	const schedule = scheduleFor(challenge);
	if (!schedule) return [];
	const prizes = [];
	for (const row of standings || []) {
		if (!(Number(row.score_verified) > 0)) continue; // no reward for zero score
		const afit = afitForRank(schedule, row.rank);
		if (afit > 0) prizes.push({ rank: row.rank, afit });
	}
	return prizes;
}

// Default prize split for a CREATOR-FUNDED pool: top-3 take 50/30/20 of the
// budget. Ranks with no finisher go unpaid → refunded to the creator. Rounding
// remainder likewise stays unpaid and is refunded.
const POOL_SPLIT = { 1: 0.5, 2: 0.3, 3: 0.2 };

/**
 * Rank-keyed AFIT prize table for a creator-funded pool of the given budget.
 * @param {number} budget
 * @returns {Array<{rank, afit}>}
 */
function poolPrizes(budget) {
	const b = Number(budget) || 0;
	if (b <= 0) return [];
	// Round each share DOWN, so the three prizes can never sum to MORE than the
	// budget (which resolveChallenge would reject, locking the pool forever). The
	// rounding remainder falls to the creator's unpaid refund by design.
	const floor2 = (x) => Math.floor(x * 100) / 100;
	return Object.entries(POOL_SPLIT)
		.map(([rank, frac]) => ({ rank: Number(rank), afit: floor2(b * frac) }))
		.filter((p) => p.afit > 0);
}

// Which finishers earn a user-created challenge's badge, by the creator's rule.
const BADGE_RULES = ['winner', 'top3', 'all'];

/**
 * Rank-keyed BADGE prizes for a challenge that awards a named badge
 * (challenge.rewards.badges), assigned to finishers per challenge.badge_rule:
 *   - 'winner' (default): rank 1 only
 *   - 'top3': ranks 1-3
 *   - 'all': every finisher with a positive verified score
 * A self-reported routine challenge (Trello #188) is different: the badge is its
 * whole reward (it never pays AFIT), so EVERY finisher earns it, whatever the
 * badge_rule. Scores top out at the window length, so ties at the top are normal
 * and rank (alphabetical tie-break) must not decide who gets it. A finisher has
 * completed at least `scoring.threshold` days (e.g. 10 of 14); without a valid
 * threshold nobody qualifies (fail closed; ingest requires one).
 * Returns [] when the challenge awards no badge. Pure.
 * @returns {Array<{rank, badges:string[]}>}
 */
function badgeSpec(challenge) {
	const raw = (challenge && challenge.rewards && Array.isArray(challenge.rewards.badges)) ? challenge.rewards.badges : [];
	const badges = raw.filter((b) => typeof b === 'string' && b.trim()).map((b) => b.trim());
	if (!badges.length) return null;
	const scoring = (challenge && challenge.scoring) || {};
	const routine = arenaVerify.isSelfReportedMetric(scoring.metric);
	const rule = routine ? 'all' : (BADGE_RULES.includes(challenge && challenge.badge_rule) ? challenge.badge_rule : 'winner');
	// Only finishers with a POSITIVE VERIFIED score can earn a badge — no reward for
	// zero effort (matches prizesForStandings and blocks a vanity-badge farm via an
	// empty alt), applied consistently to winner / top3 / all.
	const minScore = !routine ? 0
		: (Number.isInteger(scoring.threshold) && scoring.threshold >= 1 ? scoring.threshold : Infinity);
	const qualifies = (r) => Number(r.score_verified) > 0 && Number(r.score_verified) >= minScore;
	return { badges, rule, qualifies };
}

function badgePrizes(challenge, standings) {
	const spec = badgeSpec(challenge);
	if (!spec) return [];
	const { badges, rule } = spec;
	const scored = (standings || []).filter(spec.qualifies);
	let ranks;
	if (rule === 'top3') {
		ranks = scored.filter((r) => r.rank <= 3).map((r) => r.rank);
	} else if (rule === 'all') {
		ranks = scored.map((r) => r.rank);
	} else { // winner
		ranks = scored.filter((r) => r.rank === 1).map((r) => r.rank);
	}
	return [...new Set(ranks)].filter((r) => Number.isFinite(r)).map((rank) => ({ rank, badges: [...badges] }));
}

/**
 * Internal (test) accounts never take a place at settlement: split them out of the
 * standings BEFORE prizes are drawn, and re-rank the real finishers densely (no gap
 * where a test account was; rows that shared a rank still share one), so the next
 * real users move up and no place or prize is left empty. Pure.
 * @param standings [{entity, rank, score_verified}]
 * @param internal Set of lowercased account names
 * @returns {{ ranked: Array, internal: Array }} internal rows come back with rank null
 */
function splitInternal(standings, internal) {
	const rows = Array.isArray(standings) ? standings : [];
	const isInternal = (r) => typeof r.entity === 'string' && internal.has(r.entity.toLowerCase());
	const real = rows.filter((r) => !isInternal(r));
	const ranks = [...new Set(real.map((r) => r.rank).filter(Number.isFinite))].sort((a, b) => a - b);
	const dense = new Map(ranks.map((r, i) => [r, i + 1]));
	return {
		ranked: real.map((r) => (dense.has(r.rank) ? { ...r, rank: dense.get(r.rank) } : { ...r })),
		internal: rows.filter(isInternal).map((r) => ({ ...r, rank: null })),
	};
}

/**
 * The finisher badge for internal accounts: a challenge whose badge goes to EVERY
 * qualifying finisher (badge_rule 'all', and every routine challenge) still gives it
 * to a test account that qualifies, so those flows stay testable. Podium badges
 * (winner / top3) never do: those are places. Pure.
 * @returns {Array<{entity, badges:string[]}>}
 */
function finisherBadgeAwards(challenge, rows) {
	const spec = badgeSpec(challenge);
	if (!spec || spec.rule !== 'all') return [];
	return (rows || []).filter(spec.qualifies).map((r) => ({ entity: r.entity, badges: [...spec.badges] }));
}

/**
 * Merge a challenge's badge prizes into an existing AFIT prize table by rank, so
 * a rank can carry BOTH its AFIT prize and the badge. Ranks that earn only a
 * badge (a badge-only contest has no AFIT prizes) are added as badge-only rows.
 * Returns the combined [{rank, afit?, badges?}] table for resolveChallenge.
 */
function withBadgePrizes(prizes, challenge, standings) {
	const bp = badgePrizes(challenge, standings);
	if (!bp.length) return prizes || [];
	const byRank = new Map((prizes || []).map((p) => [p.rank, { ...p }]));
	for (const b of bp) {
		const row = byRank.get(b.rank) || { rank: b.rank };
		row.badges = [...(row.badges || []), ...b.badges];
		byRank.set(b.rank, row);
	}
	return [...byRank.values()];
}

module.exports = {
	SCHEDULES,
	POOL_SPLIT,
	BADGE_RULES,
	scheduleFor,
	afitForRank,
	prizesForStandings,
	poolPrizes,
	badgePrizes,
	withBadgePrizes,
	splitInternal,
	finisherBadgeAwards,
};
