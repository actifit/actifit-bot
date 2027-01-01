/**
 * Age assurance (18+): the app.js wiring of the held-reward hooks, booted as api2
 * (BOT_THREAD=SECOND_API) against a real MongoDB (set MONGO_TEST_URI). The modules are tested
 * on their own; this fails if app.js stops passing the hooks: /ssv-verify `hold` (after a
 * ban check that is not age-aware) and `restricted`, the Arena resolve tick's `restrictedAmong`
 * (no prize is held: the flagged player is set aside), and `holdIfRestricted` for Sleigh Bell
 * and Spotlight Star (whose isBlocked is the phishing list only, run first). The resolve job is captured from node-schedule and run by hand; the job
 * modules are spied on, so nothing is resolved, granted or broadcast.
 */

const path = require('path');

const MONGO_URI = process.env.MONGO_TEST_URI;
const DB_NAME = 'age_gate_wiring_test_' + Date.now();

for (const m of ['node:fs', 'fs']) {
	jest.doMock(m, () => {
		const actual = jest.requireActual('fs');
		return {
			...actual,
			readFileSync: jest.fn((p, o) => {
				if (path.basename(p) !== 'config.json') return actual.readFileSync(p, o);
				const cfg = JSON.parse(actual.readFileSync(path.join(__dirname, '../test-config.json'), 'utf8'));
				Object.assign(cfg, {
					mongo_uri: MONGO_URI, mongo_local: MONGO_URI, db_name: DB_NAME,
					arena_jobs_enabled: true, arena_tailer_enabled: false, badge_reminders_enabled: false,
					sleigh_bell_enabled: true, sleigh_bell_product_id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
					spotlight_star_enabled: true, spotlight_star_product_id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
				});
				return JSON.stringify(cfg);
			}),
		};
	});
}
const appClients = [];
jest.doMock('mongodb', () => {
	const actual = jest.requireActual('mongodb');
	class TrackedClient extends actual.MongoClient {
		constructor(...args) { super(...args); appClients.push(this); }
	}
	return { ...actual, MongoClient: TrackedClient };
});
const jobs = [];
jest.doMock('node-schedule', () => ({
	scheduleJob: jest.fn((spec, fn) => { jobs.push({ spec, fn }); return { cancel: jest.fn() }; }),
	RecurrenceRule: function RecurrenceRule() {},
}));
jest.doMock('firebase-admin', () => ({ initializeApp: jest.fn(), credential: { cert: jest.fn() }, messaging: jest.fn(() => ({})) }));
jest.doMock('@hiveio/dhive', () => {
	const actual = jest.requireActual('@hiveio/dhive');
	return { ...actual, Client: jest.fn(() => ({ database: { call: jest.fn(async () => []) } })) };
});
jest.doMock('web3', () => { const W = jest.fn(() => ({ eth: { Contract: jest.fn(() => ({ methods: {} })), accounts: { wallet: { add: jest.fn(), create: jest.fn() } } }, utils: {} })); W.Web3 = W; return W; });
jest.doMock('sscjs', () => jest.fn(() => ({ find: jest.fn(() => Promise.resolve([])) })));

