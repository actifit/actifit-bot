/**
 * Routine (check-in) challenges: the once-only enrolment notice and the daily
 * check-in reminder (arena_notify.notifyRoutineChallenges).
 */

const { createMockDb } = require('./helpers/mock-db');
const arena = require('../arena');
const notify = require('../arena_notify');

const HOUR = 60 * 60 * 1000;
// 2026-12-10 is a Thursday. 18:30 UTC is inside the reminder slot, 10:00 is not.
const THU_EVENING = Date.parse('2026-12-10T18:30:00Z');
const THU_MORNING = Date.parse('2026-12-10T10:00:00Z');
const FRI_EVENING = Date.parse('2026-12-11T18:30:00Z');

const mobility = (over = {}) => ({
	id: 'def_mobility_14d@2026-12-07', parent_id: 'def_mobility_14d', state: 'active',
	title: '14-Day Mobility Challenge', origin_tier: 'official', visibility: 'public', participants_kind: 'user',
	window: { start: '2026-12-07T00:00:00.000Z', end: '2026-12-21T00:00:00.000Z' },
	scoring: { metric: 'routine_completion', rule: 'threshold', threshold: 10 },
	rewards: { afit: 0, badges: ['mobility_14d'] },
	...over,
});

const holdStrong = (over = {}) => ({
	id: 'def_hold_strong@2026-12-07', state: 'active', title: 'Hold Strong',
	origin_tier: 'official', visibility: 'public', participants_kind: 'user',
	window: { start: '2026-12-07T00:00:00.000Z', end: '2026-12-28T00:00:00.000Z' },
	scoring: { metric: 'routine_sessions', rule: 'threshold', threshold: 6 },
	schedule: { days: ['mon', 'wed', 'fri'], sessions: 9 },
	rewards: { afit: 0, badges: ['hold_strong'] },
	...over,
});

const part = (challenge_id, entity, extra = {}) => ({ challenge_id, entity, entity_kind: 'user', state: 'enrolled', ...extra });
const checkin = (challenge_id, entity, iso) => ({ challenge_id, entity, day: iso.slice(0, 10), at: new Date(iso) });

function recorder() {
	const sent = [];
	return { sent, hook: async (n) => { sent.push(n); return true; } };
}

function seed(challenges, participants, completions = []) {
	const db = createMockDb();
	db.collection('challenges').__seed(challenges);
	db.collection('challenge_participants').__seed(participants);
	db.collection('routine_completions').__seed(completions);
	return db;
}

const byType = (sent, type) => sent.filter((n) => n.type === type).map((n) => n.user).sort();

