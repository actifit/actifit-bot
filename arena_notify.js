/**
 * Challenge Engine — user-facing notifications (Trello #56, mobile phase 3).
 *
 * The engine already records lifecycle events in `arena_events` (§9). This module turns
 * the two worth interrupting someone for into real notifications — the inbox entry the
 * apps list plus a phone push — through an injected `notify` hook (app.js passes
 * utils.sendNotification), so this file stays config/Firebase-free and unit-testable:
 *
 *   - arena_results: a rewarded finisher's outcome, sent from the resolution sweep.
 *   - arena_closing: a joined multi-day challenge ends within a few hours and the user
 *     has not posted a report today. Sent at most once per (user, challenge); the
 *     `window_closing` arena event doubles as the dedupe record.
 *
 * Both skip challenges shorter than two days (Daily Focus closes and pays every day, so
 * either message would become a daily nag) and squad challenges (a squad id is not a
 * user who can receive a notification).
 *
 * Only OFFICIAL, PUBLIC challenges are named in the text. Any user can create a challenge,
 * and its title would otherwise arrive as an official-looking Actifit push (a phishing
 * vector); and the inbox is readable by username without login, so a non-public
 * challenge's title must not land there. Those get generic wording — the link still opens
 * the challenge.
 *
 * Every notification links to https://actifit.io/arena/<id>; the apps open their native
 * challenge screen for that URL and the web opens the page.
 */

'use strict';

const arenaApi = require('./arena_api');
const arenaVerify = require('./arena_verify'); // load-time safe; isSelfReportedMetric
const arena = require('./arena'); // load-time safe; chainTime

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const TYPE_RESULTS = 'arena_results';
const TYPE_CLOSING = 'arena_closing';
// The notifications settings category, so users can switch these off like any other.
const CATEGORY = 'arena';

function challengeUrl(id) {
	return 'https://actifit.io/arena/' + encodeURIComponent(id);
}

const MIN_WINDOW_MS = 2 * DAY;

/** Whether a challenge is one we notify about at all (see the header). */
function notifiable(ch, minWindowMs = MIN_WINDOW_MS) {
	if (!ch || (ch.participants_kind || 'user') !== 'user') return false;
	const start = Date.parse(ch.window && ch.window.start);
	const end = Date.parse(ch.window && ch.window.end);
	return Number.isFinite(start) && Number.isFinite(end) && end - start >= minWindowMs;
}

const MAX_TITLE_CHARS = 80;

/** The title to quote, or null when the challenge must not be named (see the header). */
function quotableTitle(ch) {
	if (!ch || ch.origin_tier !== 'official' || ch.visibility !== 'public') return null;
	const raw = typeof ch.title === 'string' && ch.title.trim() ? ch.title : ch.id;
	if (typeof raw !== 'string') return null;
	// eslint-disable-next-line no-control-regex
	const clean = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
	if (!clean) return null;
	return clean.length > MAX_TITLE_CHARS ? clean.slice(0, MAX_TITLE_CHARS - 1).trimEnd() + '…' : clean;
}

function formatAfit(n) {
	const v = Number(n) || 0;
	return Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/\.?0+$/, '');
}

/** "You finished #2 in "Weekly Step League" and earned 60 AFIT and the "X" badge." */
function resultsMessage(ch, { rank, afit, badges } = {}) {
	const prizes = [];
	if (Number(afit) > 0) prizes.push(formatAfit(afit) + ' AFIT');
	const named = (Array.isArray(badges) ? badges : []).filter((b) => typeof b === 'string' && b.trim());
	if (named.length === 1) prizes.push('the "' + named[0] + '" badge');
	else if (named.length > 1) prizes.push(named.length + ' badges');
	const earned = prizes.length ? ' and earned ' + prizes.join(' and ') : '';
	const title = quotableTitle(ch);
	const where = title ? '"' + title + '"' : 'an Arena challenge';
	return Number.isInteger(rank) && rank > 0
		? 'You finished #' + rank + ' in ' + where + earned + '.'
		: 'Results are in for ' + where + ': you earned ' + (prizes.join(' and ') || 'a reward') + '.';
}

