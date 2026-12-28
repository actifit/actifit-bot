/**
 * Earned free-signup routes through the real app.js against a real MongoDB (set
 * MONGO_TEST_URI): a session is required, it must be the account in the URL, and the
 * claim is a POST.
 */

const path = require('path');

const MONGO_URI = process.env.MONGO_TEST_URI;
const DB_NAME = 'earned_signups_routes_test_' + Date.now();

for (const m of ['node:fs', 'fs']) {
	jest.doMock(m, () => {
		const actual = jest.requireActual('fs');
		return {
			...actual,
			readFileSync: jest.fn((p, o) => {
				if (path.basename(p) !== 'config.json') return actual.readFileSync(p, o);
				const cfg = JSON.parse(actual.readFileSync(path.join(__dirname, '../test-config.json'), 'utf8'));
				Object.assign(cfg, { mongo_uri: MONGO_URI, mongo_local: MONGO_URI, db_name: DB_NAME });
				cfg.earned_signups_enabled = true;
				return JSON.stringify(cfg);
			}),
		};
	});
}
// Track the app's own MongoDB clients so the test can close them and exit cleanly.
const appClients = [];
jest.doMock('mongodb', () => {
	const actual = jest.requireActual('mongodb');
	class TrackedClient extends actual.MongoClient {
		constructor(...args) { super(...args); appClients.push(this); }
	}
	return { ...actual, MongoClient: TrackedClient };
});
jest.doMock('firebase-admin', () => ({ initializeApp: jest.fn(), credential: { cert: jest.fn() }, messaging: jest.fn(() => ({})) }));
jest.doMock('@hiveio/dhive', () => {
	const actual = jest.requireActual('@hiveio/dhive');
	return { ...actual, Client: jest.fn(() => ({ database: { call: jest.fn(async (m) => (m === 'get_account_history' ? [] : null)) } })) };
});
jest.doMock('web3', () => { const W = jest.fn(() => ({ eth: { Contract: jest.fn(() => ({ methods: {} })), accounts: { wallet: { add: jest.fn(), create: jest.fn() } } }, utils: {} })); W.Web3 = W; return W; });
jest.doMock('sscjs', () => jest.fn(() => ({ find: jest.fn(() => Promise.resolve([])) })));

const dhive = jest.requireActual('@hiveio/dhive');
const KEY = dhive.PrivateKey.fromSeed('earned-signups-alice');
const pub = (k) => k.createPublic().toString();
const sign = (k, msg) => k.sign(dhive.cryptoUtils.sha256(Buffer.from(msg, 'utf8'))).toString();

