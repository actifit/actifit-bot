/**
 * Age assurance (18+), age_gate.js, and the places it is wired into modules:
 * signup_with_keys (quote/submit), login_challenge (challenge/verify), gadget_rules,
 * arena indexArenaOp (join / checkin / challenge_create), arena settlement.
 *
 * Pure parts always run; storage, cache and the login flow run against a real MongoDB
 * (set MONGO_TEST_URI).
 */

const dhive = require('@hiveio/dhive');
const ag = require('../age_gate');
const lc = require('../login_challenge');
const swk = require('../signup_with_keys');
const gadgetRules = require('../gadget_rules');
const arena = require('../arena');
const tailer = require('../arena_tailer');
const jobs = require('../arena_jobs');
const afit = require('../arena_afit');
const { createMockDb } = require('./helpers/mock-db');

const quiet = () => {};

describe('parseBracket / isUnder18 / under18Signal', () => {
	test('the four published values', () => {
		for (const b of ag.BRACKETS) expect(ag.parseBracket(b)).toBe(b);
		expect(ag.BRACKETS).toEqual(['under_13', '13_15', '16_17', '18_plus']);
		expect(ag.isUnder18('under_13')).toBe(true);
		expect(ag.isUnder18('13_15')).toBe(true);
		expect(ag.isUnder18('16_17')).toBe(true);
		expect(ag.isUnder18('18_plus')).toBe(false);
	});

	test('missing or null is no signal, and is not counted', () => {
		const before = ag._unrecognisedCount();
		expect(ag.parseBracket(undefined)).toBeNull();
		expect(ag.parseBracket(null)).toBeNull();
		expect(ag._unrecognisedCount()).toBe(before);
	});

	test('anything else is no signal, only counted (never logged as a value)', () => {
		const logs = [];
		ag.createAgeGate({ getDb: () => null, getConfig: () => ({}), log: (m) => logs.push(m) });
		const before = ag._unrecognisedCount();
		const junk = ['', 'UNDER_13', 'under13', '18', '17', 13, 0, true, {}, ['under_13'], ' under_13', '18_plus ', 'adult'];
		for (const j of junk) {
			const b = ag.parseBracket(j);
			expect(b).toBeNull();
			expect(ag.isUnder18(b)).toBe(false);
		}
		expect(ag._unrecognisedCount()).toBe(before + junk.length);
		for (const l of logs) expect(l).toMatch(/^age gate: unrecognised age_bracket values so far: \d+$/);
	});

	test('under18Signal reads body.age_bracket only', () => {
		expect(ag.under18Signal({ age_bracket: '16_17' })).toBe(true);
		expect(ag.under18Signal({ age_bracket: '18_plus' })).toBe(false);
		expect(ag.under18Signal({})).toBe(false);
		expect(ag.under18Signal(null)).toBe(false);
		expect(ag.under18Signal('under_13')).toBe(false);
	});

	test('accountKey: lowercase Hive names only', () => {
		expect(ag.accountKey('Alice')).toBe('alice');
		expect(ag.accountKey(' @bob.x ')).toBe('bob.x');
		for (const bad of [undefined, null, '', 'ab', '1abc', 'a'.repeat(17), { $ne: 1 }, 5]) expect(ag.accountKey(bad)).toBeNull();
	});

	test('enabledIn: on unless age_gate_enabled is false', () => {
		expect(ag.enabledIn({})).toBe(true);
		expect(ag.enabledIn(null)).toBe(true);
		expect(ag.enabledIn({ age_gate_enabled: true })).toBe(true);
		expect(ag.enabledIn({ age_gate_enabled: false })).toBe(false);
		expect(ag.enabledIn({ age_gate_enabled: 'false' })).toBe(false);
	});
});

describe('skipRestricted (reward runs: skip only)', () => {
	const rows = [{ user: 'alice', n: 1 }, { user: 'kid', n: 2 }, { user: 'bob', orig_account: 'Kid', n: 3 }];
	test('drops rows whose user or other key is flagged, and counts them', () => {
		const out = ag.skipRestricted(rows, new Set(['kid']), (r) => [r.user, r.orig_account]);
		expect(out.kept.map((r) => r.n)).toEqual([1]);
		expect(out.skipped).toBe(2);
		// the rows left out, for the held records
		expect(out.left.map((r) => r.n)).toEqual([2, 3]);
		// the input is left alone: nothing is deleted or moved
		expect(rows).toHaveLength(3);
	});
	test('no flagged accounts: everything kept', () => {
		expect(ag.skipRestricted(rows, new Set())).toEqual({ kept: rows, skipped: 0, left: [] });
		expect(ag.skipRestricted(rows, null)).toEqual({ kept: rows, skipped: 0, left: [] });
		expect(ag.skipRestricted(null, new Set(['kid']))).toEqual({ kept: [], skipped: 0, left: [] });
	});
});