function closingMessage(ch, hoursLeft) {
	const h = Math.max(1, Math.round(hoursLeft));
	const title = quotableTitle(ch);
	return (title ? '"' + title + '"' : 'An Arena challenge you joined') + ' ends in about ' + h
		+ (h === 1 ? ' hour' : ' hours') + '. '
		+ (arenaVerify.isSelfReportedMetric(ch && ch.scoring && ch.scoring.metric)
			? 'Check in today so your routine counts.'
			: 'Post today\'s report so your activity counts.');
}

/** Sends one arena_results notification per rewarded finisher. Never throws. */
async function notifyResults(ch, rewards, rankByEntity, opts = {}) {
	const notify = typeof opts.notify === 'function' ? opts.notify : null;
	const log = typeof opts.log === 'function' ? opts.log : () => {};
	if (!notify || !notifiable(ch)) return 0;
	let sent = 0;
	for (const rw of Array.isArray(rewards) ? rewards : []) {
		if (!rw || !rw.entity) continue;
		const badges = Array.isArray(rw.badges) ? rw.badges : [];
		if (!(Number(rw.afit) > 0 || badges.length > 0)) continue;
		try {
			const delivered = await notify({
				user: rw.entity,
				type: TYPE_RESULTS,
				category: CATEGORY,
				details: resultsMessage(ch, { rank: rankByEntity && rankByEntity.get(rw.entity), afit: rw.afit, badges }),
				url: challengeUrl(ch.id),
			});
			if (delivered !== false) sent++;
		} catch (e) {
			log(`arena notify: results for ${rw.entity} on ${ch.id} failed: ${e && e.message}`);
		}
	}
	return sent;
}

/**
 * Reminds participants of joined multi-day challenges that close within `hoursBefore`
 * and who have not posted a verified report today (UTC). Idempotent per (user,
 * challenge) via the `window_closing` arena event.
 */
