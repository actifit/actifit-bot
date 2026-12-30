/**
 * Signup with device-generated keys: `POST /app/signupQuote` and `POST /app/signupWithKeys`.
 *
 * The app derives the account keys from the master password on the phone and sends only
 * the four PUBLIC keys. No password or private key ever reaches the server, and a request
 * that carries one is rejected.
 *
 * Flow:
 *   1. Quote: validate the request, check the name is free, and return the memo and the
 *      amount to pay. The memo is a hash of every field the signup depends on, so a payment
 *      is bound to exactly one name + key set + referrer + email + currency + promo code.
 *   2. The user pays (or uses a promo code).
 *   3. Submit: recompute the memo, claim it atomically (signup_claims, _id = memo), look the
 *      payment up in a shared transfer index, create the account with
 *      createHiveAccountWithKeys, and record the signup and rewards. A payment not yet
 *      visible returns `payment_pending` with `retry_after`; nothing waits server-side.
 *
 * Claim states: pending -> processing (leased to one request, every write checks the
 * lease token) -> created | failed. Pending claims with nothing paid expire after a week.
 *
 * Dark launch: everything is off until the `settings` document `signup_with_keys` has
 * `enabled: true` (cached for SETTINGS_CACHE_MS, so it works on both servers without a
 * deploy). Promo codes additionally need `promo_enabled: true`.
 *
 * Before an entry is taken: campaign codes (source 'campaign') and codes with
 * `captcha_required: true` need a reCAPTCHA v3 token in `captcha_token` (action 'signup',
 * score >= promo_captcha_min_score; Google unreachable = refused); campaign codes also need a
 * free slot of `promo_per_ip_daily` for the client IP (rolling 24h); any code with
 * `daily_cap` needs a free slot of that code's UTC day. Other codes (moderator, earned,
 * partner) stay redeemable from the apps. Slots are given back with the entry when nothing
 * was broadcast.
 *
 * Known limits (by design, handled by support / the signup watcher):
 * - top-ups are not added together: each transfer is judged on its own;
 * - a claim flagged `needs_refund` (underpaid, or the name was taken after payment) is
 *   refunded by hand;
 * - the transfer index reads head (not only irreversible) history.
 *
 * Age assurance (18+): an under-18 `age_bracket` in the quote or submit body is refused first
 * (403 {accountCreated: false, reason: 'age_restricted', retryable: false}), via `deps.ageGate`.
 * An open paid claim that gets such a submit is marked `age_refused_at` and no longer expires:
 * it is never created after that, and support reviews it (signup_watch.js).
 *
 * Load-time safe: requires only node built-ins and recaptcha.js. Every external effect comes in via `deps`,
 * so the routes can be tested on a bare Express app.
 */

'use strict';

const crypto = require('crypto');
const { judgeSignupCaptcha } = require('./recaptcha');
const { capiBrowserIds, CAPI_RETENTION_DAYS } = require('./promo_campaigns');
const { STATE_COL: WATCH_STATE_COL, HEARTBEAT_ID, WATCH_STALE_MS } = require('./promo_watch');
const { accountRow } = require('./account_row');

const SETTINGS_ID = 'signup_with_keys';
const SETTINGS_CACHE_MS = 60 * 1000;
const DEFAULT_DAILY_CAP = 20;
const DEFAULT_PROMO_DAILY_CAP = 10;
// campaign-code signups per client IP in a rolling 24h (hourly buckets), and the reCAPTCHA
// v3 score a captcha-checked promo submit needs; both can be changed in the settings doc
const DEFAULT_PROMO_PER_IP_DAILY = 3;
// signups per client IP over a campaign code's whole life
const DEFAULT_PROMO_PER_IP_TOTAL = 3;
const DEFAULT_PROMO_CAPTCHA_MIN_SCORE = 0.5;
const MAX_CAPTCHA_TOKEN_LEN = 4096;
const DAY_MS = 24 * 60 * 60 * 1000;
// longer than a slow account-history read + broadcast; renewed right before broadcasting
const CLAIM_LEASE_MS = 5 * 60 * 1000;
// The memo already binds a payment to one signup; the window only bounds how far back we look.
const PAYMENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const PENDING_CLAIM_TTL_MS = 7 * DAY_MS;
// how often one claim may trigger a payment check
const CLAIM_CHECK_INTERVAL_MS = 10 * 1000;
const RETRY_AFTER_S = 10;
// transfer index
const INDEX_REFRESH_MS = 10 * 1000;
// longer than the payment window + pending-claim TTL, so a late submit still finds its payment
const INDEX_RETENTION_MS = 14 * DAY_MS;
const INDEX_MAX_ENTRIES = 100000;
const MAX_TRANSFERS_PER_MEMO = 10;
// transfers below this are dust: never indexed, never a payment. Kept well under a signup's
// price (a quote below it is refused) so a rising HIVE price can't turn a payment into dust.
const MIN_INDEXED_AMOUNT = { HIVE: 0.1, HBD: 0.05 };
// a name reservation whose claim is no longer working on it can be taken over after this
// (longer than a Hive transaction can stay valid, so its broadcast can no longer land)
const NAME_LOCK_STALE_MS = 60 * 60 * 1000;
const HISTORY_PAGE = 1000;
const FIRST_SCAN_MAX_PAGES = 50;
const REFRESH_MAX_PAGES = 20;
// operation_filter_low bit for `transfer` (op id 2)
const TRANSFER_FILTER_LOW = 4;
// rate limits, counted in the DB so both servers share them
const RATE_WINDOW_MS = 60 * 60 * 1000;
const QUOTES_PER_IP = 30;
const NEW_CLAIMS_PER_IP = 20;
const FAILED_PROMOS_PER_IP = 10;
const FAILED_PROMOS_GLOBAL = 300;
// refused captchas per IP and hour before that IP's captcha-checked submits are refused
const CAPTCHA_FAILS_PER_IP = 20;
const MEMO_PREFIX = 'signup:';
const MEMO_RE = /^signup:[0-9a-f]{24}$/;
const CURRENCIES = ['HIVE', 'HBD'];
// Fields that must never be sent: the keys are made on the device, and only public keys travel.
const FORBIDDEN_FIELDS = ['new_pass', 'password', 'master_password', 'owner_key', 'active_key',
	'posting_key', 'memo_key', 'private_key', 'wif'];
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;
const PROMO_RE = /^[A-Za-z0-9_-]{1,64}$/;
// codes made by moderators expire; older codes have no expires_at and never do
const promoNotExpired = (nowMs) => ({ $or: [{ expires_at: { $exists: false } }, { expires_at: { $gt: new Date(nowMs) } }] });
// Codes from the retired earned-links route (assigned to a user, no `source`) can no
// longer be redeemed: no expiry and a referrer reward. Moderator codes carry source
// 'moderator' and no assigned_user; earned codes carry source 'earned'.
const notLegacyAssigned = { $or: [{ assigned_user: { $exists: false } }, { assigned_user: null }, { source: { $exists: true } }] };

// Chain timestamps are UTC without a zone suffix.
function chainTime(ts) {
	return new Date(String(ts).endsWith('Z') ? ts : ts + 'Z');
}

/**
 * The memo a payment for these exact signup details must carry. The promo code is part of
 * it, so a paid signup and a promo signup (or two different codes) never share a claim.
 */
function signupMemo(f) {
	const parts = ['actifit-signup-v1', f.new_account, f.keys.owner, f.keys.active, f.keys.posting,
		f.keys.memo, f.referrer || '', f.email || '', f.sent_cur, f.promo_code || ''];
	return MEMO_PREFIX + crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 24);
}

/**
 * Strict request schema. Returns {fields} or {error}. Only plain strings are accepted, so no
 * object can reach a Mongo query.
 */
