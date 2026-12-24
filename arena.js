/**
 * Challenge Engine — F1 foundation (Trello #175, epic #171).
 *
 * On-chain-of-record layer for "The Arena". Challenge definitions, participation
 * and settled results are broadcast as `actifit_arena` custom_json ops on Hive;
 * this module is the authority that *interprets* those ops and materialises them
 * into the MongoDB index the API reads from. See the web repo spec
 * `tasks/challenge-engine-spec.md` §3.1–3.3, §3.9–3.10 for the full contract.
 *
 * Scope of F1 (this file):
 *   - the `actifit_arena` op schema + names          (§3.10)
 *   - op validation incl. the compliance invariants checkable at ingest (I1, I6)
 *   - the challenge lifecycle state machine           (§3.1)
 *   - `indexArenaOp` — apply ONE op to the index (the core of the chain-tailer)
 *   - `ensureArenaIndexes` — collection indexes
 *
 * Deliberately NOT in F1: the block-stream loop that feeds `indexArenaOp`
 * (reuses the existing custom_json streaming in app.js), verification/anti-cheat
 * (F2, #176), aggregation (F3), Merits (F4), pools/payout + HTTP API (F5/F6).
 *
 * Design notes:
 *   - Dependency-injected: every function takes `db` (and options). This module
 *     requires no config/Firebase at load time, so it is unit-testable in
 *     isolation (mirrors the `delegations.__setTestDb` pattern).
 *   - Chain is the source of truth: the signer of the op is authoritative. A
 *     `join` counts for whoever SIGNED it, never a self-asserted `entity` field.
 *   - Idempotent: natural keys (`challenges.id`, participant `challenge_id+entity`)
 *     make re-applying the same op a no-op, so a re-tailed block is safe.
 */

'use strict';

// §7.4 origin-tier policy — the SAME gate the advisory validate endpoint
// (arena_write) applies, so ingest and prediction can never drift. Load-time
// safe (requires nothing).
const arenaTier = require('./arena_tier');
// Load-time safe (requires nothing): used only for isSelfReportedMetric.
const arenaVerify = require('./arena_verify');
// Load-time safe (files are read lazily): only the routine id format is used.
const arenaRoutines = require('./arena_routines');

// ---- on-chain op namespace + names (§3.10) -------------------------------

const ARENA_JSON_ID = 'actifit_arena';

const OPS = {
	CHALLENGE_CREATE: 'challenge_create',
	CHALLENGE_UPDATE: 'challenge_update',
	JOIN: 'join',
	ENROLL: 'enroll',
	LEAVE: 'leave',
	SETTLE: 'settle',
	// Daily check-in on a self-reported routine challenge (Trello #187).
	CHECKIN: 'checkin',
};
const OP_NAMES = Object.values(OPS);

const COLLECTIONS = {
	CHALLENGES: 'challenges',
	PARTICIPANTS: 'challenge_participants',
};

// ---- enumerations (the schema contract) ----------------------------------

const CHALLENGE_TYPES = [
	'duel', 'league_fixture', 'daily_focus', 'squad_goal', 'brawl',
	'liveops', 'content_contest',
];
const ORIGIN_TIERS = ['friendly', 'community', 'official'];
const ENTITY_KINDS = ['user', 'squad'];
const VISIBILITIES = ['public', 'community', 'private'];

// I1 — entry is never a fee (no `fee` here, by construction).
const ENTRY_MODES = ['free', 'activity_gated'];
// The only sub-keys an activity-gate may carry (keeps monetary fields out — I1).
const GATE_ALLOWED_KEYS = ['min_activity'];
// I6 — outcomes are decided by verified effort/goal, never chance.
const SCORING_RULES = ['max', 'threshold', 'head_to_head'];
// Who earns a user-created challenge's named badge at settlement (kept in sync
// with arena_rewards.BADGE_RULES, which applies it).
const BADGE_RULES = ['winner', 'top3', 'all'];

// Highest `op.v` (§3.10) this build understands; newer major versions are rejected.
const SUPPORTED_OP_VERSION = 1;

// ---- lifecycle state machine (§3.1) --------------------------------------

const STATES = [
	'draft', 'open', 'active', 'resolving', 'settled', 'archived', 'cancelled',
];

const TRANSITIONS = {
	draft: ['open', 'cancelled'],
	open: ['active', 'cancelled'],
	active: ['resolving', 'cancelled'],
	resolving: ['settled', 'cancelled'],
	settled: ['archived'],
	archived: [],
	cancelled: [],
};

/** True if `from → to` is a permitted challenge state transition. */
function canTransition(from, to) {
	if (from === to) return false;
	return Array.isArray(TRANSITIONS[from]) && TRANSITIONS[from].includes(to);
}

// ---- helpers -------------------------------------------------------------