describe('checkinDays / checkinReminderDecision (pure)', () => {
	test('every window day for routine_completion, only scheduled weekdays for routine_sessions', () => {
		const days = notify.checkinDays(mobility());
		expect(days.length).toBe(14);
		expect(days[0]).toBe('2026-12-07');
		expect(days[13]).toBe('2026-12-20');
		expect(notify.checkinDays(holdStrong())).toEqual([
			'2026-12-07', '2026-12-09', '2026-12-11', '2026-12-14', '2026-12-16', '2026-12-18',
			'2026-12-21', '2026-12-23', '2026-12-25',
		]);
		expect(notify.checkinDays({ scoring: { metric: 'steps' }, window: mobility().window })).toEqual([]);
	});

	test('reminds a participant who still can make the badge and has not checked in', () => {
		expect(notify.checkinReminderDecision(mobility(), { now: THU_EVENING, completed: 0 }))
			.toEqual({ remind: true, remaining: 11 });
	});

	test('no reminder once checked in today', () => {
		expect(notify.checkinReminderDecision(mobility(), { now: THU_EVENING, completed: 3, checkedInToday: true }))
			.toMatchObject({ remind: false, reason: 'checked in today' });
	});

	test('no reminder on a day that is not a session', () => {
		expect(notify.checkinReminderDecision(holdStrong(), { now: THU_EVENING, completed: 2 }))
			.toMatchObject({ remind: false, reason: 'not a session day' });
		expect(notify.checkinReminderDecision(holdStrong(), { now: FRI_EVENING, completed: 2 }))
			.toMatchObject({ remind: true });
	});

	test('no reminder when the threshold is out of reach (remaining days include today)', () => {
		// 11 days left including today: 0 done can still make 10, -1 short cannot
		const tight = mobility({ scoring: { metric: 'routine_completion', threshold: 12 } });
		expect(notify.checkinReminderDecision(tight, { now: THU_EVENING, completed: 1 })).toMatchObject({ remind: true });
		expect(notify.checkinReminderDecision(tight, { now: THU_EVENING, completed: 0 }))
			.toMatchObject({ remind: false, reason: 'badge out of reach' });
		// Hold Strong on Fri 12-11: 7 sessions left incl today (11..25 Mon/Wed/Fri)
		expect(notify.checkinReminderDecision(holdStrong(), { now: FRI_EVENING, completed: 0 })).toMatchObject({ remind: true });
		expect(notify.checkinReminderDecision(holdStrong({ scoring: { metric: 'routine_sessions', threshold: 7 } }), { now: FRI_EVENING, completed: 0 }))
			.toMatchObject({ remind: true });
		expect(notify.checkinReminderDecision(holdStrong({ scoring: { metric: 'routine_sessions', threshold: 8 } }), { now: FRI_EVENING, completed: 0 }))
			.toMatchObject({ remind: false, reason: 'badge out of reach' });
		// no valid threshold: nobody can earn the badge (arena_rewards fails closed)
		expect(notify.checkinReminderDecision(mobility({ scoring: { metric: 'routine_completion' } }), { now: THU_EVENING }))
			.toMatchObject({ remind: false, reason: 'badge out of reach' });
	});

	test('no reminder after the last session day, nor outside the window', () => {
		// Hold Strong's last session is Fri 12-25; the window runs to Mon 12-28 00:00
		expect(notify.checkinReminderDecision(holdStrong(), { now: Date.parse('2026-12-26T18:30:00Z'), completed: 8 }))
			.toMatchObject({ remind: false, reason: 'after the last session' });
		expect(notify.checkinReminderDecision(mobility(), { now: Date.parse('2026-12-21T18:30:00Z'), completed: 9 }))
			.toMatchObject({ remind: false, reason: 'outside the window' });
		expect(notify.checkinReminderDecision(mobility({ state: 'settled' }), { now: THU_EVENING }))
			.toMatchObject({ remind: false, reason: 'not live' });
	});
});

describe('messages', () => {
	test('enrolment notice names an official public challenge', () => {
		expect(notify.enrolledMessage(mobility()))
			.toBe('You\'re in "14-Day Mobility Challenge". Do the routine and tap Check in each day.');
		expect(notify.enrolledMessage(holdStrong()))
			.toBe('You\'re in "Hold Strong". Do the routine and tap Check in each session day.');
	});

	test('a user-created challenge is never named', () => {
		const ch = mobility({ origin_tier: 'community', title: 'Verify your keys at evil.example' });
		expect(notify.enrolledMessage(ch)).toBe('You\'re in an Arena routine challenge. Do the routine and tap Check in each day.');
		expect(notify.checkinMessage(ch, { completed: 2 })).not.toMatch(/evil/);
	});

	test('reminder says how far along the user is', () => {
		expect(notify.checkinMessage(mobility(), { completed: 4 })).toBe(
			'You haven\'t checked in today for "14-Day Mobility Challenge". Do the routine and tap Check in before the day ends (00:00 UTC). You have 4 of the 10 days you need for the badge.');
		expect(notify.checkinMessage(holdStrong(), { completed: 2 })).toMatch(/You have 2 of the 6 session days you need for the badge\.$/);
	});

	test('no badge clause on a challenge without a badge', () => {
		expect(notify.checkinMessage(mobility({ rewards: { afit: 0, badges: [] } }), { completed: 4 }))
			.toBe('You haven\'t checked in today for "14-Day Mobility Challenge". Do the routine and tap Check in before the day ends (00:00 UTC).');
	});
});