async function notifyClosingSoon(db, opts = {}) {
	const notify = typeof opts.notify === 'function' ? opts.notify : null;
	const log = typeof opts.log === 'function' ? opts.log : () => {};
	if (!notify) return { ok: false, reason: 'no notify hook' };
	const nowMs = Number.isFinite(opts.now) ? opts.now : Date.now();
	const hoursBefore = Number.isFinite(opts.hoursBefore) && opts.hoursBefore > 0 ? opts.hoursBefore : 12;
	const minWindowMs = Number.isFinite(opts.minWindowDays) && opts.minWindowDays > 0 ? opts.minWindowDays * DAY : MIN_WINDOW_MS;
	const maxPerRun = Number.isInteger(opts.maxPerRun) && opts.maxPerRun > 0 ? opts.maxPerRun : 500;
	const dayStart = new Date(nowMs);
	dayStart.setUTCHours(0, 0, 0, 0);

	const challenges = await db.collection('challenges').find({ state: { $in: ['open', 'active'] } }).toArray();
	// sendNotification returns false (no throw) both when the user opted out and when the
	// inbox insert failed, so "not delivered" is all we can honestly report.
	let notified = 0, alreadySent = 0, postedToday = 0, notDelivered = 0;
	for (const ch of challenges) {
		if (!notifiable(ch, minWindowMs)) continue;
		const end = Date.parse(ch.window.end);
		if (end <= nowMs || end - nowMs > hoursBefore * HOUR) continue;
		// A scheduled routine (routine_sessions) refuses check-ins off its weekdays, so
		// "check in today" would be wrong advice on a non-session last day (Hold Strong
		// ends on a Sunday).
		if (ch.scoring && ch.scoring.metric === 'routine_sessions' && !arenaVerify.isScheduledDay(ch.schedule, nowMs)) continue;

		const parts = (await db.collection(arenaApi.COLLECTIONS.PARTICIPANTS).find({ challenge_id: ch.id }).toArray())
			.filter((p) => p && p.entity && p.state !== 'left');
		if (!parts.length) continue;
		// Two queries per challenge, not two per participant: who was already reminded,
		// and who already posted today (their activity is in — nothing to act on).
		const reminded = new Set((await db.collection(arenaApi.COLLECTIONS.EVENTS)
			.find({ type: 'window_closing', challenge_id: ch.id }).toArray()).map((e) => e.user));
		// A routine player already sent today's check-in reminder needs no second push.
		const checkinReminded = arenaVerify.isSelfReportedMetric(ch.scoring && ch.scoring.metric)
			? new Set((await db.collection(MARKS).find({ kind: MARK_CHECKIN, challenge_id: ch.id, day: dayStart.toISOString().slice(0, 10) })
				.toArray()).map((m) => m.user))
			: new Set();
		// For a self-reported routine challenge "done today" means a check-in for THIS
		// challenge today, not a step post.
		const posted = arenaVerify.isSelfReportedMetric(ch.scoring && ch.scoring.metric)
			? new Set((await db.collection(arenaVerify.COLLECTIONS.ROUTINE_COMPLETIONS)
				.find({ challenge_id: ch.id, entity: { $in: parts.map((p) => p.entity) }, day: dayStart.toISOString().slice(0, 10) })
				.toArray()).map((c) => c.entity))
			: new Set((await db.collection('verified_posts')
				.find({ author: { $in: parts.map((p) => p.entity) }, date: { $gte: dayStart } }, { projection: { author: 1 } })
				.toArray()).map((v) => v.author));

		for (const p of parts) {
			if (notified >= maxPerRun) return { ok: true, notified, alreadySent, postedToday, notDelivered, capped: true };
			if (reminded.has(p.entity) || checkinReminded.has(p.entity)) { alreadySent++; continue; }
			if (posted.has(p.entity)) { postedToday++; continue; }

			const hoursLeft = (end - nowMs) / HOUR;
			try {
				// Record first: a failed push must not turn into a reminder on every tick.
				// Without the record there is no dedupe, so don't send at all.
				const rec = await arenaApi.emitEvent(db, {
					type: 'window_closing', user: p.entity, challenge_id: ch.id,
					data: { hours_left: Math.round(hoursLeft) }, at: new Date(nowMs).toISOString(),
				});
				if (!rec || !rec.ok) {
					log(`arena notify: could not record closing reminder for ${p.entity} on ${ch.id}: ${rec && rec.reason}`);
					continue;
				}
				const delivered = await notify({
					user: p.entity,
					type: TYPE_CLOSING,
					category: CATEGORY,
					details: closingMessage(ch, hoursLeft),
					url: challengeUrl(ch.id),
				});
				if (delivered === false) notDelivered++;
				else notified++;
			} catch (e) {
				log(`arena notify: closing reminder for ${p.entity} on ${ch.id} failed: ${e && e.message}`);
			}
		}
	}
	return { ok: true, notified, alreadySent, postedToday, notDelivered };
}

// ---- routine challenges: enrolment notice + daily check-in reminder ---------
//
// A routine challenge (self-reported check-ins: routine_completion / routine_sessions)
// only works if its players remember to tap Check in on each day that counts, and a
// player carried into a new round by the official `enroll` op (autoEnrollRecurrences)
// never did anything to join it. So:
//
//   - arena_enrolled: "You're in <title>", ONCE per (user, challenge), to a participant
//     of an open/active routine challenge who was CARRIED in by the official `enroll`
//     op (the round rollover, autoEnrollRecurrences) and has not checked in on it yet.
//     Someone who joined by their own `join` op knows already. See carriedOver().
//   - arena_checkin: a reminder on a day that counts (every day, or the schedule's
//     weekdays for routine_sessions) to a participant who has not checked in today,
//     a few hours before the UTC day ends. At most once per (user, challenge, UTC day),
//     never once the badge threshold is out of reach, never after the last session day.
//
// Both are deduped by a row in arena_notify_marks (unique on kind+challenge+user+day),
// claimed BEFORE sending, so a crash after the send can never repeat it, and released
// again when the send fails or the user has notifications off (as badge_claims.js does),
// so nothing is lost and a later tick tries again. Check-in marks expire after
// CHECKIN_MARK_TTL_DAYS (TTL index); enrolment marks are kept, so a notice never repeats.