// Terminal states — no op (not even settle) may move a challenge out of these.
const TERMINAL_STATES = ['settled', 'archived', 'cancelled'];

// Monetary keys that must never ride on an entry (house rule: no fee/stake/wager
// — invariant I1). Rejected at validation AND stripped by the stored-doc whitelist.
const FORBIDDEN_ENTRY_KEYS = ['fee', 'entry_fee', 'stake', 'buy_in', 'buyin', 'wager', 'ante', 'pot'];

function isNonEmptyString(v) {
	return typeof v === 'string' && v.length > 0;
}

/** Shallow-pick only the allowed keys from an object (drops unknown fields). */
function pick(obj, keys) {
	const out = {};
	if (obj && typeof obj === 'object') {
		for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
	}
	return out;
}

// Optional display/presentation strings (§2.3-style spotlight copy, Trello #182)
// carried on a challenge so web/Android/iOS share one source of copy. Bounded
// lengths; anything non-string or over-long is dropped/clamped. These are
// display-only — never scoring or reward economics.
const PRESENTATION_LIMITS = { tagline: 200, how_it_works: 2000, prize_summary: 500, recurrence: 40, art: 60 };
function buildPresentation(op) {
	const out = {};
	for (const [k, max] of Object.entries(PRESENTATION_LIMITS)) {
		const v = op && op[k];
		if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, max);
	}
	return out;
}

/**
 * Build the stored `entry` sub-doc, whitelisting BOTH the entry and its nested
 * `gate` so no monetary field (even one buried in gate) reaches the index (I1).
 */
function buildEntry(entry) {
	const out = { mode: 'free', ...pick(entry, ['mode']) };
	if (entry && typeof entry.gate === 'object' && entry.gate !== null) {
		out.gate = pick(entry.gate, GATE_ALLOWED_KEYS);
	}
	return out;
}

/** True for a MongoDB duplicate-key (unique index) error. */
function isDuplicateKeyError(e) {
	return !!e && (e.code === 11000 || e.code === 11001 || /E11000/.test(String(e && e.message)));
}

/** A Hive block timestamp ('2026-09-23T10:00:00', UTC with no zone marker) as a
 *  Date. Without the 'Z', `new Date()` would read it as server-LOCAL time and
 *  shift a check-in onto the wrong day. Same as signup_with_keys / key_rotation. */
function chainTime(ts) {
	return new Date(String(ts).endsWith('Z') ? ts : ts + 'Z');
}

function isValidWindow(w) {
	if (!w || typeof w !== 'object') return false;
	const start = Date.parse(w.start);
	const end = Date.parse(w.end);
	if (Number.isNaN(start) || Number.isNaN(end)) return false;
	return start < end;
}

/** The account that authorised an op — its posting (or active) signer. */
function opSigner(chainOp) {
	if (!chainOp || typeof chainOp !== 'object') return null;
	const posting = Array.isArray(chainOp.required_posting_auths) ? chainOp.required_posting_auths : [];
	const active = Array.isArray(chainOp.required_auths) ? chainOp.required_auths : [];
	return posting[0] || active[0] || null;
}

/** Parse the custom_json payload (string or already-parsed object). */
function parseArenaJson(chainOp) {
	if (!chainOp || chainOp.id !== ARENA_JSON_ID) return null;
	let payload = chainOp.json;
	if (typeof payload === 'string') {
		try { payload = JSON.parse(payload); } catch (e) { return null; }
	}
	return (payload && typeof payload === 'object') ? payload : null;
}

// ---- op validation (§3.10 + invariants I1, I6) ---------------------------

/**
 * Validate a parsed `actifit_arena` op body against the schema and the
 * compliance invariants that are checkable at ingest time.
 * @returns {{ valid: boolean, errors: string[] }}
 */
