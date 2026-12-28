/**
 * Age assurance (18+) through the real app.js routes, against a real MongoDB (set
 * MONGO_TEST_URI): /loginAuth, /loginChallenge + /loginVerify, POST /app/ageSignal, the
 * checkHdrs gate on every session route, the signup routes, the public gadget and friend
 * routes, and age_gate_enabled: false.
 * Chain reads are stubbed (as in signed-login.test.js).
 */

const { seedSignedBuy } = require('../helpers/signed_buy');
const path = require('path');

const MONGO_URI = process.env.MONGO_TEST_URI;
const DB_NAME = 'age_gate_routes_test_' + Date.now();

for (const m of ['node:fs', 'fs']) {
	jest.doMock(m, () => {
		const actual = jest.requireActual('fs');
		return {
			...actual,
			readFileSync: jest.fn((p, o) => {
				if (path.basename(p) !== 'config.json') return actual.readFileSync(p, o);
				const cfg = JSON.parse(actual.readFileSync(path.join(__dirname, '../test-config.json'), 'utf8'));
				Object.assign(cfg, { mongo_uri: MONGO_URI, mongo_local: MONGO_URI, db_name: DB_NAME,
					actifitWebEditToken: 'edit-token', gadget_buy_account: 'gadget.payee' });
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
jest.doMock('firebase-admin', () => ({ initializeApp: jest.fn(), credential: { cert: jest.fn() }, messaging: jest.fn(() => ({})) }));
jest.doMock('@hiveio/dhive', () => {
	const actual = jest.requireActual('@hiveio/dhive');
	return { ...actual, Client: jest.fn(() => ({ database: { call: jest.fn(async () => []) } })) };
});
jest.doMock('web3', () => { const W = jest.fn(() => ({ eth: { Contract: jest.fn(() => ({ methods: {} })), accounts: { wallet: { add: jest.fn(), create: jest.fn() } } }, utils: {} })); W.Web3 = W; return W; });
jest.doMock('sscjs', () => jest.fn(() => ({ find: jest.fn(() => Promise.resolve([])) })));

const dhive = jest.requireActual('@hiveio/dhive');
const KEY = dhive.PrivateKey.fromSeed('age-gate-routes-key');
const OTHER = dhive.PrivateKey.fromSeed('age-gate-routes-other');
const pub = (k) => k.createPublic().toString();
const sign = (k, msg) => k.sign(dhive.cryptoUtils.sha256(Buffer.from(msg, 'utf8'))).toString();
const acct = (name) => ({ name, posting: { weight_threshold: 1, account_auths: [], key_auths: [[pub(KEY), 1]] } });

(MONGO_URI ? describe : describe.skip)('age assurance (real app, real MongoDB)', () => {
	const request = require('supertest');
	const { MongoClient } = jest.requireActual('mongodb');
	let app, mc, db, cfg, ageGate;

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
		cfg = utils.getConfig();
		ageGate = require('../../age_gate');
		utils.getAccountData = jest.fn(async (u) => ({ HIVE: acct(u) }));
		utils.validateAccountLogin = jest.fn(async (u, k) => {
			let ok = false;
			try { ok = dhive.PrivateKey.fromString(k).createPublic().toString() === pub(KEY); } catch (e) { /* not a key */ }
			return { result: ok, account: acct(u) };
		});
		mc = await MongoClient.connect(MONGO_URI);
		db = mc.db(DB_NAME);
		for (let i = 0; i < 60; i++) {
			const r = await request(app).get('/userSettings/nobody');
			if (r.status === 200) break;
			await new Promise((res) => origSetTimeout(res, 500));
		}
	}, 120000);
	afterAll(async () => {
		if (db) await db.dropDatabase();
		if (mc) await mc.close();
		await Promise.all(appClients.map((c) => c.close().catch(() => {})));
	});
	beforeEach(async () => {
		delete cfg.age_gate_enabled;
		ageGate.resetCache();
		await db.collection('age_restrictions').deleteMany({});
		await db.collection('user_login_token').deleteMany({});
	});

	const loginAuth = (username, extra = {}) => request(app).post('/loginAuth').send({ username, ppkey: KEY.toString(), ...extra });
	const flagged = async (u) => db.collection('age_restrictions').countDocuments({ _id: u, under18: true });
	const sessions = async (u) => db.collection('user_login_token').countDocuments({ user: u });
	// a checkHdrs route that answers 200 with a known body for a session that gets through
	const sessionRoute = (token) => request(app).get('/myFreeSignupLinks/').set('x-acti-token', token);

	test('/loginAuth: under-18 bracket after a valid key -> flagged, 403, no session', async () => {
		const r = await loginAuth('kidauth', { age_bracket: '13_15' });
		expect(r.status).toBe(403);
		expect(r.body).toEqual({ error: 'age_restricted' });
		expect(await flagged('kidauth')).toBe(1);
		expect(await sessions('kidauth')).toBe(0);
		const row = await db.collection('age_restrictions').findOne({ _id: 'kidauth' });
		expect(Object.keys(row).sort()).toEqual(['_id', 'seen_at', 'source', 'under18']);
		// already flagged: refused with no bracket, or with 18_plus and a wrong key
		expect((await loginAuth('kidauth')).status).toBe(403);
		const wrong = await request(app).post('/loginAuth').send({ username: 'kidauth', ppkey: OTHER.toString(), age_bracket: '18_plus' });
		expect(wrong.status).toBe(403);
		expect(wrong.body).not.toEqual({ error: 'age_restricted' });
		expect(await flagged('kidauth')).toBe(1);
	});

	test('/loginAuth and /loginVerify: 18_plus after the proof clears an app-signal flag; the login succeeds normally', async () => {
		await ageGate.flag(db, 'turned18');
		await ageGate.flag(db, 'turned18b');
		const r = await loginAuth('turned18', { age_bracket: '18_plus' });
		expect(r.status).toBe(200);
		expect(r.body.success).toBe(true);
		expect(await db.collection('age_restrictions').findOne({ _id: 'turned18' })).toMatchObject({ under18: false, cleared_by: 'app_18_plus', cleared_source: 'app_signal' });
		expect(await sessions('turned18')).toBe(1);
		// the new session gets through checkHdrs at once (same process: the cache was dropped)
		expect((await sessionRoute(r.body.token)).status).toBe(200);
		const ch = await request(app).post('/loginChallenge').send({ username: 'turned18b', age_bracket: '18_plus' });
		const ok = await request(app).post('/loginVerify').send({ username: 'turned18b', nonce: ch.body.nonce, signature: sign(KEY, ch.body.message), method: 'keychain' });
		expect(ok.status).toBe(200);
		expect(ok.body.success).toBe(true);
		expect(await flagged('turned18b')).toBe(0);
	});

	test('web edit reward: a flagged account is not rewarded; the reward is held once per day', async () => {
		const utils = require('../../utils');
		const spies = [jest.spyOn(utils, 'hiveAccountExists').mockResolvedValue(true), jest.spyOn(utils, 'verifyPostSuppEdit').mockResolvedValue(true)];
		cfg.actifitWebEditRewardAmount = '5';
		try {
			const l = await loginAuth('webkid');
			expect(l.status).toBe(200);
			await ageGate.flag(db, 'webkid'); // a session that outlived the flag (it never does in the app)
			const edit = () => request(app).get('/rewardActifitWebEdit/webkid').query({ web_edit_token: cfg.actifitWebEditToken, url: 'https://actifit.io/@webkid/p1' })
				.set('x-acti-token', l.body.token);
			expect((await edit()).body.rewarded).toBe(false);
			expect((await edit()).body.rewarded).toBe(false);
			expect(await db.collection('token_transactions').countDocuments({ user: 'webkid' })).toBe(0);
			const held = await db.collection('age_held_rewards').find({ user: 'webkid' }).toArray();
			expect(held).toHaveLength(1);
			expect(held[0]).toMatchObject({ kind: 'web_reward', currency: 'AFIT', status: 'held', amount: 5 });
			expect(held[0]._id).toMatch(/^web_reward:Web Edit:.+:webkid$/);
		} finally {
			spies.forEach((s) => s.mockRestore());
			delete cfg.actifitWebEditRewardAmount;
			await db.collection('age_held_rewards').deleteMany({});
		}
	});

	test('web reward: paid today, then flagged: nothing held; held, then cleared: not paid automatically', async () => {
		const utils = require('../../utils');
		const spies = [jest.spyOn(utils, 'hiveAccountExists').mockResolvedValue(true), jest.spyOn(utils, 'verifyPostSuppEdit').mockResolvedValue(true)];
		cfg.actifitWebEditRewardAmount = '5';
		const edit = (user, token) => request(app).get('/rewardActifitWebEdit/' + user).query({ web_edit_token: cfg.actifitWebEditToken, url: 'https://actifit.io/@' + user + '/p1' })
			.set('x-acti-token', token);
		try {
			const paid = await request(app).post('/loginAuth').set('X-Forwarded-For', '203.0.113.21').send({ username: 'webpaid', ppkey: KEY.toString() });
			expect((await edit('webpaid', paid.body.token)).body.rewarded).toBe(true);
			await ageGate.flag(db, 'webpaid');
			expect((await edit('webpaid', paid.body.token)).body.rewarded).toBe(false);
			expect(await db.collection('age_held_rewards').countDocuments({ user: 'webpaid' })).toBe(0);
			expect(await db.collection('token_transactions').countDocuments({ user: 'webpaid' })).toBe(1);

			const cleared = await request(app).post('/loginAuth').set('X-Forwarded-For', '203.0.113.22').send({ username: 'webclear', ppkey: KEY.toString() });
			const day = new Date();
			day.setHours(0, 0, 0, 0);
			await ageGate.holdReward(db, { id: 'web_reward:Web Edit:' + day.toISOString() + ':webclear', user: 'webclear', kind: 'web_reward', amount: 5, currency: 'AFIT',
				ref: { activity: 'Web Edit', reward_date: day.toISOString() } });
			expect((await edit('webclear', cleared.body.token)).body.rewarded).toBe(false);
			expect(await db.collection('token_transactions').countDocuments({ user: 'webclear' })).toBe(0);
		} finally {
			spies.forEach((s) => s.mockRestore());
			delete cfg.actifitWebEditRewardAmount;
			await db.collection('age_held_rewards').deleteMany({});
		}
	});

	test('/loginAuth: a flag set while the login is in flight ends the session it wrote (403 age_restricted)', async () => {
		const real = ageGate.isFlagged;
		// the flag lands right after the session row is written, before the re-read
		const spy = jest.spyOn(ageGate, 'isFlagged').mockImplementationOnce(async (d, u, o) => {
			await d.collection('age_restrictions').updateOne({ _id: u }, { $set: { under18: true, source: 'support' } }, { upsert: true });
			return real(d, u, o);
		});
		try {
			const r = await request(app).post('/loginAuth').set('X-Forwarded-For', '203.0.113.23').send({ username: 'inflight', ppkey: KEY.toString() });
			expect(r.status).toBe(403);
			expect(r.body).toEqual({ error: 'age_restricted' });
			expect(spy).toHaveBeenCalledWith(expect.anything(), 'inflight', { fresh: true });
			expect(await db.collection('user_login_token').countDocuments({ user: 'inflight' })).toBe(0);
		} finally { spy.mockRestore(); }
		// not flagged meanwhile: the login is as before
		const ok = await request(app).post('/loginAuth').set('X-Forwarded-For', '203.0.113.23').send({ username: 'notinflight', ppkey: KEY.toString() });
		expect(ok.status).toBe(200);
		expect(await db.collection('user_login_token').countDocuments({ user: 'notinflight' })).toBe(1);
	});

	test('/loginAuth: a support flag is not cleared by 18_plus', async () => {
		await ageGate.supportFlag(db, 'supported', { by: 'helper' });
		const r = await loginAuth('supported', { age_bracket: '18_plus' });
		expect(r.status).toBe(403);
		expect(r.body).toEqual({ error: 'age_restricted' });
		expect(await flagged('supported')).toBe(1);
	});

	test('/loginAuth: a wrong key never flags the named account', async () => {
		const r = await request(app).post('/loginAuth').send({ username: 'victim', ppkey: OTHER.toString(), age_bracket: 'under_13' });
		expect(r.status).toBe(403);
		expect(r.body).not.toEqual({ error: 'age_restricted' });
		expect(await flagged('victim')).toBe(0);
	});

	test('/loginAuth: a malformed or non-string username is refused before any lookup (as /loginVerify)', async () => {
		const before = await db.collection('age_restrictions').countDocuments({});
		for (const username of ['Bad Name', 'up per', '@@two', { $ne: null }, ['kidauth'], 'a']) {
			// its own client IP, so these calls do not use up the other tests' login rate limit
			const r = await request(app).post('/loginAuth').set('X-Forwarded-For', '203.0.113.9')
				.send({ username, ppkey: KEY.toString(), age_bracket: 'under_13' });
			expect(r.status).toBe(400);
			// objects are already answered 400 by the body sanitiser; strings reach the new check
			if (typeof username === 'string') expect(r.body).toEqual({ success: false, message: 'Authentication failed! Please check the request' });
		}
		expect(await db.collection('age_restrictions').countDocuments({})).toBe(before);
	});

	test('/loginAuth: \'KidCase\' and \'@kidcase \' are read as kidcase (session and flag on the lower-case name)', async () => {
		const r = await request(app).post('/loginAuth').set('X-Forwarded-For', '203.0.113.10')
			.send({ username: ' @KidCase ', ppkey: KEY.toString(), age_bracket: 'under_13' });
		expect(r.status).toBe(403);
		expect(r.body).toEqual({ error: 'age_restricted' });
		expect(await flagged('kidcase')).toBe(1);
		const a = await request(app).post('/loginAuth').set('X-Forwarded-For', '203.0.113.10')
			.send({ username: 'AdultCase', ppkey: KEY.toString() });
		expect(a.status).toBe(200);
		expect(await db.collection('user_login_token').countDocuments({ user: 'adultcase' })).toBe(1);
	});

	test('/loginAuth: 18_plus, junk or no signal logs in as before', async () => {
		for (const age_bracket of ['18_plus', 'what', undefined]) {
			const r = await loginAuth('adultauth', age_bracket === undefined ? {} : { age_bracket });
			expect(r.status).toBe(200);
			expect(r.body.success).toBe(true);
		}
		expect(await db.collection('age_restrictions').countDocuments({})).toBe(0);
	});

	test('/loginChallenge + /loginVerify: bracket at the challenge, flagged only after the signature', async () => {
		const ch = await request(app).post('/loginChallenge').send({ username: 'kidsigned', age_bracket: 'under_13' });
		expect(ch.status).toBe(200);
		expect(await flagged('kidsigned')).toBe(0);
		const bad = await request(app).post('/loginVerify').send({ username: 'kidsigned', nonce: ch.body.nonce, signature: sign(OTHER, ch.body.message) });
		expect(bad.status).toBe(403);
		expect(await flagged('kidsigned')).toBe(0);
		const ch2 = await request(app).post('/loginChallenge').send({ username: 'kidsigned', age_bracket: 'under_13' });
		const ok = await request(app).post('/loginVerify').send({ username: 'kidsigned', nonce: ch2.body.nonce, signature: sign(KEY, ch2.body.message), method: 'keychain' });
		expect(ok.status).toBe(403);
		expect(ok.body).toEqual({ error: 'age_restricted' });
		expect(await flagged('kidsigned')).toBe(1);
		expect(await sessions('kidsigned')).toBe(0);
	});

	test('/app/ageSignal: under 18 flags, ends ALL sessions and 403; next session request is refused at once (cache invalidated)', async () => {
		const l1 = await loginAuth('kidsignal');
		expect(l1.status).toBe(200);
		// a second session row (another device)
		await db.collection('user_login_token').insertOne({ user: 'kidsignal', token_hash: 'other-device' });
		// a session request first, so "not flagged" is in the cache
		expect((await sessionRoute(l1.body.token)).body).toEqual({ error: 'no current free signup links' });
		const s = await request(app).post('/app/ageSignal').set('x-acti-token', l1.body.token).send({ age_bracket: '16_17' });
		expect(s.status).toBe(403);
		expect(s.body).toEqual({ error: 'age_restricted' });
		expect(await flagged('kidsignal')).toBe(1);
		expect(await sessions('kidsignal')).toBe(0);
		// a session row written meanwhile (e.g. by the other server) is refused by checkHdrs, within the cache time
		const jwt = require('jsonwebtoken');
		const token = jwt.sign({ username: 'kidsignal' }, cfg.secret, { expiresIn: '1h' });
		await db.collection('user_login_token').insertOne({ user: 'kidsignal', token_hash: require('../../session_token').hashToken(token) });
		const gated = await sessionRoute(token);
		expect(gated.status).toBe(403);
		expect(gated.body).toEqual({ error: 'age_restricted' });
		// and so is the age signal route itself (an 18_plus signal never clears)
		const again = await request(app).post('/app/ageSignal').set('x-acti-token', token).send({ age_bracket: '18_plus' });
		expect(again.status).toBe(403);
		expect(await flagged('kidsignal')).toBe(1);
	});

	test('/app/ageSignal: 18_plus or no signal -> 200 {ok: true}; needs a session', async () => {
		const l = await loginAuth('adultsignal');
		for (const body of [{ age_bracket: '18_plus' }, {}, { age_bracket: 'x' }]) {
			const r = await request(app).post('/app/ageSignal').set('x-acti-token', l.body.token).send(body);
			expect(r.status).toBe(200);
			expect(r.body).toEqual({ ok: true });
		}
		expect(await db.collection('age_restrictions').countDocuments({})).toBe(0);
		expect((await sessionRoute(l.body.token)).body).toEqual({ error: 'no current free signup links' });
		const none = await request(app).post('/app/ageSignal').send({ age_bracket: 'under_13' });
		expect(none.body).toMatchObject({ success: false, message: 'Auth token is not provided' });
		expect(await db.collection('age_restrictions').countDocuments({})).toBe(0);
	});

	test('signup routes refuse an under-18 bracket with the published body', async () => {
		for (const p of ['/app/signupQuote', '/app/signupWithKeys']) {
			const r = await request(app).post(p).send({ new_account: 'newkid', age_bracket: 'under_13' });
			expect(r.status).toBe(403);
			expect(r.body).toEqual({ accountCreated: false, reason: 'age_restricted', retryable: false });
		}
		expect(await db.collection('signup_claims').countDocuments({})).toBe(0);
		expect(await db.collection('age_restrictions').countDocuments({})).toBe(0);
	});

	test('age_gate_enabled: false turns every check off', async () => {
		await db.collection('age_restrictions').insertOne({ _id: 'kidoff', under18: true, seen_at: new Date().toISOString(), source: 'app_signal' });
		cfg.age_gate_enabled = false;
		const l = await loginAuth('kidoff', { age_bracket: 'under_13' });
		expect(l.status).toBe(200);
		expect((await sessionRoute(l.body.token)).status).toBe(200);
		const s = await request(app).post('/app/ageSignal').set('x-acti-token', l.body.token).send({ age_bracket: 'under_13' });
		expect(s.status).toBe(200);
		expect(s.body).toEqual({ ok: true });
		expect(await db.collection('age_restrictions').countDocuments({})).toBe(1); // nothing new stored
		const q = await request(app).post('/app/signupQuote').send({ new_account: 'newkid', age_bracket: 'under_13' });
		expect(q.body.reason).not.toBe('age_restricted');
	});

	test('checkHdrs answers 503 when the flag lookup fails', async () => {
		const l = await loginAuth('adultlookup');
		expect(l.status).toBe(200);
		ageGate.resetCache();
		const { Collection } = jest.requireActual('mongodb');
		const orig = Collection.prototype.findOne;
		const spy = jest.spyOn(Collection.prototype, 'findOne').mockImplementation(function (...args) {
			if (this.collectionName === 'age_restrictions') return Promise.reject(new Error('db down'));
			return orig.apply(this, args);
		});
		try {
			const r = await sessionRoute(l.body.token);
			expect(r.status).toBe(503);
			expect(r.body).toEqual({ error: 'Please try again shortly' });
		} finally {
			spy.mockRestore();
		}
	});

	describe('checkHdrs: the flag is answered before the session lookup', () => {
		const jwt = require('jsonwebtoken');
		const sign = (username, secret = cfg.secret) => jwt.sign({ username }, secret, { expiresIn: '1h' });
		const ageLookups = () => {
			const { Collection } = jest.requireActual('mongodb');
			const orig = Collection.prototype.findOne;
			const calls = [];
			const spy = jest.spyOn(Collection.prototype, 'findOne').mockImplementation(function (...args) {
				if (this.collectionName === 'age_restrictions') calls.push(args[0]);
				return orig.apply(this, args);
			});
			return { calls, restore: () => spy.mockRestore() };
		};

		test('a flagged account whose sessions were ended gets 403 age_restricted on its old token', async () => {
			const l = await loginAuth('kidold');
			expect(l.status).toBe(200);
			const s = await request(app).post('/app/ageSignal').set('x-acti-token', l.body.token).send({ age_bracket: '13_15' });
			expect(s.status).toBe(403);
			expect(await sessions('kidold')).toBe(0); // the sessions are still ended
			ageGate.resetCache(); // as another server would see it
			const r = await sessionRoute(l.body.token);
			expect(r.status).toBe(403);
			expect(r.body).toEqual({ error: 'age_restricted' });
		});

		test('an unflagged account is unchanged: a missing session is still "Key not found", a live one gets through', async () => {
			const r = await sessionRoute(sign('adultnosession'));
			expect(r.status).toBe(200);
			expect(r.body).toEqual({ error: 'Authentication failed. Key not found' });
			const l = await loginAuth('adultlive');
			expect((await sessionRoute(l.body.token)).body).toEqual({ error: 'no current free signup links' });
		});

		test('a bad or expired token keeps its answer and never reads the flag', async () => {
			await db.collection('age_restrictions').insertOne({ _id: 'kidprobe', under18: true, seen_at: new Date().toISOString(), source: 'app_signal' });
			const probe = ageLookups();
			try {
				const forged = await sessionRoute(sign('kidprobe', 'not-the-secret'));
				expect(forged.body).toEqual({ success: false, message: 'Token is not valid' });
				const expired = await sessionRoute(jwt.sign({ username: 'kidprobe', exp: Math.floor(Date.now() / 1000) - 60 }, cfg.secret));
				expect(expired.body).toEqual({ success: false, message: 'Token is not valid' });
				const noName = await sessionRoute(jwt.sign({ other: 'kidprobe' }, cfg.secret, { expiresIn: '1h' }));
				expect(noName.body).toEqual({ error: 'Invalid token payload' });
				expect(probe.calls).toEqual([]);
			} finally {
				probe.restore();
			}
		});
	});

	describe('public gadget and friend routes', () => {
		const utils = require('../../utils');
		const gadgetRules = require('../../gadget_rules');
		const saved = {};
		let gid;
		const verifyGadget = jest.fn(async () => false);
		const verifyFriend = jest.fn(async () => false);
		const verifyPay = jest.fn(async () => ({ success: true, amount_hive: 5 }));
		beforeAll(() => {
			for (const k of ['verifyGadgetTransaction', 'verifyFriendTransaction', 'verifyGadgetPayTransaction', 'sendNotification']) saved[k] = utils[k];
			utils.verifyGadgetTransaction = verifyGadget;
			utils.verifyFriendTransaction = verifyFriend;
			utils.verifyGadgetPayTransaction = verifyPay;
			utils.sendNotification = jest.fn(async () => {});
		});
		afterAll(() => { Object.assign(utils, saved); });
		beforeEach(async () => {
			verifyGadget.mockImplementation(async () => false);
			verifyFriend.mockImplementation(async () => false);
			verifyPay.mockClear();
			utils.sendNotification.mockClear();
			for (const c of ['products', 'user_tokens', 'user_gadgets', 'user_requests', 'friends', 'gadget_transactions_hive']) await db.collection(c).deleteMany({});
			gid = (await db.collection('products').insertOne({ type: 'ingame', active: true, price: [{ price: 10, currency: 'AFIT' }], benefits: { time_span: 3 } })).insertedId;
			for (const u of ['kidpub', 'adultpub', 'adultpub2']) {
				await db.collection('user_tokens').insertOne({ _id: u, tokens: 100 });
				await db.collection('user_gadgets').insertOne({ user: u, gadget: gid, status: 'bought' });
			}
			for (const u of ['kidpub', 'kidfriend']) {
				await db.collection('age_restrictions').insertOne({ _id: u, under18: true, seen_at: new Date().toISOString(), source: 'app_signal' });
			}
		});
		// the buy's signed transaction is stored first (the routes look it up before any lock)
		const get = async (p) => { await seedSignedBuy(db, p, 'gadget.payee'); return request(app).get(p); };
		// the same answer for a flagged and an unflagged account
		const same = async (a, b) => {
			const [ra, rb] = [await get(a), await get(b)];
			expect(ra.status).toBe(rb.status);
			expect(ra.body).toEqual(rb.body);
			return ra;
		};

		test('before the signed transaction is verified, every account gets the same answer', async () => {
			const check = await same(`/productBuyCheck/kidpub/${gid}`, `/productBuyCheck/adultpub/${gid}`);
			expect(check.body).toEqual({ ok: true });
			const buy = await same(`/buyGadget/kidpub/${gid}/1/trx1/HIVE`, `/buyGadget/adultpub/${gid}/1/trx1/HIVE`);
			expect(buy.body).toEqual({ error: 'error verifying trx' });
			await same(`/activateGadget/kidpub/${gid}/1/trx2/HIVE`, `/activateGadget/adultpub/${gid}/1/trx2/HIVE`);
			await same(`/activateGadget/adultpub/${gid}/1/trx3/HIVE/kidfriend`, `/activateGadget/adultpub/${gid}/1/trx3/HIVE/adultfriend`);
			await same('/addFriend/kidpub/adultfriend/1/trx4/HIVE', '/addFriend/adultpub/adultfriend/1/trx4/HIVE');
			await same('/addFriend/adultpub/kidfriend/1/trx5/HIVE', '/addFriend/adultpub/adultfriend/1/trx5/HIVE');
			await same('/acceptFriend/kidpub/adultfriend/1/trx6/HIVE', '/acceptFriend/adultpub/adultfriend/1/trx6/HIVE');
			await same('/acceptFriend/adultpub/kidfriend/1/trx7/HIVE', '/acceptFriend/adultpub/adultfriend/1/trx7/HIVE');
			expect(await db.collection('user_tokens').findOne({ _id: 'kidpub' })).toMatchObject({ tokens: 100 });
		});

		test('after the transaction is verified, a flagged owner buys and switches on nothing', async () => {
			verifyGadget.mockImplementation(async () => true);
			const buy = await get(`/buyGadget/kidpub/${gid}/1/trx8/HIVE`);
			expect(buy.body).toEqual({ error: gadgetRules.ERRORS.inactive, reason: 'inactive' });
			expect(await db.collection('user_tokens').findOne({ _id: 'kidpub' })).toMatchObject({ tokens: 100 });
			expect(await db.collection('user_gadgets').countDocuments({ user: 'kidpub' })).toBe(1);
			for (const p of [`/activateGadget/kidpub/${gid}/1/trx9/HIVE`, `/activateMultiGadget/kidpub/${gid}/1/trx9m/HIVE`]) {
				expect((await get(p)).body).toEqual({ error: 'Product not found' });
			}
			expect(await db.collection('user_gadgets').countDocuments({ status: 'active' })).toBe(0);
		});

		// what a request left behind, without ids, dates and the names that differ
		const strip = (rows, names) => rows.map((r) => JSON.parse(JSON.stringify(r, (k, v) => (['_id', 'date', 'last_updated'].includes(k) ? undefined : v)).replace(new RegExp(names.join('|'), 'g'), 'X')));

		test('a flagged friend is handled exactly like any friend after proof (answers and side effects)', async () => {
			verifyGadget.mockImplementation(async () => true);
			verifyFriend.mockImplementation(async () => true);
			const kidAct = await get(`/activateGadget/adultpub/${gid}/1/trx10/HIVE/kidfriend`);
			const adultAct = await get(`/activateGadget/adultpub2/${gid}/1/trx11/HIVE/adultfriend`);
			expect(kidAct.status).toBe(adultAct.status);
			expect(kidAct.body).toEqual(adultAct.body);
			const rowsOf = async (u) => strip(await db.collection('user_gadgets').find({ user: u }).toArray(), ['adultpub2', 'adultpub', 'kidfriend', 'adultfriend']);
			expect(await rowsOf('adultpub')).toEqual(await rowsOf('adultpub2'));
			expect((await db.collection('user_gadgets').findOne({ user: 'adultpub' })).status).toBe('active');

			const kidAdd = await get('/addFriend/adultpub/kidfriend/1/trx12/HIVE');
			const adultAdd = await get('/addFriend/adultpub2/adultfriend/1/trx13/HIVE');
			expect(kidAdd.status).toBe(adultAdd.status);
			expect(kidAdd.body).toEqual(adultAdd.body);
			expect(kidAdd.body).toEqual({ status: 'success' });
			await db.collection('user_requests').deleteMany({});
			await db.collection('user_requests').insertOne({ initiator: 'kidfriend', target: 'adultpub', request: 'friendship', status: 'pending', date: new Date() });
			await db.collection('user_requests').insertOne({ initiator: 'adultfriend', target: 'adultpub2', request: 'friendship', status: 'pending', date: new Date() });
			const kidAccept = await get('/acceptFriend/adultpub/kidfriend/1/trx14/HIVE');
			const adultAccept = await get('/acceptFriend/adultpub2/adultfriend/1/trx15/HIVE');
			expect(kidAccept.status).toBe(adultAccept.status);
			expect(kidAccept.body).toEqual(adultAccept.body);
			const reqs = async (u) => strip(await db.collection('user_requests').find({ target: u }).toArray(), ['adultpub2', 'adultpub', 'kidfriend', 'adultfriend']);
			expect(await reqs('adultpub')).toEqual(await reqs('adultpub2'));
			const friendsOf = async (u) => strip(await db.collection('friends').find({ $or: [{ userA: u }, { userB: u }] }).toArray(), ['adultpub2', 'adultpub', 'kidfriend', 'adultfriend']);
			expect(await friendsOf('adultpub')).toEqual(await friendsOf('adultpub2'));
			const notes = utils.sendNotification.mock.calls.map((c) => c.slice(1).join('|').replace(/adultpub2|adultpub|kidfriend|adultfriend/g, 'X'));
			expect(notes.length % 2).toBe(0);
			expect(notes.filter((_, i) => i % 2 === 0)).toEqual(notes.filter((_, i) => i % 2 === 1));
		});

		// each route's own answer for a transaction that does not verify (status and raw body)
		const verifyFailure = async (p) => {
			verifyFriend.mockImplementation(async () => false);
			const r = await get(p);
			verifyFriend.mockImplementation(async () => true);
			return r;
		};
		const sameRaw = (a, b) => {
			expect(a.status).toBe(b.status);
			expect(a.text).toBe(b.text);
		};

		test('friend add/accept: a flagged signer gets the route\'s own answer for a transaction that does not verify', async () => {
			const addFail = await verifyFailure('/addFriend/adultpub/adultfriend/1/trx18/HIVE');
			const acceptFail = await verifyFailure('/acceptFriend/adultpub/adultfriend/1/trx19/HIVE');
			expect(addFail.status).toBe(200);
			expect(addFail.body).toEqual({ status: 'error' });
			expect(acceptFail.status).toBe(200);
			expect(acceptFail.body).toEqual({ status: 'error', message: 'Transaction verification failed' });
			verifyFriend.mockImplementation(async () => true);
			sameRaw(await get('/addFriend/kidpub/adultfriend/1/trx16/HIVE'), addFail);
			await db.collection('user_requests').insertOne({ initiator: 'adultfriend', target: 'kidpub', request: 'friendship', status: 'pending', date: new Date() });
			sameRaw(await get('/acceptFriend/kidpub/adultfriend/1/trx17/HIVE'), acceptFail);
			expect(await db.collection('user_requests').countDocuments({ status: 'pending' })).toBe(1);
			expect(await db.collection('friends').countDocuments({})).toBe(0);
		});

		test('friend add/accept: a failed lookup gets the same answer; a flag written after the cache said "not flagged" is seen', async () => {
			const addFail = await verifyFailure('/addFriend/adultpub/adultfriend/1/trx20/HIVE');
			const acceptFail = await verifyFailure('/acceptFriend/adultpub/adultfriend/1/trx21/HIVE');
			await db.collection('user_requests').insertOne({ initiator: 'adultfriend', target: 'adultpub', request: 'friendship', status: 'pending', date: new Date() });
			const { Collection } = jest.requireActual('mongodb');
			const orig = Collection.prototype.findOne;
			const spy = jest.spyOn(Collection.prototype, 'findOne').mockImplementation(function (...args) {
				if (this.collectionName === 'age_restrictions') return Promise.reject(new Error('db down'));
				return orig.apply(this, args);
			});
			try {
				sameRaw(await get('/addFriend/adultpub/adultfriend/1/trx22/HIVE'), addFail);
				sameRaw(await get('/acceptFriend/adultpub/adultfriend/1/trx23/HIVE'), acceptFail);
			} finally {
				spy.mockRestore();
			}
			expect(await db.collection('user_requests').countDocuments({ status: 'pending' })).toBe(1);
			expect(await db.collection('friends').countDocuments({})).toBe(0);
			// the cache says "not flagged", then another process flags the account
			expect(await ageGate.isFlagged(db, 'adultpub2')).toBe(false);
			await db.collection('age_restrictions').insertOne({ _id: 'adultpub2', under18: true, seen_at: new Date().toISOString(), source: 'app_signal' });
			sameRaw(await get('/addFriend/adultpub2/adultfriend/1/trx24/HIVE'), addFail);
			await db.collection('user_requests').insertOne({ initiator: 'adultfriend', target: 'adultpub2', request: 'friendship', status: 'pending', date: new Date() });
			sameRaw(await get('/acceptFriend/adultpub2/adultfriend/1/trx25/HIVE'), acceptFail);
		});

		test('HIVE buys (single and multi): a flagged buyer is refused after payment, recorded for a refund', async () => {
			for (const [p, trx] of [[`/buyGadgetHive/kidpub/${gid}/1/htrx1/HIVE`, 'htrx1'], [`/buyMultiGadgetHive/kidpub/${gid}/1/htrx2/HIVE`, 'htrx2']]) {
				const r = await get(p);
				expect(r.body).toMatchObject({ reason: 'inactive', refund_pending: true });
				const row = await db.collection('gadget_transactions_hive').findOne({ trxID: trx });
				expect(row).toMatchObject({ status: 'refused', reason: 'inactive', refuse_reason_internal: 'ineligible', refund_pending: true });
			}
			expect(verifyPay).toHaveBeenCalledTimes(2);
			expect(await db.collection('user_gadgets').countDocuments({ user: 'kidpub' })).toBe(1);
		});

		test('HIVE buys: a failed lookup is retryable and leaves the payment unused', async () => {
			const { Collection } = jest.requireActual('mongodb');
			const orig = Collection.prototype.findOne;
			const spy = jest.spyOn(Collection.prototype, 'findOne').mockImplementation(function (...args) {
				if (this.collectionName === 'age_restrictions') return Promise.reject(new Error('db down'));
				return orig.apply(this, args);
			});
			try {
				for (const p of [`/buyGadgetHive/adultpub/${gid}/1/htrx3/HIVE`, `/buyMultiGadgetHive/adultpub/${gid}/1/htrx4/HIVE`]) {
					expect((await get(p)).body).toMatchObject({ reason: 'requirements_unavailable' });
				}
			} finally {
				spy.mockRestore();
			}
			expect(verifyPay).not.toHaveBeenCalled();
			expect(await db.collection('gadget_transactions_hive').countDocuments({})).toBe(0);
		});
	});
});
