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
 * seen_at: <ISO string of the FIRST signal>, source: 'app_signal'}. Support can set one too
 * (source 'support', scripts/age_flag.js).
 *
 * Clearing keeps the row: {under18: false, cleared_at, cleared_by, cleared_source}. An
 * 'app_signal' flag is cleared by an age_bracket of '18_plus' at /loginVerify or /loginAuth,
 * only once the login has proven control of the account (cleared_by 'app_18_plus'); a
 * 'support' flag only by support (scripts/age_clear.js). A cleared account that sends an
 * under-18 signal again is flagged again (source 'app_signal', a new seen_at).
 *
 * Rewards a flagged account would have been paid are not paid: each is recorded in
 * `age_held_rewards` ({_id: a key per payout, so a rerun never records it twice, user, kind,
 * amount, currency, ref, held_at, status: 'held'}) and paid by hand once the flag is cleared
 * (scripts/age_held_rewards.js). Nothing is forfeited.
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
const SUPPORT_SOURCE = 'support';
const APP_CLEAR = 'app_18_plus';
const HELD_COLLECTION = 'age_held_rewards';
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

// a flag set again drops the previous clear, so a row never reads as flagged and cleared at once
const CLEARED_FIELDS = { cleared_at: '', cleared_by: '', cleared_source: '' };

/**
 * Mark an account under 18. Keeps the first seen_at of a standing flag; a cleared row is
 * flagged again as a new app signal. Answers whether a row was written.
 */
async function flag(db, user, { now = Date.now } = {}) {
	const u = accountKey(user);
	if (!u) return false;
	await db.collection(COLLECTION).updateOne(
		{ _id: u, under18: false },
		// a new app signal: nothing of the earlier support flag or clear stays on the row
		{ $set: { under18: true, seen_at: new Date(now()).toISOString(), source: SOURCE },
			$unset: { ...CLEARED_FIELDS, flagged_by: '', flagged_at: '' } });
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
	// only "not flagged" is answered from the cache: a cached "flagged" is read again, so a clear
	// made by another process is seen at once (an app that flags itself on age_restricted would
	// otherwise lock the phone again). Flagged accounts are rare and have no session.
	if (hit === false) return false;
	const row = await db.collection(COLLECTION).findOne({ _id: u, under18: true }, { projection: { _id: 1 } });
	remember(u, !!row, nowMs);
	return !!row;
}

/**
 * Clear a flag, keeping the row as a record: {under18: false, cleared_at, cleared_by,
 * cleared_source}. `onlySource` clears only a flag with that source. Answers whether a flag
 * was cleared. The cache entry is dropped (other processes see it within CACHE_MS; logins
 * always read the DB).
 */
async function clearFlag(db, user, { by, source, onlySource = null, now = Date.now } = {}) {
	const u = accountKey(user);
	if (!u || typeof by !== 'string' || !by || typeof source !== 'string' || !source) return false;
	const filter = { _id: u, under18: true };
	if (onlySource) filter.source = onlySource;
	const r = await db.collection(COLLECTION).updateOne(filter,
		{ $set: { under18: false, cleared_at: new Date(now()).toISOString(), cleared_by: by, cleared_source: source } });
	cache.delete(u);
	return !!(r && r.matchedCount === 1);
}

/**
 * Support sets a flag (source 'support': an 18_plus login never clears it) and ends the
 * account's sessions. Answers whether a row was written.
 */
async function supportFlag(db, user, { by, now = Date.now } = {}) {
	const u = accountKey(user);
	if (!u || typeof by !== 'string' || !by) return false;
	const at = new Date(now()).toISOString();
	await db.collection(COLLECTION).updateOne({ _id: u },
		{ $set: { under18: true, source: SUPPORT_SOURCE, flagged_by: by, flagged_at: at }, $setOnInsert: { seen_at: at }, $unset: CLEARED_FIELDS },
		{ upsert: true });
	remember(u, true, now());
	await db.collection('user_login_token').deleteMany({ user: u });
	return true;
}

// ---- held rewards -------------------------------------------------------------------------

/**
 * Record a reward a flagged account would have been paid: item {id (the key per payout),
 * user, kind, amount, currency, ref}. A rerun with the same id changes nothing. Answers
 * whether the item is recorded (false for a bad item).
 */