const TYPE_ENROLLED = 'arena_enrolled';
const TYPE_CHECKIN = 'arena_checkin';
const MARKS = 'arena_notify_marks';
const MARK_ENROLLED = 'enrolled';
const MARK_CHECKIN = 'checkin';
// The reminder goes out from this UTC hour on (the day ends at 00:00 UTC) and not in
// the last hour, when it would come too late to act on.
const DEFAULT_REMINDER_HOUR = 18;
const REMINDER_LAST_HOUR = 23;
const CHECKIN_MARK_TTL_DAYS = 60;
// An enroll op lands in the block right after the rollover sweep broadcasts it; a row
// whose block time falls this close after the sweep's carry-forward stamp came from it.
const CARRY_MATCH_BEFORE_MS = 5 * 60 * 1000;
const CARRY_MATCH_AFTER_MS = 60 * 60 * 1000;

// Mongo hands back BSON Dates, the indexer writes ISO strings (and Hive block times
// without a trailing Z, which are UTC): one parser for all three.
function toMs(x) {
	if (x instanceof Date) return x.getTime();
	if (typeof x !== 'string' || !x) return NaN;
	return arena.chainTime(x).getTime();
}

const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * The UTC days ('YYYY-MM-DD', ascending) on which a check-in counts: every day the
 * window overlaps, or only the scheduled weekdays for routine_sessions (the same days
 * checkinStatus reports as sessions). Pure.
 */
function checkinDays(ch) {
	const metric = ch && ch.scoring && ch.scoring.metric;
	if (!arenaVerify.isSelfReportedMetric(metric)) return [];
	if (metric === 'routine_sessions') return arenaVerify.scheduledDays(ch.schedule, ch.window);
	const start = Date.parse(ch.window && ch.window.start);
	const end = Date.parse(ch.window && ch.window.end);
	if (!(start < end)) return [];
	const out = [];
	for (let t = Math.floor(start / DAY) * DAY, i = 0; t < end && i < 400; t += DAY, i++) out.push(dayKey(t));
	return out;
}

/** Minimum completed days for the badge; null when none is valid (nobody can earn it,
 *  as arena_rewards.badgePrizes fails closed). */
function badgeThreshold(ch) {
	const t = ch && ch.scoring && ch.scoring.threshold;
	return Number.isInteger(t) && t >= 1 ? t : null;
}

/**
 * Whether to send today's check-in reminder to one participant. Pure.
 * @param ch the challenge
 * @param {object} s { now, completed (days counted so far), checkedInToday }
 * @returns {{ remind: boolean, reason?: string, remaining?: number }}
 */
function checkinReminderDecision(ch, { now, completed = 0, checkedInToday = false } = {}) {
	if (!ch || !arenaVerify.isSelfReportedMetric(ch.scoring && ch.scoring.metric)) return { remind: false, reason: 'not a routine challenge' };
	if (!['open', 'active'].includes(ch.state)) return { remind: false, reason: 'not live' };
	const start = Date.parse(ch.window && ch.window.start);
	const end = Date.parse(ch.window && ch.window.end);
	if (!(start < end) || now < start || now >= end) return { remind: false, reason: 'outside the window' };
	const days = checkinDays(ch);
	const today = dayKey(now);
	if (!days.length || today > days[days.length - 1]) return { remind: false, reason: 'after the last session' };
	if (!days.includes(today)) return { remind: false, reason: 'not a session day' };
	if (checkedInToday) return { remind: false, reason: 'checked in today' };
	const threshold = badgeThreshold(ch);
	const remaining = days.filter((d) => d >= today).length; // today included
	if (threshold === null || (Number(completed) || 0) + remaining < threshold) return { remind: false, reason: 'badge out of reach' };
	return { remind: true, remaining };
}

/**
 * The entities of one challenge's roster that the round rollover carried in. Pure.
 *
 * Rows indexed since `via` exists say so ('enroll' = carried, 'join' = their own op).
 * Older rows carry no marker, so evidence decides, never absence:
 *   - one `enroll` op enrols a whole roster chunk, so its trx_id is SHARED by several
 *     rows of the challenge, while a user's own `join` is one op for one account;
 *   - a carried roster of one: the row's block time (joined_at) falls right after the
 *     rollover's carry-forward stamp (challenge_resolutions.auto_enrolled_at with
 *     recurred_to = this challenge and auto_enrolled_count > 0).
 * Anything else (a lone trx, no matching carry-forward) is treated as a self-join.
 * @param parts participant rows (not left)
 * @param carries resolution rows { auto_enrolled_at, auto_enrolled_count } that rolled into it
 */