describe('gate off (age_gate_enabled: false)', () => {
	const throwingDb = () => { throw new Error('no DB access while off'); };
	const gate = ag.createAgeGate({ getDb: throwingDb, getConfig: () => ({ age_gate_enabled: false }), log: quiet });
	test('every check answers "not restricted" without touching the DB', async () => {
		expect(gate.enabled()).toBe(false);
		expect(gate.signupRefused({ age_bracket: 'under_13' })).toBe(false);
		expect(await gate.loginRefused('alice', { age_bracket: 'under_13' })).toBe(false);
		expect(await gate.loginRefused('alice', {}, { under18: true })).toBe(false);
		expect(await gate.isFlagged('alice')).toBe(false);
		expect(await gate.flaggedAmong(['alice'])).toEqual(new Set());
		expect(await gate.allFlagged()).toEqual(new Set());
		expect(await gate.restrict('alice')).toBe(false);
	});
	test('/app/ageSignal still answers 200 {ok: true} and stores nothing', async () => {
		const res = mockRes();
		await gate.signalHandler({ body: { age_bracket: 'under_13' }, user: { _id: 'alice' } }, res);
		expect(res.statusCode).toBe(200);
		expect(res.body).toEqual({ ok: true });
	});
});

function mockRes() {
	return {
		statusCode: 200, body: null,
		status(c) { this.statusCode = c; return this; },
		json(b) { this.body = b; return this; },
		send(b) { this.body = b; return this; },
	};
}

describe('signup: refused first, before any side effect', () => {
	const make = () => {
		const touched = [];
		const spy = (name) => jest.fn(() => { touched.push(name); throw new Error(name + ' must not be called'); });
		const deps = {
			getDb: spy('getDb'), getConfig: spy('getConfig'), hiveCall: spy('hiveCall'), createAccount: spy('createAccount'),
			delegate: spy('delegate'), recordSignup: spy('recordSignup'), quoteAmount: spy('quoteAmount'),
			requiredAmount: spy('requiredAmount'), verifyCaptcha: spy('verifyCaptcha'), onPromoCreated: spy('onPromoCreated'),
			earned: { check: spy('earned.check'), reserve: spy('earned.reserve'), release: spy('earned.release') },
			isValidName: () => true, parseKeys: () => ({}), log: quiet,
			ageGate: ag.createAgeGate({ getDb: spy('gate.getDb'), getConfig: () => ({}), log: quiet }),
		};
		return { svc: swk.createSignupWithKeys(deps), touched, deps };
	};
	const REFUSAL = { status: 403, body: { accountCreated: false, reason: 'age_restricted', retryable: false } };

	for (const b of ['under_13', '13_15', '16_17']) {
		test('quote and submit with ' + b, async () => {
			const { svc, touched } = make();
			const body = { new_account: 'newkid', age_bracket: b, promo_code: 'X', memo: 'signup:' + 'a'.repeat(24) };
			expect(await svc.quote(body, '1.2.3.4')).toEqual(REFUSAL);
			expect(await svc.submit(body, '1.2.3.4')).toEqual(REFUSAL);
			// no settings read, no rate-limit slot, no claim, no chain call, no broadcast, nothing stored
			expect(touched).toEqual([]);
		});
	}

	test('18_plus, junk or no bracket: the signup goes on as before (reaches the settings read)', async () => {
		for (const age_bracket of ['18_plus', 'junk', undefined, null]) {
			const { svc, touched } = make();
			const out = await svc.quote({ new_account: 'adult', age_bracket }, '1.2.3.4');
			expect(out.body.reason).not.toBe('age_restricted');
			expect(touched[0]).toBe('getDb');
		}
	});

	test('the routes answer the published 403 body', async () => {
		const express = require('express');
		const request = require('supertest');
		const app = express();
		app.use(express.json());
		const { deps } = make();
		swk.registerSignupWithKeysRoutes(app, deps);
		for (const path of ['/app/signupQuote', '/app/signupWithKeys']) {
			const r = await request(app).post(path).send({ new_account: 'newkid', age_bracket: '13_15' });
			expect(r.status).toBe(403);
			expect(r.body).toEqual({ accountCreated: false, reason: 'age_restricted', retryable: false });
		}
	});
});

