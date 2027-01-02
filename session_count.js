/**
 * Counts, for the gadget and friend confirm routes, how many calls carry a valid login session,
 * per route, client and app version. Counting only: it never answers, delays or refuses a call.
 * Totals go to the log ("login counts: ...") without account names or addresses. Client and
 * version are what the caller says: good for a picture of the traffic, not proof of anything.
 *
 * States: ok (a session of the acting account), other (a session of another account), invalid
 * (a token that is expired, replaced or not ours), none (no token), unknown (lookup failed).
 */
'use strict';

const ROUTES = [
	'buyGadget', 'buyGadgetKeychain', 'buyMultiGadget', 'buyMultiGadgetKeychain',
	'buyGadgetHive', 'buyGadgetHiveKeychain', 'buyMultiGadgetHive', 'buyMultiGadgetHiveKeychain',
	'activateGadget', 'activateGadgetKeychain', 'activateMultiGadget', 'activateMultiGadgetKeychain',
	'deactivateGadget', 'deactivateGadgetKeychain',
	'addFriend', 'addFriendHiveKeychain', 'cancelFriendRequest', 'cancelFriendRequestHiveKeychain',
	'acceptFriend', 'acceptFriendHiveKeychain', 'dropFriendship', 'dropFriendshipHiveKeychain',
];
// Express matches paths without regard to letter case
const BY_LOWER = new Map(ROUTES.map((r) => [r.toLowerCase(), r]));
// the client and version come from the caller: a cap keeps made-up ones from filling the memory
const MAX_KEYS = 500;
const VERSION = /^\d{1,4}(\.\d{1,4}){0,3}$/;

// The apps may name their version in x-app-version; iOS also has its build in the user agent.
function clientOf(headers) {
	const ua = String(headers['user-agent'] || '');
	const ios = /^[^/]*\/(\S+) CFNetwork\//.exec(ua);
	const name = ios ? 'ios' : /^(Dalvik|okhttp|Actifit-Android)/i.test(ua) ? 'android' : /^Mozilla\//.test(ua) ? 'web' : 'other';
	const version = [headers['x-app-version'], ios && ios[1]].find((v) => typeof v === 'string' && VERSION.test(v));
	return name + (version ? ' ' + version : '');
}

/**
 * @param {object} deps
 * @param {function(string): string|null} deps.userOf  the account of a valid token, or null
 * @param {function(string, string): Promise<boolean>} deps.hasSession  (user, token) is a stored session
 * @param {function(string)} deps.log
 */
function createSessionCounter({ userOf, hasSession, log }) {
	let counts = new Map();

	async function stateOf(headers, actor) {
		const token = String(headers['x-acti-token'] || headers.authorization || '').replace(/^Bearer /, '');
		if (!token) return 'none';
		const user = userOf(token);
		if (!user) return 'invalid';
		try {
			if (!(await hasSession(user, token))) return 'invalid';
		} catch (_) {
			return 'unknown';
		}
		return user === actor ? 'ok' : 'other';
	}

	async function count(route, headers, actor) {
		const state = await stateOf(headers, actor);
		let key = [route, clientOf(headers), state].join(' | ');
		if (!counts.has(key) && counts.size >= MAX_KEYS) key = [route, 'rest', state].join(' | ');
		counts.set(key, (counts.get(key) || 0) + 1);
	}

	function middleware(req, res, next) {
		next();
		const parts = req.path.split('/');
		const route = parts.length >= 6 && req.method === 'GET' ? BY_LOWER.get(parts[1].toLowerCase()) : null;
		if (route) count(route, req.headers, parts[2]).catch(() => {});
	}

	function flush() {
		if (!counts.size) return;
		const out = Object.fromEntries([...counts].sort());
		counts = new Map();
		log('login counts: ' + JSON.stringify(out));
	}

	return { middleware, flush };
}

module.exports = { createSessionCounter, ROUTES };