describe('notifyRoutineChallenges: enrolment notice', () => {
	const roster = (cid) => [
		part(cid, 'alice', { via: 'enroll' }),   // carried over by the official enroll op
		part(cid, 'bob', { via: 'join' }),       // joined by their own op: knows already
		// older rows (no via) copied by one rollover enroll op: they share its trx_id
		part(cid, 'carol', { source: { trx_id: 'roll1', block_num: 1 } }),
		part(cid, 'frank', { source: { trx_id: 'roll1', block_num: 1 } }),
		// older row from the user's own join op: a trx of its own -> skipped
		part(cid, 'gina', { source: { trx_id: 'own-gina', block_num: 2 }, joined_at: '2026-12-08T10:00:00' }),
		part(cid, 'dave', { state: 'left' }),    // left: never
		part(cid, 'erin', { via: 'enroll' }),    // already checking in: knows already
	];

	test('sent once per (user, challenge), to carried-over players only', async () => {
		const cid = mobility().id;
		const db = seed([mobility()], roster(cid), [checkin(cid, 'erin', '2026-12-08T09:00:00Z')]);
		const r = recorder();
		const first = await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_MORNING });
		expect(first.enrolled).toBe(3);
		expect(byType(r.sent, notify.TYPE_ENROLLED)).toEqual(['alice', 'carol', 'frank']);
		expect(first.skipped['joined themselves']).toBe(2); // bob, gina
		const msg = r.sent.find((n) => n.user === 'alice');
		expect(msg).toMatchObject({ category: 'arena', url: 'https://actifit.io/arena/def_mobility_14d%402026-12-07' });
		expect(msg.details).toMatch(/^You're in "14-Day Mobility Challenge"/);
		// the morning run is outside the reminder slot
		expect(byType(r.sent, notify.TYPE_CHECKIN)).toEqual([]);

		const again = await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_MORNING + HOUR });
		expect(again.enrolled).toBe(0);
		expect(again.alreadySent).toBe(3);
		expect(r.sent.length).toBe(3);
	});

	test('the Mobility round 2 roster (four older rows copied by one rollover op) is told', async () => {
		const cid = mobility().id;
		const copied = { source: { trx_id: 'e3f0rollover', block_num: 111000000 }, joined_at: '2026-12-02T01:35:03' };
		const db = seed([mobility()], ['u1', 'u2', 'vevita', 'mynewtestsample'].map((u) => part(cid, u, copied)));
		const r = recorder();
		await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_MORNING });
		expect(byType(r.sent, notify.TYPE_ENROLLED)).toEqual(['mynewtestsample', 'u1', 'u2', 'vevita']);
	});

	test('an older carried roster of ONE is matched by its rollover stamp; a later self-join is not', async () => {
		const cid = mobility().id;
		const db = seed([mobility()], [
			part(cid, 'harry', { source: { trx_id: 'solo-roll', block_num: 5 }, joined_at: '2026-12-02T01:35:06' }),
			part(cid, 'ivan', { source: { trx_id: 'own-ivan', block_num: 9 }, joined_at: '2026-12-03T15:00:00' }),
		]);
		db.collection('challenge_resolutions').__seed([{
			challenge_id: 'def_mobility_14d@2026-11-23', recurred_to: cid,
			auto_enrolled_at: '2026-12-02T01:35:00.000Z', auto_enrolled_count: 1, auto_enroll_reason: 'carried forward',
		}]);
		const r = recorder();
		await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_MORNING });
		expect(byType(r.sent, notify.TYPE_ENROLLED)).toEqual(['harry']);
	});

	test('carriedOver (pure): via wins, then a shared trx, then the rollover stamp', () => {
		const rows = [
			{ entity: 'a', via: 'enroll', source: { trx_id: 't1' } },
			{ entity: 'b', via: 'join', source: { trx_id: 'x' } },
			{ entity: 'c', source: { trx_id: 'x' } }, // shares b's trx (can't happen on chain, but a shared trx is the evidence)
			{ entity: 'd', source: { trx_id: 'd1' }, joined_at: new Date('2026-12-02T01:40:00Z') },
			{ entity: 'e', source: { trx_id: 'e1' } },
		];
		expect([...notify.carriedOver(rows, [{ auto_enrolled_at: '2026-12-02T01:35:00Z', auto_enrolled_count: 3 }])].sort())
			.toEqual(['a', 'c', 'd']);
		// a carry-forward that enrolled nobody is no evidence
		expect([...notify.carriedOver(rows, [{ auto_enrolled_at: '2026-12-02T01:35:00Z', auto_enrolled_count: 0 }])].sort())
			.toEqual(['a', 'c']);
	});

	test('a duplicate-key error on the mark claim counts as already sent', async () => {
		const cid = mobility().id;
		const db = seed([mobility()], [part(cid, 'alice', { via: 'enroll' })]);
		const marks = db.collection(notify.MARKS);
		marks.updateOne = jest.fn(() => Promise.reject(Object.assign(new Error('E11000 duplicate key'), { code: 11000 })));
		const r = recorder();
		const res = await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_MORNING });
		expect(res).toMatchObject({ enrolled: 0, alreadySent: 1, failed: 0 });
		expect(r.sent).toEqual([]);
	});

	test('players carried into a new round by the enroll op are told; a self-joiner is not', async () => {
		const cid = mobility().id;
		const db = seed([mobility()], []);
		const chainOp = (signer, trx_id, body) => ({
			id: arena.ARENA_JSON_ID, json: JSON.stringify(body), required_posting_auths: [signer], required_auths: [],
			trx_id, block_num: 1, timestamp: '2026-12-07T01:00:00',
		});
		expect((await arena.indexArenaOp(db, chainOp('actifit', 't1', {
			op: 'enroll', v: 1, challenge_id: cid, entities: ['alice', 'carol'], reason: 'recurrence_carry_forward',
		}))).ok).toBe(true);
		expect((await arena.indexArenaOp(db, chainOp('bob', 't2', { op: 'join', v: 1, challenge_id: cid }))).ok).toBe(true);
		const rows = db.collection('challenge_participants').__data();
		expect(rows.find((p) => p.entity === 'alice').via).toBe('enroll');
		expect(rows.find((p) => p.entity === 'bob').via).toBe('join');

		const r = recorder();
		await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_MORNING });
		expect(byType(r.sent, notify.TYPE_ENROLLED)).toEqual(['alice', 'carol']);
	});

	test('step challenges, squads, short and ended challenges get nothing', async () => {
		const steps = mobility({ id: 'steps', scoring: { metric: 'steps' } });
		const squad = mobility({ id: 'squad', participants_kind: 'squad' });
		const short = mobility({ id: 'short', window: { start: '2026-12-10T00:00:00Z', end: '2026-12-11T00:00:00Z' } });
		const ended = mobility({ id: 'ended', window: { start: '2026-11-20T00:00:00Z', end: '2026-12-04T00:00:00Z' } });
		const db = seed([steps, squad, short, ended], ['steps', 'squad', 'short', 'ended'].map((c) => part(c, 'alice', { via: 'enroll' })));
		const r = recorder();
		await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_EVENING });
		expect(r.sent).toEqual([]);
	});

	test('notifications off (send returns false): nothing is remembered, so a later tick tries again', async () => {
		const cid = mobility().id;
		const db = seed([mobility()], [part(cid, 'alice', { via: 'enroll' })]);
		const off = await notify.notifyRoutineChallenges(db, { notify: async () => false, now: THU_MORNING });
		expect(off).toMatchObject({ enrolled: 0, notDelivered: 1 });
		expect(db.collection(notify.MARKS).__data()).toEqual([]);
		const r = recorder();
		await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_MORNING + HOUR });
		expect(byType(r.sent, notify.TYPE_ENROLLED)).toEqual(['alice']);
	});

	test('a send that throws is forgotten again and the run goes on', async () => {
		const cid = mobility().id;
		const db = seed([mobility()], [part(cid, 'alice', { via: 'enroll' }), part(cid, 'carol', { via: 'enroll' })]);
		const sent = [];
		const hook = async (n) => { if (n.user === 'alice') throw new Error('push down'); sent.push(n.user); return true; };
		const res = await notify.notifyRoutineChallenges(db, { notify: hook, now: THU_MORNING });
		expect(res).toMatchObject({ enrolled: 1, failed: 1 });
		expect(sent).toEqual(['carol']);
		expect(db.collection(notify.MARKS).__data().map((m) => m.user)).toEqual(['carol']);
	});

	test('does nothing without a notify hook (arena_notify_enabled: false)', async () => {
		const cid = mobility().id;
		const db = seed([mobility()], [part(cid, 'alice', { via: 'enroll' })]);
		expect(await notify.notifyRoutineChallenges(db, { notify: null, now: THU_EVENING }))
			.toEqual({ ok: false, reason: 'no notify hook' });
		expect(db.collection(notify.MARKS).__data()).toEqual([]);
	});
});

