// Active bans (`banned_accounts`, ban_status 'active'), read once a minute into memory so the
// session and buy routes add no DB read per request. Every active ban stops gadget buying and
// activation; a security hold (ban_type 'security_hold') also stops login and every session
// route. A new ban counts from the first lookup after the next refresh. Load-time safe: nothing
// runs until the first lookup.

const SECURITY_HOLD = 'security_hold';
const REFRESH_MS = 60 * 1000;
// a list older than this is not trusted when a refresh keeps failing: lookups then fail
const STALE_MS = 10 * 60 * 1000;

function accountKey(user) {
	return typeof user === 'string' ? user.trim().replace(/^@/, '').toLowerCase() : '';
}

/**
 * @param {object} deps { getDb: () => db, now?: () => ms, log?: (msg) => void }
 * @returns {{ status(user): Promise<null|{banned: boolean, hold: boolean}>, refresh(): Promise<boolean> }}
 *   status answers null when the list cannot be read (the caller refuses, retryable)
 */
function createBanCheck(deps) {
	const now = deps.now || (() => Date.now());
	const log = deps.log || (() => {});
	let list = null; // Map account -> hold (boolean)
	let loadedAt = 0;
	let loading = null;

	async function load() {
		const rows = await deps.getDb().collection('banned_accounts')
			.find({ ban_status: 'active' }, { projection: { _id: 0, user: 1, ban_type: 1 } }).toArray();
		const next = new Map();
		for (const r of rows) {
			const key = accountKey(r && r.user);
			if (key) next.set(key, next.get(key) === true || r.ban_type === SECURITY_HOLD);
		}
		list = next;
		loadedAt = now();
	}

	async function refresh() {
		if (!loading) {
			loading = load().then(() => true, (err) => {
				log('ban list: refresh failed - ' + (err && err.message ? err.message : err));
				return false;
			}).finally(() => { loading = null; });
		}
		return loading;
	}

	async function status(user) {
		// a list under 10 minutes old answers at once while a due refresh runs in the background,
		// so a slow read never holds up requests; with no usable list, the lookup waits for it
		const age = list ? now() - loadedAt : Infinity;
		if (age >= STALE_MS) await refresh();
		else if (age >= REFRESH_MS) refresh();
		if (!list || now() - loadedAt >= STALE_MS) return null;
		const key = accountKey(user);
		if (!list.has(key)) return { banned: false, hold: false };
		return { banned: true, hold: list.get(key) };
	}

	return { status, refresh };
}

module.exports = { createBanCheck, SECURITY_HOLD, accountKey };
