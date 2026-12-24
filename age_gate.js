'use strict';
/**
 * Age assurance (18+). Actifit is for adults only, worldwide.
 *
 * The mobile apps read the operating system's age bracket and send it as `age_bracket`:
 * 'under_13' | '13_15' | '16_17' | '18_plus'. The first three are under 18. A missing or
 * null value is no signal (behave as before); any other value is no signal too, and only a
 * count of such values is logged, never the value.
 *
 * The bracket itself is never stored, logged or forwarded. What is stored is one row per
 * account in `age_restrictions`: {_id: <hive account, lowercase>, under18: true,
 * seen_at: <ISO string of the FIRST signal>, source: 'app_signal'}. A later 18_plus signal
 * never clears it: support clears a row by hand.
 *
 * `age_gate_enabled: false` in config turns every check off (POST /app/ageSignal still
 * answers 200 {ok: true}, and stores nothing).
 *
 * Flag lookups are cached in-process for CACHE_MS; flag() updates the cache of the process
 * that sets it at once (other processes see it within CACHE_MS).
 *
 * Load-time safe: no config or DB access at require.
 */

const COLLECTION = 'age_restrictions';
const BRACKETS = Object.freeze(['under_13', '13_15', '16_17', '18_plus']);
const UNDER_18 = new Set(['under_13', '13_15', '16_17']);
const CACHE_MS = 60 * 1000;
const CACHE_MAX = 50000;
const SOURCE = 'app_signal';
const USER_RE = /^[a-z][a-z0-9.-]{2,15}$/;

// the published answers (the apps are built against these)
const REFUSAL = Object.freeze({ error: 'age_restricted' });
const SIGNUP_REFUSAL = Object.freeze({ accountCreated: false, reason: 'age_restricted', retryable: false });

let unrecognised = 0;
let logFn = console.log;

/** The bracket, or null for no signal (missing, null or an unknown value). */
function parseBracket(value) {
	if (value === undefined || value === null) return null;
	if (typeof value === 'string' && BRACKETS.includes(value)) return value;
	unrecognised++;
	// a count only, never the value
	if (unrecognised === 1 || unrecognised % 100 === 0) logFn('age gate: unrecognised age_bracket values so far: ' + unrecognised);
	return null;
}

function isUnder18(bracket) {
	return typeof bracket === 'string' && UNDER_18.has(bracket);
}

/** Whether a request body signals an account holder under 18. */
function under18Signal(body) {
	return isUnder18(parseBracket(body && typeof body === 'object' ? body.age_bracket : undefined));
}

/** The account key ('@Name ' -> 'name'), or null when it is not a Hive account name. */
function accountKey(user) {
	if (typeof user !== 'string') return null;
	const u = user.trim().replace(/^@/, '').toLowerCase();
	return USER_RE.test(u) ? u : null;
}

function enabledIn(config) {
	return !(config && (config.age_gate_enabled === false || config.age_gate_enabled === 'false'));
}

// ---- cache (one per process, shared by every gate) ----------------------------------------

const cache = new Map();

function cached(user, nowMs) {
	const hit = cache.get(user);
	return hit && nowMs - hit.at < CACHE_MS ? hit.flagged : undefined;
}

function remember(user, flagged, nowMs) {
	cache.delete(user);
	if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
	cache.set(user, { flagged, at: nowMs });
}

function invalidate(user) {
	const u = accountKey(user);
	if (u) cache.delete(u);
}

function resetCache() {
	cache.clear();
}

// ---- storage ------------------------------------------------------------------------------

/** Mark an account under 18. Keeps the first seen_at. Answers whether a row was written. */
async function flag(db, user, { now = Date.now } = {}) {
	const u = accountKey(user);
	if (!u) return false;
	await db.collection(COLLECTION).updateOne(
		{ _id: u },
		{ $set: { under18: true }, $setOnInsert: { seen_at: new Date(now()).toISOString(), source: SOURCE } },
		{ upsert: true });
	remember(u, true, now());
	return true;
}

/**
 * Whether an account is marked under 18 (cached CACHE_MS; `fresh` always reads the DB, for
 * logins, so another process can never issue a session from a stale answer). Throws when the
 * DB read fails.
 */
async function isFlagged(db, user, { now = Date.now, fresh = false } = {}) {
	const u = accountKey(user);
	if (!u) return false;
	const nowMs = now();
	const hit = fresh ? undefined : cached(u, nowMs);
	if (hit !== undefined) return hit;
	const row = await db.collection(COLLECTION).findOne({ _id: u, under18: true }, { projection: { _id: 1 } });
	remember(u, !!row, nowMs);
	return !!row;
}