describe('gadget purchase rules (public /productBuyCheck)', () => {
	test('carry no age rule: the public check answers the same for every account', () => {
		expect(gadgetRules.ageCheck).toBeUndefined();
		expect(Object.keys(gadgetRules.ERRORS).join(' ')).not.toMatch(/restricted|age/);
	});
});

// ---- Arena -------------------------------------------------------------------------------

const chainOp = (body, signer, extra = {}) => ({
	id: arena.ARENA_JSON_ID,
	json: JSON.stringify(body),
	required_posting_auths: [signer],
	required_auths: [],
	trx_id: extra.trx_id || 'trx_' + Math.random().toString(36).slice(2),
	block_num: 100,
	timestamp: extra.timestamp || '2026-08-05T10:00:00',
});
const WIN = { start: '2026-08-01T00:00:00Z', end: '2026-08-15T00:00:00Z' };
const restrictedKid = { isAgeRestricted: async (u) => u === 'kid' };

describe('arena tailer (indexArenaOp): flagged signers are refused', () => {
	let db;
	beforeEach(() => {
		db = createMockDb();
		db.collection('challenges').__seed([
			{ id: 'open1', state: 'open', window: WIN, scoring: { metric: 'activity_count', rule: 'max' } },
			{ id: 'mob', state: 'active', window: WIN, scoring: { metric: 'routine_completion', rule: 'max' } },
		]);
		db.collection('challenge_participants').__seed([{ challenge_id: 'mob', entity: 'kid', state: 'enrolled', flags: [] }]);
	});

	test('join', async () => {
		const r = await arena.indexArenaOp(db, chainOp({ op: 'join', challenge_id: 'open1' }, 'kid'), restrictedKid);
		expect(r).toEqual({ ok: false, reason: arena.NOT_ELIGIBLE });
		expect(await db.collection('challenge_participants').findOne({ challenge_id: 'open1', entity: 'kid' })).toBeNull();
		// another signer still joins
		expect((await arena.indexArenaOp(db, chainOp({ op: 'join', challenge_id: 'open1' }, 'alice'), restrictedKid)).ok).toBe(true);
	});

	test('checkin', async () => {
		const r = await arena.indexArenaOp(db, chainOp({ op: 'checkin', v: 1, challenge_id: 'mob' }, 'kid'), restrictedKid);
		expect(r).toEqual({ ok: false, reason: arena.NOT_ELIGIBLE });
		expect(await db.collection('routine_completions').find({ entity: 'kid' }).toArray()).toEqual([]);
	});

	test('challenge_create', async () => {
		const body = { op: 'challenge_create', v: 1, id: 'kid_duel', type: 'duel', origin_tier: 'friendly',
			window: { start: '2026-08-25T00:00:00Z', end: '2026-08-26T00:00:00Z' }, entry: { mode: 'free' },
			scoring: { metric: 'activity_count', rule: 'head_to_head' } };
		expect(await arena.indexArenaOp(db, chainOp(body, 'kid'), restrictedKid)).toEqual({ ok: false, reason: arena.NOT_ELIGIBLE });
		expect(await db.collection('challenges').findOne({ id: 'kid_duel' })).toBeNull();
		expect((await arena.indexArenaOp(db, chainOp(body, 'alice'), restrictedKid)).ok).toBe(true);
	});

	test('the reason is generic, and the tailer logs it without the trx id', async () => {
		expect(arena.NOT_ELIGIBLE).toBe('signer not eligible');
		const op = chainOp({ op: 'join', challenge_id: 'open1' }, 'kid', { trx_id: 'secret_trx' });
		const block = { timestamp: op.timestamp, transactions: [{ operations: [['custom_json', { id: op.id, json: op.json, required_posting_auths: ['kid'], required_auths: [] }]] }], transaction_ids: ['secret_trx'] };
		const logs = [];
		const res = await tailer.processArenaBlock(db, block, 100, { ...restrictedKid, log: (m) => logs.push(m) });
		expect(res[0]).toMatchObject({ ok: false, reason: 'signer not eligible' });
		expect(logs).toEqual(['arena blk 100: REJECTED signer not eligible']);
		// other refusals keep their trx id in the log
		const other = chainOp({ op: 'join', challenge_id: 'nope' }, 'alice', { trx_id: 'other_trx' });
		const b2 = { timestamp: other.timestamp, transactions: [{ operations: [['custom_json', { id: other.id, json: other.json, required_posting_auths: ['alice'], required_auths: [] }]] }], transaction_ids: ['other_trx'] };
		logs.length = 0;
		await tailer.processArenaBlock(db, b2, 101, { ...restrictedKid, log: (m) => logs.push(m) });
		expect(logs[0]).toMatch(/other_trx/);
	});

	test('an op indexed before the flag re-tails as the same no-op (idempotency first)', async () => {
		const op = chainOp({ op: 'join', challenge_id: 'open1' }, 'kid', { trx_id: 'early' });
		expect((await arena.indexArenaOp(db, op, {})).ok).toBe(true);
		expect(await arena.indexArenaOp(db, op, restrictedKid)).toEqual({ ok: true, action: 'joined', noop: true });
	});

	test('a lookup that throws fails the indexing (never lets the op through)', async () => {
		const opts = { isAgeRestricted: async () => { throw new Error('db down'); } };
		await expect(arena.indexArenaOp(db, chainOp({ op: 'join', challenge_id: 'open1' }, 'kid'), opts)).rejects.toThrow('db down');
		expect(await db.collection('challenge_participants').findOne({ challenge_id: 'open1', entity: 'kid' })).toBeNull();
	});
});

