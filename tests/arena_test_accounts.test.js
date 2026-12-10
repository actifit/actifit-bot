/**
 * Internal test accounts (config arena_test_accounts, default vevita + mynewtestsample)
 * are left out of everything public - participant lists ("N joined") and standings -
 * while their own per-user reads keep working.
 */

const express = require('express');
const request = require('supertest');
const { createMockDb } = require('./helpers/mock-db');
const api = require('../arena_api');
const { registerArenaRoutes } = require('../arena_routes');

const CID = 'def_mobility_14d@2026-12-07';
const NOW = Date.parse('2026-12-10T12:00:00Z');

function seed() {
	const db = createMockDb();
	db.collection('challenges').__seed([{
		id: CID, state: 'active', visibility: 'public', origin_tier: 'official', title: '14-Day Mobility Challenge',
		participants_kind: 'user',
		window: { start: '2026-12-07T00:00:00.000Z', end: '2026-12-21T00:00:00.000Z' },
		scoring: { metric: 'routine_completion', rule: 'threshold', threshold: 10 },
	}]);
	db.collection('challenge_participants').__seed([
		{ challenge_id: CID, entity: 'alice', state: 'enrolled' },
		{ challenge_id: CID, entity: 'vevita', state: 'enrolled' },
		{ challenge_id: CID, entity: 'mynewtestsample', state: 'enrolled' },
		{ challenge_id: CID, entity: 'bob', state: 'enrolled' },
	]);
	db.collection('standings').__seed([{
		id: CID, scope: 'challenge', cohort: null, rows: [
			{ entity: 'vevita', score: 3, rank: 1 },
			{ entity: 'alice', score: 2, rank: 2 },
			{ entity: 'mynewtestsample', score: 1, rank: 3 },
			{ entity: 'bob', score: 0, rank: 4 },
		],
	}]);
	db.collection('routine_completions').__seed([
		{ challenge_id: CID, entity: 'vevita', day: '2026-12-08', at: new Date('2026-12-08T08:00:00Z') },
		{ challenge_id: CID, entity: 'vevita', day: '2026-12-10', at: new Date('2026-12-10T08:00:00Z') },
	]);
	return db;
}

describe('testAccountSet', () => {
	test('defaults to vevita and mynewtestsample', () => {
		expect([...api.testAccountSet(undefined)].sort()).toEqual(['mynewtestsample', 'vevita']);
		expect([...api.testAccountSet('vevita')].sort()).toEqual(['mynewtestsample', 'vevita']); // not an array
	});
	test('a configured list replaces the default; [] hides nobody; names are normalised', () => {
		expect([...api.testAccountSet([' QA.Bot ', 'tester1', 42, ''])]).toEqual(['qa.bot', 'tester1']);
		expect(api.testAccountSet([]).size).toBe(0);
	});
});

describe('arena_api: public reads leave test accounts out', () => {
	test('getChallenge: participants (and so every "N joined" count) exclude them', async () => {
		const got = await api.getChallenge(seed(), CID);
		expect(got.participants.map((p) => p.entity)).toEqual(['alice', 'bob']);
	});

	test('getChallenge: a test account viewing the challenge still sees its own row', async () => {
		const got = await api.getChallenge(seed(), CID, { viewer: 'vevita' });
		expect(got.participants.map((p) => p.entity)).toEqual(['alice', 'vevita', 'bob']);
	});

	test('getStandings: rows exclude them, the stored doc is untouched (settlement reads it)', async () => {
		const db = seed();
		const doc = await api.getStandings(db, { id: CID });
		expect(doc.rows.map((r) => [r.entity, r.rank])).toEqual([['alice', 2], ['bob', 4]]);
		expect(db.collection('standings').__data()[0].rows.length).toBe(4);
		const list = await api.getStandings(db, { scope: 'challenge' });
		expect(list[0].rows.map((r) => r.entity)).toEqual(['alice', 'bob']);
		expect(await api.getStandings(db, { id: 'nope' })).toBeNull();
	});

	test('a configured list overrides the default', async () => {
		const db = seed();
		const got = await api.getChallenge(db, CID, { hidden: ['alice'] });
		expect(got.participants.map((p) => p.entity)).toEqual(['vevita', 'mynewtestsample', 'bob']);
		const none = await api.getChallenge(db, CID, { hidden: [] });
		expect(none.participants.length).toBe(4);
	});

	test('their own check-in status still works', async () => {
		const st = await api.checkinStatus(seed(), CID, 'vevita', { now: NOW });
		expect(st).toMatchObject({ participant: true, days_completed: 2, checked_in_today: true });
	});

	test('their own challenge list (?entity=) still lists the challenge', async () => {
		const rows = await api.listChallenges(seed(), { entity: 'mynewtestsample' });
		expect(rows.map((c) => c.id)).toEqual([CID]);
	});
});

describe('arena_routes: hidden over HTTP, config read per request', () => {
	function appWith(db, testAccounts) {
		const app = express();
		registerArenaRoutes(app, () => db, testAccounts === undefined ? {} : { testAccounts });
		return app;
	}

	test('GET /arena/challenges/:id and /arena/standings exclude the default test accounts', async () => {
		const app = appWith(seed());
		const ch = await request(app).get('/arena/challenges/' + encodeURIComponent(CID));
		expect(ch.status).toBe(200);
		expect(ch.body.participants.map((p) => p.entity)).toEqual(['alice', 'bob']);
		const st = await request(app).get('/arena/standings?id=' + encodeURIComponent(CID));
		expect(st.body.rows.map((r) => r.entity)).toEqual(['alice', 'bob']);
	});

	test('?viewer= keeps the viewer\'s own row', async () => {
		const r = await request(appWith(seed())).get('/arena/challenges/' + encodeURIComponent(CID) + '?viewer=vevita');
		expect(r.body.participants.map((p) => p.entity)).toEqual(['alice', 'vevita', 'bob']);
	});

	test('the config value is read at request time and overrides the default', async () => {
		let cfg = ['bob'];
		const app = appWith(seed(), () => cfg);
		let r = await request(app).get('/arena/challenges/' + encodeURIComponent(CID));
		expect(r.body.participants.map((p) => p.entity)).toEqual(['alice', 'vevita', 'mynewtestsample']);
		cfg = undefined; // key removed: the default applies again
		r = await request(app).get('/arena/challenges/' + encodeURIComponent(CID));
		expect(r.body.participants.map((p) => p.entity)).toEqual(['alice', 'bob']);
	});

	test('GET /arena/challenges/:id/checkins/:user still works for a test account', async () => {
		const r = await request(appWith(seed())).get('/arena/challenges/' + encodeURIComponent(CID) + '/checkins/vevita');
		expect(r.status).toBe(200);
		expect(r.body.participant).toBe(true);
		expect(r.body.days_completed).toBe(2);
	});
});
