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
const DAY_MS = 24 * 60 * 60 * 1000;
const REVIEWS = 'new_account_reviews';
const CREATE_OPS = new Set(['account_create', 'account_create_with_delegation', 'create_claimed_account']);

function delayDays(config) {
	const v = config ? config.new_account_delay_days : undefined;
	if (v === undefined || v === null || v === '') return DEFAULT_DAYS;
	const n = Number(v);
	return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DAYS;
}

/** Chain reads through a condenser `call(method, params)`. */
function chainLookups(call) {
	return {
		// chain `created` is UTC without a zone
		getAccountCreated: async (user) => {
			const rows = await call('get_accounts', [[user]]);
			const created = Array.isArray(rows) && rows[0] && rows[0].created;
			if (typeof created !== 'string' || !created) throw new Error('account not found');
			return /Z$/.test(created) ? created : created + 'Z';
		},
		// the account's first history entries; entry 0 is the op that created it
		getFirstHistory: (user) => call('get_account_history', [user, 0, 1]),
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
 * (too new) or { ok: false, unknown: true } (creation time unreadable).
 */
function createChecker({ getDb, getConfig, getAccountCreated, getFirstHistory, isBanned, log = console.log, now = Date.now, cacheMax = 5000 }) {
	const createdAt = new Map(); // a creation time never changes: kept once read
	const reviewed = new Set(); // looked at in this process

	async function createdMs(user) {
		if (createdAt.has(user)) return createdAt.get(user);
		const raw = await getAccountCreated(user);
		// the chain gives UTC without a zone: never read it as local time
		const t = raw instanceof Date ? raw.getTime()
			: Date.parse(typeof raw === 'string' && !/(Z|[+-]\d\d:?\d\d)$/.test(raw) ? raw + 'Z' : raw);
		if (!Number.isFinite(t)) throw new Error('creation time unreadable');
		if (createdAt.size >= cacheMax) createdAt.delete(createdAt.keys().next().value);
		createdAt.set(user, t);
		return t;
	}

	async function reviewIfCreatedByBanned(user, created) {
		if (reviewed.has(user)) return;
		reviewed.add(user);
		try {
			const creator = creatorFrom(await getFirstHistory(user), user);
			if (!creator || !(await isBanned(creator))) return;
			const r = await getDb().collection(REVIEWS).updateOne({ _id: user }, { $setOnInsert: {
				user, creator, created_at: new Date(created), listed_at: new Date(now()), reason: 'created_by_banned', status: 'open' } }, { upsert: true });
			if (r && r.upsertedCount) log('new account delay: ' + user + ' was created by a banned account, listed for review');
		} catch (err) {
			reviewed.delete(user); // looked at again next time
			log('new account delay: creator check failed for ' + user + ' - ' + (err && err.message ? err.message : err));
		}
	}

	async function check(user) {
		const days = delayDays(getConfig());
		if (!days) return { ok: true };
		let created;
		try {
			created = await createdMs(user);
		} catch (err) {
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

/** The answer a route gives for a refused check. */
function refusalMessage(r, what) {
	if (r.unknown) return 'We could not check your account right now. Please try again later.';
	return 'New accounts can ' + what + ' from ' + r.until.toISOString().slice(0, 16).replace('T', ' ') + ' UTC.';
}

module.exports = { DEFAULT_DAYS, REVIEWS, delayDays, chainLookups, creatorFrom, createChecker, refusalMessage };