function validateArenaOp(op) {
	const errors = [];
	if (!op || typeof op !== 'object') {
		return { valid: false, errors: ['op must be an object'] };
	}
	if (!OP_NAMES.includes(op.op)) {
		return { valid: false, errors: [`unknown op "${op.op}"`] };
	}
	// §3.10/§12.9 — every op carries a version; reject a newer major we can't parse.
	if (op.v !== undefined) {
		if (!Number.isInteger(op.v) || op.v < 1) errors.push(`invalid op version "${op.v}"`);
		else if (op.v > SUPPORTED_OP_VERSION) errors.push(`unsupported op version ${op.v} (max ${SUPPORTED_OP_VERSION})`);
	}

	switch (op.op) {
		case OPS.CHALLENGE_CREATE: {
			if (!isNonEmptyString(op.id)) errors.push('challenge_create: missing id');
			if (!CHALLENGE_TYPES.includes(op.type)) errors.push(`challenge_create: invalid type "${op.type}"`);
			// parent_id groups a series and is a lookup key (Mongo find, the web catalog):
			// a non-string (e.g. an array, which Mongo matches by member) must not slip
			// past the string-based def_ reservation at ingest.
			if (op.parent_id !== undefined && op.parent_id !== null
				&& !(typeof op.parent_id === 'string' && op.parent_id.length > 0 && op.parent_id.length <= 120)) {
				errors.push('challenge_create: parent_id must be a string of 1-120 characters');
			}
			if (op.origin_tier !== undefined && !ORIGIN_TIERS.includes(op.origin_tier)) {
				errors.push(`challenge_create: invalid origin_tier "${op.origin_tier}"`);
			}
			if (op.participants_kind !== undefined && !ENTITY_KINDS.includes(op.participants_kind)) {
				errors.push(`challenge_create: invalid participants_kind "${op.participants_kind}"`);
			}
			if (op.visibility !== undefined && !VISIBILITIES.includes(op.visibility)) {
				errors.push(`challenge_create: invalid visibility "${op.visibility}"`);
			}
			if (!isValidWindow(op.window)) errors.push('challenge_create: invalid window (need start<end ISO)');

			const entry = op.entry || {};
			// I1 — entry is skill/goal, never a fee.
			if (entry.mode !== undefined && !ENTRY_MODES.includes(entry.mode)) {
				errors.push(`challenge_create: entry.mode "${entry.mode}" not allowed (no fee entry — invariant I1)`);
			}
			// I1 — reject any monetary field smuggled onto the entry OR its nested gate,
			// even when mode is valid.
			const monetary = [
				...Object.keys(entry),
				...(entry.gate && typeof entry.gate === 'object' ? Object.keys(entry.gate) : []),
			].filter((k) => FORBIDDEN_ENTRY_KEYS.includes(k));
			if (monetary.length) {
				errors.push(`challenge_create: entry may not carry monetary field(s) "${[...new Set(monetary)].join(', ')}" (no fee/stake/wager — invariant I1)`);
			}
			const scoring = op.scoring || {};
			if (!isNonEmptyString(scoring.metric)) errors.push('challenge_create: missing scoring.metric');
			else if (!arenaVerify.SCORING_METRICS.includes(scoring.metric)) {
				errors.push(`challenge_create: unknown scoring.metric "${scoring.metric}" (allowed: ${arenaVerify.SCORING_METRICS.join(', ')})`);
			}
			// I6 — outcome decided by verified effort/goal, never chance.
			if (!SCORING_RULES.includes(scoring.rule)) {
				errors.push(`challenge_create: scoring.rule "${scoring.rule}" not allowed (invariant I6)`);
			}
			// A SELF-REPORTED metric (honor-system check-ins, e.g. routine_completion)
			// is not a root of trust, so it may never carry an AFIT prize: a creator-
			// funded pool would be drainable by false check-ins. Badges only until a
			// verified completion source exists (Trello #184 Phase C).
			if (arenaVerify.isSelfReportedMetric(scoring.metric) && op.rewards && Number(op.rewards.afit) > 0) {
				errors.push(`challenge_create: scoring.metric "${scoring.metric}" is self-reported and may not carry an AFIT prize`);
			}
			// On a routine challenge `scoring.threshold` = minimum completed days to earn
			// the badge (#188). Required: a whole number of days the window can hold.
			if (arenaVerify.isSelfReportedMetric(scoring.metric)) {
				const days = isValidWindow(op.window) ? Math.ceil((Date.parse(op.window.end) - Date.parse(op.window.start)) / 86400000) : 0;
				const th = scoring.threshold;
				if (!Number.isInteger(th) || th < 1 || (days && th > days)) {
					errors.push(`challenge_create: scoring.threshold for "${scoring.metric}" must be a whole number of days between 1 and the window length`);
				}
			}
			// Routine content + weekly schedule (Trello #203). `routine_id` names the
			// routine file served by GET /arena/routines/:id; only its FORMAT is checked
			// here, never that the file exists: an op on chain is permanent, and content
			// may ship after the challenge is broadcast (clients fall back gracefully).
			// `routine_sessions` = check-ins only on the scheduled UTC weekdays; it needs
			// a schedule whose session count matches the window, and a routine.
			if (op.routine_id !== undefined) {
				if (!(typeof op.routine_id === 'string' && arenaRoutines.ID_RE.test(op.routine_id))) {
					errors.push('challenge_create: routine_id must be 1-60 of a-z, 0-9, _');
				} else if (!arenaVerify.isSelfReportedMetric(scoring.metric)) {
					errors.push('challenge_create: routine_id is only for routine (check-in) challenges');
				}
			}
			if (scoring.metric === 'routine_sessions') {
				if (op.routine_id === undefined) errors.push('challenge_create: routine_sessions needs a routine_id');
				const sched = op.schedule;
				if (!arenaVerify.isValidSchedule(sched)) {
					errors.push(`challenge_create: routine_sessions needs schedule.days, distinct weekdays from ${arenaVerify.WEEKDAYS.join(', ')}`);
				} else {
					const sessions = arenaVerify.scheduledDays(sched, op.window).length;
					if (!sessions) {
						errors.push('challenge_create: the window holds no scheduled session days');
					} else if (Date.parse(op.window.end) - Date.parse(op.window.start) > 366 * 86400000) {
						errors.push('challenge_create: a routine_sessions window can be at most 366 days');
					} else if (sched.sessions !== sessions) {
						errors.push(`challenge_create: schedule.sessions must equal the scheduled days in the window (${sessions})`);
					}
					const th = scoring.threshold;
					if (sessions && Number.isInteger(th) && th > sessions) {
						errors.push(`challenge_create: scoring.threshold (${th}) is more than the ${sessions} scheduled sessions`);
					}
				}
			} else if (op.schedule !== undefined) {
				errors.push('challenge_create: schedule is only for the routine_sessions metric');
			}
			// Optional badge award rule (who earns a named badge at settlement).
			if (op.badge_rule !== undefined && !BADGE_RULES.includes(op.badge_rule)) {
				errors.push(`challenge_create: invalid badge_rule "${op.badge_rule}"`);
			}
			// Bound the client-supplied badge reward — a short list of short names
			// (the whole rewards object is stored verbatim, so cap it here).
			if (op.rewards && Array.isArray(op.rewards.badges)) {
				if (op.rewards.badges.length > 5) errors.push('challenge_create: at most 5 badges');
				if (op.rewards.badges.some((b) => typeof b === 'string' && b.length > 60)) errors.push('challenge_create: badge name too long (max 60)');
			}
			break;
		}
		case OPS.CHALLENGE_UPDATE: {
			if (!isNonEmptyString(op.id)) errors.push('challenge_update: missing id');
			if (!STATES.includes(op.state)) errors.push(`challenge_update: invalid state "${op.state}"`);
			break;
		}
		case OPS.JOIN:
		case OPS.LEAVE:
		case OPS.CHECKIN: {
			if (!isNonEmptyString(op.challenge_id)) errors.push(`${op.op}: missing challenge_id`);
			break;
		}
		case OPS.ENROLL: {
			if (!isNonEmptyString(op.challenge_id)) errors.push('enroll: missing challenge_id');
			if (!Array.isArray(op.entities) || op.entities.length === 0) errors.push('enroll: entities must be a non-empty array');
			break;
		}
		case OPS.SETTLE: {
			if (!isNonEmptyString(op.challenge_id)) errors.push('settle: missing challenge_id');
			if (!Array.isArray(op.standings)) errors.push('settle: standings must be an array');
			if (!Array.isArray(op.rewards)) errors.push('settle: rewards must be an array');
			break;
		}
		default:
			errors.push(`unhandled op "${op.op}"`);
	}

	return { valid: errors.length === 0, errors };
}