function carriedOver(parts, carries = []) {
	const byTrx = new Map();
	for (const p of parts) {
		const trx = p.source && p.source.trx_id;
		if (trx) byTrx.set(trx, (byTrx.get(trx) || 0) + 1);
	}
	const stamps = carries.filter((c) => Number(c.auto_enrolled_count) > 0).map((c) => toMs(c.auto_enrolled_at)).filter(Number.isFinite);
	const out = new Set();
	for (const p of parts) {
		if (p.via === 'enroll') { out.add(p.entity); continue; }
		if (p.via) continue; // 'join'
		const trx = p.source && p.source.trx_id;
		if (trx && byTrx.get(trx) > 1) { out.add(p.entity); continue; }
		const t = toMs(p.joined_at);
		if (Number.isFinite(t) && stamps.some((s) => t >= s - CARRY_MATCH_BEFORE_MS && t <= s + CARRY_MATCH_AFTER_MS)) out.add(p.entity);
	}
	return out;
}

function sessionWord(ch) {
	return ch && ch.scoring && ch.scoring.metric === 'routine_sessions' ? 'session day' : 'day';
}

/** "You're in "14-Day Mobility Challenge". Do the routine and tap Check in each day." */
function enrolledMessage(ch) {
	const title = quotableTitle(ch);
	return 'You\'re in ' + (title ? '"' + title + '"' : 'an Arena routine challenge')
		+ '. Do the routine and tap Check in each ' + sessionWord(ch) + '.';
}

function hasBadge(ch) {
	const b = ch && ch.rewards && ch.rewards.badges;
	return Array.isArray(b) && b.some((x) => typeof x === 'string' && x.trim());
}

function checkinMessage(ch, { completed = 0 } = {}) {
	const title = quotableTitle(ch);
	const threshold = badgeThreshold(ch);
	const progress = threshold && hasBadge(ch) ? ' You have ' + Math.min(Number(completed) || 0, threshold) + ' of the ' + threshold
		+ ' ' + sessionWord(ch) + (threshold === 1 ? '' : 's') + ' you need for the badge.' : '';
	return 'You haven\'t checked in today for ' + (title ? '"' + title + '"' : 'your Arena routine challenge')
		+ '. Do the routine and tap Check in before the day ends (00:00 UTC).' + progress;
}

/** Claim a dedupe mark. true = ours to send; false = already sent (or being sent). */
async function claimMark(db, mark) {
	try {
		const r = await db.collection(MARKS).updateOne(
			{ kind: mark.kind, challenge_id: mark.challenge_id, user: mark.user, day: mark.day },
			{ $setOnInsert: { ...mark, at: new Date(mark.at), ...(mark.kind === MARK_CHECKIN
				? { expire_at: new Date(new Date(mark.at).getTime() + CHECKIN_MARK_TTL_DAYS * DAY) } : {}) } },
			{ upsert: true });
		return !!(r && r.upsertedCount);
	} catch (e) {
		if (e && e.code === 11000) return false;
		throw e;
	}
}

async function releaseMark(db, mark) {
	await db.collection(MARKS).deleteOne({ kind: mark.kind, challenge_id: mark.challenge_id, user: mark.user, day: mark.day });
}

/** The unique index the marks rely on under concurrency, and the TTL that drops old
 *  check-in marks (only rows with expire_at: enrolment marks stay). Idempotent. */
async function ensureNotifyIndexes(db) {
	const c = db.collection(MARKS);
	if (typeof c.createIndex !== 'function') return;
	await c.createIndex({ kind: 1, challenge_id: 1, user: 1, day: 1 }, { unique: true });
	await c.createIndex({ expire_at: 1 }, { expireAfterSeconds: 0 });
}

