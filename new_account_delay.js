'use strict';

/**
 * New-account delay (owner, 2026-12-28). A Hive account younger than `new_account_delay_days`
 * (default 7, counted from its on-chain creation time) gets no web vote/edit/comment AFIT
 * rewards and cannot move AFIT to Hive-Engine (no new order, and the daily job skips its
 * order). While it is that young and reaches one of those paths, an account created by an
 * account with an active ban (security holds included) is listed in `new_account_reviews`
 * for support to look at. It is only listed: nothing is held or refused because of it.
 *
 * `new_account_delay_days: 0` turns the delay off. A creation time that cannot be read
 * refuses (fail closed, retryable).
 */

const DEFAULT_DAYS = 7;
const MAX_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const CHAIN_TIMEOUT_MS = 15 * 1000;
const CHAIN_START = Date.parse('2016-03-24T00:00:00Z'); // no account is older than the chain
const REVIEWS = 'new_account_reviews';
const CREATE_OPS = new Set(['account_create', 'account_create_with_delegation', 'create_claimed_account']);

// only a number (or a numeric string) from 0 to MAX_DAYS; anything else means the default
function delayDays(config) {
	const v = config ? config.new_account_delay_days : undefined;
	const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN);
	return Number.isFinite(n) && n >= 0 && n <= MAX_DAYS ? n : DEFAULT_DAYS;
}

function withTimeout(promise, ms, what) {
	let timer;
	const expired = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(what + ' timed out')), ms);
		if (timer && timer.unref) timer.unref();
	});
	return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

/** Chain reads through a condenser `call(method, params)`, each given up after `timeoutMs`. */
function chainLookups(call, { timeoutMs = CHAIN_TIMEOUT_MS } = {}) {
	return {
		// chain `created` is UTC without a zone
		getAccountCreated: async (user) => {
			const rows = await withTimeout(Promise.resolve().then(() => call('get_accounts', [[user]])), timeoutMs, 'get_accounts');
			if (!Array.isArray(rows)) throw new Error('get_accounts gave no list');
			if (!rows.length) throw Object.assign(new Error('account not found'), { notFound: true }); // the node answered
			if (!rows[0] || rows[0].name !== user) throw new Error('get_accounts gave another account');
			const created = rows[0].created;
			if (typeof created !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ?$/.test(created)) throw new Error('creation time missing or malformed');
			const utc = created.endsWith('Z') ? created : created + 'Z';
			if (!(Date.parse(utc) >= CHAIN_START)) throw new Error('creation time out of range');
			return utc;
		},
		// the account's first history entries; entry 0 is the op that created it
		getFirstHistory: (user) => withTimeout(Promise.resolve().then(() => call('get_account_history', [user, 0, 1])), timeoutMs, 'get_account_history'),
	};
}

/** The account that created `user`, from its first history entries, or null. */
function creatorFrom(history, user) {
	for (const entry of Array.isArray(history) ? history : []) {
		const op = entry && entry[1] && entry[1].op;
		if (Array.isArray(op) && CREATE_OPS.has(op[0]) && op[1] && op[1].new_account_name === user
			&& typeof op[1].creator === 'string') return op[1].creator;
	}
	return null;
}

/**
 * deps: { getDb, getConfig, getAccountCreated(user), getFirstHistory(user), isBanned(user),
 *         log, now }
 * check(user) answers { ok: true } (old enough, or the delay is off), { ok: false, until: Date }
 * (too new) or { ok: false, unknown: true } (creation time unreadable; `notFound: true` added when the
 * node answered that the account does not exist).
 */
function createChecker({ getDb, getConfig, getAccountCreated, getFirstHistory, isBanned, log = console.log, now = Date.now, cacheMax = 5000 }) {
	const createdAt = new Map(); // a creation time never changes: kept once read
	const creators = new Map(); // nor does the creator: kept once a creation op was read
	const listed = new Set(); // review row written (or already there)
	const inFlight = new Set();
	const remember = (coll, key, value) => {
		if (coll.size >= cacheMax) coll.delete(coll.keys().next().value);
		if (coll instanceof Map) coll.set(key, value); else coll.add(key);
	};

	async function createdMs(user) {
		if (createdAt.has(user)) return createdAt.get(user);
		const raw = await getAccountCreated(user);
		// the chain gives UTC without a zone: never read it as local time
		const t = raw instanceof Date ? raw.getTime()
			: Date.parse(typeof raw === 'string' && !/(Z|[+-]\d\d:?\d\d)$/.test(raw) ? raw + 'Z' : raw);
		if (!Number.isFinite(t)) throw new Error('creation time unreadable');
		remember(createdAt, user, t);
		return t;
	}

	// Asked on every check of a young account until its row is written: the creator is read from
	// the chain once, its ban status (a cached list) each time, as the creator may be banned later.
	async function reviewIfCreatedByBanned(user, created) {
		if (listed.has(user) || inFlight.has(user)) return;
		inFlight.add(user);
		try {
			let creator = creators.get(user);
			if (creator === undefined) {
				creator = creatorFrom(await getFirstHistory(user), user);
				if (!creator) return; // no creation op in the answer: read again next time
				remember(creators, user, creator);
			}
			if (!(await isBanned(creator))) return;
			const r = await getDb().collection(REVIEWS).updateOne({ _id: user }, { $setOnInsert: {
				user, creator, created_at: new Date(created), listed_at: new Date(now()), reason: 'created_by_banned', status: 'open' } }, { upsert: true });
			remember(listed, user);
			if (r && r.upsertedCount) log('new account delay: ' + user + ' was created by a banned account, listed for review');
		} catch (err) {
			log('new account delay: creator check failed for ' + user + ' - ' + (err && err.message ? err.message : err));
		} finally {
			inFlight.delete(user);
		}
	}

	async function check(user) {
		const days = delayDays(getConfig());
		if (!days) return { ok: true };
		let created;
		try {
			created = await createdMs(user);
		} catch (err) {
			if (err && err.notFound) return { ok: false, unknown: true, notFound: true };
			log('new account delay: creation time of ' + user + ' unreadable - ' + (err && err.message ? err.message : err));
			return { ok: false, unknown: true };
		}
		const until = created + days * DAY_MS;
		if (now() >= until) return { ok: true };
		reviewIfCreatedByBanned(user, created); // never waited on, never throws
		return { ok: false, until: new Date(until) };
	}

	return { check, reviewIfCreatedByBanned };
}

/** The answer a route gives for a refused check (the time rounded up to the minute, so it is never early). */
function refusalMessage(r, what) {
	if (r.unknown) return 'We could not check your account right now. Please try again later.';
	const at = new Date(Math.ceil(r.until.getTime() / MINUTE_MS) * MINUTE_MS);
	return 'New accounts can ' + what + ' from ' + at.toISOString().slice(0, 16).replace('T', ' ') + ' UTC.';
}

module.exports = { DEFAULT_DAYS, MAX_DAYS, REVIEWS, delayDays, chainLookups, creatorFrom, createChecker, refusalMessage };