// ---- the indexer: apply ONE op to the DB index ---------------------------

/**
 * Apply a single `actifit_arena` custom_json op to the MongoDB index.
 *
 * @param {object} db        MongoDB handle (native driver, dependency-injected).
 * @param {object} chainOp   The custom_json op as seen on chain:
 *                           { id, json, required_posting_auths, required_auths,
 *                             trx_id, block_num, timestamp }.
 * @param {object} [opts]    { officialAccount = 'actifit' } — the account allowed
 *                           to sign official/system ops (enroll, settle, official
 *                           challenge creation, state updates).
 * @returns {Promise<{ ok: boolean, action?: string, reason?: string, noop?: boolean, count?: number }>}
 *          `ok:true` with `noop:true` is a benign idempotent replay. A
 *          non-conforming op is NOT written (ok:false) — the invariants gate
 *          what "counts" even though anyone can post a raw custom_json.
 */
// Age assurance (18+, age_gate.js): opts.isAgeRestricted(signer) -> true refuses a join, checkin or
// challenge_create from that signer, with a generic reason (it is stored and logged next to
// public trx ids). A lookup that throws fails the op's indexing (the tailer retries the
// block), never lets it through.
const NOT_ELIGIBLE = 'signer not eligible';
async function ageRestricted(opts, signer) {
	return typeof opts.isAgeRestricted === 'function' && !!(await opts.isAgeRestricted(signer));
}