async function holdReward(db, item, { now = Date.now } = {}) {
	const u = accountKey(item && item.user);
	const amount = Number(item && item.amount);
	if (!u || typeof item.id !== 'string' || !item.id || !(amount > 0)) return false;
	try {
		await db.collection(HELD_COLLECTION).updateOne({ _id: item.id }, {
			$setOnInsert: {
				user: u, kind: item.kind, amount, currency: item.currency,
				ref: item.ref === undefined ? null : item.ref,
				held_at: new Date(now()).toISOString(), status: 'held',
			},
		}, { upsert: true });
	} catch (err) {
		if (!(err && err.code === 11000)) throw err; // a parallel write of the same item
	}
	return true;
}

/** Every held item for an account (as payee, or as the delegator behind it), oldest first. */
async function heldRewards(db, user) {
	const u = accountKey(user);
	if (!u) return [];
	return db.collection(HELD_COLLECTION).find({ $or: [{ user: u }, { 'ref.orig_account': u }] }).sort({ held_at: 1 }).toArray();
}

/**
 * Mark a held item paid (support paid it by hand). Refused while the account is flagged.
 * Answers {ok} or {ok: false, reason}.
 */
async function markHeldPaid(db, id, { by, now = Date.now } = {}) {
	if (typeof id !== 'string' || !id || typeof by !== 'string' || !by) return { ok: false, reason: 'id and by are required' };
	const item = await db.collection(HELD_COLLECTION).findOne({ _id: id });
	if (!item) return { ok: false, reason: 'no such item' };
	if (item.status !== 'held') return { ok: false, reason: 'already ' + item.status };
	for (const u of [item.user, item.ref && item.ref.orig_account]) {
		if (u && await isFlagged(db, u, { now, fresh: true })) return { ok: false, reason: 'the account is still flagged' };
	}
	const r = await db.collection(HELD_COLLECTION).updateOne({ _id: id, status: 'held' },
		{ $set: { status: 'paid', paid_at: new Date(now()).toISOString(), paid_by: by } });
	return r && r.matchedCount === 1 ? { ok: true } : { ok: false, reason: 'changed meanwhile' };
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
 * Reward runs: leave out rows whose user (any of keysOf(row)) is flagged. Only SKIPS: nothing
 * is deleted, forfeited or moved here (the caller records what is held, see holdReward).
 * Answers {kept, skipped (a count), left (the rows left out)}.
 */
function skipRestricted(rows, flagged, keysOf = (r) => [r && r.user]) {
	const list = Array.isArray(rows) ? rows : [];
	if (!(flagged instanceof Set) || flagged.size === 0) return { kept: list, skipped: 0, left: [] };
	const isOut = (r) => keysOf(r).some((k) => flagged.has(accountKey(k)));
	const kept = list.filter((r) => !isOut(r));
	return { kept, skipped: list.length - kept.length, left: list.filter(isOut) };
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
		 * account. An 18_plus signal (in the body, or `adult` from the challenge) clears an
		 * 'app_signal' flag and the login goes on; any other flagged account is refused.
		 * Answers true = refuse.
		 */
		async loginRefused(username, body, { under18 = false, adult = false } = {}) {
			if (!enabled()) return false;
			const bracket = parseBracket(body && typeof body === 'object' ? body.age_bracket : undefined);
			if (under18 === true || isUnder18(bracket)) {
				await gate.restrict(username);
				return true;
			}
			if (!(await isFlagged(getDb(), username, { now, fresh: true }))) return false;
			if ((adult === true || bracket === '18_plus')
				&& await clearFlag(getDb(), username, { by: APP_CLEAR, source: SOURCE, onlySource: SOURCE, now })) {
				log('login: age flag cleared (18_plus)');
				return false;
			}
			return true;
		},

		/**
		 * Reward runs: when `user` is flagged, record `item` ({id, kind, amount, currency, ref})
		 * as held for them and answer true (the caller skips the payment); else false.
		 */
		async holdIfRestricted(user, item) {
			if (!(await gate.isFlagged(user))) return false;
			if (!(await holdReward(getDb(), Object.assign({}, item, { user }), opts))) log('age gate: held reward not recorded (bad item: ' + (item && item.kind) + ')');
			return true;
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
	COLLECTION, BRACKETS, CACHE_MS, REFUSAL, SIGNUP_REFUSAL, SOURCE, SUPPORT_SOURCE, APP_CLEAR, HELD_COLLECTION,
	parseBracket, isUnder18, under18Signal, accountKey, enabledIn,
	flag, isFlagged, flaggedAmong, allFlagged, skipRestricted, invalidate, resetCache,
	clearFlag, supportFlag, holdReward, heldRewards, markHeldPaid,
	createAgeGate,
	_unrecognisedCount: () => unrecognised,
};
