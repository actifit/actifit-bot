/**
 * Campaign promo codes (ads): conversion reporting, the inactivity undelegation job and the
 * per-code report.
 *
 * A campaign code is a `signup_promo_codes` doc with `source: 'campaign'` and a `campaign`
 * name, e.g. {code, source: 'campaign', campaign: 'hs_meta_jan', entries: 100, daily_cap: 30,
 * expires_at, signup_reward: false, referrer_reward: false, delegation: true}. The signup path
 * (signup_with_keys.js) records `promo_code`, `promo_campaign` and `promo_ip` on the claim.
 *
 * - createMetaCapi: server-side `CompleteRegistration` (Meta Conversions API) for a
 *   campaign-code signup, `event_id` = the claim id (the site's pixel sends no signup event).
 *   Off unless config.meta_capi_token and config.meta_pixel_id are set. No email or IP is
 *   sent. Never throws, never logs the token.
 * - createCampaignUndelegator: removes the signup RC delegation from campaign accounts
 *   created more than N days ago (`promo_undelegate_inactive_days`, 30) that have had no
 *   rewarded report, arena join or check-in in the last N days. Dry run unless
 *   config.promo_undelegate_live === true. Recorded on the claim (`undelegated_at`), once.
 * - buildPromoReport: per code/campaign per UTC day signups, arena joins and check-ins, plus
 *   suspicious clusters (same IP, same /24, numbered names). IPs are never in the output.
 *
 * Load-time safe: no config or DB access at require; everything comes in via deps.
 */

'use strict';

const crypto = require('crypto');
const { stepsReport } = require('./signup_steps');

const DAY_MS = 24 * 60 * 60 * 1000;
const META_GRAPH_VERSION = 'v24.0';
const CAPI_TIMEOUT_MS = 5000;
const DEFAULT_INACTIVE_DAYS = 30;
// RC delegation ops take a list of delegatees; keep each broadcast small
const UNDELEGATE_BATCH = 25;

const FBP_RE = /^fb\.[0-9]\.[0-9]{10,16}\.[0-9]{1,20}$/;
const FBC_RE = /^fb\.[0-9]\.[0-9]{10,16}\.[A-Za-z0-9_-]{1,500}$/;

/**
 * Did a hive-js broadcast go out? utils.delegateRC answers the Error object instead of
 * throwing, so only a result with a transaction id counts.
 */
function broadcastOk(r) {
	return !!(r && !(r instanceof Error) && r.id);
}

// ---- Meta Conversions API ------------------------------------------------------------------

/**
 * The CAPI request body (without the access token). Without `event_name` it is the signup
 * CompleteRegistration (custom_data from promo_code/campaign); other events bring their own
 * custom_data, event_time (seconds) and event_source_url.
 */
function capiPayload(ev, eventTimeSec, testEventCode) {
	const { event_id, promo_code, campaign, user_agent, fbp, fbc } = ev;
	// no email, phone or IP: only what the browser already shares with the pixel
	const user_data = {};
	if (typeof user_agent === 'string' && user_agent) user_data.client_user_agent = user_agent.slice(0, 512);
	if (typeof fbp === 'string' && FBP_RE.test(fbp)) user_data.fbp = fbp;
	if (typeof fbc === 'string' && FBC_RE.test(fbc)) user_data.fbc = fbc;
	let custom_data = ev.custom_data;
	if (!custom_data) {
		custom_data = { promo_code: String(promo_code || '') };
		if (typeof campaign === 'string' && campaign) custom_data.campaign = campaign;
	}
	const body = {
		data: [{
			event_name: ev.event_name || 'CompleteRegistration',
			event_time: Number.isInteger(ev.event_time) ? ev.event_time : eventTimeSec, event_id: String(event_id),
			action_source: 'website', event_source_url: ev.event_source_url || 'https://actifit.io/signup', user_data, custom_data,
		}],
	};
	if (typeof testEventCode === 'string' && testEventCode) body.test_event_code = testEventCode;
	return body;
}