/** The flagged accounts among `users` (lowercase keys), in one read per 1000 names. */
async function flaggedAmong(db, users) {
	const keys = [...new Set((Array.isArray(users) ? users : []).map(accountKey).filter(Boolean))];
	const out = new Set();
	for (let i = 0; i < keys.length; i += 1000) {
		const rows = await db.collection(COLLECTION)
			.find({ _id: { $in: keys.slice(i, i + 1000) }, under18: true }, { projection: { _id: 1 } }).toArray();
		for (const r of rows) out.add(r._id);
	}
	return out;
}

/** Every flagged account (the collection is small): for the reward runs. */
async function allFlagged(db) {
	const rows = await db.collection(COLLECTION).find({ under18: true }, { projection: { _id: 1 } }).toArray();
	return new Set(rows.map((r) => r._id));
}

/**
 * Reward runs: leave out rows whose user (any of keysOf(row)) is flagged. Only SKIPS: the
 * owner has not decided what happens to a flagged account's pending rewards, so nothing is
 * deleted, forfeited or moved here. Answers {kept, skipped} (skipped is a count).
 */
function skipRestricted(rows, flagged, keysOf = (r) => [r && r.user]) {
	const list = Array.isArray(rows) ? rows : [];
	if (!(flagged instanceof Set) || flagged.size === 0) return { kept: list, skipped: 0 };
	const kept = list.filter((r) => !keysOf(r).some((k) => flagged.has(accountKey(k))));
	return { kept, skipped: list.length - kept.length };
}

// ---- the gate the app wires ---------------------------------------------------------------

/**
 * @param {object} deps
 * @param {() => object} deps.getDb
 * @param {() => object} deps.getConfig   read on every call (age_gate_enabled)
 * @param {(msg) => void} [deps.log]
 * @param {() => number} [deps.now]
 */
function createAgeGate({ getDb, getConfig, log = console.log, now = Date.now }) {
	logFn = log;
	const enabled = () => enabledIn(getConfig ? getConfig() : null);
	const opts = { now };

	const gate = {
		enabled,
		isFlagged: async (user) => enabled() && isFlagged(getDb(), user, opts),
		flaggedAmong: async (users) => (enabled() ? flaggedAmong(getDb(), users) : new Set()),
		allFlagged: async () => (enabled() ? allFlagged(getDb()) : new Set()),

		/** Flag the account and end all its sessions. */
		async restrict(user) {
			if (!enabled()) return false;
			const u = accountKey(user);
			if (!u || !(await flag(getDb(), u, opts))) return false;
			await getDb().collection('user_login_token').deleteMany({ user: u });
			return true;
		},

		/** Signup: refused when the body signals under 18 (nothing is stored: no account exists). */
		signupRefused(body) {
			if (!enabled() || !under18Signal(body)) return false;
			log('signup refused: age assurance');
			return true;
		},

		/**
		 * Login, ONLY once the request has proven control of the account (key or signature
		 * checked). An under-18 signal (in the body, or carried from the challenge) flags the
		 * account; a flagged account is refused whatever the bracket. Answers true = refuse.
		 */
		async loginRefused(username, body, { under18 = false } = {}) {
			if (!enabled()) return false;
			if (under18 === true || under18Signal(body)) {
				await gate.restrict(username);
				return true;
			}
			return isFlagged(getDb(), username, { now, fresh: true });
		},

		/** Express handler for POST /app/ageSignal (behind checkHdrs: req.user._id is the account). */
		async signalHandler(req, res) {
			try {
				if (enabled() && under18Signal(req.body) && req.user && req.user._id) {
					await gate.restrict(req.user._id);
					return res.status(403).send(REFUSAL);
				}
				return res.send({ ok: true });
			} catch (err) {
				log('age signal failed - ' + (err && err.message ? err.message : err));
				return res.status(500).send({ error: 'Please try again shortly' });
			}
		},

		/** An isBlocked hook that also refuses flagged accounts (Spotlight, Sleigh Bell, Spotlight Star, ad rewards). */
		orRestricted(isBlocked) {
			return async (user) => (typeof isBlocked === 'function' && !!(await isBlocked(user))) || (await gate.isFlagged(user));
		},
	};
	return gate;
}

module.exports = {
	COLLECTION, BRACKETS, CACHE_MS, REFUSAL, SIGNUP_REFUSAL, SOURCE,
	parseBracket, isUnder18, under18Signal, accountKey, enabledIn,
	flag, isFlagged, flaggedAmong, allFlagged, skipRestricted, invalidate, resetCache,
	createAgeGate,
	_unrecognisedCount: () => unrecognised,
};