(MONGO_URI ? describe : describe.skip)('earned free-signup routes (real app, real MongoDB)', () => {
	const request = require('supertest');
	const { MongoClient } = jest.requireActual('mongodb');
	let app, mc, db, token;

	beforeAll(async () => {
		const origSetTimeout = global.setTimeout;
		jest.spyOn(global, 'setTimeout').mockImplementation((fn, d) => ((typeof d === 'number' && d > 20000) ? null : origSetTimeout(fn, d)));
		jest.spyOn(global, 'setInterval').mockImplementation(() => null);
		const express = require('express');
		const listen = express.application.listen;
		express.application.listen = jest.fn(() => ({ setTimeout: jest.fn(), close: jest.fn() }));
		app = require('../../app');
		express.application.listen = listen;
		const utils = require('../../utils');
		// account age for the earned-links rule: alice is a long-standing account (chain time has no zone)
		utils.hiveDatabaseCall = jest.fn(async (m, p) => (m === 'get_accounts' ? [{ name: p[0][0], created: '2020-01-01T00:00:00' }] : null));
		utils.getAccountData = jest.fn(async (u) => ({ HIVE: u === 'alice' ? { name: 'alice', posting: { weight_threshold: 1, account_auths: [], key_auths: [[pub(KEY), 1]] }, active: { weight_threshold: 1, account_auths: [], key_auths: [[pub(KEY), 1]] } } : null }));
		mc = await MongoClient.connect(MONGO_URI);
		db = mc.db(DB_NAME);
		// wait until app.js has connected to MongoDB and answers a DB-backed route
		for (let i = 0; i < 60; i++) {
			const r = await request(app).get('/userSettings/nobody');
			if (r.status === 200) break;
			await new Promise((res) => origSetTimeout(res, 500));
		}
		const ch = await request(app).post('/loginChallenge').send({ username: 'alice' });
		const login = await request(app).post('/loginVerify').send({ username: 'alice', nonce: ch.body.nonce, signature: sign(KEY, ch.body.message), method: 'keychain' });
		token = login.body.token;
		expect(token).toBeTruthy();
	}, 120000);
	afterAll(async () => {
		if (db) await db.dropDatabase();
		if (mc) await mc.close();
		await Promise.all(appClients.map((c) => c.close().catch(() => {})));
	});

	const posts = (user, n) => db.collection('token_transactions').insertMany(
		Array.from({ length: n }, (_, i) => ({ user, reward_activity: 'Post', token_count: 1, date: new Date(Date.now() - (i + 1) * 3600e3) })));
	const codes = (user) => db.collection('signup_promo_codes').countDocuments({ assigned_user: user });

	test('no session: refused, nothing created', async () => {
		await posts('alice', 6);
		const r = await request(app).post('/claimFreeSignupAccounts/alice');
		expect(r.body).toMatchObject({ success: false, message: 'Auth token is not provided' });
		expect((await request(app).get('/claimableFreeAccounts/alice')).body).toMatchObject({ success: false });
		expect(await codes('alice')).toBe(0);
	});

	test("a session cannot claim or read another account's eligibility", async () => {
		await posts('bob', 6);
		const r = await request(app).post('/claimFreeSignupAccounts/bob').set('x-acti-token', token);
		expect(r.body).toEqual({ error: 'User mismatch' });
		expect((await request(app).get('/claimableFreeAccounts/bob').set('x-acti-token', token)).body).toEqual({ error: 'User mismatch' });
		expect(await codes('bob')).toBe(0);
	});

	test('the old GET claim route is gone', async () => {
		const r = await request(app).get('/claimFreeSignupAccounts/alice').set('x-acti-token', token);
		expect(r.status).toBe(404);
		expect(await codes('alice')).toBe(0);
	});

	test('the claim-date read needs the session of that account', async () => {
		expect((await request(app).get('/lastSignupClaimed/alice')).body).toMatchObject({ success: false });
		expect((await request(app).get('/lastSignupClaimed/bob').set('x-acti-token', token)).body).toEqual({ error: 'User mismatch' });
		expect((await request(app).get('/myFreeSignupLinks/?user=bob').set('x-acti-token', token)).body).toEqual({ error: 'User mismatch' });
	});

	test('the session user claims once; query parameters do not widen the count', async () => {
		await db.collection('token_transactions').deleteMany({});
		await db.collection('settings').updateOne({ _id: 'signup_with_keys' }, { $set: { enabled: true, promo_enabled: true } }, { upsert: true });
		await posts('alice', 5);
		let r = await request(app).post('/claimFreeSignupAccounts/alice?period=100000&startDate=2000-01-01').set('x-acti-token', token);
		expect(r.status).toBe(400);
		expect(r.body.reason).toBe('not_enough_reports');
		await posts('alice', 1);
		expect((await request(app).get('/claimableFreeAccounts/alice').set('x-acti-token', token)).body).toMatchObject({ status: true });
		// another account's row is not taken for alice's age
		require('../../utils').hiveDatabaseCall.mockResolvedValueOnce([{ name: 'other', created: '2020-01-01T00:00:00' }]);
		r = await request(app).post('/claimFreeSignupAccounts/alice').set('x-acti-token', token);
		expect(r.body.reason).toBe('account_unverified');
		expect(await codes('alice')).toBe(0);
		const [a, b] = await Promise.all([
			request(app).post('/claimFreeSignupAccounts/alice').set('x-acti-token', token),
			request(app).post('/claimFreeSignupAccounts/alice').set('x-acti-token', token),
		]);
		expect([a.body.status, b.body.status].filter((s) => s === 'success')).toHaveLength(1);
		expect(await codes('alice')).toBe(5);
		const links = await request(app).get('/myFreeSignupLinks/?user=alice').set('x-acti-token', token);
		expect(links.body.result).toHaveLength(5);
	});
});