describe('arena settlement: flagged accounts take no place, prize or badge', () => {
	const CLOSED = { start: '2026-08-01T00:00:00Z', end: '2026-08-08T00:00:00Z', tz: 'UTC' };
	const NOW = '2026-08-10T00:00:00Z';
	const post = (author, dateISO, step_count) => ({ author, permlink: `p-${author}`, date: new Date(dateISO), json_metadata: { step_count } });
	const seed = () => {
		const db = createMockDb();
		db.collection('challenges').__seed([{ id: 'def_weekly_step_league', state: 'open', type: 'league_fixture', window: CLOSED,
			scoring: { metric: 'activity_count', rule: 'max' }, recurrence: 'Weekly', origin_tier: 'official', title: 'Weekly Step League' }]);
		db.collection('challenge_participants').__seed(['kid', 'alice', 'bob', 'carol'].map((e) => ({ challenge_id: 'def_weekly_step_league', entity: e, flags: [], state: 'enrolled' })));
		db.collection('verified_posts').__seed([post('kid', '2026-08-03T10:00:00Z', 20000), post('alice', '2026-08-03T10:00:00Z', 9000),
			post('bob', '2026-08-03T10:00:00Z', 5000), post('carol', '2026-08-03T10:00:00Z', 1000)]);
		return db;
	};
	const settle = async (db, extra = {}) => {
		const sent = [];
		const res = await jobs.resolveDueChallenges(db, { now: NOW, indexedThrough: NOW, testAccounts: [], log: quiet,
			broadcastOp: async (op) => { sent.push(op); return { id: 'trx_' + op.op }; }, ...extra });
		return { res, op: sent.find((o) => o.op === 'settle') };
	};

	test('the flagged leader is left out entirely; real users move up', async () => {
		const db = seed();
		const seen = [];
		const { res, op } = await settle(db, { restrictedAmong: async (users) => { seen.push(...users); return new Set(['kid']); } });
		expect(res.resolved).toBe(1);
		expect(seen).toEqual(expect.arrayContaining(['kid', 'alice']));
		expect(op.standings.map((s) => s.entity)).not.toContain('kid');
		expect((op.rewards || []).map((r) => r.entity)).not.toContain('kid');
		expect(Object.fromEntries(op.standings.map((s) => [s.entity, s.rank]))).toMatchObject({ alice: 1, bob: 2, carol: 3 });
		expect(await afit.balanceOf(db, 'kid')).toBe(0);
		expect(await afit.balanceOf(db, 'alice')).toBe(100);
	});

	test('board entities are matched in the lookup\'s form (case, @)', async () => {
		const db = seed();
		const st = db.collection('standings');
		const realFind = st.findOne.bind(st);
		// a board row naming the account as '@Kid'
		st.findOne = async (...a) => {
			const b = await realFind(...a);
			if (b && Array.isArray(b.rows)) b.rows = b.rows.map((r) => (r.entity === 'kid' ? { ...r, entity: '@Kid' } : r));
			return b;
		};
		const { op } = await settle(db, { restrictedAmong: async () => new Set(['kid']) });
		expect(op.standings.map((s) => s.entity)).not.toContain('@Kid');
		expect(op.standings.find((s) => s.entity === 'alice').rank).toBe(1);
	});

	test('a squad challenge is not filtered (a squad id is not an account)', async () => {
		const db = seed();
		await db.collection('challenges').updateOne({ id: 'def_weekly_step_league' }, { $set: { participants_kind: 'squad' } });
		const restrictedAmong = jest.fn(async () => new Set(['kid']));
		await settle(db, { restrictedAmong });
		expect(restrictedAmong).not.toHaveBeenCalled();
	});

	test('without the hook (or nobody flagged) settlement is unchanged', async () => {
		const { op } = await settle(seed(), { restrictedAmong: async () => new Set() });
		expect(op.standings.find((s) => s.entity === 'kid').rank).toBe(1);
	});
});

