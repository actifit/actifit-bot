/**
 * Internal test accounts (config arena_test_accounts, default vevita + mynewtestsample)
 * are flagged `internal` in the challenge detail and left out of `participant_count`
 * and the public standings, while every client still sees them as joined and their
 * own per-user reads keep working.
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
		{ challenge_id: CID, entity: 'carl', state: 'left' },
	]);
	db.collection('standings').__seed([{
		id: CID, scope: 'challenge', cohort: null, rows: [
			{ entity: 'vevita', score: 3, rank: 1 },
			{ entity: 'alice', score: 2, rank: 2 },
			{ entity: 'mynewtestsample', score: 1, rank: 3 },
			{ entity: 'bob', score: 0, rank: 4 },
			{ entity: 'dora', score: 0, rank: 4 },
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

const entities = (got) => got.participants.map((p) => p.entity);
const flagged = (got) => got.participants.filter((p) => p.internal).map((p) => p.entity);

describe('arena_api: public reads', () => {
	test('getChallenge keeps every row (so every client still sees a test account as joined), flags test accounts, counts without them', async () => {
		const got = await api.getChallenge(seed(), CID);
		expect(entities(got)).toEqual(['alice', 'vevita', 'mynewtestsample', 'bob', 'carl']);
		expect(flagged(got)).toEqual(['vevita', 'mynewtestsample']);
		expect(got.participants.find((p) => p.entity === 'alice').internal).toBeUndefined();
		expect(got.participant_count).toBe(2); // alice, bob (carl left)
	});

	test('getStandings drops test rows and re-ranks densely, ties kept; the stored doc is untouched', async () => {
		const db = seed();
		const doc = await api.getStandings(db, { id: CID });
		expect(doc.rows.map((r) => [r.entity, r.rank])).toEqual([['alice', 1], ['bob', 2], ['dora', 2]]);
		const stored = db.collection('standings').__data()[0];
		expect(stored.rows.map((r) => [r.entity, r.rank])).toEqual([['vevita', 1], ['alice', 2], ['mynewtestsample', 3], ['bob', 4], ['dora', 4]]);
		const list = await api.getStandings(db, { scope: 'challenge' });
		expect(list[0].rows.map((r) => r.entity)).toEqual(['alice', 'bob', 'dora']);
		expect(await api.getStandings(db, { id: 'nope' })).toBeNull();
	});

	test('a configured list overrides the default; [] flags nobody', async () => {
		const db = seed();
		const got = await api.getChallenge(db, CID, { hidden: ['alice'] });
		expect(flagged(got)).toEqual(['alice']);
		expect(got.participant_count).toBe(3);
		const none = await api.getChallenge(db, CID, { hidden: [] });
		expect(flagged(none)).toEqual([]);
		expect(none.participant_count).toBe(4);
		expect((await api.getStandings(db, { id: CID }, { hidden: [] })).rows.length).toBe(5);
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

describe('arena_routes: over HTTP, config read per request', () => {
	function appWith(db, testAccounts, log) {
		const app = express();
		registerArenaRoutes(app, () => db, { ...(testAccounts === undefined ? {} : { testAccounts }), ...(log ? { log } : {}) });
		return app;
	}
	const path = '/arena/challenges/' + encodeURIComponent(CID);

	test('GET /arena/challenges/:id flags test accounts and serves participant_count; /arena/standings drops them', async () => {
		const app = appWith(seed());
		const ch = await request(app).get(path);
		expect(ch.status).toBe(200);
		expect(entities(ch.body)).toContain('vevita');
		expect(flagged(ch.body)).toEqual(['vevita', 'mynewtestsample']);
		expect(ch.body.participant_count).toBe(2);
		const st = await request(app).get('/arena/standings?id=' + encodeURIComponent(CID));
		expect(st.body.rows.map((r) => r.entity)).toEqual(['alice', 'bob', 'dora']);
	});

	test('the config value is read at request time and overrides the default', async () => {
		let cfg = ['bob'];
		const app = appWith(seed(), () => cfg);
		let r = await request(app).get(path);
		expect(flagged(r.body)).toEqual(['bob']);
		cfg = undefined; // key removed: the default applies again
		r = await request(app).get(path);
		expect(flagged(r.body)).toEqual(['vevita', 'mynewtestsample']);
	});

	test('a non-array value falls back to the default and is logged once', async () => {
		const logs = [];
		const app = appWith(seed(), () => 'vevita', (m) => logs.push(String(m)));
		await request(app).get(path);
		const r = await request(app).get(path);
		expect(flagged(r.body)).toEqual(['vevita', 'mynewtestsample']);
		expect(logs.filter((m) => /arena_test_accounts is not an array/.test(m)).length).toBe(1);
	});

	test('GET /arena/challenges/:id/checkins/:user still works for a test account', async () => {
		const r = await request(appWith(seed())).get(path + '/checkins/vevita');
		expect(r.status).toBe(200);
		expect(r.body.participant).toBe(true);
		expect(r.body.days_completed).toBe(2);
	});
});