function parseSignupRequest(body, deps) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'invalid_request' };
	for (const f of FORBIDDEN_FIELDS) {
		if (Object.prototype.hasOwnProperty.call(body, f)) return { error: 'invalid_request' };
	}
	const str = (v) => (typeof v === 'string' ? v.trim() : v);
	const new_account = str(body.new_account);
	if (!deps.isValidName(new_account)) return { error: 'invalid_username' };
	const keys = deps.parseKeys(body.keys);
	if (!keys) return { error: 'invalid_keys' };

	let referrer = str(body.referrer);
	if (referrer === undefined || referrer === null || referrer === '') referrer = '';
	else if (!deps.isValidName(referrer) || referrer === new_account) return { error: 'invalid_referrer' };

	let email = str(body.email);
	if (email === undefined || email === null || email === '') email = '';
	else if (typeof email !== 'string' || email.length > 254 || !EMAIL_RE.test(email)) return { error: 'invalid_email' };
	email = email.toLowerCase();

	const sent_cur = str(body.sent_cur);
	if (!CURRENCIES.includes(sent_cur)) return { error: 'invalid_currency' };

	let promo_code = str(body.promo_code);
	if (promo_code === undefined || promo_code === null || promo_code === '') promo_code = '';
	else if (typeof promo_code !== 'string' || !PROMO_RE.test(promo_code)) return { error: 'promo_invalid' };

	let memo = body.memo;
	if (memo !== undefined && typeof memo !== 'string') return { error: 'memo_mismatch' };

	return { fields: { new_account, keys, referrer, email, sent_cur, promo_code, memo } };
}

/**
 * Judge the transfers that carried `memo` (oldest first): the first one in the window that
 * pays enough in the right currency wins; otherwise report the first one seen as insufficient.
 */
function matchPayment(transfers, { currency, required, notBefore }) {
	let short = null;
	for (const t of transfers) {
		if (!(t.timestamp.getTime() >= notBefore)) continue;
		if (t.currency === currency && isFinite(t.amount) && t.amount >= required) return { status: 'paid', payment: t };
		short = short || t;
	}
	return short ? { status: 'insufficient', payment: short } : { status: 'none' };
}

/**
 * Transfers to the signup account that carry a well-formed signup memo and at least a
 * minimum amount, kept in memory and refreshed incrementally (newest entries first, then
 * any gap left behind), so a submit costs no chain call and dust cannot hide a payment.
 * Bounded: at most MAX_TRANSFERS_PER_MEMO per memo and `maxEntries` in total; when full, the
 * walk stops and keeps the rest as a gap to retry, so nothing is skipped for good.
 */
function createTransferIndex({ hiveCall, account, now, log, pageSize = HISTORY_PAGE, maxEntries = INDEX_MAX_ENTRIES }) {
	const byMemo = new Map();
	const seen = new Set();
	let high = null; // highest history index fetched
	let gaps = []; // [{start, stopAt}] ranges still to walk (indices > stopAt, <= start)
	let refreshedAt = 0;
	let inflight = null;
	let fullLogged = false;

	/** Index one history entry. Returns false only when the index is full. */
	function add(entry) {
		const [idx, h] = entry;
		if (seen.has(idx) || !h || !Array.isArray(h.op) || h.op[0] !== 'transfer') return true;
		const op = h.op[1] || {};
		if (op.to !== account || typeof op.memo !== 'string' || !MEMO_RE.test(op.memo)) return true;
		const [amountStr, currency] = String(op.amount || '').split(' ');
		const amount = parseFloat(amountStr);
		if (!(amount >= (MIN_INDEXED_AMOUNT[currency] || Infinity))) return true; // dust
		const timestamp = chainTime(h.timestamp);
		if (timestamp.getTime() < now() - INDEX_RETENTION_MS) return true;
		const list = byMemo.get(op.memo) || [];
		// keep the OLDEST transfers per memo: later ones (anyone can send to a public memo)
		// must not push out the payment that came first
		if (list.length >= MAX_TRANSFERS_PER_MEMO) {
			if (idx > list[list.length - 1].idx) return true;
			seen.delete(list.pop().idx);
		}
		if (seen.size >= maxEntries) {
			if (!fullLogged) log('signup transfer index is full (' + maxEntries + ' entries); possible flood');
			fullLogged = true;
			return false;
		}
		seen.add(idx);
		const t = { idx, trx_id: h.trx_id, from: op.from, amount, currency, timestamp };
		let i = list.length;
		while (i > 0 && list[i - 1].idx > idx) i--;
		list.splice(i, 0, t);
		byMemo.set(op.memo, list);
		return true;
	}

	/** Walk back from `start` until index `stopAt`, the retention cutoff, `maxPages`, or a full index. */
	async function walk(start, stopAt, maxPages) {
		const cutoff = now() - INDEX_RETENTION_MS;
		let maxIdx = -1;
		for (let page = 0; page < maxPages; page++) {
			// with a filter, hived needs start >= limit - 1
			const limit = start === -1 ? pageSize : Math.min(pageSize, start + 1);
			const res = await hiveCall('get_account_history', [account, start, limit, TRANSFER_FILTER_LOW, 0]);
			// only an empty array means "no more history"; anything else is a node error
			if (!Array.isArray(res)) throw new Error('bad get_account_history reply');
			if (!res.length) return { done: true, maxIdx };
			const entries = res.slice().sort((a, b) => b[0] - a[0]); // newest first
			maxIdx = Math.max(maxIdx, entries[0][0]);
			let oldest = Infinity;
			let oldestTs = Infinity;
			for (const e of entries) {
				if (e[0] <= stopAt) continue;
				if (!add(e)) return { done: false, next: e[0], maxIdx }; // full: retry from here later
				oldest = e[0];
				if (e[1] && e[1].timestamp) oldestTs = Math.min(oldestTs, chainTime(e[1].timestamp).getTime());
			}
			if (oldest === Infinity || oldest <= 0 || oldest - 1 <= stopAt || oldestTs < cutoff) return { done: true, maxIdx };
			start = oldest - 1;
		}
		return { done: false, next: start, maxIdx };
	}

	function prune() {
		const cutoff = now() - INDEX_RETENTION_MS;
		for (const [memo, list] of byMemo) {
			const kept = [];
			for (const t of list) {
				if (t.timestamp.getTime() >= cutoff) kept.push(t); else seen.delete(t.idx);
			}
			if (kept.length) byMemo.set(memo, kept); else byMemo.delete(memo);
		}
		if (seen.size < maxEntries) fullLogged = false;
	}

	async function doRefresh() {
		prune();
		// while full, leave `high` alone and only retry the gaps: the head walk would stop at
		// its first entry and add one more gap on every refresh
		if (high === null || seen.size < maxEntries) {
			const first = high === null;
			const prevHigh = first ? -1 : high;
			const r = await walk(-1, prevHigh, first ? FIRST_SCAN_MAX_PAGES : REFRESH_MAX_PAGES);
			// record the gap before moving `high`, so a later failure can't lose that range
			if (!r.done) gaps = gaps.concat([{ start: r.next, stopAt: prevHigh }]);
			high = Math.max(prevHigh, r.maxIdx);
		}
		for (let i = 0; i < gaps.length;) {
			const g = gaps[i];
			const gr = await walk(g.start, g.stopAt, REFRESH_MAX_PAGES); // a throw keeps every gap
			if (gr.done) gaps.splice(i, 1);
			else { gaps[i] = { start: gr.next, stopAt: g.stopAt }; i++; }
		}
		refreshedAt = now();
	}

	async function refresh() {
		if (high !== null && now() - refreshedAt < INDEX_REFRESH_MS) return;
		if (!inflight) inflight = doRefresh().finally(() => { inflight = null; });
		await inflight;
	}

	return {
		refresh,
		transfersFor: (memo) => (byMemo.get(memo) || []).slice(),
		// every indexed signup transfer, for the signup watcher
		all: () => [...byMemo].flatMap(([memo, list]) => list.map((t) => Object.assign({ memo }, t))),
		_state: () => ({ high, gaps: gaps.slice(), size: seen.size }),
	};
}