/** Claim, send, and release the mark again unless delivered. Returns 'sent' | 'dup' | 'undelivered' | 'failed'. */
async function sendOnce(db, notify, mark, message, log) {
	if (!(await claimMark(db, mark))) return 'dup';
	let delivered;
	try {
		delivered = await notify(message);
	} catch (e) {
		log(`arena notify: ${mark.kind} for ${mark.user} on ${mark.challenge_id} failed: ${e && e.message}`);
		await releaseMark(db, mark).catch(() => {});
		return 'failed';
	}
	// false: notifications switched off, or the inbox write failed. Forgotten again, so a
	// later tick tries again (and sends nothing while they stay off).
	if (delivered === false) {
		await releaseMark(db, mark).catch(() => {});
		return 'undelivered';
	}
	return 'sent';
}

// Logged once per process, not every tick.
let warnedEmptyWindow = false;

/**
 * One pass over the live routine challenges: enrolment notices always, check-in
 * reminders from `reminderHour` UTC until 23:00. Safe to run every aggregation tick.
 * @param {object} opts { notify, now, clock, reminderHour, maxPerRun, log }
 *   clock: () => ms, read again before each reminder (default: `now` fixed, else Date.now)
 */
async function notifyRoutineChallenges(db, opts = {}) {
	const notify = typeof opts.notify === 'function' ? opts.notify : null;
	const log = typeof opts.log === 'function' ? opts.log : () => {};
	if (!notify) return { ok: false, reason: 'no notify hook' };
	const nowMs = Number.isFinite(opts.now) ? opts.now : Date.now();
	const reminderHour = Number.isInteger(opts.reminderHour) && opts.reminderHour >= 0 && opts.reminderHour < 24
		? opts.reminderHour : DEFAULT_REMINDER_HOUR;
	const maxPerRun = Number.isInteger(opts.maxPerRun) && opts.maxPerRun > 0 ? opts.maxPerRun : 500;
	const hour = new Date(nowMs).getUTCHours();
	const reminderSlot = hour >= reminderHour && hour < REMINDER_LAST_HOUR;
	if (reminderHour >= REMINDER_LAST_HOUR && !warnedEmptyWindow) {
		warnedEmptyWindow = true;
		log(`arena notify: arena_checkin_reminder_hour ${reminderHour} leaves no time before ${REMINDER_LAST_HOUR}:00 UTC, so no check-in reminders are sent`);
	}
	const clock = typeof opts.clock === 'function' ? opts.clock : (Number.isFinite(opts.now) ? () => opts.now : Date.now);
	const today = dayKey(nowMs);
	// A long sweep can cross midnight or the 23:00 cut-off: "today" must still be today.
	const stillToday = () => {
		const t = clock();
		return dayKey(t) === today && new Date(t).getUTCHours() < REMINDER_LAST_HOUR;
	};
	const at = new Date(nowMs).toISOString();

	await ensureNotifyIndexes(db).catch((e) => log('arena notify: marks index: ' + (e && e.message)));

	const summary = { ok: true, enrolled: 0, reminded: 0, alreadySent: 0, notDelivered: 0, failed: 0, skipped: {} };
	const skip = (reason) => { summary.skipped[reason] = (summary.skipped[reason] || 0) + 1; };
	const tally = (r, key) => {
		if (r === 'sent') summary[key]++;
		else if (r === 'dup') summary.alreadySent++;
		else if (r === 'undelivered') summary.notDelivered++;
		else summary.failed++;
	};

	const challenges = await db.collection('challenges').find({ state: { $in: ['open', 'active'] } }).toArray();
	for (const ch of challenges) {
		if (!arenaVerify.isSelfReportedMetric(ch && ch.scoring && ch.scoring.metric)) continue;
		if (!notifiable(ch)) continue;
		if (Date.parse(ch.window.end) <= nowMs) continue;
		const parts = (await db.collection(arenaApi.COLLECTIONS.PARTICIPANTS).find({ challenge_id: ch.id }).toArray())
			.filter((p) => p && typeof p.entity === 'string' && p.entity && p.state !== 'left');
		if (!parts.length) continue;

		// Every check-in on this challenge by its participants, in ONE read.
		const startMs = Date.parse(ch.window.start);
		const endMs = Date.parse(ch.window.end);
		const rowsBy = new Map();
		for (const c of await db.collection(arenaVerify.COLLECTIONS.ROUTINE_COMPLETIONS)
			.find({ challenge_id: ch.id, entity: { $in: parts.map((p) => p.entity) } }).toArray()) {
			const t = toMs(c.at);
			if (!(t >= startMs && t <= endMs)) continue;
			if (!rowsBy.has(c.entity)) rowsBy.set(c.entity, []);
			rowsBy.get(c.entity).push({ date: c.at });
		}
		// A closing-soon reminder sent today already says "check in today".
		const closingToday = reminderSlot ? new Set((await db.collection(arenaApi.COLLECTIONS.EVENTS)
			.find({ type: 'window_closing', challenge_id: ch.id }).toArray())
			.filter((e) => String(e.at).slice(0, 10) === today) // emitEvent stores an ISO string
			.map((e) => e.user)) : new Set();
		// Told "You're in" today already: one push a day is enough, the reminder starts tomorrow.
		const enrolledToday = reminderSlot ? new Set((await db.collection(MARKS)
			.find({ kind: MARK_ENROLLED, challenge_id: ch.id }).toArray())
			.filter((m) => Number.isFinite(toMs(m.at)) && dayKey(toMs(m.at)) === today).map((m) => m.user)) : new Set();
		// Who the round rollover carried in (the only ones told "You're in").
		const carried = carriedOver(parts, await db.collection(arenaApi.COLLECTIONS.RESOLUTIONS)
			.find({ recurred_to: ch.id }).toArray());

		for (const p of parts) {
			if (summary.enrolled + summary.reminded >= maxPerRun) { summary.capped = true; return summary; }
			const rows = rowsBy.get(p.entity) || [];
			const url = challengeUrl(ch.id);

			// 1. Enrolment notice: not for a player who joined by their own op or has
			//    already checked in here (they clearly know they are in).
			let toldNow = false;
			if (!carried.has(p.entity)) skip('joined themselves');
			else if (rows.length) skip('already checking in');
			else {
				const r = await sendOnce(db, notify,
					{ kind: MARK_ENROLLED, challenge_id: ch.id, user: p.entity, day: null, at },
					{ user: p.entity, type: TYPE_ENROLLED, category: CATEGORY, details: enrolledMessage(ch), url }, log);
				tally(r, 'enrolled');
				toldNow = r === 'sent';
			}

			// 2. Today's check-in reminder.
			if (!reminderSlot) continue;
			if (toldNow || enrolledToday.has(p.entity)) { skip('enrolment notice sent today'); continue; }
			const score = arenaVerify.computeWindowScore(rows, ch.scoring, ch.schedule);
			const decision = checkinReminderDecision(ch, {
				now: nowMs, completed: score.total,
				checkedInToday: score.per_day.some((d) => d.day === today && d.value > 0),
			});
			if (!decision.remind) { skip(decision.reason); continue; }
			if (closingToday.has(p.entity)) { skip('closing reminder sent today'); continue; }
			if (!stillToday()) { skip('reminder window passed'); continue; }
			tally(await sendOnce(db, notify,
				{ kind: MARK_CHECKIN, challenge_id: ch.id, user: p.entity, day: today, at },
				{ user: p.entity, type: TYPE_CHECKIN, category: CATEGORY, details: checkinMessage(ch, { completed: score.total }), url }, log), 'reminded');
		}
	}
	return summary;
}

module.exports = {
	TYPE_RESULTS,
	TYPE_CLOSING,
	CATEGORY,
	challengeUrl,
	quotableTitle,
	resultsMessage,
	closingMessage,
	notifyResults,
	notifyClosingSoon,
	TYPE_ENROLLED,
	TYPE_CHECKIN,
	MARKS,
	DEFAULT_REMINDER_HOUR,
	checkinDays,
	checkinReminderDecision,
	enrolledMessage,
	checkinMessage,
	carriedOver,
	ensureNotifyIndexes,
	notifyRoutineChallenges,
};