// ---- real MongoDB ------------------------------------------------------------------------

const MONGO_URI = process.env.MONGO_TEST_URI;
(MONGO_URI ? describe : describe.skip)('storage, cache and routes (real MongoDB)', () => {
	const { MongoClient } = require('mongodb');
	let client, db, gate, cfg, t;
	beforeAll(async () => {
		client = await MongoClient.connect(MONGO_URI);
		db = client.db('age_gate_test_' + Date.now());
	});
	afterAll(async () => { if (db) await db.dropDatabase(); if (client) await client.close(); });
	beforeEach(async () => {
		ag.resetCache();
		await db.collection(ag.COLLECTION).deleteMany({});
		await db.collection('user_login_token').deleteMany({});
		cfg = {};
		t = Date.parse('2026-12-24T10:00:00Z');
		gate = ag.createAgeGate({ getDb: () => db, getConfig: () => cfg, log: quiet, now: () => t });
	});

	test('flag: exact doc shape, lowercase id, FIRST seen_at kept, no bracket stored', async () => {
		expect(await ag.flag(db, 'Kiddo', { now: () => t })).toBe(true);
		const later = t + 3 * 86400000;
		await ag.flag(db, 'kiddo', { now: () => later });
		const rows = await db.collection(ag.COLLECTION).find({}).toArray();
		expect(rows).toEqual([{ _id: 'kiddo', under18: true, seen_at: new Date(t).toISOString(), source: 'app_signal' }]);
		expect(JSON.stringify(rows)).not.toMatch(/under_13|13_15|16_17|18_plus|bracket/);
		expect(await ag.flag(db, 'not a name')).toBe(false);
	});

	test('isFlagged is cached 60s; flag() updates the cache at once; resetCache/invalidate re-read', async () => {
		const reads = [];
		const countingDb = { collection: (n) => { const c = db.collection(n); return { ...c, findOne: (...a) => { reads.push(n); return c.findOne(...a); },
			updateOne: (...a) => c.updateOne(...a), find: (...a) => c.find(...a) }; } };
		const now = () => t;
		expect(await ag.isFlagged(countingDb, 'alice', { now })).toBe(false);
		expect(await ag.isFlagged(countingDb, 'alice', { now })).toBe(false);
		expect(reads).toHaveLength(1); // second answer from the cache
		await ag.flag(countingDb, 'alice', { now });
		expect(await ag.isFlagged(countingDb, 'alice', { now })).toBe(true); // not the stale cached false
		expect(reads).toHaveLength(2); // a "flagged" answer is always read again
		// so a row cleared or deleted elsewhere is seen at once
		await db.collection(ag.COLLECTION).deleteOne({ _id: 'alice' });
		expect(await ag.isFlagged(countingDb, 'alice', { now })).toBe(false);
		expect(reads).toHaveLength(3);
		// a "not flagged" answer is cached CACHE_MS, as before
		await db.collection(ag.COLLECTION).insertOne({ _id: 'alice', under18: true, seen_at: 'x', source: 'app_signal' });
		expect(await ag.isFlagged(countingDb, 'alice', { now })).toBe(false);
		t += ag.CACHE_MS + 1;
		expect(await ag.isFlagged(countingDb, 'alice', { now })).toBe(true);
		await db.collection(ag.COLLECTION).deleteOne({ _id: 'alice' });
		expect(await ag.isFlagged(countingDb, 'alice', { now })).toBe(false);
		// invalidate drops one entry
		await db.collection(ag.COLLECTION).insertOne({ _id: 'alice', under18: true, seen_at: 'x', source: 'app_signal' });
		ag.invalidate('Alice');
		expect(await ag.isFlagged(countingDb, 'alice', { now })).toBe(true);
	});

	test('only under18: true counts; flaggedAmong and allFlagged', async () => {
		await db.collection(ag.COLLECTION).insertMany([
			{ _id: 'kid1', under18: true }, { _id: 'kid2', under18: true }, { _id: 'cleared', under18: false }]);
		expect(await gate.isFlagged('cleared')).toBe(false);
		expect(await gate.flaggedAmong(['Kid1', 'alice', 'cleared', 'kid2', 'bad name'])).toEqual(new Set(['kid1', 'kid2']));
		expect(await gate.allFlagged()).toEqual(new Set(['kid1', 'kid2']));
		const isBlocked = gate.orRestricted((u) => u === 'phisher');
		expect(await isBlocked('kid1')).toBe(true);
		expect(await isBlocked('phisher')).toBe(true);
		expect(await isBlocked('alice')).toBe(false);
	});

	test('loginRefused reads fresh: a flag written by another process is seen at once', async () => {
		expect(await gate.isFlagged('otherproc')).toBe(false); // cached "not flagged"
		await db.collection(ag.COLLECTION).insertOne({ _id: 'otherproc', under18: true, seen_at: 'x', source: 'app_signal' });
		expect(await gate.isFlagged('otherproc')).toBe(false); // session checks may use the cache
		expect(await gate.loginRefused('otherproc', {})).toBe(true); // logins never do
	});

	test('gate off: a stored flag is ignored', async () => {
		await ag.flag(db, 'kid1');
		cfg.age_gate_enabled = false;
		expect(await gate.isFlagged('kid1')).toBe(false);
		expect(await gate.loginRefused('kid1', {})).toBe(false);
	});

	describe('/app/ageSignal handler (behind checkHdrs)', () => {
		const signal = async (user, age_bracket) => {
			const res = mockRes();
			await gate.signalHandler({ body: { age_bracket }, user: { _id: user } }, res);
			return res;
		};

		test('under 18: flag set, ALL sessions ended, 403 age_restricted', async () => {
			await db.collection('user_login_token').insertMany([{ user: 'kid1', token_hash: 'a' }, { user: 'kid1', token_hash: 'b' }, { user: 'alice', token_hash: 'c' }]);
			const res = await signal('kid1', '13_15');
			expect(res.statusCode).toBe(403);
			expect(res.body).toEqual({ error: 'age_restricted' });
			expect(await gate.isFlagged('kid1')).toBe(true);
			expect(await db.collection('user_login_token').countDocuments({ user: 'kid1' })).toBe(0);
			expect(await db.collection('user_login_token').countDocuments({ user: 'alice' })).toBe(1);
		});

		test('18_plus, junk or no signal: 200 {ok: true}, nothing stored', async () => {
			for (const b of ['18_plus', 'nope', undefined, null]) {
				const res = await signal('alice', b);
				expect(res.statusCode).toBe(200);
				expect(res.body).toEqual({ ok: true });
			}
			expect(await db.collection(ag.COLLECTION).countDocuments({})).toBe(0);
		});

		test('18_plus never clears a flag', async () => {
			await signal('kid1', 'under_13');
			const first = await db.collection(ag.COLLECTION).findOne({ _id: 'kid1' });
			ag.resetCache();
			await signal('kid1', '18_plus');
			expect(await db.collection(ag.COLLECTION).findOne({ _id: 'kid1' })).toEqual(first);
			expect(await gate.isFlagged('kid1')).toBe(true);
		});
	});

	describe('signed-challenge login (login_challenge.js)', () => {
		const key = dhive.PrivateKey.fromSeed('age-gate-login-key');
		const other = dhive.PrivateKey.fromSeed('age-gate-other-key');
		const sign = (k, m) => k.sign(dhive.cryptoUtils.sha256(Buffer.from(m, 'utf8'))).toString();
		let completeLogin, handlers;
		const call = async (fn, body) => { const res = mockRes(); await fn({ body }, res); return res; };
		beforeEach(async () => {
			await db.collection('login_challenges').deleteMany({});
			completeLogin = jest.fn(async (req, res) => res.json({ success: true, token: 't' }));
			handlers = lc.createHandlers({
				getDb: () => db,
				getAccount: async (u) => ({ name: u, posting: { weight_threshold: 1, account_auths: [], key_auths: [[key.createPublic().toString(), 1]] } }),
				isDeleted: async () => false, completeLogin, ageGate: gate, log: quiet,
			});
		});
		const login = async (user, { atChallenge, atVerify, signer = key } = {}) => {
			const ch = await call(handlers.challenge, { username: user, ...(atChallenge !== undefined ? { age_bracket: atChallenge } : {}) });
			const stored = await db.collection('login_challenges').findOne({ _id: ch.body.nonce });
			const flaggedAfterChallenge = await db.collection(ag.COLLECTION).countDocuments({ _id: user });
			const res = await call(handlers.verify, { username: user, nonce: ch.body.nonce, signature: sign(signer, ch.body.message),
				...(atVerify !== undefined ? { age_bracket: atVerify } : {}) });
			return { ch, stored, flaggedAfterChallenge, res };
		};

		test('under-18 bracket at the challenge: nothing flagged until the signature is verified, then flagged + 403', async () => {
			const { ch, stored, flaggedAfterChallenge, res } = await login('kidone', { atChallenge: '16_17' });
			expect(ch.statusCode).toBe(200);
			expect(stored.age_under18).toBe(true);
			expect(stored.age_adult).toBeUndefined();
			expect(JSON.stringify(stored)).not.toMatch(/16_17/);
			expect(flaggedAfterChallenge).toBe(0);
			expect(res.statusCode).toBe(403);
			expect(res.body).toEqual({ error: 'age_restricted' });
			expect(completeLogin).not.toHaveBeenCalled();
			expect(await gate.isFlagged('kidone')).toBe(true);
		});

		test('under-18 bracket at verify only: flagged + 403', async () => {
			const { res } = await login('kidtwo', { atVerify: 'under_13' });
			expect(res.statusCode).toBe(403);
			expect(await gate.isFlagged('kidtwo')).toBe(true);
			expect(completeLogin).not.toHaveBeenCalled();
		});

		test('a wrong signature never flags the named account (no ownership proof)', async () => {
			const a = await login('victim', { atChallenge: 'under_13', signer: other });
			const b = await login('victim', { atVerify: 'under_13', signer: other });
			expect(a.res.statusCode).toBe(403);
			expect(b.res.statusCode).toBe(403);
			expect(a.res.body).not.toEqual({ error: 'age_restricted' });
			expect(await db.collection(ag.COLLECTION).countDocuments({ _id: 'victim' })).toBe(0);
		});

		test('already flagged: refused with no bracket or junk (18_plus: age_held.test.js)', async () => {
			await ag.flag(db, 'kidthree');
			for (const atVerify of [undefined, 'junk']) {
				const { res } = await login('kidthree', { atVerify });
				expect(res.statusCode).toBe(403);
				expect(res.body).toEqual({ error: 'age_restricted' });
			}
			expect(completeLogin).not.toHaveBeenCalled();
			expect(await db.collection(ag.COLLECTION).countDocuments({ _id: 'kidthree', under18: true })).toBe(1);
		});

		test('18_plus or no signal: a normal session, nothing stored', async () => {
			expect((await login('adultone', { atChallenge: '18_plus', atVerify: '18_plus' })).res.body).toMatchObject({ success: true });
			expect((await login('adulttwo')).res.body).toMatchObject({ success: true });
			expect(completeLogin).toHaveBeenCalledTimes(2);
			expect(await db.collection(ag.COLLECTION).countDocuments({})).toBe(0);
			expect((await db.collection('login_challenges').find({ age_under18: { $exists: true } }).toArray())).toEqual([]);
		});

		test('gate off: under-18 brackets change nothing', async () => {
			cfg.age_gate_enabled = false;
			expect((await login('kidfour', { atChallenge: 'under_13', atVerify: 'under_13' })).res.body).toMatchObject({ success: true });
			expect(await db.collection(ag.COLLECTION).countDocuments({})).toBe(0);
		});
	});
});