function createSignupWithKeys(deps) {
	const now = deps.now || Date.now;
	const log = typeof deps.log === 'function' ? deps.log : () => {};
	let settingsCache = { at: 0, value: null };
	let index = null;
	const transfers = () => {
		if (!index) {
			index = createTransferIndex({ hiveCall: (m, p) => deps.hiveCall(m, p), account: deps.getConfig().signup_account, now, log,
				pageSize: deps.historyPageSize || HISTORY_PAGE, maxEntries: deps.indexMaxEntries || INDEX_MAX_ENTRIES }); // tests only
		}
		return index;
	};

	async function settings() {
		if (settingsCache.value && now() - settingsCache.at < SETTINGS_CACHE_MS) return settingsCache.value;
		let doc = null;
		try {
			doc = await deps.getDb().collection('settings').findOne({ _id: SETTINGS_ID });
		} catch (err) {
			log('signup settings read failed: ' + (err && err.message));
		}
		const intOr = (v, d) => (Number.isInteger(v) && v >= 0 ? v : d);
		const score = doc && doc.promo_captcha_min_score;
		const value = {
			enabled: !!(doc && doc.enabled === true),
			promo_enabled: !!(doc && doc.promo_enabled === true),
			daily_cap: intOr(doc && doc.daily_cap, DEFAULT_DAILY_CAP),
			promo_daily_cap: intOr(doc && doc.promo_daily_cap, DEFAULT_PROMO_DAILY_CAP),
			// only an explicit false turns the promo captcha off
			promo_captcha_required: !(doc && doc.promo_captcha_required === false),
			promo_captcha_min_score: typeof score === 'number' && score >= 0 && score <= 1 ? score : DEFAULT_PROMO_CAPTCHA_MIN_SCORE,
			promo_per_ip_daily: intOr(doc && doc.promo_per_ip_daily, DEFAULT_PROMO_PER_IP_DAILY),
			promo_per_ip_total: intOr(doc && doc.promo_per_ip_total, DEFAULT_PROMO_PER_IP_TOTAL),
			// only an explicit false lets campaign codes work without a running watcher
			promo_watch_required: !(doc && doc.promo_watch_required === false),
		};
		settingsCache = { at: now(), value };
		return value;
	}

	/** Count one event in a shared hourly bucket; true when the bucket is over `max`. */
	async function overLimit(key, max) {
		const bucket = Math.floor(now() / RATE_WINDOW_MS);
		try {
			const res = await deps.getDb().collection('signup_rate_limits').findOneAndUpdate(
				{ _id: key + ':' + bucket },
				{ $inc: { n: 1 }, $setOnInsert: { expires_at: new Date((bucket + 2) * RATE_WINDOW_MS) } },
				{ upsert: true, returnDocument: 'after', includeResultMetadata: false });
			return !!(res && res.n > max);
		} catch (err) {
			// fail open: a DB hiccup must not lock out a user who already paid
			log('signup rate limit check failed: ' + (err && err.message));
			return false;
		}
	}

	/** Wrong promo codes lock that IP for the hour; a very high global count locks everyone (alarm). */
	async function promoLocked(ip) {
		const bucket = Math.floor(now() / RATE_WINDOW_MS);
		try {
			const col = deps.getDb().collection('signup_rate_limits');
			const mine = await col.findOne({ _id: 'promo_fail:' + String(ip || 'unknown') + ':' + bucket });
			if (mine && mine.n >= FAILED_PROMOS_PER_IP) return true;
			const all = await col.findOne({ _id: 'promo_fail_all:' + bucket });
			return !!(all && all.n >= FAILED_PROMOS_GLOBAL);
		} catch (_) { return false; }
	}

	async function countPromoMiss(ip) {
		await overLimit('promo_fail:' + String(ip || 'unknown'), Infinity);
		if (await overLimit('promo_fail_all', FAILED_PROMOS_GLOBAL - 1)) log('signup: global wrong-promo-code limit reached; promo signups locked for the hour');
	}

	// ---- promo slots: atomic counters in signup_rate_limits, reserved before an entry is
	// taken and given back with it. A concurrent reserve can only under-admit, never over.

	const rateCol = () => deps.getDb().collection('signup_rate_limits');
	const addSlot = (key, n, expiresAt) => rateCol().updateOne({ _id: key },
		Object.assign({ $inc: { n } }, expiresAt ? { $setOnInsert: { expires_at: expiresAt } } : {}), { upsert: !!expiresAt });

	/** Take one of `max` promo signups this IP may make in a rolling 24h. Returns the slot key or null. */
	async function reserveIpSlot(ip, max) {
		const hour = Math.floor(now() / RATE_WINDOW_MS);
		const prefix = ipDayPrefix(ip);
		await addSlot(prefix + hour, 1, new Date((hour + 25) * RATE_WINDOW_MS));
		if ((await ipUsedToday(ip)) <= max) return prefix + hour;
		await addSlot(prefix + hour, -1);
		return null;
	}

	const ipDayPrefix = (ip) => 'promo_ip:' + String(ip || 'unknown') + ':';
	async function ipUsedToday(ip) {
		const hour = Math.floor(now() / RATE_WINDOW_MS);
		const ids = Array.from({ length: 24 }, (_, i) => ipDayPrefix(ip) + (hour - i));
		return (await rateCol().find({ _id: { $in: ids } }).toArray()).reduce((sum, r) => sum + (r.n || 0), 0);
	}

	const ipTotalKey = (promo, ip) => 'promo_code_ip:' + String(promo._id) + ':' + String(ip || 'unknown');
	/** Take one of the signups this IP may ever make with this code. Returns the slot key or null. */
	async function reserveIpTotalSlot(promo, ip, max) {
		const key = ipTotalKey(promo, ip);
		// kept past the code's end; a code without one keeps its counters for a year
		const until = promo.expires_at instanceof Date ? promo.expires_at.getTime() + 30 * DAY_MS : now() + 365 * DAY_MS;
		const res = await rateCol().findOneAndUpdate({ _id: key },
			{ $inc: { n: 1 }, $setOnInsert: { expires_at: new Date(until) } },
			{ upsert: true, returnDocument: 'after', includeResultMetadata: false });
		if (res && res.n <= max) return key;
		await addSlot(key, -1);
		return null;
	}

	/** Has promo_watch.js finished a pass lately? Campaign codes stop working without it. */
	async function watcherAlive() {
		try {
			const beat = await deps.getDb().collection(WATCH_STATE_COL).findOne({ _id: HEARTBEAT_ID });
			return !!(beat && beat.at instanceof Date && now() - beat.at.getTime() < WATCH_STALE_MS);
		} catch (err) {
			log('signup: campaign watcher state not read: ' + (err && err.message));
			return false;
		}
	}

	/** Take one of the code's `daily_cap` signups for this UTC day. Returns the slot key or null. */
	const codeDayKey = (promo) => 'promo_code_day:' + String(promo._id) + ':' + Math.floor(now() / DAY_MS);
	async function reserveCodeDaySlot(promo) {
		const day = Math.floor(now() / DAY_MS);
		const key = codeDayKey(promo);
		const res = await rateCol().findOneAndUpdate({ _id: key },
			{ $inc: { n: 1 }, $setOnInsert: { expires_at: new Date((day + 2) * DAY_MS) } },
			{ upsert: true, returnDocument: 'after', includeResultMetadata: false });
		if (res && res.n <= promo.daily_cap) return key;
		await addSlot(key, -1);
		return null;
	}

	async function releaseSlots(keys) {
		for (const key of keys || []) await addSlot(key, -1);
	}

	/** Too many refused captchas from this IP this hour (their own bucket, not the wrong-code one). */
	async function captchaLocked(ip) {
		try {
			const mine = await rateCol().findOne({ _id: 'promo_captcha_fail:' + String(ip || 'unknown') + ':' + Math.floor(now() / RATE_WINDOW_MS) });
			return !!(mine && mine.n >= CAPTCHA_FAILS_PER_IP);
		} catch (_) { return false; }
	}

	/** null when the promo captcha passes, else the reason to answer. */
	async function captchaRefusal(token, s) {
		if (!token) return 'captcha_required';
		let result = null;
		try {
			result = typeof deps.verifyCaptcha === 'function' ? await deps.verifyCaptcha(token) : null;
		} catch (err) { log('signup captcha check failed: ' + (err && err.message)); }
		const hosts = (deps.getConfig() || {}).captcha_hostnames;
		const why = judgeSignupCaptcha(result, { minScore: s.promo_captcha_min_score,
			hostnames: Array.isArray(hosts) && hosts.length ? hosts : undefined });
		if (why) {
			const d = (result && result.data) || {};
			log('signup promo captcha refused (' + why + '): codes=' + JSON.stringify((result && result.codes) || [])
				+ ' score=' + (d.score !== undefined ? d.score : 'n/a') + ' action=' + (d.action || 'n/a') + ' hostname=' + (d.hostname || 'n/a'));
		}
		return why;
	}

	async function accountExists(name) {
		return !!accountRow(await deps.hiveCall('get_accounts', [[name]]), name);
	}

	// `promo_source` lets the moderators' promo_daily_cap leave out earned codes, which have
	// their own caps (deps.earned.reserve).
	async function createdToday(path, extra = {}) {
		return deps.getDb().collection('signup_claims').countDocuments(Object.assign({
			status: 'created', path, finalized_at: { $gte: new Date(now() - DAY_MS) } }, extra));
	}

	// ---- quote -------------------------------------------------------------------------------

	// Age assurance (18+): an under-18 `age_bracket` is refused FIRST, before any lookup, slot,
	// claim, broadcast or delegation, and nothing is stored (no account exists).
	const ageRefused = (body) => !!deps.ageGate && deps.ageGate.signupRefused(body);
	const AGE_REFUSAL = () => ({ status: 403, body: { accountCreated: false, reason: 'age_restricted', retryable: false } });
	const AGE_OUTCOME = 'age_restricted';

	// flag an account created for a claim refused for age; a failed write is logged, never thrown
	async function flagAccount(name) {
		try {
			if (deps.ageGate) await deps.ageGate.restrict(name);
		} catch (err) {
			log('!!! signup: account flag not written for ' + name + ' - ' + (err && err.message));
		}
	}

	// An under-18 submit for an existing PAID claim that is still open (pending or processing,
	// even mid-finalize: finalize then flags the account and skips what has not run yet) marks it
	// `age_refused_at` (the first time only) and takes away its expiry, so what it was paid stays
	// on record for support; nothing else changes. The claim is only looked up (none is created)
	// and must match the submitted details. Never throws.
	async function markAgeRefused(body) {
		try {
			const parsed = parseSignupRequest(body, deps);
			if (parsed.error || parsed.fields.promo_code) return;
			const memo = signupMemo(parsed.fields);
			if (parsed.fields.memo !== memo) return;
			const claim = await claimsCol().findOne({ _id: memo, path: 'paid' });
			if (!claim || claim.age_refused_at) return;
			const res = await claimsCol().updateOne({ _id: memo, status: { $in: ['pending', 'processing'] }, age_refused_at: { $exists: false } },
			{ $set: { age_refused_at: new Date(now()) }, $unset: { expires_at: '' } });
			if (!(res && res.matchedCount)) return;
			log('signup: claim ' + memo + ' refused (age assurance)');
			// its account was created already (a finalize may have stopped part-way): flag it now
			if (claim.account_created_at) await flagAccount(claim.new_account);
		} catch (err) {
			log('signup: age refusal mark failed - ' + (err && err.message));
		}
	}

	async function quote(body, ip) {
		if (ageRefused(body)) return AGE_REFUSAL();
		const s = await settings();
		if (!s.enabled) return { status: 503, body: { enabled: false, reason: 'signup_disabled' } };
		if (await overLimit('quote:' + String(ip || 'unknown'), QUOTES_PER_IP)) return { status: 429, body: { reason: 'rate_limited', retry_after: 3600 } };
		const parsed = parseSignupRequest(body, deps);
		if (parsed.error) return { status: 400, body: { reason: parsed.error } };
		const f = parsed.fields;
		if (f.promo_code) {
			if (!s.promo_enabled || await promoLocked(ip)) return { status: 200, body: { enabled: true, reason: 'promo_invalid' } };
		} else if ((await createdToday('paid')) >= s.daily_cap) {
			// stop new payments once the day's budget is used; paid submits are always honoured
			return { status: 503, body: { enabled: false, reason: 'signup_disabled' } };
		}
		try {
			if (await accountExists(f.new_account)) return { status: 200, body: { enabled: true, reason: 'username_taken' } };
			if (f.referrer && !(await accountExists(f.referrer))) return { status: 400, body: { reason: 'invalid_referrer' } };
		} catch (err) {
			log('signup quote: chain lookup failed: ' + (err && err.message));
			return { status: 503, body: { enabled: true, reason: 'server_error', retryable: true } };
		}
		const out = { enabled: true, reason: 'quoted', memo: signupMemo(f) };
		if (!f.promo_code) {
			const q = await deps.quoteAmount(f.sent_cur);
			if (!q || !q.live || !(q.amount * 0.9 >= MIN_INDEXED_AMOUNT[f.sent_cur])) {
				return { status: 503, body: { enabled: true, reason: 'price_unavailable', retryable: true } };
			}
			out.amounts = { [f.sent_cur]: (Math.ceil(q.amount * 1000) / 1000).toFixed(3) };
			out.signup_account = deps.getConfig().signup_account;
			out.afit_reward = deps.paidAfitReward();
		}
		return { status: 200, body: out };
	}

	// ---- offer: are free places open? ----------------------------------------------------------

	/**
	 * GET /app/signupOffer?page=<series> or ?code=<code>: whether a campaign code works right now
	 * for this visitor, so a page never promises a free account it can't give. `page` finds the
	 * code whose `offer_page` names it and answers the code too, so it can be changed without a
	 * website release. Only campaign codes are ever described; any other code is 'unknown'.
	 * Read-only: it takes no place, and submit checks everything again.
	 */
	async function offer(q, ip) {
		const answer = (reason, extra) => ({ status: 200, body: Object.assign({ open: reason === 'open', reason }, extra) });
		const { page, code } = q || {};
		const by = typeof page === 'string' && PROMO_RE.test(page) ? { offer_page: page }
			: typeof code === 'string' && PROMO_RE.test(code) ? { code } : null;
		if (!by) return { status: 400, body: { open: false, reason: 'bad_request' } };
		const promos = deps.getDb().collection('signup_promo_codes');
		const mine = Object.assign({ source: 'campaign' }, by);
		const promo = await promos.findOne(Object.assign({ entries: { $gt: 0 }, paused: { $ne: true },
			$and: [promoNotExpired(now()), notLegacyAssigned] }, mine), { sort: { _id: 1 } });
		if (!promo) {
			const any = await promos.findOne(mine, { sort: { paused: -1 } });
			return answer(!any ? 'unknown' : any.paused === true ? 'paused' : 'closed');
		}
		const s = await settings();
		if (!s.enabled || !s.promo_enabled) return answer('closed');
		if (s.promo_watch_required && !(await watcherAlive())) return answer('paused');
		if (Number.isInteger(promo.daily_cap) && promo.daily_cap >= 0) {
			const day = await rateCol().findOne({ _id: codeDayKey(promo) });
			if (((day && day.n) || 0) >= promo.daily_cap) return answer('daily_limit');
		}
		const total = await rateCol().findOne({ _id: ipTotalKey(promo, ip) });
		if (((total && total.n) || 0) >= s.promo_per_ip_total || (await ipUsedToday(ip)) >= s.promo_per_ip_daily || await promoLocked(ip)) {
			return answer('network_limit');
		}
		return answer('open', { code: promo.code });
	}

	// ---- submit ------------------------------------------------------------------------------

	const reply = (reason, extra = {}) => ({
		status: 200,
		body: Object.assign({ accountCreated: false, paymentReceivedTx: '', reason, retryable: false }, extra),
	});
	const pending = (extra = {}) => reply('payment_pending', Object.assign({ retryable: true, retry_after: RETRY_AFTER_S }, extra));

	function claimsCol() { return deps.getDb().collection('signup_claims'); }

	/** Take the claim's processing lease. Returns the claim (with its lease token) or null. */
	async function acquire(memo) {
		const t = now();
		const claim = await claimsCol().findOneAndUpdate(
			{ _id: memo, $or: [{ status: 'pending' }, { status: 'processing', lease_until: { $lt: new Date(t) } }] },
			{ $set: { status: 'processing', lease_token: crypto.randomBytes(12).toString('hex'),
				lease_until: new Date(t + CLAIM_LEASE_MS), last_checked_at: new Date(t), updated_at: new Date(t) } },
			{ returnDocument: 'after', includeResultMetadata: false });
		if (claim && claim.expires_at) {
			await claimsCol().updateOne({ _id: memo, lease_token: claim.lease_token, expires_at: { $exists: true } },
				{ $set: { expires_at: new Date(t + PENDING_CLAIM_TTL_MS) } });
		}
		return claim;
	}

	/** Update a claim only while this request still holds its lease. Returns true if it did. */
	async function guarded(claim, update) {
		const res = await claimsCol().updateOne({ _id: claim._id, status: 'processing', lease_token: claim.lease_token }, update);
		return !!(res && res.matchedCount);
	}

	// A refund flag stamps refund_flagged_at and clears the watcher's mark, so the watcher
	// reports what is owed now even when an earlier refund on the claim was already mailed.
	const flagRefund = (set) => (set.needs_refund ? Object.assign({}, set, { refund_flagged_at: new Date(now()) }) : set);
	const refundUnset = (set) => (set.needs_refund ? { watch_refund_at: '' } : {});

	async function release(claim, set = {}) {
		await guarded(claim, { $set: Object.assign({ status: 'pending', updated_at: new Date(now()) }, flagRefund(set)),
			$unset: Object.assign({ lease_until: '', lease_token: '' }, refundUnset(set)) });
	}

	async function fail(claim, reason, set = {}) {
		if (set.needs_refund) log('signup needs refund: claim ' + claim._id + ' (' + reason + ')');
		await guarded(claim, { $set: Object.assign({ status: 'failed', failure_reason: reason, updated_at: new Date(now()) }, flagRefund(set)),
			$unset: Object.assign({ lease_until: '', lease_token: '', expires_at: '' }, refundUnset(set)) });
		return reply(reason);
	}

	/**
	 * Create the account for a claim we hold. An account that already exists with the
	 * submitted keys counts as ours only if, for this claim, we saw the name free and
	 * broadcast: Hive keys are public, so otherwise anyone could "claim" an existing account.
	 */
	async function create(claim, f) {
		const attemptedBefore = claim.broadcast_attempted === true;
		let exists;
		try { exists = await accountExists(f.new_account); } catch (_) { return 'node_down'; }
		const names = deps.getDb().collection('signup_names');
		if (exists) {
			if (!attemptedBefore) return 'username_taken';
			// our reservation may have been taken over after going stale: the account is not ours
			const holder = await names.findOne({ _id: f.new_account });
			if (!holder || holder.memo !== claim._id) return 'username_taken';
			const out = await deps.createAccount(f.new_account, f.keys); // verifies the keys match
			return out.reason === 'exists_with_same_keys' ? 'created' : out.reason;
		}
		// the name is free. One claim per name may broadcast: two claims for the same name
		// (say, different referrers) must not both end up "created".
		const t = now();
		try {
			await names.insertOne({ _id: f.new_account, memo: claim._id, at: new Date(t) });
		} catch (err) {
			if (!(err && err.code === 11000)) throw err;
			const holder = await names.findOne({ _id: f.new_account });
			if (!holder) return 'username_taken';
			if (holder.memo !== claim._id && !(await takeOverStaleName(names, holder, claim, t))) return 'username_taken';
		}
		// from here a broadcast may happen, so mark it (and renew the lease); never for a claim
		// refused for age meanwhile (its name is freed if nothing went out before)
		const marked = await claimsCol().updateOne({ _id: claim._id, status: 'processing', lease_token: claim.lease_token, age_refused_at: { $exists: false } },
			{ $set: { broadcast_attempted: true, lease_until: new Date(t + CLAIM_LEASE_MS) } });
		if (!(marked && marked.matchedCount)) {
			if (!((await claimsCol().findOne({ _id: claim._id })) || {}).age_refused_at) return 'lease_lost';
			if (!attemptedBefore) await names.deleteOne({ _id: f.new_account, memo: claim._id });
			return AGE_OUTCOME;
		}
		// staleness counts from the LAST broadcast, so a takeover can never race one that may still land
		if (!(await names.updateOne({ _id: f.new_account, memo: claim._id }, { $set: { at: new Date(t) } })).matchedCount) return 'username_taken';
		const out = await deps.createAccount(f.new_account, f.keys);
		if (['node_down', 'no_account_token', 'invalid_username', 'invalid_keys'].includes(out.reason) && !attemptedBefore) {
			// refused before broadcasting: nothing went out for this claim, so free the name too
			if (await guarded(claim, { $set: { broadcast_attempted: false } })) {
				await names.deleteOne({ _id: f.new_account, memo: claim._id });
			}
		}
		return out.reason === 'exists_with_same_keys' ? 'created' : out.reason;
	}

	/**
	 * Take over a name reservation whose claim is no longer working on it: old enough that its
	 * broadcast can no longer land (the caller has just seen the name free on chain), and its
	 * claim is gone, failed, or back to pending. Atomic on the exact old reservation.
	 */
	async function takeOverStaleName(names, holder, claim, t) {
		if (!(holder.at instanceof Date) || t - holder.at.getTime() < NAME_LOCK_STALE_MS) return false;
		const other = await claimsCol().findOne({ _id: holder.memo });
		if (other && (other.status === 'processing' || other.status === 'created')) return false;
		const res = await names.updateOne({ _id: holder._id, memo: holder.memo, at: holder.at },
			{ $set: { memo: claim._id, at: new Date(t), took_over_from: holder.memo } });
		return !!(res && res.modifiedCount);
	}

	/** The account exists on chain: record it, reward once, and mark the claim created. */
	async function finalize(claim, f, extra) {
		// a request that lost its lease leaves rewards and delegation to the one holding it
		if (!(await guarded(claim, { $set: { account_created_at: new Date(now()) } }))) return false;
		// Age assurance (18+): a claim refused for age after its broadcast went out. Checked here,
		// before the delegation and by the final write, so a mark landing at any point stops what
		// has not run yet; the account is flagged in every case.
		const refused = async () => !!((await claimsCol().findOne({ _id: claim._id })) || {}).age_refused_at;
		if (await refused()) return finishRefused(claim, f);
		const reward = extra.afit_reward;
		// always record the signup; an unavailable amount is recorded as 0 and flagged for payout
		const amountMissing = !(reward > 0) && extra.reward_expected;
		let recorded = false;
		try {
			recorded = (await deps.recordSignup(Object.assign({ new_account: f.new_account, memo: claim._id, email: f.email },
				extra, { afit_reward: reward > 0 ? reward : 0 }))) === true;
		} catch (err) {
			log('signup record failed for ' + f.new_account + ' (claim ' + claim._id + '): ' + (err && err.message));
		}
		const rewardRecorded = recorded && !amountMissing;
		if (!rewardRecorded) log('signup reward pending for ' + f.new_account + ' (claim ' + claim._id + ')');
		// what the signup record has already credited, kept on the claim if the refusal lands now
		const credited = recorded ? { amount: reward > 0 ? reward : 0, referrer: extra.referrer_reward && extra.referrer ? extra.referrer : null } : null;
		if (await refused()) return finishRefused(claim, f, credited);
		if (extra.delegate && claim.delegated !== true) {
			try {
				// utils.delegateToAccount answers false instead of throwing
				if ((await deps.delegate(f.new_account)) === true) await guarded(claim, { $set: { delegated: true } });
				else log('signup delegation not done (account created): ' + f.new_account);
			} catch (err) { log('signup delegation failed (account created): ' + (err && err.message)); }
		}
		const done = await claimsCol().updateOne({ _id: claim._id, status: 'processing', lease_token: claim.lease_token, age_refused_at: { $exists: false } }, {
			$set: { status: 'created', finalized_at: new Date(now()), updated_at: new Date(now()),
				reward_amount: reward > 0 ? reward : 0, reward_pending: !rewardRecorded },
			$unset: { lease_until: '', lease_token: '', expires_at: '' } });
		if (!(done && done.matchedCount) && await refused()) return finishRefused(claim, f, credited);
	}

	/**
	 * finalize() for a claim refused for age: flag the account and mark it created. No reward
	 * follows; one the signup record already credited (`credited`) is kept on the claim as it
	 * is, for support to decide (nothing is reversed here). Answers true.
	 */
	async function finishRefused(claim, f, credited = null) {
		await flagAccount(f.new_account);
		await guarded(claim, {
			$set: Object.assign({ status: 'created', finalized_at: new Date(now()), updated_at: new Date(now()),
				reward_amount: credited ? credited.amount : 0, reward_pending: false },
			credited ? { reward_recorded_before_refusal: true, referral_credited_to: credited.referrer } : {}),
			$unset: { lease_until: '', lease_token: '', expires_at: '' } });
		log('signup: claim ' + claim._id + ' created after an age refusal' + (credited ? ' (signup already recorded)' : ' (no reward)'));
		return true;
	}

	async function submit(body, ip, ctx = {}) {
		if (ageRefused(body)) {
			await markAgeRefused(body);
			return AGE_REFUSAL();
		}
		const s = await settings();
		if (!s.enabled) return { status: 503, body: { accountCreated: false, reason: 'signup_disabled', retryable: true } };
		const parsed = parseSignupRequest(body, deps);
		if (parsed.error) return { status: 400, body: { accountCreated: false, reason: parsed.error, retryable: false } };
		const f = parsed.fields;
		const memo = signupMemo(f);
		if (f.memo !== memo) return { status: 400, body: { accountCreated: false, reason: 'memo_mismatch', retryable: false } };
		const path = f.promo_code ? 'promo' : 'paid';
		if (path === 'promo' && !s.promo_enabled) return reply('promo_invalid');

		const claims = claimsCol();
		let existing = await claims.findOne({ _id: memo });
		if (!existing) {
			// a new claim: cheap checks first, so no row is written for a name that is taken
			if (await overLimit('claim:' + String(ip || 'unknown'), NEW_CLAIMS_PER_IP)) {
				return { status: 429, body: { accountCreated: false, reason: 'rate_limited', retryable: true, retry_after: 3600 } };
			}
			if (path === 'promo' && await promoLocked(ip)) return reply('promo_invalid');
			try {
				if (await accountExists(f.new_account)) return reply('username_taken');
				if (f.referrer && !(await accountExists(f.referrer))) return { status: 400, body: { accountCreated: false, reason: 'invalid_referrer', retryable: false } };
			} catch (err) {
				return { status: 503, body: { accountCreated: false, reason: 'server_error', retryable: true, retry_after: RETRY_AFTER_S } };
			}
			const t = new Date(now());
			try {
				await claims.insertOne({
					_id: memo, path, new_account: f.new_account, keys: f.keys, referrer: f.referrer,
					email: f.email, sent_cur: f.sent_cur, status: 'pending', created_at: t, updated_at: t,
					expires_at: new Date(t.getTime() + PENDING_CLAIM_TTL_MS),
				});
			} catch (err) {
				if (!(err && err.code === 11000)) throw err;
			}
			existing = await claims.findOne({ _id: memo });
		}
		if (!existing || existing.path !== path) return { status: 400, body: { accountCreated: false, reason: 'memo_mismatch', retryable: false } };
		if (existing.status === 'created') return reply('already_created', { accountCreated: true, paymentReceivedTx: existing.payment_trx_id || '', event_id: memo });
		if (existing.status === 'failed') return reply(existing.failure_reason || 'creation_failed');
		if (existing.age_refused_at) return AGE_REFUSAL();
		if (existing.status === 'pending' && existing.last_checked_at && now() - existing.last_checked_at.getTime() < CLAIM_CHECK_INTERVAL_MS) {
			return pending({ paymentReceivedTx: existing.payment_trx_id || '' });
		}

		const claim = await acquire(memo);
		if (!claim) return pending(); // another request holds the lease
		try {
			if (path === 'paid') return await submitPaid(claim, f);
			const token = typeof body.captcha_token === 'string' && body.captcha_token.length <= MAX_CAPTCHA_TOKEN_LEN ? body.captcha_token : '';
			return await submitPromo(claim, f, s, ip, Object.assign({}, ctx, { captchaToken: token,
				fbp: body.fbp, fbc: body.fbc, metaConsent: body.meta_consent === '1' }));
		} catch (err) {
			log('signup submit error for ' + f.new_account + ': ' + (err && err.message));
			try { await release(claim); } catch (_) { /* the lease expires on its own */ }
			return { status: 500, body: { accountCreated: false, reason: 'server_error', retryable: true, retry_after: RETRY_AFTER_S } };
		}
	}

	async function submitPaid(claim, f) {
		let payment = claim.payment_trx_id ? {
			trx_id: claim.payment_trx_id, amount: claim.verified_amount, currency: claim.verified_currency,
		} : null;
		if (!payment) {
			const req = await deps.requiredAmount(f.sent_cur);
			if (!req || !req.live || !(req.amount > 0)) {
				// never judge a payment against a guessed price
				await release(claim);
				return reply('server_error', { retryable: true, retry_after: RETRY_AFTER_S });
			}
			await transfers().refresh();
			const created = claim.created_at instanceof Date ? claim.created_at.getTime() : now();
			const notBefore = Math.min(created, now()) - PAYMENT_WINDOW_MS;
			const m = matchPayment(transfers().transfersFor(claim._id), { currency: f.sent_cur, required: req.amount, notBefore });
			if (m.status === 'none') {
				await release(claim);
				return pending();
			}
			if (m.status === 'insufficient') {
				// stays open so a full transfer can still complete it; support refunds otherwise
				log('signup needs refund or top-up: claim ' + claim._id + ' got ' + m.payment.amount + ' ' + m.payment.currency);
				// re-flag only a new underpayment: the app re-checking the same one must not re-alert
				const known = claim.needs_refund === true && claim.insufficient_trx_id === m.payment.trx_id;
				await release(claim, known ? {} : { insufficient_trx_id: m.payment.trx_id, needs_refund: true });
				await claimsCol().updateOne({ _id: claim._id }, { $unset: { expires_at: '' } });
				return reply('payment_insufficient');
			}
			payment = m.payment;
			const others = transfers().transfersFor(claim._id).filter((t) => t.idx !== payment.idx);
			if (others.length) log('signup claim ' + claim._id + ' also received ' + others.length + ' other transfer(s); refund them');
			try {
				// the earlier underpayment was flagged already: only another transfer is a new alert
				const newRefund = others.some((t) => t.trx_id !== claim.insufficient_trx_id);
				const set = {
					payment_trx_id: payment.trx_id, payment_ref: payment.trx_id + '/' + claim._id, payment_from: payment.from,
					verified_amount: payment.amount, verified_currency: payment.currency, paid_at: new Date(now()),
					// keep an underpayment flag even if that transfer aged out of the index
					needs_refund: others.length > 0 || !!claim.insufficient_trx_id,
					extra_transfers: others.map((t) => t.trx_id) };
				const paid = newRefund ? flagRefund(set) : set;
				const ok = await guarded(claim, { $set: paid, $unset: Object.assign({ expires_at: '' }, newRefund ? refundUnset(paid) : {}) });
				if (!ok) return pending();
			} catch (err) {
				if (err && err.code === 11000) return fail(claim, 'memo_mismatch');
				throw err;
			}
		}

		const outcome = await create(claim, f);
		if (outcome === 'created') {
			const reward = deps.paidAfitReward();
			const ageRefusedLate = await finalize(claim, f, {
				referrer: f.referrer, afit_reward: reward, reward_expected: true, confirming_tx: payment.trx_id,
				verified_amount: payment.amount, verified_currency: payment.currency,
				signup_reward: true, referrer_reward: true, promo: null, delegate: true,
			});
			if (ageRefusedLate) return AGE_REFUSAL();
			return reply('created', { accountCreated: true, paymentReceivedTx: payment.trx_id, event_id: claim._id });
		}
		if (outcome === 'lease_lost') return pending();
		if (outcome === AGE_OUTCOME) {
			await release(claim);
			return AGE_REFUSAL();
		}
		if (outcome === 'username_taken') return fail(claim, 'username_taken', { needs_refund: true });
		if (outcome === 'invalid_username' || outcome === 'invalid_keys') return fail(claim, outcome, { needs_refund: true });
		// no_account_token, node_down, creation_failed: nothing final, the app retries
		log('signup paid creation not done for ' + f.new_account + ': ' + outcome);
		await release(claim);
		return reply(outcome === 'node_down' ? 'server_error' : 'creation_failed',
			{ retryable: true, retry_after: RETRY_AFTER_S, paymentReceivedTx: payment.trx_id });
	}

	async function submitPromo(claim, f, s, ip, ctx) {
		const promos = deps.getDb().collection('signup_promo_codes');
		let promo = null;
		const dropClaim = () => claimsCol().deleteOne({ _id: claim._id, status: 'processing', lease_token: claim.lease_token });
		if (claim.promo_id !== undefined && claim.promo_id !== null) {
			promo = await promos.findOne({ _id: claim.promo_id });
		} else {
			// what kind of code this is decides which checks and caps apply (codes never change kind)
			// The doc looked at here is the doc claimed below (same filter, by _id), so its checks
			// and its day slot belong to the entry taken. Two docs sharing a code: lowest _id.
			const claimable = () => ({ code: f.promo_code, entries: { $gt: 0 }, paused: { $ne: true },
				$and: [promoNotExpired(now()), notLegacyAssigned] });
			const kind = await promos.findOne(claimable(),
				{ sort: { _id: 1 }, projection: { source: 1, assigned_user: 1, captcha_required: 1, daily_cap: 1, expires_at: 1 } });
			if (!kind && await promos.findOne({ code: f.promo_code, paused: true }, { projection: { _id: 1 } })) {
				await dropClaim();
				return reply('promo_paused');
			}
			if (!kind) {
				// unknown, used up, expired or retired: a wrong code must not lock these details, so
				// drop the claim and count the miss (a retired earned code or an ended campaign's
				// public code is not a guess)
				const any = await promos.findOne({ code: f.promo_code }, { projection: { source: 1, assigned_user: 1 } });
				if (!(any && ((any.assigned_user && any.source === undefined) || any.source === 'campaign'))) await countPromoMiss(ip);
				await dropClaim();
				return reply('promo_invalid');
			}
			// Campaign codes (web, ad traffic) and codes marked captcha_required need a person
			// proven by reCAPTCHA before any counter moves; other codes are redeemed from the
			// apps, which cannot run it. An unknown code goes on to promo_invalid as before. A
			// refusal drops the claim (a fresh token can retry at once). Refusals have their own
			// per-IP bucket: they never feed the wrong-code locks, which stop every promo signup.
			const isCampaign = kind.source === 'campaign';
			if (isCampaign && s.promo_watch_required && !(await watcherAlive())) {
				log('signup: campaign code refused, its watcher has not run for an hour');
				await dropClaim();
				return reply('promo_paused');
			}
			if (s.promo_captcha_required && (isCampaign || kind.captcha_required === true)) {
				if (await captchaLocked(ip)) {
					await dropClaim();
					return reply('rate_limited', { retryable: true, retry_after: 3600 });
				}
				const why = await captchaRefusal(ctx.captchaToken, s);
				if (why) {
					if (why !== 'captcha_unavailable') await overLimit('promo_captcha_fail:' + String(ip || 'unknown'), Infinity);
					await dropClaim();
					return reply(why, why === 'captcha_unavailable' ? { retryable: true, retry_after: RETRY_AFTER_S } : {});
				}
			}
			let reservation = null;
			if (kind.source === 'earned') {
				const why = deps.earned ? await deps.earned.check(kind) : 'earned_unavailable';
				if (why) {
					log('signup: earned code refused (' + why + ')');
					await dropClaim();
					return reply('promo_invalid');
				}
				reservation = await deps.earned.reserve(kind.assigned_user);
				if (!reservation.ok) {
					await release(claim);
					return reply('signup_disabled', { retryable: true, retry_after: 3600 });
				}
			} else if (!isCampaign && (await createdToday('promo', { promo_source: { $nin: ['earned', 'campaign'] } })) >= s.promo_daily_cap) {
				// the moderators' cap; earned and campaign codes have their own limits
				await release(claim);
				return reply('signup_disabled', { retryable: true, retry_after: 3600 });
			}
			const slots = [];
			// give back everything this request took, whatever stopped it; once only
			let given = false;
			const giveBack = async () => {
				if (given) return;
				given = true;
				if (promo) await promos.updateOne({ _id: promo._id }, { $inc: { entries: 1 } });
				if (reservation) await deps.earned.release(reservation.keys);
				await releaseSlots(slots);
			};
			const refuse = async (reason, extra) => {
				await giveBack();
				await release(claim);
				return reply(reason, extra);
			};
			let held;
			let savingHeld = false;
			try {
				// per-IP cap for campaign codes only: app users often share a carrier IP
				if (isCampaign) {
					const ipSlot = await reserveIpSlot(ip, s.promo_per_ip_daily);
					if (!ipSlot) {
						log('signup: campaign code refused, daily limit of its network');
						return await refuse('promo_ip_limit', { retryable: true, retry_after: 3600 });
					}
					slots.push(ipSlot);
					const totalSlot = await reserveIpTotalSlot(kind, ip, s.promo_per_ip_total);
					if (!totalSlot) return await refuse('promo_ip_total');
					slots.push(totalSlot);
				}
				if (Number.isInteger(kind.daily_cap) && kind.daily_cap >= 0) {
					const daySlot = await reserveCodeDaySlot(kind);
					if (!daySlot) return await refuse('promo_daily_limit', { retryable: true, retry_after: Math.ceil((DAY_MS - now() % DAY_MS) / 1000) });
					slots.push(daySlot);
				}
				promo = await promos.findOneAndUpdate(Object.assign(claimable(), { _id: kind._id }),
					{ $inc: { entries: -1 } },
					{ includeResultMetadata: false });
				if (!promo) {
					// a real code whose last entry went to someone else meanwhile: not a guess
					await giveBack();
					await dropClaim();
					return reply('promo_invalid');
				}
				// what the report and the inactivity job need; the IP stays server-side (abuse checks only)
				held = { promo_id: promo._id, promo_source: promo.source || null, promo_code: f.promo_code,
					promo_slots: slots, promo_ip: String(ip || 'unknown') };
				if (promo.source === 'campaign' && typeof promo.campaign === 'string') held.promo_campaign = promo.campaign;
				if (reservation) held.earned_slots = reservation.keys;
				savingHeld = true;
				if (!(await guarded(claim, { $set: held, $unset: { expires_at: '' } }))) {
					await giveBack();
					return pending();
				}
			} catch (err) {
				// the caller releases the claim; nothing taken here may stay taken, unless the claim
				// does hold it (the write landed before the error): then a retry finishes with it
				// a failed re-read is an unknown state: give nothing back (a lost entry, never a double
				// one); the code's entries counter may then be one short, so it is logged for a hand fix
				const saved = savingHeld && await claimsCol().findOne({ _id: claim._id, promo_id: promo._id })
					.then((d) => !!d, () => 'unknown');
				if (saved === 'unknown') log('signup promo: claim ' + claim._id + ' may not hold promo ' + promo._id + ' (re-read failed); entries may be one short');
				if (saved === false) await giveBack().catch((e) => log('signup promo give-back failed: ' + (e && e.message)));
				throw err;
			}
			Object.assign(claim, held);
		}
		if (!promo) return fail(claim, 'promo_invalid');

		// give the entry back exactly once: only the request that clears promo_id restores it
		const restore = async () => {
			try {
				const res = await claimsCol().updateOne(
					{ _id: claim._id, status: 'processing', lease_token: claim.lease_token, promo_id: { $exists: true } },
					{ $unset: { promo_id: '', promo_source: '', earned_slots: '', promo_slots: '', promo_code: '', promo_campaign: '' },
						$set: { expires_at: new Date(now() + PENDING_CLAIM_TTL_MS) } });
				if (res && res.modifiedCount) {
					await promos.updateOne({ _id: claim.promo_id }, { $inc: { entries: 1 } });
					if (claim.earned_slots && deps.earned) await deps.earned.release(claim.earned_slots);
					await releaseSlots(claim.promo_slots);
				}
			} catch (err) { log('signup promo entry restore failed: ' + (err && err.message)); }
		};

		const attemptedBefore = claim.broadcast_attempted === true;
		const outcome = await create(claim, f);
		if (outcome === 'created') {
			const assigned = typeof promo.assigned_user === 'string' && deps.isValidName(promo.assigned_user)
				&& promo.assigned_user !== f.new_account ? promo.assigned_user : '';
			// an earned code without the referrer reward must not enrol its owner as the new
			// account's referrer (that pays a share of its rewards); the owner is kept apart
			const earnedNoRef = promo.source === 'earned' && !promo.referrer_reward;
			await finalize(claim, f, {
				referrer: earnedNoRef ? '' : assigned, earned_code_owner: promo.source === 'earned' ? assigned : undefined,
				// no signup reward = 0 AFIT on record too (promoAfitReward falls back to the maximum)
				afit_reward: promo.signup_reward ? deps.promoAfitReward(promo) : 0, reward_expected: !!promo.signup_reward,
				confirming_tx: 'promo', verified_amount: 0, verified_currency: f.sent_cur,
				signup_reward: !!promo.signup_reward, referrer_reward: !!promo.referrer_reward,
				promo, delegate: !!promo.delegation, promo_campaign: claim.promo_campaign,
			});
			// conversion report (Meta CAPI): fire and forget, never holds up or fails the signup
			// only with the visitor's consent to Meta cookies (the site sends meta_consent '1'). The
			// browser ids are kept on the claim for the later JoinChallenge event (no IP, no email).
			const consented = promo.source === 'campaign' && ctx.metaConsent === true;
			if (consented) {
				await claimsCol().updateOne({ _id: claim._id }, { $set: { promo_capi: capiBrowserIds({ user_agent: ctx.userAgent, fbp: ctx.fbp, fbc: ctx.fbc }) } })
					.catch((err) => log('signup: could not keep the consent ids: ' + (err && err.message)));
			}
			if (consented && typeof deps.onPromoCreated === 'function') {
				Promise.resolve().then(() => deps.onPromoCreated({ event_id: claim._id, promo_code: f.promo_code,
					campaign: claim.promo_campaign, user_agent: ctx.userAgent, fbp: ctx.fbp, fbc: ctx.fbc }))
					.catch((err) => log('signup promo conversion hook failed: ' + (err && err.message)));
			}
			return reply('created', { accountCreated: true, event_id: claim._id });
		}
		if (outcome === 'lease_lost') return pending();
		if (outcome === 'creation_failed') {
			// unknown whether it landed: keep the entry held so a retry can finish it
			await release(claim);
			return reply('creation_failed', { retryable: true, retry_after: RETRY_AFTER_S });
		}
		if (attemptedBefore && (outcome === 'node_down' || outcome === 'no_account_token')) {
			// an earlier try did broadcast and may still have landed: same as above
			await release(claim);
			return reply(outcome === 'node_down' ? 'server_error' : 'creation_failed', { retryable: true, retry_after: RETRY_AFTER_S });
		}
		// nothing was broadcast: give the entry back
		await restore();
		if (outcome === 'username_taken' || outcome === 'invalid_username' || outcome === 'invalid_keys') {
			return fail(claim, outcome);
		}
		await release(claim);
		return reply(outcome === 'node_down' ? 'server_error' : 'creation_failed', { retryable: true, retry_after: RETRY_AFTER_S });
	}

	return { quote, submit, offer, settings, _transfers: transfers, _resetCache: () => { settingsCache = { at: 0, value: null }; } };
}