describe('notifyRoutineChallenges: daily check-in reminder', () => {
	test('reminds who has not checked in today; not who has', async () => {
		const cid = mobility().id;
		const db = seed([mobility()], [part(cid, 'alice', { via: 'join' }), part(cid, 'bob', { via: 'join' })], [
			checkin(cid, 'alice', '2026-12-10T07:00:00Z'),
			checkin(cid, 'bob', '2026-12-09T07:00:00Z'),
		]);
		const r = recorder();
		const res = await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_EVENING });
		expect(byType(r.sent, notify.TYPE_CHECKIN)).toEqual(['bob']);
		expect(res.skipped['checked in today']).toBe(1);
		const n = r.sent[0];
		expect(n).toMatchObject({ category: 'arena', url: notify.challengeUrl(cid) });
		expect(n.details).toMatch(/You have 1 of the 10 days/);
	});

	test('only in the evening slot (from arena_checkin_reminder_hour, default 18 UTC, until 23)', async () => {
		const cid = mobility().id;
		const db = seed([mobility()], [part(cid, 'bob', { via: 'join' })]);
		const r = recorder();
		await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_MORNING });
		await notify.notifyRoutineChallenges(db, { notify: r.hook, now: Date.parse('2026-12-10T23:15:00Z') });
		expect(r.sent).toEqual([]);
		await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_MORNING, reminderHour: 9 });
		expect(byType(r.sent, notify.TYPE_CHECKIN)).toEqual(['bob']);
	});

	test('skipped on a non-session day of a scheduled routine, sent on the next session day', async () => {
		const cid = holdStrong().id;
		const db = seed([holdStrong()], [part(cid, 'bob', { via: 'join' })]);
		const r = recorder();
		const thu = await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_EVENING });
		expect(r.sent).toEqual([]);
		expect(thu.skipped['not a session day']).toBe(1);
		await notify.notifyRoutineChallenges(db, { notify: r.hook, now: FRI_EVENING });
		expect(byType(r.sent, notify.TYPE_CHECKIN)).toEqual(['bob']);
	});

	test('skipped once the badge is out of reach', async () => {
		// 12-01 .. 12-14, threshold 10: on 12-10 five days are left, and 2 are done
		const ch = mobility({ id: 'late', window: { start: '2026-12-01T00:00:00Z', end: '2026-12-15T00:00:00Z' } });
		const db = seed([ch], [part('late', 'bob', { via: 'join' })], [
			checkin('late', 'bob', '2026-12-02T07:00:00Z'), checkin('late', 'bob', '2026-12-03T07:00:00Z'),
		]);
		const r = recorder();
		const res = await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_EVENING });
		expect(r.sent).toEqual([]);
		expect(res.skipped['badge out of reach']).toBe(1);
	});

	test('skipped after the last session day', async () => {
		const cid = holdStrong().id;
		const db = seed([holdStrong()], [part(cid, 'bob', { via: 'join' })]);
		const r = recorder();
		const res = await notify.notifyRoutineChallenges(db, { notify: r.hook, now: Date.parse('2026-12-26T18:30:00Z') });
		expect(r.sent).toEqual([]);
		expect(res.skipped['after the last session']).toBe(1);
	});

	test('skipped when notifications are disabled (no hook)', async () => {
		const cid = mobility().id;
		const db = seed([mobility()], [part(cid, 'bob', { via: 'join' })]);
		const res = await notify.notifyRoutineChallenges(db, { notify: undefined, now: THU_EVENING });
		expect(res.ok).toBe(false);
	});

	test('no second reminder the same day after a restart; a new one the next day', async () => {
		const cid = mobility().id;
		const db = seed([mobility()], [part(cid, 'bob', { via: 'join' })]);
		const r = recorder();
		await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_EVENING });
		// "restart": a fresh copy of the module, the same database
		let fresh;
		jest.isolateModules(() => { fresh = require('../arena_notify'); });
		const again = await fresh.notifyRoutineChallenges(db, { notify: r.hook, now: THU_EVENING + HOUR });
		expect(again.alreadySent).toBe(1);
		expect(byType(r.sent, notify.TYPE_CHECKIN)).toEqual(['bob']);
		await fresh.notifyRoutineChallenges(db, { notify: r.hook, now: FRI_EVENING });
		expect(byType(r.sent, notify.TYPE_CHECKIN)).toEqual(['bob', 'bob']);
	});

	test('a carried-over player told "You\'re in" today gets the first reminder tomorrow', async () => {
		const cid = mobility().id;
		const db = seed([mobility()], [part(cid, 'alice', { via: 'enroll' })]);
		const r = recorder();
		const res = await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_EVENING });
		expect(r.sent.map((n) => n.type)).toEqual([notify.TYPE_ENROLLED]);
		expect(res.skipped['enrolment notice sent today']).toBe(1);
		await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_EVENING + HOUR });
		expect(r.sent.map((n) => n.type)).toEqual([notify.TYPE_ENROLLED]);
		await notify.notifyRoutineChallenges(db, { notify: r.hook, now: FRI_EVENING });
		expect(r.sent.map((n) => n.type)).toEqual([notify.TYPE_ENROLLED, notify.TYPE_CHECKIN]);
	});

	test('no daily reminder on top of a closing-soon reminder sent today', async () => {
		const cid = mobility().id;
		const db = seed([mobility()], [part(cid, 'bob', { via: 'join' })]);
		db.collection('arena_events').__seed([{ type: 'window_closing', user: 'bob', challenge_id: cid, at: '2026-12-10T12:00:00.000Z' }]);
		const r = recorder();
		const res = await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_EVENING });
		expect(r.sent).toEqual([]);
		expect(res.skipped['closing reminder sent today']).toBe(1);
	});
});