(MONGO_URI ? describe : describe.skip)('age assurance: app.js passes the held-reward hooks (api2)', () => {
	const request = require('supertest');
	const { MongoClient } = jest.requireActual('mongodb');
	let app, mc, db, ageGate, seen;
	const prevThread = process.env.BOT_THREAD;

	beforeAll(async () => {
		const origSetTimeout = global.setTimeout;
		jest.spyOn(global, 'setTimeout').mockImplementation((fn, d) => ((typeof d === 'number' && d > 20000) ? null : origSetTimeout(fn, d)));
		process.env.BOT_THREAD = 'SECOND_API';
		seen = {};
		const spy = (mod, fn, answer) => jest.spyOn(require(mod), fn).mockImplementation(async (dbArg, opts) => { seen[fn] = opts; return answer; });
		spy('../../arena_jobs', 'resolveDueChallenges', { resolved: 0 });
		spy('../../arena_spotlight', 'runSpotlight', {});
		spy('../../invite_rewards', 'runInviteRewards', { ok: true, rounds: 0 });
		spy('../../spotlight_star', 'runSpotlightStar', { ok: true, granted: 0 });
		spy('../../mail', 'sendPlainMail'); // the resolve tick's alert: no real mail server
		jest.spyOn(require('../../ad_reward'), 'handleCallback').mockImplementation(async (dbArg, q, opts) => { seen.handleCallback = opts; return { status: 200, body: 'ok' }; });
		const express = require('express');
		const listen = express.application.listen;
		express.application.listen = jest.fn(() => ({ setTimeout: jest.fn(), close: jest.fn() }));
		app = require('../../app');
		express.application.listen = listen;
		ageGate = require('../../age_gate');
		mc = await MongoClient.connect(MONGO_URI);
		db = mc.db(DB_NAME);
		for (let i = 0; i < 60; i++) {
			const r = await request(app).get('/userSettings/nobody');
			if (r.status === 200) break;
			await new Promise((res) => origSetTimeout(res, 500));
		}
	}, 120000);
	afterAll(async () => {
		process.env.BOT_THREAD = prevThread;
		if (db) await db.dropDatabase();
		if (mc) await mc.close();
		await Promise.all(appClients.map((c) => c.close().catch(() => {})));
	});

	const held = (id) => db.collection(ageGate.HELD_COLLECTION).findOne({ _id: id });
	const item = (id) => ({ id, kind: 'test', amount: 5, currency: 'AFIT', ref: {} });

	test('/ssv-verify passes `hold`, which records a held item for a flagged account only', async () => {
		await request(app).get('/ssv-verify?x=1');
		const opts = seen.handleCallback;
		expect(typeof opts.hold).toBe('function');
		await ageGate.flag(db, 'adkid');
		expect(await opts.hold('adkid', item('w:ad:kid'))).toBe(true);
		expect(await held('w:ad:kid')).toMatchObject({ user: 'adkid', amount: 5, status: 'held' });
		expect(await opts.hold('adadult', item('w:ad:adult'))).toBe(false);
		expect(await held('w:ad:adult')).toBeNull();
		// the ban check runs before the hold: it is not age-aware; the legacy format's check is
		expect(await opts.banned('adkid')).toBe(false);
		expect(await opts.restricted('adkid')).toBe(true);
		expect(await opts.restricted('adadult')).toBe(false);
		// read fresh: a flag written by another process after a cached "not flagged" is seen
		expect(await opts.restricted('adlate')).toBe(false);
		await db.collection(ageGate.COLLECTION).insertOne({ _id: 'adlate', under18: true, source: 'app_signal' });
		expect(await ageGate.isFlagged(db, 'adlate')).toBe(false); // the cache
		expect(await opts.restricted('adlate')).toBe(true);
	});

	test('the resolve tick passes restrictedAmong (no holdReward) to the settlement and holdIfRestricted to Sleigh Bell and Spotlight Star', async () => {
		const resolve = jobs.find((j) => j.spec === '35 * * * *');
		expect(resolve).toBeTruthy();
		await resolve.fn();
		const r = seen.resolveDueChallenges;
		expect(r.holdReward).toBeUndefined();
		await ageGate.flag(db, 'arenakid');
		expect([...(await r.restrictedAmong(['arenakid', 'arenaadult']))]).toEqual(['arenakid']);
		for (const [fn, who] of [['runInviteRewards', 'bellkid'], ['runSpotlightStar', 'starkid']]) {
			const o = seen[fn];
			expect(typeof o.holdIfRestricted).toBe('function');
			await ageGate.flag(db, who);
			expect(await o.isBlocked(who)).toBe(false);
			expect(await o.holdIfRestricted(who, item('w:' + fn))).toBe(true);
			expect(await held('w:' + fn)).toMatchObject({ user: who, status: 'held' });
			expect(await o.holdIfRestricted('someadult', item('w:' + fn + ':adult'))).toBe(false);
		}
	});
});