/** Indexes the claim table relies on. Idempotent; never throws. */
async function ensureSignupIndexes(db, log = () => {}) {
	try {
		const claims = db.collection('signup_claims');
		await claims.createIndex({ payment_ref: 1 },
			{ unique: true, partialFilterExpression: { payment_ref: { $type: 'string' } }, name: 'signup_payment_ref_unique' });
		await claims.createIndex({ status: 1, path: 1, finalized_at: 1 }, { name: 'signup_status_path_finalized' });
		// pending claims with nothing paid or held; the field is removed once there is
		await claims.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, name: 'signup_pending_ttl' });
		await db.collection('signup_rate_limits').createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, name: 'signup_rate_ttl' });
		// the arena tailer's JoinChallenge lookup: only consented campaign signups are in it
		await claims.createIndex({ new_account: 1 }, { name: 'signup_capi_account',
			partialFilterExpression: { promo_capi: { $exists: true } } });
		// the signup watcher's scan of claims refused for age (age assurance, 18+)
		await claims.createIndex({ age_refused_at: 1 }, { name: 'signup_age_refused',
			partialFilterExpression: { age_refused_at: { $exists: true } } });
		// JoinChallenge markers go with the browser ids (promo_campaigns CAPI_RETENTION_DAYS)
		await db.collection('promo_capi_events').createIndex({ at: 1 }, { expireAfterSeconds: CAPI_RETENTION_DAYS * 24 * 3600, name: 'promo_capi_events_ttl' });
	} catch (err) {
		log('signup index setup failed: ' + (err && err.message));
	}
	try {
		await db.collection('signup_watch_seen').createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, name: 'signup_watch_seen_ttl' });
	} catch (err) {
		log('signup watch index setup failed: ' + (err && err.message));
	}
}