function createMetaCapi({ getConfig, post, log = () => {}, now = Date.now }) {
	/** Resolves {sent, reason?}; never rejects. */
	async function send(ev) {
		const c = (getConfig && getConfig()) || {};
		const token = c.meta_capi_token;
		const pixel = String(c.meta_pixel_id || '');
		if (typeof token !== 'string' || !token || !/^[0-9]{5,20}$/.test(pixel)) return { sent: false, reason: 'off' };
		if (!ev || !ev.event_id) return { sent: false, reason: 'no_event_id' };
		const version = /^v[0-9]{1,3}\.[0-9]$/.test(c.meta_capi_graph_version || '') ? c.meta_capi_graph_version : META_GRAPH_VERSION;
		const url = 'https://graph.facebook.com/' + version + '/' + pixel + '/events';
		// the token goes in the body, never the URL, so no error or log line can carry it
		const body = Object.assign(capiPayload(ev, Math.floor(now() / 1000), c.meta_capi_test_event_code), { access_token: token });
		try {
			const res = await post(url, body, { timeout: CAPI_TIMEOUT_MS, headers: { 'Content-Type': 'application/json' } });
			const got = res && res.data && res.data.events_received;
			log('meta capi: ' + body.data[0].event_name + ' sent (events_received ' + (got !== undefined ? got : '?') + ')');
			return { sent: true };
		} catch (err) {
			const status = err && err.response && err.response.status;
			const metaErr = err && err.response && err.response.data && err.response.data.error;
			const detail = metaErr ? (metaErr.type || '') + ' ' + (metaErr.code || '') + ' ' + (metaErr.message || '') : (err && err.code) || 'network';
			log('meta capi: ' + body.data[0].event_name + ' failed (' + (status || 'no response') + '): ' + String(detail).split(token).join('[redacted]').slice(0, 300));
			return { sent: false, reason: 'error' };
		}
	}
	send.enabled = () => {
		const c = (getConfig && getConfig()) || {};
		return typeof c.meta_capi_token === 'string' && !!c.meta_capi_token && /^[0-9]{5,20}$/.test(String(c.meta_pixel_id || ''));
	};
	return send;
}

// ---- JoinChallenge for consented campaign accounts ------------------------------------------

const JOIN_WINDOW_DAYS = 30;
// Meta refuses events older than 7 days (a tailer catching up late)
const CAPI_MAX_EVENT_AGE_MS = 7 * DAY_MS;

/** What the signup keeps for later server events, only with the visitor's consent: no IP or email. */
function capiBrowserIds({ user_agent, fbp, fbc }) {
	const out = {};
	if (typeof user_agent === 'string' && user_agent) out.user_agent = user_agent.slice(0, 512);
	if (typeof fbp === 'string' && FBP_RE.test(fbp)) out.fbp = fbp;
	if (typeof fbc === 'string' && FBC_RE.test(fbc)) out.fbc = fbc;
	return out;
}

/**
 * Arena tailer hook (indexArenaOp opts.onJoined): a `JoinChallenge` CAPI event when an
 * account made with a CAMPAIGN code, whose signup consented to Meta cookies (the claim holds
 * `promo_capi`), joins a challenge within 30 days of signing up. Once per account and
 * challenge (unique marker in promo_capi_events), event_id random (never the public trx id). Nothing at all
 * (no DB read) while CAPI is off; one indexed lookup per join otherwise.
 */
function createJoinConversions({ getDb, send, log = () => {}, now = Date.now }) {
	return async function onJoined({ entity, challenge_id, trx_id, at }) {
		try {
			if (!send.enabled() || !entity || !challenge_id || !trx_id) return { sent: false, reason: 'off' };
			const t = at instanceof Date ? at : new Date(String(at).endsWith('Z') ? at : at + 'Z');
			// before any DB read: a tailer catching up on old blocks costs nothing
			if (!(now() - t.getTime() <= CAPI_MAX_EVENT_AGE_MS)) return { sent: false, reason: 'out_of_window' };
			const db = getDb();
			const claim = await db.collection('signup_claims').findOne(
				{ new_account: entity, promo_capi: { $exists: true } },
				{ projection: { promo_campaign: 1, promo_capi: 1, finalized_at: 1 } });
			if (!claim || !claim.promo_campaign) return { sent: false, reason: 'not_campaign' };
			const signedUp = claim.finalized_at instanceof Date ? claim.finalized_at.getTime() : NaN;
			if (!(t.getTime() - signedUp <= JOIN_WINDOW_DAYS * DAY_MS)) return { sent: false, reason: 'out_of_window' };
			// an opaque event id: a Hive trx id is public and would name the account to Meta
			const eventId = crypto.randomBytes(16).toString('hex');
			// claim the event first: a replay or restart never sends it twice
			try {
				await db.collection('promo_capi_events').insertOne({ _id: 'JoinChallenge:' + entity + ':' + challenge_id,
					event_id: eventId, at: new Date(now()) });
			} catch (err) {
				if (err && err.code === 11000) return { sent: false, reason: 'already_sent' };
				throw err;
			}
			return await send(Object.assign({}, claim.promo_capi, {
				event_name: 'JoinChallenge', event_id: eventId, event_time: Math.floor(t.getTime() / 1000),
				event_source_url: 'https://actifit.io/arena', custom_data: { challenge_id, campaign: claim.promo_campaign },
			}));
		} catch (err) {
			log('meta capi: JoinChallenge skipped: ' + (err && err.message));
			return { sent: false, reason: 'error' };
		}
	};
}

