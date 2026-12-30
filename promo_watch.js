/**
 * Campaign code watcher: looks at the signups of every live campaign code
 * (`signup_promo_codes`, source 'campaign') and pauses a code by itself when they look like
 * one person making many accounts. Runs on api2 every 10 minutes (app.js).
 *
 * Per code, over the last 24 hours (and never before `watch_after`):
 *   - `net` signups from one network (IPv4 /24, IPv6 /48): pause;
 *   - `numbered` names that differ only by a number at the end: pause;
 *   - half of the day's places (at least `burst_min`) within `burst_minutes`: alert, and pause
 *     when there is another, weaker sign too (a burst alone may be a good post);
 *   - of the last `join_sample` signups older than a day, fewer than `join_min` joined a
 *     challenge: alert.
 * The limits can be changed in the settings doc (`signup_with_keys`, field `promo_watch`).
 *
 * A pause sets `paused`, `paused_at`, `paused_reason` and `watch_after` on the code; its
 * daily_cap and entries stay as they are. Only a person takes it off, and `watch_after` keeps
 * the signups already looked at from pausing it again.
 *
 * Fails closed: each complete pass writes a heartbeat, and signup_with_keys.js hands out no
 * campaign signups while the last one is older than WATCH_STALE_MS.
 *
 * Mails name accounts and codes, never an IP. Load-time safe: every external effect comes in
 * via `deps`.
 */

'use strict';

const net = require('net');

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const SETTINGS_ID = 'signup_with_keys';
const STATE_COL = 'signup_watch_state';
const HEARTBEAT_ID = 'promo_watch';
const WATCH_STALE_MS = 60 * MINUTE_MS;
const DEFAULT_DAILY_CAP = 10; // for the burst share of a code without a daily_cap
const FAILING_RUNS_ALERT = 3; // half an hour: mailed before the heartbeat goes stale

const DEFAULT_LIMITS = Object.freeze({ net: 4, numbered: 3, burst_min: 5, burst_minutes: 30, join_sample: 10, join_min: 2 });

function limitsFrom(doc) {
	const own = (doc && doc.promo_watch) || {};
	const out = {};
	for (const [k, d] of Object.entries(DEFAULT_LIMITS)) out[k] = Number.isInteger(own[k]) && own[k] > 0 ? own[k] : d;
	return out;
}

