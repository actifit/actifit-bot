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
 * A reward is never both paid and held. An item is only recorded when the payout's own
 * records (paidInLedger) show it was not paid already, and a held item owns its payout: the
 * automatic run never pays a reward that has a held item (whatever its status), support pays
 * it by hand. Marking an item paid is refused when the payout's own records show it paid.
 *
 * `age_gate_enabled: false` in config turns every check off (POST /app/ageSignal still
 * answers 200 {ok: true}, and stores nothing).
 *
 * Flag lookups are cached in-process for CACHE_MS (only a "not flagged" answer is served from
 * the cache; reward paths and logins read fresh); flag() updates the cache of the process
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
// the weekly HIVE/HBD file's record of who was put in it (delegations.js): its payout ledger
const WEEKLY_PAYEES = 'weekly_reward_payees';
const DAY_MS = 24 * 3600 * 1000;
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
// every cache write and every DB read gets the next number: a read only writes its answer when
// nothing newer was written since it started (a slow "not flagged" read never replaces the
// "flagged" that flag() wrote meanwhile)
let cacheSeq = 0;

function cached(user, nowMs) {
	const hit = cache.get(user);
	return hit && nowMs - hit.at < CACHE_MS ? hit.flagged : undefined;
}

function remember(user, flagged, nowMs, seq = ++cacheSeq) {
	const hit = cache.get(user);
	if (hit && hit.seq > seq) return;
	cache.delete(user);
	if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
	cache.set(user, { flagged, at: nowMs, seq });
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
 * Mark an account under 18, in one write (so a clear running at the same time never leaves a
 * mixed row). A standing flag keeps its seen_at, source (a support flag stays support) and
 * flagged_by/flagged_at; a new or cleared row becomes a new app signal (new seen_at, nothing
 * of an earlier support flag stays). Any cleared_* goes. Answers whether a row was written.
 */
async function flag(db, user, { now = Date.now } = {}) {
	const u = accountKey(user);
	if (!u) return false;
	const keep = (field, otherwise) => ({ $cond: [{ $eq: ['$under18', true] }, '$' + field, otherwise] });
	await db.collection(COLLECTION).updateOne({ _id: u }, [
		{ $set: {
			seen_at: keep('seen_at', new Date(now()).toISOString()),
			source: keep('source', SOURCE),
			flagged_by: keep('flagged_by', '$$REMOVE'),
			flagged_at: keep('flagged_at', '$$REMOVE'),
			under18: true,
		} },
		{ $unset: Object.keys(CLEARED_FIELDS) },
	], { upsert: true });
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
	const seq = ++cacheSeq;
	const hit = fresh ? undefined : cached(u, nowMs);
	// only "not flagged" is answered from the cache: a cached "flagged" is read again, so a clear
	// made by another process is seen at once (an app that flags itself on age_restricted would
	// otherwise lock the phone again). Flagged accounts are rare and have no session.
	if (hit === false) return false;
	const row = await db.collection(COLLECTION).findOne({ _id: u, under18: true }, { projection: { _id: 1 } });
	remember(u, !!row, nowMs, seq);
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

/** The weekly file's ledger key for a delegator (delegations.js writes it with the file). */
function weeklyPayeeId(chain, week, delegator) {
	return chain + ':' + week + ':' + delegator;
}

const ONE = { projection: { _id: 1 } };
const dayRange = (day) => {
	const from = new Date(String(day) + 'T00:00:00Z');
	return { $gte: from, $lt: new Date(from.getTime() + DAY_MS) };
};

/**
 * Did the automatic run already pay the reward behind a held item? Read from the payout's own
 * records (item {id or _id, user, kind, ref}). An unknown kind, or one paid by hand (the weekly
 * HIVE/HBD file), has no automatic payer: false.
 */
async function paidInLedger(db, item) {
	const ref = (item && item.ref) || {};
	const id = item && (item.id || item._id);
	let q = null, col = 'token_transactions';
	switch (item && item.kind) {
		case 'gadget_copy': col = 'user_gadgets'; q = { reward_key: id }; break;
		case 'delegation_reward':
			q = { chain: ref.chain, orig_account: ref.orig_account, reward_activity: /^Delegation/, date: dayRange(ref.date) }; break;
		// the weekly file is paid by hand from the file of a local run: being listed in the file
		// the bot wrote is not a payment record (the held item carries a note instead, see
		// delegations.js), so nothing here reads as paid
		case 'weekly_delegation_reward': return false;
		// the row of this user, tier and day, in either id format (older rows have ObjectIds)
		case 'ad_reward':
			q = { $or: [{ _id: ref.row_id }, { user: item.user, reward_activity: 'Ad Reward', tier: String(ref.tier), date: dayRange(ref.day) }] }; break;
		case 'web_reward': q = { user: item.user, reward_activity: ref.activity, reward_date: new Date(ref.reward_date) }; break;
		default: return false;
	}
	return !!(await db.collection(col).findOne(q, ONE));
}

/** Is there a held item (any status) for this payout key? Then the automatic run does not pay it. */
async function heldExists(db, id) {
	return !!(typeof id === 'string' && id && await db.collection(HELD_COLLECTION).findOne({ _id: id }, ONE));
}

/** The keys among `ids` that have a held item (any status). */
async function heldIds(db, ids) {
	const list = [...new Set((Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string' && x))];
	const out = new Set();
	for (let i = 0; i < list.length; i += 1000) {
		const rows = await db.collection(HELD_COLLECTION).find({ _id: { $in: list.slice(i, i + 1000) } }, ONE).toArray();
		for (const r of rows) out.add(r._id);
	}
	return out;
}

/**
 * Record rewards a flagged account would have been paid, in one write: items [{id (the key per
 * payout), user, kind, amount, currency, ref, note?}]. A rerun with the same id changes
 * nothing. Answers, per item, 'held' (recorded now or before), 'paid' (the payout's own
 * records show it already paid: nothing recorded) or false (a bad item). `note` (text for
 * support) is stored when given.
 */
async function holdRewards(db, items, { now = Date.now } = {}) {
	const out = [];
	const writes = [];
	for (const item of Array.isArray(items) ? items : []) {
		const u = accountKey(item && item.user);
		const amount = Number(item && item.amount);
		if (!u || typeof item.id !== 'string' || !item.id || !(amount > 0)) { out.push(false); continue; }
		if (await heldExists(db, item.id)) { out.push('held'); continue; }
		if (await paidInLedger(db, Object.assign({}, item, { user: u }))) { out.push('paid'); continue; }
		const doc = {
			user: u, kind: item.kind, amount, currency: item.currency,
			ref: item.ref === undefined ? null : item.ref,
			held_at: new Date(now()).toISOString(), status: 'held',
		};
		if (typeof item.note === 'string' && item.note) doc.note = item.note;
		writes.push({ updateOne: { filter: { _id: item.id }, update: { $setOnInsert: doc }, upsert: true } });
		out.push('held');
	}
	if (writes.length) {
		try {
			await db.collection(HELD_COLLECTION).bulkWrite(writes, { ordered: false });
		} catch (err) {
			// a parallel write of the same item is fine; anything else fails the call
			const errs = (err && err.writeErrors) || (err && err.code === 11000 ? [err] : []);
			if (!errs.length || errs.some((e) => e.code !== 11000)) throw err;
		}
	}
	return out;
}

/** holdRewards for one item: 'held', 'paid' or false. */
async function holdReward(db, item, opts) {
	return (await holdRewards(db, [item], opts))[0];
}

/** Every held item for an account (as payee, or as the delegator behind it), oldest first. */
async function heldRewards(db, user) {
	const u = accountKey(user);
	if (!u) return [];
	return db.collection(HELD_COLLECTION).find({ $or: [{ user: u }, { 'ref.orig_account': u }] }).sort({ held_at: 1 }).toArray();
}

/**
 * Mark a held item paid (support paid it by hand). Refused while the account is flagged, and
 * when the payout's own records show the automatic run paid it. Answers {ok} or {ok: false, reason}.
 */
async function markHeldPaid(db, id, { by, now = Date.now } = {}) {
	if (typeof id !== 'string' || !id || typeof by !== 'string' || !by) return { ok: false, reason: 'id and by are required' };
	const item = await db.collection(HELD_COLLECTION).findOne({ _id: id });
	if (!item) return { ok: false, reason: 'no such item' };
	if (item.status !== 'held') return { ok: false, reason: 'already ' + item.status };
	for (const u of [item.user, item.ref && item.ref.orig_account]) {
		if (u && await isFlagged(db, u, { now, fresh: true })) return { ok: false, reason: 'the account is still flagged' };
	}
	if (await paidInLedger(db, item)) return { ok: false, reason: 'already paid automatically (see the payout records); nothing to pay by hand' };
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
		// `fresh` reads the DB (reward paths); otherwise a "not flagged" may come from the cache
		isFlagged: async (user, { fresh = false } = {}) => enabled() && isFlagged(getDb(), user, { now, fresh }),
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
		 * Reward runs, AFTER their own ban, phishing and cap checks: when `user` is flagged,
		 * record `item` ({id, kind, amount, currency, ref}) as held for them and answer true (the
		 * caller skips the payment). `item` may be a function, called only for a flagged account,
		 * answering the item or null (nothing would have been paid: nothing held, still true).
		 * Answers false when not flagged, or when the payout's own records show the reward
		 * already paid (nothing held; the payer's once-only check answers as before).
		 */
		async holdIfRestricted(user, item) {
			if (!(await gate.isFlagged(user, { fresh: true }))) return false;
			const it = typeof item === 'function' ? await item() : item;
			if (!it) return true;
			const r = await holdReward(getDb(), Object.assign({}, it, { user }), opts);
			if (r === 'paid') return false;
			if (!r) log('age gate: held reward not recorded (bad item: ' + it.kind + ')');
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

		/** An isBlocked hook that also refuses flagged accounts (Spotlight, Sleigh Bell, Spotlight Star, ad rewards; read fresh). */
		orRestricted(isBlocked) {
			return async (user) => (typeof isBlocked === 'function' && !!(await isBlocked(user))) || (await gate.isFlagged(user, { fresh: true }));
		},
	};
	return gate;
}

module.exports = {
	COLLECTION, BRACKETS, CACHE_MS, REFUSAL, SIGNUP_REFUSAL, SOURCE, SUPPORT_SOURCE, APP_CLEAR, HELD_COLLECTION, WEEKLY_PAYEES,
	parseBracket, isUnder18, under18Signal, accountKey, enabledIn,
	flag, isFlagged, flaggedAmong, allFlagged, skipRestricted, invalidate, resetCache,
	clearFlag, supportFlag, holdReward, holdRewards, heldRewards, markHeldPaid, paidInLedger, heldExists, heldIds, weeklyPayeeId,
	createAgeGate,
	_unrecognisedCount: () => unrecognised,
};
