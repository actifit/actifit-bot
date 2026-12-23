/**
 * GET /phishingAccounts - the accounts on @hiveio's public blacklist, as
 * {"accounts": ["name", ...]}. One list for every Actifit client: the website (including
 * its server render of post pages), Android and iOS show these accounts' posts and comments
 * behind a warning.
 *
 * @hiveio keeps that list for front ends to hide: accounts spreading phishing and fake
 * "airdrop" links, most of them hacked accounts. They are added automatically and taken off
 * again once the owner resecures the account.
 *
 * The list is read from Hive (bridge.get_follow_list) at most every 10 minutes and kept in
 * memory, so requests never turn into Hive calls. Only valid account names are kept; nothing
 * else from the list (its descriptions) is passed on. If Hive cannot be reached the last good
 * copy is served, and with none yet an empty list: clients then show content normally (fail
 * open), never blocked.
 *
 * Load-time safe: requires nothing config/Firebase-bound.
 */

'use strict';

const axios = require('axios');

const OBSERVER = 'hiveio';
const NODES = ['https://hiveapi.actifit.io', 'https://api.hive.blog'];
const TTL_MS = 10 * 60 * 1000;
const RETRY_MS = 60 * 1000; // after a failed refresh, before trying Hive again
const CALL_MS = 8 * 1000;
const FIRST_WAIT_MS = 3000; // a request arriving before the first load waits this long at most
const MAX_ACCOUNTS = 2000;
const SAFE_NAME = /^[a-z][a-z0-9.-]{1,14}[a-z0-9]$/;

const http = axios.create({ maxContentLength: 2 * 1024 * 1024 });
// a hard deadline (axios's `timeout` only bounds the gap between packets on Node)
let post = async (url, body) => {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), CALL_MS);
	try { return await http.post(url, body, { signal: controller.signal }); } finally { clearTimeout(timer); }
};

const freshState = () => ({ names: [], set: new Set(), loadedAt: 0, failedAt: 0, loading: null });
let current = freshState();

async function fetchList() {
	let lastErr;
	for (const node of NODES) {
		try {
			const { data } = await post(node, {
				jsonrpc: '2.0',
				method: 'bridge.get_follow_list',
				params: { observer: OBSERVER, follow_type: 'blacklisted' },
				id: 1,
			});
			if (data && Array.isArray(data.result)) {
				const names = new Set();
				for (const item of data.result) {
					const name = item && item.name;
					if (typeof name === 'string' && SAFE_NAME.test(name)) names.add(name);
					if (names.size >= MAX_ACCOUNTS) break;
				}
				return [...names];
			}
			lastErr = new Error((data && data.error && data.error.message) || 'no result');
		} catch (err) {
			lastErr = err;
		}
	}
	throw lastErr;
}

// Starts a refresh when one is due and returns it (it never rejects); null when none is due.
function refreshIfDue(now = Date.now()) {
	const s = current;
	if (s.loading) return s.loading;
	if (s.loadedAt && now - s.loadedAt < TTL_MS) return null;
	if (now - s.failedAt < RETRY_MS) return null;
	s.loading = fetchList()
		.then((names) => {
			s.names = names;
			s.set = new Set(names);
			s.loadedAt = now;
			s.failedAt = 0;
		})
		.catch((err) => {
			console.log('phishingAccounts: refresh failed - ' + (err && err.message));
			s.failedAt = now;
		})
		.finally(() => { s.loading = null; });
	return s.loading;
}

// The current list. Only the very first load (nothing loaded or tried yet) is waited for,
// up to waitMs; a routine refresh, or retries while Hive is down, never delay a request.
async function currentAccounts(waitMs = 0) {
	const s = current;
	const cold = !s.loadedAt && !s.failedAt;
	const pending = refreshIfDue();
	if (pending && cold && waitMs > 0) {
		let timer;
		await Promise.race([pending, new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
		clearTimeout(timer);
	}
	return current.names;
}

// The bot's own check (notifications from a listed account are not sent). It reads the same
// in-memory copy as the route and never waits or throws: before the first load, or while Hive
// is down with nothing loaded yet, nobody is listed (fail open). A due refresh is started.
function isPhishingAccount(name) {
	if (typeof name !== 'string') return false;
	refreshIfDue();
	return current.set.has(name.trim().replace(/^@/, '').toLowerCase());
}

async function handler(req, res) {
	const accounts = await currentAccounts(FIRST_WAIT_MS);
	// never let a cache keep the empty fallback once Hive is back
	res.set('Cache-Control', current.loadedAt ? 'public, max-age=300' : 'no-store');
	res.send({ accounts });
}

function registerPhishingAccountsRoute(app, opts = {}) {
	const mw = opts.limiter ? [opts.limiter] : [];
	app.get('/phishingAccounts', ...mw, handler);
}

// Whether the list has been loaded at least once (isPhishingAccount fails open before that).
function isLoaded() {
	refreshIfDue();
	return current.loadedAt > 0;
}

module.exports = {
	registerPhishingAccountsRoute,
	isPhishingAccount,
	isLoaded,
	_test: {
		handler, currentAccounts, refreshIfDue,
		reset: () => { current = freshState(); },
		setPost: (fn) => { post = fn; },
		constants: { TTL_MS, RETRY_MS, OBSERVER },
	},
};