// kept until a join on day 30 can no longer be sent (Meta takes events up to 7 days old), then dropped
const CAPI_RETENTION_DAYS = JOIN_WINDOW_DAYS + 7;

/**
 * Data minimisation: removes the Meta browser ids (`promo_capi`) from claims whose signup is
 * older than the JoinChallenge window; they are never used after it. Resolves the count.
 */
async function purgeExpiredCapi(db, now = Date.now) {
	const r = await db.collection('signup_claims').updateMany(
		// promo_capi is only written on created promo claims; status+path use signup_status_path_finalized
		{ status: 'created', path: 'promo', finalized_at: { $lt: new Date(now() - CAPI_RETENTION_DAYS * DAY_MS) },
			promo_capi: { $exists: true } },
		{ $unset: { promo_capi: '' } });
	return (r && r.modifiedCount) || 0;
}

// ---- inactivity undelegation ---------------------------------------------------------------

const chainTs = (d) => d.toISOString().slice(0, 19); // Hive block time, no zone

/** Any sign of use since `since`: a rewarded report, an arena join or a routine check-in. */
async function activeSince(db, user, since) {
	if (await db.collection('token_transactions').findOne({ user, reward_activity: 'Post', date: { $gte: since } }, { projection: { _id: 1 } })) return true;
	// joined_at is the block time (a string), or a Date on older rows
	if (await db.collection('challenge_participants').findOne({ entity: user,
		$or: [{ joined_at: { $gte: since } }, { joined_at: { $gte: chainTs(since) } }] }, { projection: { _id: 1 } })) return true;
	return !!(await db.collection('routine_completions').findOne({ entity: user, at: { $gte: since } }, { projection: { _id: 1 } }));
}

function createCampaignUndelegator({ getDb, getConfig, stillDelegated, undelegate, log = () => {}, now = Date.now }) {
	async function run() {
		const c = (getConfig && getConfig()) || {};
		const live = c.promo_undelegate_live === true;
		const days = Number.isInteger(c.promo_undelegate_inactive_days) && c.promo_undelegate_inactive_days > 0
			? c.promo_undelegate_inactive_days : DEFAULT_INACTIVE_DAYS;
		const db = getDb();
		const claims = db.collection('signup_claims');
		const t = now();
		const since = new Date(t - days * DAY_MS);
		const rows = await claims.find({ path: 'promo', status: 'created', promo_campaign: { $type: 'string' }, delegated: true,
			finalized_at: { $lt: since }, undelegated_at: { $exists: false } }, { projection: { new_account: 1 } }).toArray();

		const out = { live, candidates: rows.length, inactive: 0, undelegated: 0, none_on_chain: 0, failed: 0 };
		const batch = [];
		for (const r of rows) {
			try {
				if (await activeSince(db, r.new_account, since)) continue;
				out.inactive++;
				if (!(await stillDelegated(r.new_account))) {
					// nothing (left) to take back: record it so it is not looked at again
					if (live) await claims.updateOne({ _id: r._id, undelegated_at: { $exists: false } },
						{ $set: { undelegated_at: new Date(t), undelegate_note: 'none_on_chain' } });
					out.none_on_chain++;
					continue;
				}
				batch.push(r);
			} catch (err) {
				out.failed++;
				log('promo undelegate: check failed for a claim: ' + (err && err.message));
			}
		}
		if (!live) {
			log('promo undelegate (dry run): ' + out.candidates + ' campaign signup(s) past ' + days + ' days, '
				+ out.inactive + ' inactive, ' + batch.length + ' would be undelegated'
				+ (batch.length ? ': ' + batch.map((r) => r.new_account).join(', ') : ''));
			return Object.assign(out, { would_undelegate: batch.map((r) => r.new_account) });
		}
		for (let i = 0; i < batch.length; i += UNDELEGATE_BATCH) {
			const part = batch.slice(i, i + UNDELEGATE_BATCH);
			try {
				const trx = await undelegate(part.map((r) => r.new_account));
				// a crash before this write only means the next run sees no delegation left
				await claims.updateMany({ _id: { $in: part.map((r) => r._id) }, undelegated_at: { $exists: false } },
					{ $set: { undelegated_at: new Date(t), undelegate_trx: trx ? String(trx) : null } });
				out.undelegated += part.length;
			} catch (err) {
				out.failed += part.length;
				log('promo undelegate: broadcast failed for ' + part.length + ' account(s): ' + (err && err.message));
			}
		}
		log('promo undelegate: ' + out.undelegated + ' undelegated, ' + out.none_on_chain + ' had none, ' + out.failed + ' failed');
		return out;
	}

	return { run };
}

// ---- report --------------------------------------------------------------------------------

const dayOf = (d) => new Date(d).toISOString().slice(0, 10);
const net24 = (ip) => (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip) ? ip.split('.').slice(0, 3).join('.') : null);

