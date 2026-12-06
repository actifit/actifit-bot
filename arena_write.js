/**
 * Challenge Engine — F6 write helpers (Trello #180, §8 / §7.4).
 *
 * The engine is CHAIN-FIRST: clients broadcast `actifit_arena` custom_json ops
 * signed by the user's own Hive key (Keychain/HiveAuth), and the tailer (F1)
 * indexes them. So the backend's write surface is a PREPARE/VALIDATE helper — it
 * builds a well-formed op body and validates it (shape + I1/I6 via F1, plus the
 * §7.4 origin-tier gate) BEFORE the client spends a signature broadcasting it. It
 * does NOT broadcast (that's the signed client) and does NOT write the index
 * (that's the tailer).
 *
 * Tier gate (§7.4): a caller may only create challenges up to their tier —
 *   friendly  → friendly only; NO AFIT pool / afit rewards (badge/Merit only).
 *   community → friendly or community; may attach a pool.
 *   official  → any tier (the @actifit account).
 * The caller's tier MUST be derived server-side (from getRank/role), never taken
 * from the client — see the route wiring.
 *
 * Load-time safe: requires only ./arena (config/Firebase-free).
 */

'use strict';

const arena = require('./arena');
// §7.4 tier policy lives in arena_tier.js — the SAME gate the ingest indexer
// (arena.indexArenaOp) applies, so a "valid" prediction here can't drift from
// what actually indexes. Re-exported below for backward compatibility.
const tierPolicy = require('./arena_tier');
const { TIER_MAY_CREATE, FRIENDLY_REWARD_KEYS, OFFICIAL_ONLY_OPS } = tierPolicy;

function buildJoinOp(challengeId) {
	return { op: 'join', v: 1, challenge_id: challengeId };
}
function buildLeaveOp(challengeId) {
	return { op: 'leave', v: 1, challenge_id: challengeId };
}
// Daily check-in on a routine challenge (#187). Validation here is shape-only, as
// for join: participation, metric and window are only knowable at ingest.
function buildCheckinOp(challengeId) {
	return { op: 'checkin', v: 1, challenge_id: challengeId };
}
function buildCreateOp(p = {}) {
	return {
		op: 'challenge_create', v: 1,
		id: p.id, type: p.type,
		origin_tier: p.origin_tier || 'friendly',
		title: p.title || null,
		visibility: p.visibility || 'public',
		community: p.community || null,
		window: p.window,
		entry: p.entry || { mode: 'free' },
		scoring: p.scoring,
		rewards: p.rewards || null,
		pool_ref: p.pool_ref || null,
		// Routine content + weekly schedule (#203), only when given.
		...(p.routine_id !== undefined ? { routine_id: p.routine_id } : {}),
		...(p.schedule !== undefined ? { schedule: p.schedule } : {}),
	};
}

/**
 * Validate a PROPOSED arena op against the F1 schema (I1/I6) and the §7.4 tier
 * gate for the caller. Returns { ok, errors, op } — the op body ready for the
 * client to broadcast when ok.
 * @param {object} op          the proposed op body
 * @param {object} [opts]      { callerTier = 'friendly' } — SERVER-derived
 */
function validateProposedOp(op, opts = {}) {
	// Normalize an unknown/misconfigured tier down to the safe floor (never MORE
	// permissive than friendly) — done inside createTierErrors.
	const callerTier = tierPolicy.normalizeTier(opts.callerTier || 'friendly');

	const { valid, errors } = arena.validateArenaOp(op);
	const errs = valid ? [] : errors.slice();
	if (!op || typeof op !== 'object') return { ok: errs.length === 0, errors: errs, op };

	// The §7.4 origin-tier / official-only / friendly-reward gate — the SAME pure
	// function the ingest indexer applies to the op's real signer.
	errs.push(...tierPolicy.createTierErrors(op, callerTier));
	return { ok: errs.length === 0, errors: errs, op };
}

module.exports = {
	TIER_MAY_CREATE,
	buildJoinOp,
	buildLeaveOp,
	buildCheckinOp,
	buildCreateOp,
	validateProposedOp,
};