/** The network an address belongs to (IPv4 /24, IPv6 /48), or null. Takes the stored rate-limit key ("2001:db8:1:200::/56") too. */
function networkOf(ip) {
	if (typeof ip !== 'string') return null;
	const addr = ip.split('/')[0].toLowerCase();
	const v4 = /^(?:::ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/.exec(addr);
	if (v4) return v4[1];
	if (!net.isIPv6(addr)) return null;
	const [head, tail] = addr.split('::');
	const left = head ? head.split(':') : [];
	const right = tail ? tail.split(':') : [];
	const groups = tail === undefined ? left : left.concat(Array(Math.max(0, 8 - left.length - right.length)).fill('0'), right);
	return groups.slice(0, 3).map((g) => parseInt(g, 16).toString(16)).join(':');
}

const stemOf = (name) => { const m = /^(.*[a-z.-])\d+$/.exec(name || ''); return m ? m[1] : null; };

/** The largest group of rows sharing a key. */
function largest(rows, keyOf) {
	const m = new Map();
	for (const r of rows) {
		const k = keyOf(r);
		if (k) m.set(k, (m.get(k) || []).concat([r]));
	}
	return [...m.values()].sort((a, b) => b.length - a.length)[0] || [];
}

/** The most rows finalized within any window of `ms`. */
function densest(rows, ms) {
	const t = rows.map((r) => r.finalized_at.getTime()).sort((a, b) => a - b);
	let best = 0;
	for (let i = 0, j = 0; j < t.length; j++) {
		while (t[j] - t[i] > ms) i++;
		best = Math.max(best, j - i + 1);
	}
	return best;
}

/**
 * What one code's signups say. Pure.
 * @param recent signups of the last 24 h: { new_account, promo_ip, finalized_at }
 * @param older  the newest signups older than 24 h, with `joined`
 * @returns {{ pause: string[], alerts: Array<{key, text}> }}
 */
function judge(recent, older, dailyCap, limits) {
	const pause = [];
	const alerts = [];
	const names = (rows) => rows.map((r) => '@' + r.new_account).join(', ');
	const sameNet = largest(recent, (r) => networkOf(r.promo_ip));
	const numbered = largest(recent, (r) => stemOf(r.new_account));
	if (sameNet.length >= limits.net) pause.push(sameNet.length + ' signups from one network in 24 hours: ' + names(sameNet));
	if (numbered.length >= limits.numbered) pause.push(numbered.length + ' numbered names in 24 hours: ' + names(numbered));

	const joined = older.filter((r) => r.joined).length;
	const fewJoins = older.length >= limits.join_sample && joined < limits.join_min;
	if (fewJoins) alerts.push({ key: 'joins', text: 'only ' + joined + ' of the last ' + older.length + ' signups older than a day joined a challenge' });

	const cap = Number.isInteger(dailyCap) && dailyCap > 0 ? dailyCap : DEFAULT_DAILY_CAP;
	const burst = densest(recent, limits.burst_minutes * MINUTE_MS);
	if (burst >= Math.max(limits.burst_min, Math.ceil(cap / 2))) {
		const text = burst + ' signups within ' + limits.burst_minutes + ' minutes';
		const also = [];
		if (fewJoins) also.push('few of the earlier signups joined a challenge');
		if (sameNet.length >= Math.max(2, limits.net - 1)) also.push(sameNet.length + ' came from one network');
		if (numbered.length >= Math.max(2, limits.numbered - 1)) also.push(numbered.length + ' have numbered names');
		if (also.length) pause.push(text + ', and ' + also.join(', '));
		else alerts.push({ key: 'burst', text });
	}
	return { pause, alerts };
}

function createPromoWatch(deps) {
	const now = deps.now || Date.now;
	const log = typeof deps.log === 'function' ? deps.log : () => {};
	let running = null;
	let failingRuns = 0;
	let failingMailed = false;
	const col = (name) => deps.getDb().collection(name);

	async function mail(subject, lines) {
		const to = (deps.getConfig() || {}).report_emails;
		if (!to || !to.length) { log('promo watch: no report_emails configured, not mailed: ' + subject); return false; }
		try {
			await deps.sendMail('[Actifit free signups] ' + subject, lines.join('\n') + '\n', to);
			return true;
		} catch (err) {
			log('promo watch: mail failed, will retry: ' + (err && err.message));
			return false;
		}
	}

	async function signupsOf(code, limits) {
		const t = now();
		const after = code.watch_after instanceof Date ? code.watch_after.getTime() : 0;
		const day = new Date(t - DAY_MS);
		const fields = { projection: { new_account: 1, promo_ip: 1, finalized_at: 1 } };
		const q = { promo_id: code._id, status: 'created' };
		const recent = await col('signup_claims').find(Object.assign({ finalized_at: { $gte: new Date(Math.max(t - DAY_MS, after)) } }, q), fields).toArray();
		const older = after >= day.getTime() ? [] : await col('signup_claims')
			.find(Object.assign({ finalized_at: { $gte: new Date(after), $lt: day } }, q), fields)
			.sort({ finalized_at: -1 }).limit(limits.join_sample).toArray();
		if (older.length) {
			const joined = new Set((await col('challenge_participants').find({ entity: { $in: older.map((r) => r.new_account) } },
				{ projection: { entity: 1 } }).toArray()).map((p) => p.entity));
			for (const r of older) r.joined = joined.has(r.new_account);
		}
		return { recent, older };
	}

	async function checkCode(code, limits, out) {
		const { recent, older } = await signupsOf(code, limits);
		const { pause, alerts } = judge(recent, older, code.daily_cap, limits);
		const label = code.code + (code.campaign ? ' (' + code.campaign + ')' : '');
		if (pause.length) {
			const at = new Date(now());
			const res = await col('signup_promo_codes').updateOne({ _id: code._id, paused: { $ne: true } },
				{ $set: { paused: true, paused_at: at, paused_reason: pause.join('; '), watch_after: at, pause_mail_pending: true } });
			if (res && res.modifiedCount) {
				out.paused.push(code.code);
				log('promo watch: PAUSED ' + label + ': ' + pause.join('; '));
			}
			return;
		}
		const told = code.watch_alerted || {};
		const due = alerts.filter((a) => !(told[a.key] instanceof Date && now() - told[a.key].getTime() < DAY_MS));
		if (!due.length) return;
		if (await mail('check code ' + label, ['The code still works. Please look at its signups:'].concat(due.map((a) => '- ' + a.text)))) {
			out.alerted.push(code.code);
			await col('signup_promo_codes').updateOne({ _id: code._id },
				{ $set: Object.fromEntries(due.map((a) => ['watch_alerted.' + a.key, new Date(now())])) });
		}
	}

	async function doRun() {
		const out = { checked: 0, paused: [], alerted: [], errors: 0 };
		try {
			const limits = limitsFrom(await col('settings').findOne({ _id: SETTINGS_ID }));
			const codes = await col('signup_promo_codes').find({ source: 'campaign', paused: { $ne: true },
				$or: [{ expires_at: { $exists: false } }, { expires_at: { $gt: new Date(now()) } }] }).toArray();
			for (const code of codes) {
				out.checked++;
				try { await checkCode(code, limits, out); } catch (err) {
					out.errors++;
					log('promo watch: check failed for ' + code.code + ': ' + (err && err.message));
				}
			}
			// told until a mail goes out, also after a restart
			for (const code of await col('signup_promo_codes').find({ pause_mail_pending: true }).toArray()) {
				if (await mail('code ' + code.code + ' is paused', ['No more accounts can be made with this code until a person switches it back on.',
					'Reason: ' + code.paused_reason])) {
					await col('signup_promo_codes').updateOne({ _id: code._id }, { $unset: { pause_mail_pending: '' } });
				}
			}
			// only a complete pass counts: campaign signups stop when this goes stale
			if (!out.errors) {
				await col(STATE_COL).updateOne({ _id: HEARTBEAT_ID }, { $set: { at: new Date(now()) } }, { upsert: true });
			}
		} catch (err) {
			out.errors++;
			log('promo watch failed: ' + (err && err.message));
		}
		failingRuns = out.errors ? failingRuns + 1 : 0;
		if (!out.errors) failingMailed = false;
		if (failingRuns >= FAILING_RUNS_ALERT && !failingMailed) {
			failingMailed = await mail('the watcher is failing', ['The campaign code check failed ' + failingRuns + ' times in a row.',
				'Free signups stop by themselves an hour after the last good check. See the api log.']);
		}
		return out;
	}

	/** One pass. Overlapping calls share the run in progress. Never throws. */
	function run() {
		if (!running) running = doRun().finally(() => { running = null; });
		return running;
	}

	return { run };
}

module.exports = { createPromoWatch, judge, networkOf, limitsFrom, DEFAULT_LIMITS, STATE_COL, HEARTBEAT_ID, WATCH_STALE_MS };