async function indexArenaOp(db, chainOp, opts = {}) {
	const officialAccount = opts.officialAccount || 'actifit';

	const op = parseArenaJson(chainOp);
	if (!op) return { ok: false, reason: 'not an actifit_arena op / unparseable json' };

	const { valid, errors } = validateArenaOp(op);
	if (!valid) return { ok: false, reason: `invalid op: ${errors.join('; ')}` };

	const signer = opSigner(chainOp);
	if (!signer) return { ok: false, reason: 'no signer on op' };

	const trx_id = chainOp.trx_id || null;
	const block_num = chainOp.block_num || null;
	const at = chainOp.timestamp || null;

	// The trx_id is the idempotency key; refuse an op that lacks one rather than
	// let a null key collapse the replay checks below (two distinct null-trx ops
	// on the same natural key would look like a replay).
	if (!trx_id) return { ok: false, reason: 'op has no trx_id' };

	const challenges = db.collection(COLLECTIONS.CHALLENGES);
	const participants = db.collection(COLLECTIONS.PARTICIPANTS);

	switch (op.op) {
		case OPS.CHALLENGE_CREATE: {
			const origin_tier = op.origin_tier || 'friendly';
			// Official challenges must be signed by the official account (kept
			// explicit for a precise reason; the general tier gate below also
			// covers it). Official tier is SINGLE-signer regardless of any admin
			// list — this rule is intentionally not in the shared createTierErrors.
			if (origin_tier === 'official' && signer !== officialAccount) {
				return { ok: false, reason: 'official challenge must be signed by the official account' };
			}
			// Reserve the def_* id namespace for the official account. The recurrence
			// roller and the AFIT schedule map key on this prefix, so a user must not
			// be able to mint a def_* id (belt-and-suspenders alongside the tier gate).
			if (typeof op.id === 'string' && op.id.indexOf('def_') === 0 && signer !== officialAccount) {
				return { ok: false, reason: 'the def_ id namespace is reserved for the official account' };
			}
			// Idempotency FIRST: an already-indexed op must re-tail as a clean no-op
			// regardless of the signer's CURRENT tier. The tier gate is a live lookup
			// (isModerator now), so running it before this check would make a re-tail
			// non-deterministic — a since-demoted creator's earlier community create
			// would flip to REJECTED on replay/reindex, breaking the "DB is a faithful
			// materialization of chain" guarantee. Idempotency is also cheaper (no
			// per-replay role lookup during catch-up).
			const existing = await challenges.findOne({ id: op.id });
			if (existing) {
				// Idempotent: the same broadcast re-tailed is a no-op success; a
				// DIFFERENT op reusing the id is a genuine collision -> reject.
				if (existing.source && existing.source.trx_id === trx_id) {
					return { ok: true, action: 'challenge_created', noop: true };
				}
				return { ok: false, reason: 'challenge id already exists' };
			}
			// The same reservation applies to parent_id. A def_* parent is what makes a
			// challenge a member of an official series: the recurrence roller re-broadcasts
			// it as @actifit (origin_tier 'official') and the series roster/badges group by
			// it. Checked AFTER the idempotency lookup so a document indexed before this
			// rule re-tails as a no-op instead of drifting from a reindex. validateArenaOp
			// has already required parent_id to be a string when present.
			if (typeof op.parent_id === 'string' && op.parent_id.indexOf('def_') === 0 && signer !== officialAccount) {
				return { ok: false, reason: 'a def_ parent_id is reserved for the official account' };
			}
			// Age assurance (18+): a flagged signer cannot create. A live lookup, so it runs after
			// the idempotency check (a re-tailed op stays a no-op), like the tier gate.
			if (await ageRestricted(opts, signer)) return { ok: false, reason: NOT_ELIGIBLE };
			// AUTHORITATIVE §7.4 tier gate (Trello #180): derive the SIGNER's real
			// tier server-side and reject a create the signer isn't entitled to —
			// e.g. a friendly account broadcasting a community challenge or attaching
			// an AFIT pool. Without an injected resolver a non-official signer is the
			// safe 'friendly' floor. The advisory validate endpoint runs the SAME
			// createTierErrors, so ingest and prediction never diverge. A resolver
			// that throws must never UPGRADE a caller — fall back to the floor.
			let signerTier;
			try {
				signerTier = typeof opts.resolveTier === 'function'
					? await opts.resolveTier(signer)
					: (signer === officialAccount ? 'official' : 'friendly');
			} catch (e) {
				signerTier = (signer === officialAccount ? 'official' : 'friendly');
			}
			const tierErrs = arenaTier.createTierErrors(op, signerTier);
			if (tierErrs.length) {
				return { ok: false, reason: `tier gate: ${tierErrs.join('; ')}` };
			}

			// Creator-funded prize (§7.4): a non-official challenge carrying an AFIT
			// prize is self-funded from the SIGNER's own off-chain AFIT. Lock it into a
			// pool at ingest (debit creator prize + fee, burn the fee, create the pool).
			// Official contests are system-funded (rewards:null → skipped here). If the
			// creator can't cover it, the whole create is rejected — no unfunded prize
			// is ever indexed.
			// SECURITY: pool_ref is NEVER taken from the client op — a challenge may
			// only ever reference the pool the funding path creates for it. Otherwise a
			// user could point their challenge at someone else's funded pool and drain
			// it via alts.
			let poolRef = null;
			const fundedPrize = (op.rewards && origin_tier !== 'official' && Number(op.rewards.afit) > 0) ? Number(op.rewards.afit) : 0;
			if (fundedPrize > 0) {
				if (typeof opts.fundChallenge !== 'function') {
					return { ok: false, reason: 'funded challenges not enabled (no funder wired)' };
				}
				const funded = await opts.fundChallenge({
					creator: signer, challengeId: op.id, prize: fundedPrize, at,
					window: pick(op.window, ['start', 'end', 'tz']),
				});
				if (!funded.ok) return { ok: false, reason: `funding failed: ${funded.reason}` };
				poolRef = funded.poolId;
			}

			const doc = {
				id: op.id,
				v: op.v || 1,
				type: op.type,
				title: op.title || null,
				state: 'open',
				origin_tier,
				visibility: op.visibility || 'public',
				community: op.community || null,
				participants_kind: op.participants_kind || 'user',
				// Only whitelisted sub-fields are stored — an attacker's extra keys
				// (e.g. a smuggled entry.fee, incl. one nested under entry.gate)
				// never reach the on-chain-of-record index.
				window: pick(op.window, ['start', 'end', 'tz']),
				entry: buildEntry(op.entry),
				scoring: pick(op.scoring, ['metric', 'rule', 'threshold']),
				// Routine content id + weekly schedule (Trello #203); whitelisted shapes only.
				...(op.routine_id !== undefined ? { routine_id: op.routine_id } : {}),
				...(op.schedule !== undefined ? { schedule: { days: [...op.schedule.days], sessions: op.schedule.sessions } } : {}),
				rewards: op.rewards || null,
				badge_rule: op.badge_rule || null,
				pool_ref: poolRef,
				parent_id: op.parent_id || null,
				// Shared presentation copy (Trello #182) — display-only, bounded.
				...buildPresentation(op),
				created_by: signer,
				source: { trx_id, block_num },
				audit: { created_at: at },
			};
			try {
				await challenges.insertOne(doc);
			} catch (e) {
				// Unique-index race (a concurrent tailer pass beat us): treat as no-op.
				if (isDuplicateKeyError(e)) return { ok: true, action: 'challenge_created', noop: true };
				throw e;
			}
			return { ok: true, action: 'challenge_created' };
		}

		case OPS.CHALLENGE_UPDATE: {
			const ch = await challenges.findOne({ id: op.id });
			if (!ch) return { ok: false, reason: 'unknown challenge' };
			// Only the creator or the official account may drive state.
			if (signer !== ch.created_by && signer !== officialAccount) {
				return { ok: false, reason: 'not authorised to update challenge' };
			}
			// Idempotent: a replayed update landing on the current state is a no-op,
			// not an "illegal self-transition".
			if (ch.state === op.state) {
				return { ok: true, action: 'challenge_updated', noop: true };
			}
			// Terminal states are authoritative: `settled` is reached ONLY via the
			// official settle op, and only the official account may archive. This stops
			// a (Friendly-tier) creator from self-settling and pre-empting official
			// settlement.
			if (op.state === 'settled') {
				return { ok: false, reason: 'settled is reached only via the settle op' };
			}
			if (op.state === 'archived' && signer !== officialAccount) {
				return { ok: false, reason: 'only the official account may archive a challenge' };
			}
			if (!canTransition(ch.state, op.state)) {
				return { ok: false, reason: `illegal transition ${ch.state} -> ${op.state}` };
			}
			await challenges.updateOne({ id: op.id }, { $set: { state: op.state } });
			return { ok: true, action: 'challenge_updated' };
		}

		case OPS.JOIN: {
			const ch = await challenges.findOne({ id: op.challenge_id });
			if (!ch) return { ok: false, reason: 'unknown challenge' };
			if (!['open', 'active'].includes(ch.state)) {
				return { ok: false, reason: `challenge not joinable in state ${ch.state}` };
			}
			// The participant is whoever SIGNED the join — never a self-asserted name.
			const entity = signer;
			const already = await participants.findOne({ challenge_id: op.challenge_id, entity });
			if (already) {
				// Same broadcast re-tailed -> no-op success; a distinct re-join -> reject.
				if (already.source && already.source.trx_id === trx_id) {
					return { ok: true, action: 'joined', noop: true };
				}
				return { ok: false, reason: 'already joined' };
			}
			// age assurance (18+): after the replay check, so a re-tailed join stays a no-op
			if (await ageRestricted(opts, signer)) return { ok: false, reason: NOT_ELIGIBLE };

			try {
				await participants.insertOne({
					challenge_id: op.challenge_id,
					entity_kind: ch.participants_kind || 'user',
					entity,
					cohort: op.cohort || null,
					score: null,
					state: 'enrolled',
					result: null,
					flags: [],
					source: { trx_id, block_num },
					joined_at: at,
					// how they got in: their own join op (vs the official enroll op), so a
					// carried-over player can be told they are in (arena_notify).
					via: 'join',
				});
			} catch (e) {
				if (isDuplicateKeyError(e)) return { ok: true, action: 'joined', noop: true };
				throw e;
			}
			// a new join only (replays return above). Fire and forget: a listener (the campaign
			// conversion report) must never slow down or fail indexing.
			if (typeof opts.onJoined === 'function') {
				Promise.resolve().then(() => opts.onJoined({ entity, challenge_id: op.challenge_id, trx_id, at })).catch(() => {});
			}
			return { ok: true, action: 'joined' };
		}

		case OPS.CHECKIN: {
			// A participant's daily check-in on a SELF-REPORTED routine challenge. The
			// participant is the SIGNER and the time is the BLOCK time — never a
			// client-asserted name or timestamp — so a check-in can't be made for
			// someone else or backdated. One counts per UTC day (recordCompletion).
			const ch = await challenges.findOne({ id: op.challenge_id });
			if (!ch) return { ok: false, reason: 'unknown challenge' };
			if (!arenaVerify.isSelfReportedMetric(ch.scoring && ch.scoring.metric)) {
				return { ok: false, reason: 'challenge does not take check-ins' };
			}
			// No block time = no trustworthy day; never fall back to "now" (a replay of
			// an old op would then count on today's date).
			if (!at) return { ok: false, reason: 'op has no block timestamp' };
			// Idempotent FIRST (as LEAVE): a re-tailed check-in that already applied is
			// a no-op success, even if the challenge has since closed.
			const blockDay = chainTime(at);
			if (!Number.isNaN(blockDay.getTime())) {
				const done = await db.collection(arenaVerify.COLLECTIONS.ROUTINE_COMPLETIONS).findOne({
					challenge_id: op.challenge_id, entity: signer, day: blockDay.toISOString().slice(0, 10),
				});
				if (done && done.source && done.source.trx_id === trx_id) {
					return { ok: true, action: 'checked_in', day: done.day, noop: true };
				}
			}
			// Check-ins are per USER: a squad id could collide with an account name.
			if ((ch.participants_kind || 'user') !== 'user') {
				return { ok: false, reason: 'check-ins are not supported on squad challenges' };
			}
			// age assurance (18+): after the replay check, so a re-tailed check-in stays a no-op
			if (await ageRestricted(opts, signer)) return { ok: false, reason: NOT_ELIGIBLE };
			// Same live-state gate as join, plus: never write after scoring. Settlement
			// of a routine challenge waits for the tailer to index past window.end
			// (arena_jobs.resolveDueChallenges), so an in-window check-in is normally
			// indexed BEFORE the resolution record exists; one arriving later (e.g. a
			// held op replayed after a key rotation) is refused rather than recorded
			// against an already-scored challenge.
			if (!['open', 'active'].includes(ch.state)) {
				return { ok: false, reason: `challenge not accepting check-ins in state ${ch.state}` };
			}
			if (await db.collection('challenge_resolutions').findOne({ challenge_id: op.challenge_id })) {
				return { ok: false, reason: 'challenge already resolved' };
			}
			const p = await participants.findOne({ challenge_id: op.challenge_id, entity: signer });
			if (!p || p.state === 'left') return { ok: false, reason: 'not a participant' };
			const r = await arenaVerify.recordCompletion(db, {
				challengeId: op.challenge_id, entity: signer, window: ch.window,
				at: blockDay, source: { trx_id, block_num },
				// routine_sessions: a check-in on an unscheduled weekday is refused.
				...(ch.scoring && ch.scoring.metric === 'routine_sessions' ? { schedule: ch.schedule || {} } : {}),
			});
			if (!r.ok) return { ok: false, reason: r.reason };
			return { ok: true, action: 'checked_in', day: r.day, ...(r.created ? {} : { noop: true }) };
		}

		case OPS.ENROLL: {
			// System (auto) enrolment — official account only.
			if (signer !== officialAccount) {
				return { ok: false, reason: 'enroll must be signed by the official account' };
			}
			const ch = await challenges.findOne({ id: op.challenge_id });
			if (!ch) return { ok: false, reason: 'unknown challenge' };
			// Same joinability gate as OPS.JOIN. An enroll is a system-side join, so it
			// must not be able to do what a user's own join cannot: a settle can land
			// between the enroller reading `open` and this op being indexed, which would
			// otherwise write never-scored participants into a finalized challenge.
			if (!['open', 'active'].includes(ch.state)) {
				return { ok: false, reason: `challenge not joinable in state ${ch.state}` };
			}

			let enrolled = 0;
			for (const entity of op.entities) {
				if (!isNonEmptyString(entity)) continue;
				const already = await participants.findOne({ challenge_id: op.challenge_id, entity });
				if (already) continue;
				await participants.insertOne({
					challenge_id: op.challenge_id,
					entity_kind: ch.participants_kind || 'user',
					entity,
					cohort: op.cohort || null,
					score: null,
					state: 'enrolled',
					result: null,
					flags: [],
					source: { trx_id, block_num },
					joined_at: at,
					via: 'enroll',
				});
				enrolled++;
			}
			return { ok: true, action: 'enrolled', count: enrolled };
		}

		case OPS.LEAVE: {
			const p = await participants.findOne({ challenge_id: op.challenge_id, entity: signer });
			if (!p) return { ok: false, reason: 'not a participant' };
			// Idempotent FIRST: a re-tailed leave that already applied is a no-op
			// success — even if the challenge has since gone terminal (an out-of-order
			// single-op replay must not turn a done leave into a rejection).
			if (p.state === 'left') return { ok: true, action: 'left', noop: true };
			// A NEW leave must never mutate a finalized (terminal) challenge's records.
			const chL = await challenges.findOne({ id: op.challenge_id });
			if (chL && TERMINAL_STATES.includes(chL.state)) {
				return { ok: false, reason: `cannot leave a ${chL.state} challenge` };
			}
			await participants.updateOne(
				{ challenge_id: op.challenge_id, entity: signer },
				{ $set: { state: 'left' } }
			);
			return { ok: true, action: 'left' };
		}

		case OPS.SETTLE: {
			// Settlement is authoritative + official-signed only.
			if (signer !== officialAccount) {
				return { ok: false, reason: 'settle must be signed by the official account' };
			}
			const ch = await challenges.findOne({ id: op.challenge_id });
			if (!ch) return { ok: false, reason: 'unknown challenge' };
			// Idempotent: the same settle broadcast re-tailed is a no-op success.
			if (ch.source && ch.source.settle_trx_id === trx_id) {
				return { ok: true, action: 'settled', noop: true };
			}
			// A challenge can only be settled from a LIVE state — never resurrected
			// from a terminal state (cancelled / settled / archived).
			if (TERMINAL_STATES.includes(ch.state)) {
				return { ok: false, reason: `cannot settle a ${ch.state} challenge` };
			}

			// Record each participant's final rank/outcome + reward reference.
			for (const row of op.standings) {
				if (!row || !isNonEmptyString(row.entity)) continue;
				const reward = (op.rewards || []).find((r) => r && r.entity === row.entity) || null;
				await participants.updateOne(
					{ challenge_id: op.challenge_id, entity: row.entity },
					{ $set: {
						state: 'settled',
						result: {
							rank: row.rank != null ? row.rank : null,
							score_verified: row.score_verified != null ? row.score_verified : null,
							reward: reward ? {
								afit: reward.afit || 0,
								badges: reward.badges || [],
								reward_ref: reward.reward_ref || null,
							} : null,
						},
					} }
				);
			}
			// Whole-object $set (not dotted paths) so `audit`/`source` nest correctly
			// and the settle_trx_id replay-guard above is readable back.
			await challenges.updateOne(
				{ id: op.challenge_id },
				{ $set: {
					state: 'settled',
					audit: { ...(ch.audit || {}), settled_at: at },
					source: { ...(ch.source || {}), settle_trx_id: trx_id },
				} }
			);
			return { ok: true, action: 'settled' };
		}

		default:
			return { ok: false, reason: `unhandled op "${op.op}"` };
	}
}