function registerSignupWithKeysRoutes(app, deps, opts = {}) {
	const svc = createSignupWithKeys(deps);
	const mw = typeof opts.limiter === 'function' ? [opts.limiter] : [];
	const ipOf = typeof opts.ipOf === 'function' ? opts.ipOf : (req) => req.ip;
	const log = typeof deps.log === 'function' ? deps.log : () => {};
	const handle = (fn) => async (req, res) => {
		try {
			const out = await fn(req.body, ipOf(req), { userAgent: req.get('user-agent') });
			res.status(out.status).send(out.body);
		} catch (err) {
			log('signup route error: ' + (err && err.message));
			res.status(500).send({ accountCreated: false, reason: 'server_error', retryable: true });
		}
	};
	app.get('/app/signupOffer', ...(typeof opts.offerLimiter === 'function' ? [opts.offerLimiter] : []), async (req, res) => {
		res.set('Cache-Control', 'no-store');
		try {
			const out = await svc.offer(req.query, ipOf(req));
			res.status(out.status).send(out.body);
		} catch (err) {
			log('signup offer error: ' + (err && err.message));
			res.status(500).send({ open: false, reason: 'server_error' });
		}
	});
	app.post('/app/signupQuote', ...mw, handle(svc.quote));
	app.post('/app/signupWithKeys', ...mw, handle(svc.submit));
	return svc;
}

module.exports = {
	registerSignupWithKeysRoutes,
	createSignupWithKeys,
	createTransferIndex,
	ensureSignupIndexes,
	signupMemo,
	parseSignupRequest,
	promoNotExpired,
	notLegacyAssigned,
	matchPayment,
};
