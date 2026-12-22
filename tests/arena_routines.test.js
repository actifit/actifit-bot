/**
 * Trello #203: routine content served by the bot (GET /arena/routines/:id) and the
 * scheduled routine metric `routine_sessions` (check-ins only on scheduled UTC
 * weekdays, e.g. Hold Strong: Mon/Wed/Fri, 12 sessions, finish = 10). Badge-only.
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createMockDb } = require('./helpers/mock-db');
const arena = require('../arena');
const api = require('../arena_api');
const jobs = require('../arena_jobs');
const verify = require('../arena_verify');
const routines = require('../arena_routines');
const { registerArenaRoutes } = require('../arena_routes');

const HOLD = () => api.routineContests(Date.parse('2026-12-06T00:00:00Z')).find((c) => c.id === 'def_hold_strong');
const HOPS = () => api.routineContests(Date.parse('2026-12-21T00:00:00Z')).find((c) => c.id === 'def_hops_28d');

const validRoutine = (over = {}) => ({
	id: 'test_v1', version: 1, title: 'Test routine', minutes: 10, default_level: 'standard',
	art: { base: 'https://actifit.io/img/arena/moves/' },
	levels: { standard: { moves: [{ key: 'plank', name: 'Plank', dose: { type: 'hold', value: 30, sets: 3, rest_s: 30 }, cues: ['Elbows under shoulders'] }] } },
	...over,
});

describe('routine content files', () => {
	test('every file in arena_routines/ is valid and named after its id', () => {
		const files = fs.readdirSync(routines.ROUTINES_DIR).filter((f) => f.endsWith('.json'));
		expect(files.length).toBeGreaterThan(0);
		for (const f of files) {
			const r = JSON.parse(fs.readFileSync(path.join(routines.ROUTINES_DIR, f), 'utf8'));
			expect({ file: f, ...routines.validateRoutine(r) }).toEqual({ file: f, valid: true, errors: [] });
			expect(f).toBe(r.id + '.json');
		}
		expect(routines.loadAll().problems).toEqual([]);
	});

	test('mobility_v1 carries the same five moves the clients bundle today', () => {
		const m = routines.getRoutine('mobility_v1').body;
		expect(m.levels.standard.moves.map((x) => x.key)).toEqual(
			['couch-knee-drop', 'figure4-hip-thrust', 'seated-windshield-wipers', 'couch-hip-lift', 'tabletop-kicks']);
		expect(m.levels.standard.moves[0].dose).toEqual({ type: 'reps', value: 20, per_side: true });
	});

	test('hold_strong_v1 is fully translated into every app language, cue for cue', () => {
		// Android values-* (pt-rBR falls back to pt, zh-rCN to zh) plus the website's fr/ja/pl/ru; iOS ships a subset. A client
		// keeps a level in English unless every move has name, focus and cues, so all must be whole.
		const h = routines.getRoutine('hold_strong_v1').body;
		expect(Object.keys(h.i18n).sort()).toEqual(['ar', 'de', 'es', 'fr', 'hi', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'tr', 'uk', 'yo', 'zh']);
		for (const [lang, t] of Object.entries(h.i18n)) {
			expect([lang, !!t.title && !!t.safety]).toEqual([lang, true]);
			for (const mv of h.levels.standard.moves) {
				const mt = t.moves[mv.key];
				expect([lang, mv.key, !!mt.name && !!mt.focus, mt.cues.length]).toEqual([lang, mv.key, true, mv.cues.length]);
			}
			// numbers in the text match the doses
			expect(t.moves['doorway-push'].cues[5]).toMatch(/45[\s\S]*60/);
		}
	});

	test('hold_strong_v1 carries the four art keys and the doses decided 2026-12-08', () => {
		const h = routines.getRoutine('hold_strong_v1').body;
		const keys = ['push-up-hold', 'split-squat-hold', 'doorway-push', 'hollow-body-hold'];
		expect(Object.keys(h.levels)).toEqual(['easy', 'standard', 'hard']);
		expect(h.default_level).toBe('standard');
		const hold = { easy: 20, standard: 25, hard: 40 };
		const push = { easy: 3, standard: 4, hard: 5 };
		for (const lvl of Object.keys(h.levels)) {
			const moves = h.levels[lvl].moves;
			expect(moves.map((x) => x.key)).toEqual(keys);
			for (const mv of moves) {
				expect(mv.dose.type).toBe('hold');
				expect(mv.dose.value).toBe(mv.key === 'doorway-push' ? push[lvl] : hold[lvl]);
				expect(mv.dose.sets).toBe(mv.key === 'doorway-push' ? 5 : 4);
				// rest confirmed 2026-12-08: 30 s between hold sets, 45 s between pushes, 45 s on Hard for push-up and hollow
				const longRest = mv.key === 'doorway-push' || (lvl === 'hard' && ['push-up-hold', 'hollow-body-hold'].includes(mv.key));
				expect(mv.dose.rest_s).toBe(longRest ? 45 : 30);
			}
			// split squat is held on each leg; the others are not
			expect(moves.map((x) => !!x.dose.per_side)).toEqual([false, true, false, false]);
		}
		for (const k of keys) expect(h.art.moves[k].loop).toBe('https://actifit.io/img/arena/moves/' + k + '.webp');
		const cues = (k) => h.levels.standard.moves.find((x) => x.key === k).cues.join(' ');
		expect(cues('doorway-push')).toMatch(/backs of your wrists outward/);
		expect(cues('doorway-push')).toMatch(/Try to lift your arms out to the sides; the door frame stops them/);
		expect(cues('hollow-body-hold')).toMatch(/lower back.*into the floor/);
		expect(cues('doorway-push')).toMatch(/High blood pressure\? Push at about half effort/);
	});
});

describe('validateRoutine', () => {
	test('accepts a hold routine with sets, rest and a translation', () => {
		expect(routines.validateRoutine(validRoutine({ i18n: { es: { title: 'Rutina', moves: { plank: { name: 'Plancha', cues: ['Codos'] } } } } })).valid).toBe(true);
	});

	test('rejects bad shapes', () => {
		const bad = [
			validRoutine({ id: 'Bad Id' }),
			validRoutine({ version: 0 }),
			validRoutine({ art: { base: 'http://insecure/' } }),
			validRoutine({ default_level: 'hard' }),
			validRoutine({ levels: { extreme: validRoutine().levels.standard } }),
			validRoutine({ levels: { standard: { moves: [] } } }),
			validRoutine({ levels: { standard: { moves: [{ key: 'p', name: 'P', dose: { type: 'hold', value: 601 }, cues: [] }] } } }),
			validRoutine({ levels: { standard: { moves: [{ key: 'p', name: 'P', dose: { type: 'jump', value: 1 }, cues: [] }] } } }),
			validRoutine({ levels: { standard: { moves: [{ key: 'p', name: 'P', dose: { type: 'reps', value: 2.5 }, cues: [] }] } } }),
			validRoutine({ levels: { standard: { moves: [{ key: 'p', name: 'P', dose: { type: 'reps', value: 5 }, cues: [] }, { key: 'p', name: 'Q', dose: { type: 'reps', value: 5 }, cues: [] }] } } }),
			validRoutine({ i18n: { 'not a lang': {} } }),
			validRoutine({ i18n: { es: { moves: { plank: { cues: 'one string' } } } } }),
			null,
		];
		for (const r of bad) expect(routines.validateRoutine(r).valid).toBe(false);
	});

	test('served routine adds explicit art URLs for every move', () => {
		const s = routines.servedRoutine(validRoutine());
		expect(s.art.moves.plank).toEqual({
			still: 'https://actifit.io/img/arena/moves/plank.svg',
			loop: 'https://actifit.io/img/arena/moves/plank.webp',
			loop_sm: 'https://actifit.io/img/arena/moves/plank-sm.webp',
		});
		expect(s.i18n).toEqual({});
	});

	test('an invalid or misnamed file is skipped and reported, never served', () => {
		const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'routines-'));
		fs.writeFileSync(path.join(dir, 'test_v1.json'), JSON.stringify(validRoutine()));
		fs.writeFileSync(path.join(dir, 'other.json'), JSON.stringify(validRoutine()));
		fs.writeFileSync(path.join(dir, 'broken.json'), '{');
		const { routines: map, problems } = routines.loadAll(dir);
		expect([...map.keys()]).toEqual(['test_v1']);
		expect(problems).toHaveLength(2);
	});
});

describe('GET /arena/routines/:id', () => {
	const app = express();
	registerArenaRoutes(app, () => createMockDb());

	test('200 with the routine, cache headers and an ETag; 304 when unchanged', async () => {
		const r = await request(app).get('/arena/routines/mobility_v1');
		expect(r.status).toBe(200);
		expect(r.body.id).toBe('mobility_v1');
		expect(r.headers['cache-control']).toBe('public, max-age=300');
		expect(r.headers.etag).toMatch(/^"[0-9a-f]{16}"$/);
		const again = await request(app).get('/arena/routines/mobility_v1').set('If-None-Match', r.headers.etag);
		expect(again.status).toBe(304);
	});

	test('404 for an unknown or malformed id (no path tricks)', async () => {
		for (const id of ['nope_v9', '..%2Fpackage', 'MOBILITY_V1']) {
			expect((await request(app).get('/arena/routines/' + id)).status).toBe(404);
		}
	});
});

describe('weekly schedule helpers', () => {
	const MWF = { days: ['mon', 'wed', 'fri'] };
	test('Hold Strong window holds 12 Mon/Wed/Fri sessions, Jan 4 to Jan 29', () => {
		const d = verify.scheduledDays(MWF, { start: '2027-01-04T00:00:00Z', end: '2027-02-01T00:00:00Z' });
		expect(d).toHaveLength(12);
		expect(d[0]).toBe('2027-01-04');
		expect(d[11]).toBe('2027-01-29');
	});
	test('a window that starts mid-day still includes that day', () => {
		expect(verify.scheduledDays(MWF, { start: '2027-01-04T15:00:00Z', end: '2027-01-07T00:00:00Z' })).toEqual(['2027-01-04', '2027-01-06']);
	});
	test('invalid schedules', () => {
		for (const s of [null, {}, { days: [] }, { days: ['mon', 'mon'] }, { days: ['monday'] }, { days: 'mon' }]) {
			expect(verify.isValidSchedule(s)).toBe(false);
			expect(verify.isScheduledDay(s, '2027-01-04T10:00:00Z')).toBe(false);
		}
	});
	test('scoring counts scheduled days only, and the streak runs across sessions', () => {
		const rec = (d) => ({ date: new Date(`${d}T10:00:00Z`) });
		const s = verify.computeWindowScore(
			[rec('2027-01-04'), rec('2027-01-05'), rec('2027-01-06'), rec('2027-01-08'), rec('2027-01-11'), rec('2027-01-15')],
			{ metric: 'routine_sessions' }, MWF);
		expect(s.total).toBe(5); // Tue 5th never counts
		expect(s.streak).toBe(4); // Mon 4 → Wed 6 → Fri 8 → Mon 11; Wed 13 missed
	});
});

describe('routine_sessions challenges (ingest)', () => {
	const op = (body, signer = 'actifit') => ({
		id: arena.ARENA_JSON_ID, json: JSON.stringify(body),
		required_posting_auths: [signer], required_auths: [],
		trx_id: `t_${body.id || body.challenge_id}_${signer}_${body.op}_${Math.random()}`, block_num: 1, timestamp: '2026-12-06T00:00:00',
	});

	test('def_hold_strong validates: official, free, badge-only, 10 of 12 Mon/Wed/Fri', () => {
		const h = HOLD();
		expect(arena.validateArenaOp(h)).toEqual({ valid: true, errors: [] });
		expect(h).toMatchObject({
			scoring: { metric: 'routine_sessions', rule: 'threshold', threshold: 10 },
			routine_id: 'hold_strong_v1', schedule: { days: ['mon', 'wed', 'fri'], sessions: 12 },
			rewards: { afit: 0, badges: ['hold_strong'] }, badge_rule: 'all', origin_tier: 'official',
		});
		expect(h.how_it_works).toMatch(/https:\/\/actifit\.io\/arena\/def_hold_strong/);
		expect(h.how_it_works).toMatch(/update the app/);
		expect(h.how_it_works.length).toBeLessThanOrEqual(2000);
		for (const k of ['tagline', 'how_it_works', 'prize_summary']) expect(h[k]).not.toMatch(/AFIT|merit/i);
	});

	test('rules: routine + schedule needed, session count must match, threshold within it, no AFIT', () => {
		const h = HOLD();
		const errs = (o) => arena.validateArenaOp({ ...h, ...o }).errors.join(' ');
		expect(errs({ routine_id: undefined })).toMatch(/needs a routine_id/);
		expect(errs({ routine_id: 'Hold Strong' })).toMatch(/routine_id must be/);
		expect(errs({ schedule: undefined })).toMatch(/needs schedule.days/);
		expect(errs({ schedule: { days: ['mon', 'xyz'], sessions: 12 } })).toMatch(/needs schedule.days/);
		expect(errs({ schedule: { days: ['mon', 'wed', 'fri'], sessions: 14 } })).toMatch(/must equal the scheduled days in the window \(12\)/);
		expect(errs({ scoring: { metric: 'routine_sessions', rule: 'threshold', threshold: 13 } })).toMatch(/more than the 12 scheduled sessions/);
		expect(errs({ rewards: { afit: 5, badges: ['hold_strong'] } })).toMatch(/self-reported and may not carry an AFIT prize/);
	});

	test('schedule and routine_id are refused on the wrong metrics', () => {
		const h = HOLD();
		expect(arena.validateArenaOp({ ...h, scoring: { metric: 'routine_completion', rule: 'threshold', threshold: 10 } }).errors.join(' '))
			.toMatch(/schedule is only for the routine_sessions metric/);
		const steps = { ...h, scoring: { metric: 'activity_count', rule: 'max' }, schedule: undefined, rewards: null };
		expect(arena.validateArenaOp(steps).errors.join(' ')).toMatch(/routine_id is only for routine/);
		// routine_completion may name a routine (e.g. mobility_v1) without a schedule
		const [mob] = api.routineContests(Date.parse('2026-12-06T00:00:00Z'));
		expect(arena.validateArenaOp({ ...mob, routine_id: 'mobility_v1' }).valid).toBe(true);
	});

	test('ingest stores routine_id and only the whitelisted schedule fields', async () => {
		const db = createMockDb();
		const body = { ...HOLD(), schedule: { days: ['mon', 'wed', 'fri'], sessions: 12, evil: { $where: 'x' } } };
		expect((await arena.indexArenaOp(db, op(body))).ok).toBe(true);
		const ch = await db.collection('challenges').findOne({ id: 'def_hold_strong' });
		expect(ch.routine_id).toBe('hold_strong_v1');
		expect(ch.schedule).toEqual({ days: ['mon', 'wed', 'fri'], sessions: 12 });
	});

	test('check-ins count on Mon/Wed/Fri only (block time, UTC)', async () => {
		const db = createMockDb();
		expect((await arena.indexArenaOp(db, op(HOLD()))).ok).toBe(true);
		db.collection('challenge_participants').__seed([{ challenge_id: 'def_hold_strong', entity: 'bob', state: 'enrolled', flags: [] }]);
		const checkin = (ts) => arena.indexArenaOp(db, { ...op({ op: 'checkin', v: 1, challenge_id: 'def_hold_strong' }, 'bob'), timestamp: ts });
		expect(await checkin('2027-01-04T23:59:00')).toMatchObject({ ok: true, day: '2027-01-04' }); // Mon
		expect(await checkin('2027-01-05T10:00:00')).toMatchObject({ ok: false, reason: 'not a scheduled session day' }); // Tue
		expect(await checkin('2027-01-10T10:00:00')).toMatchObject({ ok: false, reason: 'not a scheduled session day' }); // Sun
		expect(await checkin('2027-01-06T00:00:01')).toMatchObject({ ok: true, day: '2027-01-06' }); // Wed
		expect(await db.collection('routine_completions').find({}).toArray()).toHaveLength(2);
	});

	test('a routine_sessions challenge stored without a schedule takes no check-ins (fails closed)', async () => {
		const db = createMockDb();
		db.collection('challenges').__seed([{ id: 'x', state: 'active', scoring: { metric: 'routine_sessions', rule: 'threshold', threshold: 1 },
			window: { start: '2027-01-04T00:00:00Z', end: '2027-02-01T00:00:00Z' } }]);
		db.collection('challenge_participants').__seed([{ challenge_id: 'x', entity: 'bob', state: 'enrolled', flags: [] }]);
		const r = await arena.indexArenaOp(db, { ...op({ op: 'checkin', v: 1, challenge_id: 'x' }, 'bob'), timestamp: '2027-01-04T10:00:00' });
		expect(r).toMatchObject({ ok: false, reason: 'not a scheduled session day' });
	});
});

describe('routine_sessions check-in status', () => {
	function seed() {
		const db = createMockDb();
		const h = HOLD();
		db.collection('challenges').__seed([{ id: 'def_hold_strong', origin_tier: 'official', created_by: 'actifit', state: 'active', scoring: h.scoring, window: h.window, schedule: h.schedule }]);
		db.collection('challenge_participants').__seed([{ challenge_id: 'def_hold_strong', entity: 'bob', state: 'enrolled' }]);
		db.collection('routine_completions').__seed(['2027-01-04', '2027-01-06', '2027-01-08', '2027-01-11'].map((d) =>
			({ challenge_id: 'def_hold_strong', entity: 'bob', day: d, at: new Date(`${d}T09:00:00Z`) })));
		return db;
	}

	test('on a Tuesday: 4 of 12 done, next session Wednesday, 8 left', async () => {
		const st = await api.checkinStatus(seed(), 'def_hold_strong', 'bob', { now: Date.parse('2027-01-12T12:00:00Z') });
		expect(st).toMatchObject({
			days_completed: 4, sessions_completed: 4, sessions_total: 12, sessions_remaining: 8,
			scheduled_today: false, next_session: '2027-01-13', streak: 4,
			schedule: { days: ['mon', 'wed', 'fri'], sessions: 12 },
		});
	});

	test('on a session day it counts today; after the end nothing is left; before the start nothing is today', async () => {
		const db = seed();
		expect(await api.checkinStatus(db, 'def_hold_strong', 'bob', { now: Date.parse('2027-01-13T08:00:00Z') }))
			.toMatchObject({ scheduled_today: true, sessions_remaining: 8, next_session: '2027-01-15' });
		expect(await api.checkinStatus(db, 'def_hold_strong', 'bob', { now: Date.parse('2027-01-29T08:00:00Z') }))
			.toMatchObject({ scheduled_today: true, sessions_remaining: 1, next_session: null });
		expect(await api.checkinStatus(db, 'def_hold_strong', 'bob', { now: Date.parse('2027-02-01T00:00:00Z') }))
			.toMatchObject({ scheduled_today: false, sessions_remaining: 0, next_session: null });
		expect(await api.checkinStatus(db, 'def_hold_strong', 'bob', { now: Date.parse('2027-01-02T08:00:00Z') }))
			.toMatchObject({ scheduled_today: false, sessions_remaining: 12, next_session: '2027-01-04' });
	});

	test('a routine_completion challenge has no schedule fields (unchanged)', async () => {
		const db = createMockDb();
		db.collection('challenges').__seed([{ id: 'mob', state: 'active', scoring: { metric: 'routine_completion', rule: 'max' },
			window: { start: '2026-08-01T00:00:00Z', end: '2026-08-15T00:00:00Z' } }]);
		const st = await api.checkinStatus(db, 'mob', 'bob', { now: Date.parse('2026-08-05T00:00:00Z') });
		expect(st).not.toHaveProperty('sessions_total');
		expect(st).not.toHaveProperty('next_session');
	});
});

describe('Hold Strong is a one-off; recurring routine challenges keep routine + schedule', () => {
	test('def_hold_strong never rolls', () => {
		// As indexed (official, signed by @actifit), so only the Series cadence stops it.
		expect(jobs.nextOccurrence({ ...HOLD(), origin_tier: 'official', created_by: 'actifit', state: 'settled' }, Date.parse('2027-02-02T00:00:00Z'))).toBeNull();
		// The code definition decides the cadence: a document claiming Monthly still does not roll.
		expect(jobs.nextOccurrence({ ...HOLD(), origin_tier: 'official', created_by: 'actifit', state: 'settled', recurrence: 'Monthly' }, Date.parse('2027-02-02T00:00:00Z'))).toBeNull();
	});

	test('a rolled scheduled challenge keeps routine_id and recounts its sessions for the new window', () => {
		// No live routine contest recurs, so define one: rolled rounds come from the
		// code definitions (arena_api.officialContests), never the stored document.
		const realDefs = api.officialContests(0);
		const spy = jest.spyOn(api, 'officialContests').mockReturnValue([...realDefs, { ...HOLD(), id: 'def_routine_monthly', recurrence: 'Monthly' }]);
		const ch = { id: 'def_routine_monthly', origin_tier: 'official', created_by: 'actifit', state: 'settled' };
		ch.window = { start: '2027-01-04T00:00:00.000Z', end: '2027-02-01T00:00:00.000Z', tz: 'UTC' };
		const next = jobs.nextOccurrence(ch, Date.parse('2027-02-01T00:00:01Z'));
		spy.mockRestore();
		expect(next.routine_id).toBe('hold_strong_v1');
		expect(next.schedule.days).toEqual(['mon', 'wed', 'fri']);
		expect(next.schedule.sessions).toBe(verify.scheduledDays(next.schedule, next.window).length);
		expect(arena.validateArenaOp(next).valid).toBe(true);
	});
});

describe('broadcast refuses a routine challenge whose content is missing', () => {
	afterEach(() => jest.restoreAllMocks());
	test('def_hold_strong is refused until arena_routines/hold_strong_v1.json exists', () => {
		const now = Date.parse('2026-12-06T00:00:00Z');
		jest.spyOn(routines, 'hasRoutine').mockReturnValue(false);
		const r = api.selectBroadcastContests(['--only', 'def_hold_strong'], now);
		expect(r).toMatchObject({ ok: false });
		expect(r.error).toMatch(/routine content missing for def_hold_strong \(arena_routines\/hold_strong_v1\.json\)/);
		routines.hasRoutine.mockReturnValue(true);
		expect(api.selectBroadcastContests(['--only', 'def_hold_strong'], now).contests.map((c) => c.id)).toEqual(['def_hold_strong']);
	});

	test('with the real hold_strong_v1.json in place, def_hold_strong can be broadcast', () => {
		expect(routines.hasRoutine('hold_strong_v1')).toBe(true);
		expect(api.selectBroadcastContests(['--only', 'def_hold_strong'], Date.parse('2026-12-06T00:00:00Z')).ok).toBe(true);
	});

	test('a contest without routine_id is unaffected', () => {
		expect(api.selectBroadcastContests(['--only', 'def_mobility_14d'], Date.parse('2026-12-06T00:00:00Z')).ok).toBe(true);
	});
});

describe('review fixes (#210 round 1)', () => {
	test('no "check in today" reminder on a non-session last day (Hold Strong ends on a Sunday)', async () => {
		const notifyMod = require('../arena_notify');
		const h = HOLD();
		const seedDb = (window) => {
			const db = createMockDb();
			db.collection('challenges').__seed([{ id: 'def_hold_strong', created_by: 'actifit', state: 'active', title: 'Hold Strong', origin_tier: 'official', visibility: 'public',
				scoring: h.scoring, schedule: h.schedule, window }]);
			db.collection('challenge_participants').__seed([{ challenge_id: 'def_hold_strong', entity: 'bob', state: 'enrolled' }]);
			return db;
		};
		const sent = [];
		const hook = async (u, m) => { sent.push(m); return true; };
		const sunday = await notifyMod.notifyClosingSoon(seedDb(h.window), { notify: hook, now: Date.parse('2027-01-31T18:00:00Z') });
		expect(sunday.notified).toBe(0);
		// a window that closes on a session day still reminds
		const wedEnd = { start: '2027-01-04T00:00:00.000Z', end: '2027-01-28T00:00:00.000Z', tz: 'UTC' };
		const wed = await notifyMod.notifyClosingSoon(seedDb(wedEnd), { notify: hook, now: Date.parse('2027-01-27T18:00:00Z') });
		expect(wed.notified).toBe(1);
	});

	test('a window with no scheduled days, or longer than 366 days, is refused', () => {
		const h = HOLD();
		const noDays = { ...h, window: { start: '2027-01-05T00:00:00Z', end: '2027-01-07T00:00:00Z' }, schedule: { days: ['fri'], sessions: 0 },
			scoring: { metric: 'routine_sessions', rule: 'threshold', threshold: 1 } };
		expect(arena.validateArenaOp(noDays).errors.join(' ')).toMatch(/no scheduled session days/);
		const long = { ...h, window: { start: '2027-01-04T00:00:00Z', end: '2028-03-01T00:00:00Z' } };
		expect(arena.validateArenaOp(long).errors.join(' ')).toMatch(/at most 366 days/);
	});

	test('before a window that opens later today, today is the next session', async () => {
		const db = createMockDb();
		const h = HOLD();
		db.collection('challenges').__seed([{ id: 'x', state: 'open', scoring: h.scoring, schedule: h.schedule,
			window: { start: '2027-01-06T10:00:00Z', end: '2027-02-01T00:00:00Z' } }]);
		const st = await api.checkinStatus(db, 'x', 'bob', { now: Date.parse('2027-01-06T09:00:00Z') });
		expect(st).toMatchObject({ scheduled_today: false, next_session: '2027-01-06' });
	});

	test('a check-in at exactly window.end is refused even on a scheduled day', async () => {
		const db = createMockDb();
		const r = await verify.recordCompletion(db, { challengeId: 'x', entity: 'bob', window: { start: '2027-01-04T00:00:00Z', end: '2027-01-08T00:00:00Z' },
			at: new Date('2027-01-08T00:00:00Z'), schedule: { days: ['fri'] } });
		expect(r).toMatchObject({ ok: false, reason: 'outside challenge window' });
	});

	test('arena_write.buildCreateOp keeps routine_id and schedule', () => {
		const op = require('../arena_write').buildCreateOp({ id: 'c', type: 'daily_focus', routine_id: 'r_v1', schedule: { days: ['mon'], sessions: 1 } });
		expect(op).toMatchObject({ routine_id: 'r_v1', schedule: { days: ['mon'], sessions: 1 } });
		expect(require('../arena_write').buildCreateOp({ id: 'c' })).not.toHaveProperty('routine_id');
	});
});

describe('Daily Hops (Web 1 #219)', () => {
	const LANGS = ['ar', 'de', 'es', 'fr', 'hi', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'tr', 'uk', 'yo', 'zh'];

	test('daily_hops_v1: one move per level with the approved doses', () => {
		const r = routines.getRoutine('daily_hops_v1').body;
		expect(Object.keys(r.levels)).toEqual(['easy', 'standard', 'hard']);
		expect(r.default_level).toBe('standard');
		expect(r.levels.easy.moves.map((m) => [m.key, m.dose])).toEqual([['heel-raise-drop', { type: 'reps', value: 20 }]]);
		expect(r.levels.standard.moves.map((m) => [m.key, m.dose])).toEqual([['pogo-hop', { type: 'reps', value: 10, sets: 3, rest_s: 30 }]]);
		expect(r.levels.hard.moves.map((m) => [m.key, m.dose])).toEqual([['single-leg-hop', { type: 'reps', value: 10, per_side: true, sets: 5, rest_s: 30 }]]);
	});

	test('daily_hops_v1 is fully translated into every app language, cue for cue, numbers kept', () => {
		const r = routines.getRoutine('daily_hops_v1').body;
		expect(Object.keys(r.i18n).sort()).toEqual(LANGS);
		const moves = ['easy', 'standard', 'hard'].map((l) => r.levels[l].moves[0]);
		for (const [lang, t] of Object.entries(r.i18n)) {
			expect([lang, !!t.title && !!t.safety]).toEqual([lang, true]);
			for (const mv of moves) {
				const mt = t.moves[mv.key];
				expect([lang, mv.key, !!mt.name && !!mt.focus, mt.cues.length]).toEqual([lang, mv.key, true, mv.cues.length]);
			}
			expect([lang, t.moves['pogo-hop'].cues[4]]).toEqual([lang, expect.stringMatching(/3[\s\S]*10[\s\S]*30|10[\s\S]*3[\s\S]*30|3[\s\S]*30[\s\S]*10/)]);
			expect([lang, t.moves['single-leg-hop'].cues[3]]).toEqual([lang, expect.stringMatching(/10[\s\S]*10[\s\S]*5/)]);
			// next-day soreness guidance names the 20-of-28 rule
			expect([lang, /20/.test(t.safety) && /28/.test(t.safety)]).toEqual([lang, true]);
		}
	});

	test('def_hops_28d validates: official, free, badge-only, 20 of 28 daily sessions in February 2027', () => {
		const h = HOPS();
		expect(arena.validateArenaOp(h)).toEqual({ valid: true, errors: [] });
		expect(h).toMatchObject({
			window: { start: '2027-02-01T00:00:00.000Z', end: '2027-03-01T00:00:00.000Z', tz: 'UTC' },
			scoring: { metric: 'routine_sessions', rule: 'threshold', threshold: 20 },
			routine_id: 'daily_hops_v1', schedule: { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], sessions: 28 },
			rewards: { afit: 0, badges: ['daily_hops'] }, badge_rule: 'all', origin_tier: 'official', recurrence: 'Series',
		});
		expect(verify.scheduledDays(h.schedule, h.window)).toHaveLength(28);
		// it starts as Hold Strong ends: no overlap between the two series challenges
		expect(h.window.start).toBe(HOLD().window.end);
		expect(h.how_it_works).toMatch(/https:\/\/actifit\.io\/arena\/def_hops_28d/);
		expect(h.how_it_works).toMatch(/update the app/);
		expect(h.how_it_works).toMatch(/not recorded/);
		expect(h.how_it_works).toMatch(/two-leg pogo hops/);
		// a def_daily* id would be treated as a one-day round and never get a Spotlight
		expect(h.id).not.toMatch(/^def_daily/);
		expect(require('../arena_spotlight').qualifies(h)).toBe(true);
		expect(h.how_it_works.length).toBeLessThanOrEqual(2000);
		for (const k of ['tagline', 'how_it_works', 'prize_summary']) expect(h[k]).not.toMatch(/AFIT|merit/i);
	});

	test('check-ins count on any day of the window, once per UTC day, and never outside it', async () => {
		const db = createMockDb();
		const op = (body, signer = 'actifit', ts = '2026-12-21T00:00:00') => ({
			id: arena.ARENA_JSON_ID, json: JSON.stringify(body), required_posting_auths: [signer], required_auths: [],
			trx_id: `t_${body.op}_${signer}_${Math.random()}`, block_num: 1, timestamp: ts,
		});
		expect((await arena.indexArenaOp(db, op(HOPS()))).ok).toBe(true);
		db.collection('challenge_participants').__seed([{ challenge_id: 'def_hops_28d', entity: 'bob', state: 'enrolled', flags: [] }]);
		const checkin = (ts) => arena.indexArenaOp(db, op({ op: 'checkin', v: 1, challenge_id: 'def_hops_28d' }, 'bob', ts));
		expect((await checkin('2027-01-31T23:59:59')).ok).toBe(false); // before the window (Hold Strong's last day)
		expect(await checkin('2027-02-06T10:00:00')).toMatchObject({ ok: true, day: '2027-02-06' }); // Sat
		expect(await checkin('2027-02-07T10:00:00')).toMatchObject({ ok: true, day: '2027-02-07' }); // Sun
		expect(await checkin('2027-02-07T18:00:00')).toMatchObject({ ok: true, day: '2027-02-07' }); // same day again: still one session (count below)
		expect((await checkin('2027-03-01T00:00:01')).ok).toBe(false); // after the window
		expect(await db.collection('routine_completions').find({}).toArray()).toHaveLength(2);
	});

	test('def_hops_28d never rolls and is refused until its content exists', () => {
		expect(jobs.nextOccurrence({ ...HOPS(), origin_tier: 'official', created_by: 'actifit', state: 'settled' }, Date.parse('2027-03-02T00:00:00Z'))).toBeNull();
		const now = Date.parse('2026-12-21T00:00:00Z');
		const spy = jest.spyOn(routines, 'hasRoutine').mockReturnValue(false);
		expect(api.selectBroadcastContests(['--only', 'def_hops_28d'], now).error)
			.toMatch(/routine content missing for def_hops_28d \(arena_routines\/daily_hops_v1\.json\)/);
		spy.mockRestore();
		expect(api.selectBroadcastContests(['--only', 'def_hops_28d'], now).contests.map((c) => c.id)).toEqual(['def_hops_28d']);
	});
});