/**
 * Groups of accounts (within one code) that look like one person: same IP, same IPv4 /24
 * (2+ IPs), or the same name with a running number (name1, name2). IPs are replaced by labels.
 */
function findClusters(accounts) {
	const out = [];
	const groupBy = (fn) => {
		const m = new Map();
		for (const a of accounts) {
			const k = fn(a);
			if (k) m.set(k, (m.get(k) || []).concat([a]));
		}
		return [...m.values()].filter((g) => g.length >= 2);
	};
	groupBy((a) => (a.ip && a.ip !== 'unknown' ? a.ip : null)).forEach((g, i) =>
		out.push({ kind: 'same_ip', group: 'ip-' + (i + 1), accounts: g.map((a) => a.name).sort() }));
	groupBy((a) => net24(a.ip || '')).filter((g) => new Set(g.map((a) => a.ip)).size >= 2).forEach((g, i) =>
		out.push({ kind: 'same_net24', group: 'net-' + (i + 1), accounts: g.map((a) => a.name).sort() }));
	groupBy((a) => { const m = /^(.*[a-z.-])\d+$/.exec(a.name); return m ? m[1] : null; }).forEach((g) =>
		out.push({ kind: 'numbered_names', group: g[0].name.replace(/\d+$/, '') + '<n>', accounts: g.map((a) => a.name).sort() }));
	return out;
}

/**
 * @returns {{since, rows: Array<{day, campaign, code, signups, arena_joiners, arena_joins, checkins}>,
 *   clusters: Array<{campaign, code, kind, group, accounts}>,
 *   steps: Array<{day, campaign, code, <step>: count}>}} steps: signup_steps.js, page visits
 */
async function buildPromoReport(db, { days = 7, now = Date.now, campaign } = {}) {
	const since = new Date(Math.floor(now() / DAY_MS) * DAY_MS - (days - 1) * DAY_MS);
	const q = { path: 'promo', status: 'created', finalized_at: { $gte: since } };
	if (campaign) q.promo_campaign = campaign;
	const claims = await db.collection('signup_claims').find(q,
		{ projection: { new_account: 1, promo_id: 1, promo_code: 1, promo_campaign: 1, promo_ip: 1, finalized_at: 1 } }).toArray();
	// older claims carry only promo_id
	const missing = [...new Set(claims.filter((c) => !c.promo_code && c.promo_id !== undefined).map((c) => c.promo_id))];
	const codes = new Map((missing.length ? await db.collection('signup_promo_codes').find({ _id: { $in: missing } },
		{ projection: { code: 1, campaign: 1 } }).toArray() : []).map((p) => [String(p._id), p]));
	const names = claims.map((c) => c.new_account);
	const count = async (col, field) => {
		const m = new Map();
		if (!names.length) return m;
		const rows = await db.collection(col).find({ [field]: { $in: names } }, { projection: { [field]: 1 } }).toArray();
		for (const r of rows) m.set(r[field], (m.get(r[field]) || 0) + 1);
		return m;
	};
	const joins = await count('challenge_participants', 'entity');
	const checkins = await count('routine_completions', 'entity');

	const rows = new Map();
	const byCode = new Map();
	for (const c of claims) {
		const p = codes.get(String(c.promo_id)) || {};
		const code = c.promo_code || p.code || '?';
		const camp = c.promo_campaign || p.campaign || '';
		const key = camp + '|' + code + '|' + dayOf(c.finalized_at);
		const r = rows.get(key) || { day: dayOf(c.finalized_at), campaign: camp, code, signups: 0, arena_joiners: 0, arena_joins: 0, checkins: 0 };
		r.signups++;
		const j = joins.get(c.new_account) || 0;
		if (j) r.arena_joiners++;
		r.arena_joins += j;
		r.checkins += checkins.get(c.new_account) || 0;
		rows.set(key, r);
		const ck = camp + '|' + code;
		byCode.set(ck, (byCode.get(ck) || []).concat([{ name: c.new_account, ip: c.promo_ip }]));
	}
	const clusters = [];
	for (const [ck, accounts] of byCode) {
		const [camp, code] = ck.split('|');
		for (const cl of findClusters(accounts)) clusters.push(Object.assign({ campaign: camp, code }, cl));
	}
	const sorted = [...rows.values()].sort((a, b) => a.day.localeCompare(b.day) || a.campaign.localeCompare(b.campaign) || a.code.localeCompare(b.code));
	return { since: since.toISOString(), rows: sorted, clusters, steps: await stepsReport(db, { since, campaign }) };
}

module.exports = {
	broadcastOk, createMetaCapi, capiPayload, capiBrowserIds, createJoinConversions, purgeExpiredCapi, createCampaignUndelegator,
	buildPromoReport, findClusters, META_GRAPH_VERSION, CAPI_RETENTION_DAYS,
};