// ---- index setup ---------------------------------------------------------

/**
 * Ensure the MongoDB indexes the engine relies on. Safe no-op where the driver
 * exposes no `createIndex` (e.g. the in-memory test mock).
 */
async function ensureArenaIndexes(db) {
	const challenges = db.collection(COLLECTIONS.CHALLENGES);
	const participants = db.collection(COLLECTIONS.PARTICIPANTS);
	if (typeof challenges.createIndex === 'function') {
		await challenges.createIndex({ id: 1 }, { unique: true });
		await challenges.createIndex({ state: 1, type: 1 });
		await challenges.createIndex({ community: 1 });
	}
	if (typeof participants.createIndex === 'function') {
		await participants.createIndex({ challenge_id: 1, entity: 1 }, { unique: true });
		await participants.createIndex({ entity: 1 });
	}
}

module.exports = {
	chainTime,
	NOT_ELIGIBLE,
	ARENA_JSON_ID,
	OPS,
	OP_NAMES,
	COLLECTIONS,
	CHALLENGE_TYPES,
	ORIGIN_TIERS,
	ENTITY_KINDS,
	ENTRY_MODES,
	SCORING_RULES,
	STATES,
	TRANSITIONS,
	canTransition,
	opSigner,
	parseArenaJson,
	validateArenaOp,
	indexArenaOp,
	ensureArenaIndexes,
};