describe('round 1 review follow-ups', () => {
	test('check-in marks get a TTL (expire_at), enrolment marks are kept', async () => {
		const cid = mobility().id;
		const db = seed([mobility()], [part(cid, 'alice', { via: 'enroll' }), part(cid, 'bob', { via: 'join' })]);
		await notify.notifyRoutineChallenges(db, { notify: recorder().hook, now: THU_EVENING });
		const marks = db.collection(notify.MARKS).__data();
		const enrolled = marks.find((m) => m.kind === 'enrolled');
		const checkin = marks.find((m) => m.kind === 'checkin');
		expect(enrolled.expire_at).toBeUndefined();
		expect(checkin.expire_at.getTime() - checkin.at.getTime()).toBe(60 * 24 * HOUR);
	});

	test('a sweep that runs past 23:00 (or midnight) stops sending "today" reminders', async () => {
		const cid = mobility().id;
		const db = seed([mobility()], [part(cid, 'bob', { via: 'join' }), part(cid, 'cara', { via: 'join' })]);
		const r = recorder();
		let t = Date.parse('2026-12-10T22:59:59Z');
		const hook = async (n) => { r.sent.push(n); t = Date.parse('2026-12-10T23:00:01Z'); return true; };
		const res = await notify.notifyRoutineChallenges(db, { notify: hook, now: Date.parse('2026-12-10T22:59:59Z'), clock: () => t });
		expect(byType(r.sent, notify.TYPE_CHECKIN)).toEqual(['bob']);
		expect(res.skipped['reminder window passed']).toBe(1);
	});

	test('a reminder hour that leaves no window is logged once', async () => {
		let fresh;
		jest.isolateModules(() => { fresh = require('../arena_notify'); });
		const db = seed([mobility()], []);
		const logs = [];
		await fresh.notifyRoutineChallenges(db, { notify: recorder().hook, now: THU_EVENING, reminderHour: 23, log: (m) => logs.push(m) });
		await fresh.notifyRoutineChallenges(db, { notify: recorder().hook, now: THU_EVENING, reminderHour: 23, log: (m) => logs.push(m) });
		expect(logs.filter((m) => /no check-in reminders/.test(m)).length).toBe(1);
	});

	test('closing-soon skips a routine player who already got today\'s check-in reminder', async () => {
		// a routine window ending 12-10 22:00 UTC (not midnight): reminder at 18:30, closing-soon after
		const ch = mobility({ window: { start: '2026-11-27T22:00:00.000Z', end: '2026-12-10T22:00:00.000Z' },
			scoring: { metric: 'routine_completion', threshold: 2 } });
		const db = seed([ch], [part(ch.id, 'bob', { via: 'join' })], [checkin(ch.id, 'bob', '2026-12-01T09:00:00Z')]);
		const r = recorder();
		await notify.notifyRoutineChallenges(db, { notify: r.hook, now: THU_EVENING });
		expect(byType(r.sent, notify.TYPE_CHECKIN)).toEqual(['bob']);
		const closing = await notify.notifyClosingSoon(db, { notify: r.hook, now: THU_EVENING + HOUR / 2 });
		expect(closing.notified).toBe(0);
		expect(r.sent.length).toBe(1);
	});
});
