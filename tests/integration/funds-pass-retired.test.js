/**
 * Funds passwords are retired. Through the real app.js routes against a real MongoDB (set
 * MONGO_TEST_URI): the old funds-password routes answer 410, and the routes that used a
 * funds password now act only for the account of the login session.
 */

const path = require('path');

const MONGO_URI = process.env.MONGO_TEST_URI;
const DB_NAME = 'funds_pass_retired_test_' + Date.now();

for (const m of ['node:fs', 'fs']) {
	jest.doMock(m, () => {
		const actual = jest.requireActual('fs');
		return {
			...actual,
			readFileSync: jest.fn((p, o) => {
				if (path.basename(p) !== 'config.json') return actual.readFileSync(p, o);
				const cfg = JSON.parse(actual.readFileSync(path.join(__dirname, '../test-config.json'), 'utf8'));
				Object.assign(cfg, { mongo_uri: MONGO_URI, mongo_local: MONGO_URI, db_name: DB_NAME });
				// a key this server holds, also on alice's active authority (see the modAction test)
				cfg.test_server_active_key = jest.requireActual('@hiveio/dhive').PrivateKey.fromSeed('funds-pass-retired-server').toString();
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
const KEY = dhive.PrivateKey.fromSeed('funds-pass-retired-alice');
const ACTIVE = dhive.PrivateKey.fromSeed('funds-pass-retired-alice-active');
const SERVER = dhive.PrivateKey.fromSeed('funds-pass-retired-server');
const pub = (k) => k.createPublic().toString();
const sign = (k, msg) => k.sign(dhive.cryptoUtils.sha256(Buffer.from(msg, 'utf8'))).toString();
const modActions = require('../../mod_actions');
const RETIRED = { error: 'Funds passwords have been retired. Your login session is used instead.', code: 'FUNDS_PASS_RETIRED' };

(MONGO_URI ? describe : describe.skip)('funds passwords retired (real app, real MongoDB)', () => {
	const request = require('supertest');
	const { MongoClient } = jest.requireActual('mongodb');
	let app, mc, db, token;
	let ip = 0;
	const nextIp = () => '203.0.113.' + (++ip); // the money routes allow 5 requests per 15 min per IP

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
		utils.getAccountData = jest.fn(async (u) => ({ HIVE: u === 'alice' ? { name: 'alice', posting: { weight_threshold: 1, account_auths: [], key_auths: [[pub(KEY), 1]] }, active: { weight_threshold: 1, account_auths: [], key_auths: [[pub(ACTIVE), 1], [pub(SERVER), 1]] } } : null }));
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

	describe('retired routes', () => {
		test.each([
			['get', '/validatePassForDownload?user=alice&product_id=p1&pass=x'],
			['post', '/setUserFundsPass'],
			['get', '/confirmPaymentPasswordVerify?from=alice'],
			['get', '/userHasFundsPassSet/alice'],
			['get', '/resetFundsPass?user=alice'],
			['get', '/getUnverifiedFundsAccountList/'],
			['get', '/getFullFundsAccountList/'],
		])('%s %s answers 410 and leaves stored funds-password rows alone', async (method, url) => {
			await db.collection('account_funds_pass').deleteMany({});
			await db.collection('account_funds_pass').insertOne({ user: 'alice', pass: 'stored', passVerified: false });
			const r = await request(app)[method](url).set('x-acti-token', token).send({ pass: 'new-pass' });
			expect(r.status).toBe(410);
			expect(r.body).toEqual(RETIRED);
			const rows = await db.collection('account_funds_pass').find({}, { projection: { _id: 0 } }).toArray();
			expect(rows).toEqual([{ user: 'alice', pass: 'stored', passVerified: false }]);
		});
	});

	describe('/reissueDownloadToken', () => {
		beforeEach(async () => {
			await db.collection('user_product_key').deleteMany({});
			await db.collection('user_product_key').insertMany([
				{ user: 'alice', product_id: 'p1', access_token: 'alice-token', enabled: false, date: new Date() },
				{ user: 'bob', product_id: 'p2', access_token: 'bob-token', enabled: false, date: new Date() },
			]);
		});
		const reissue = (qs, tok = token) => {
			const r = request(app).get('/reissueDownloadToken' + qs).set('X-Forwarded-For', nextIp());
			return tok ? r.set('x-acti-token', tok) : r;
		};

		test('requires a session', async () => {
			const r = await reissue('?product_id=p1&user=alice', null);
			expect(r.body).toEqual({ success: false, message: 'Auth token is not provided' });
			expect((await db.collection('user_product_key').findOne({ user: 'alice' })).enabled).toBe(false);
		});

		test('returns the token for a product the session user bought, and re-enables it', async () => {
			const r = await reissue('?product_id=p1');
			expect(r.status).toBe(200);
			expect(r.body.success).toBe('success');
			// a NEW token: the old one stops working
			expect(r.body.access_token).toMatch(/^[0-9a-f]{48}$/);
			expect(r.body.access_token).not.toBe('alice-token');
			const row = await db.collection('user_product_key').findOne({ user: 'alice', product_id: 'p1' });
			expect(row.enabled).toBe(true);
			expect(row.last_updated).toBeInstanceOf(Date);
			expect(row.access_token).toBe(r.body.access_token);
		});

		test("refuses another user's product", async () => {
			const r = await reissue('?product_id=p2');
			expect(r.body).toEqual({ error: 'Access token record not found' });
			expect(JSON.stringify(r.body)).not.toContain('bob-token');
			expect((await db.collection('user_product_key').findOne({ user: 'bob' })).enabled).toBe(false);
		});

		test('a ?user= naming another account is refused', async () => {
			const r = await reissue('?product_id=p2&user=bob');
			expect(r.body).toEqual({ error: 'User mismatch' });
			expect((await db.collection('user_product_key').findOne({ user: 'bob' })).enabled).toBe(false);
		});

		test('product_id must be a non-empty string', async () => {
			for (const qs of ['', '?product_id=', '?product_id=%20', '?product_id=p1&product_id=p2']) {
				const r = await reissue(qs);
				expect(r.body).toEqual({ error: 'generic error' });
			}
			// an operator object is stopped earlier by the app-wide request sanitizer
			const op = await reissue('?product_id[$ne]=x');
			expect(op.body.error).toBeTruthy();
			expect(op.body.access_token).toBeUndefined();
			expect(await db.collection('user_product_key').countDocuments({ enabled: true })).toBe(0);
		});
	});

	describe('/cancelAFITMoveSE', () => {
		beforeEach(async () => {
			await db.collection('powering_down_he').deleteMany({});
			await db.collection('powering_down_he').insertMany([
				{ user: 'alice', daily_afit_transfer: 100, date: new Date() },
				{ user: 'bob', daily_afit_transfer: 200, date: new Date() },
			]);
		});
		const cancel = (body, tok = token) => {
			const r = request(app).post('/cancelAFITMoveSE').set('X-Forwarded-For', nextIp()).send(body);
			return tok ? r.set('x-acti-token', tok) : r;
		};
		const users = async () => (await db.collection('powering_down_he').find({}).toArray()).map((x) => x.user).sort();

		test('requires a session (a funds password alone does nothing)', async () => {
			const r = await cancel({ user: 'alice', fundsPass: 'whatever' }, null);
			expect(r.body).toEqual({ success: false, message: 'Auth token is not provided' });
			expect(await users()).toEqual(['alice', 'bob']);
		});

		test('a body.user naming another account is refused', async () => {
			const r = await cancel({ user: 'bob' });
			expect(r.body).toEqual({ error: 'User mismatch' });
			expect(await users()).toEqual(['alice', 'bob']);
		});

		test("cancels only the session user's power down", async () => {
			const r = await cancel({ user: 'alice' });
			expect(r.body).toEqual({ status: 'Success' });
			expect(await users()).toEqual(['bob']);
		});

		test('body.user is optional', async () => {
			const r = await cancel({});
			expect(r.body).toEqual({ status: 'Success' });
			expect(await users()).toEqual(['bob']);
		});
	});

	test('/modAction: a logged-in account that is not a moderator cannot ban (old request shape)', async () => {
		const r = await request(app).post('/modAction').set('X-Forwarded-For', nextIp()).set('x-acti-token', token)
			.send({ targetAction: 'ban', banuser: 'bob', moderator: 'alice', fundsPass: 'x' });
		expect(r.status).toBe(403);
		const c = await request(app).post('/modActionChallenge').set('X-Forwarded-For', nextIp()).set('x-acti-token', token)
			.send({ targetAction: 'ban', banuser: 'bob', ban_length: '10', ban_reason: 'spam' });
		expect(c.status).toBe(403);
		expect(await db.collection('banned_accounts').countDocuments({})).toBe(0);
	});

	test('/modAction: a moderator session alone cannot ban - the Keychain approval is required', async () => {
		await db.collection('team').insertOne({ name: 'alice', title: 'moderator', status: 'active' });
		try {
			const r = await request(app).post('/modAction').set('X-Forwarded-For', nextIp()).set('x-acti-token', token)
				.send({ targetAction: 'ban', banuser: 'bob', ban_length: '10', ban_reason: 'spam' });
			expect(r.status).toBe(400);
			const forged = await request(app).post('/modAction').set('X-Forwarded-For', nextIp()).set('x-acti-token', token)
				.send({ nonce: 'ab'.repeat(32), signature: '1f' + '00'.repeat(64), targetAction: 'ban', banuser: 'bob' });
			expect(forged.status).toBe(403);
			expect(await db.collection('banned_accounts').countDocuments({})).toBe(0);
		} finally {
			await db.collection('team').deleteMany({ name: 'alice' });
		}
	});

	test('/modAction: a moderator bans and unbans with a Keychain-signed (active key) approval, once', async () => {
		await db.collection('team').insertOne({ name: 'alice', title: 'moderator', status: 'active' });
		const post = (route, body) => request(app).post(route).set('X-Forwarded-For', nextIp()).set('x-acti-token', token).send(body);
		try {
			const ch = await post('/modActionChallenge', { targetAction: 'ban', banuser: '@Bob', ban_length: '30', ban_reason: 'spam' });
			expect(ch.status).toBe(200);
			expect(ch.body.message).toContain('action: ban');
			expect(ch.body.message).toContain('user: bob');
			// a signature over a different message (another user) does not approve this one
			const wrong = await post('/modAction', { nonce: ch.body.nonce, signature: sign(ACTIVE, ch.body.message.replace('user: bob', 'user: carol')) });
			expect(wrong.status).toBe(403);
			// the nonce was used up by the failed try
			const late = await post('/modAction', { nonce: ch.body.nonce, signature: sign(ACTIVE, ch.body.message) });
			expect(late.status).toBe(403);
			// a key this server holds never approves, even when it is on the moderator's authority
			const chs = await post('/modActionChallenge', { targetAction: 'ban', banuser: 'bob', ban_length: '30', ban_reason: 'spam' });
			const serverKey = await post('/modAction', { nonce: chs.body.nonce, signature: sign(SERVER, chs.body.message) });
			expect(serverKey.status).toBe(403);
			expect(await db.collection('team_transactions').countDocuments({ result: 'refused: signed with a server-held key', signed_by: pub(SERVER) })).toBe(1);
			// the posting key is not enough
			const chp = await post('/modActionChallenge', { targetAction: 'ban', banuser: 'bob', ban_length: '30', ban_reason: 'spam' });
			const posting = await post('/modAction', { nonce: chp.body.nonce, signature: sign(KEY, chp.body.message) });
			expect(posting.status).toBe(403);
			expect(await db.collection('banned_accounts').countDocuments({})).toBe(0);
			// refusals are kept for review
			expect(await db.collection('team_transactions').countDocuments({ result: /^refused/ })).toBe(3);
			await db.collection('team_transactions').deleteMany({});

			const ch2 = await post('/modActionChallenge', { targetAction: 'ban', banuser: 'bob', ban_length: '30', ban_reason: 'spam' });
			// fields sent with the approval are ignored: the signed, stored action runs
			const ok = await post('/modAction', { nonce: ch2.body.nonce, signature: sign(ACTIVE, ch2.body.message), banuser: 'carol' });
			expect(ok.body).toEqual({ status: 'success' });
			const bans = await db.collection('banned_accounts').find({}).toArray();
			expect(bans.map((b) => [b.user, b.ban_status, b.banned_by])).toEqual([['bob', 'active', undefined]]);
			const replay = await post('/modAction', { nonce: ch2.body.nonce, signature: sign(ACTIVE, ch2.body.message) });
			expect(replay.status).toBe(403);
			const log = await db.collection('team_transactions').find({ action: 'ban', result: { $not: /^refused/ } }).toArray();
			expect(log).toHaveLength(1);
			expect(log[0]).toMatchObject({ moderator: 'alice', user: 'bob', result: 'success', signed_by: pub(ACTIVE) });

			const ch3 = await post('/modActionChallenge', { targetAction: 'unban', unbanuser: 'bob' });
			const un = await post('/modAction', { nonce: ch3.body.nonce, signature: sign(ACTIVE, ch3.body.message) });
			expect(un.body).toEqual({ status: 'success' });
			expect(await db.collection('banned_accounts').countDocuments({ ban_status: 'active' })).toBe(0);

			const signed = async (fields) => {
				const c = await post('/modActionChallenge', fields);
				return post('/modAction', { nonce: c.body.nonce, signature: sign(ACTIVE, c.body.message) });
			};
			const v1 = await signed({ targetAction: 'verifynewbie', account: 'newbie1', verif_link: 'https://x.com/p/1' });
			expect(v1.body).toEqual({ status: 'success' });
			const v2 = await signed({ targetAction: 'verifynewbie', account: 'newbie1', verif_link: 'https://x.com/p/1' });
			expect(v2.body).toEqual({ status: '@newbie1 is already verified' });
			expect(await db.collection('verified_newbie').countDocuments({ user: 'newbie1', verif_mod: 'alice' })).toBe(1);

			// an expired approval is refused
			const old = await post('/modActionChallenge', { targetAction: 'unban', unbanuser: 'bob' });
			await db.collection('mod_action_challenges').updateOne({ _id: old.body.nonce }, { $set: { expires_at: new Date(Date.now() - 1000) } });
			const expired = await post('/modAction', { nonce: old.body.nonce, signature: sign(ACTIVE, old.body.message) });
			expect(expired.status).toBe(403);

			// a nonce issued to another moderator cannot be used
			await db.collection('mod_action_challenges').insertOne({ _id: 'cd'.repeat(32), moderator: 'carol', action: 'ban',
				params: { user: 'bob', ban_length: '1', ban_reason: 'x' }, expires_at: new Date(Date.now() + 60000) });
			// signed correctly for alice, so only the nonce's owner check can refuse it
			const refusedBefore = await db.collection('team_transactions').countDocuments({ result: /^refused/ });
			const params = { user: 'bob', ban_length: '1', ban_reason: 'x' };
			const theirs = await post('/modAction', { nonce: 'cd'.repeat(32), signature: sign(ACTIVE, modActions.actionMessage('alice', 'cd'.repeat(32), 'ban', params)) });
			expect(theirs.status).toBe(403);
			expect(await db.collection('team_transactions').countDocuments({ result: /^refused/ })).toBe(refusedBefore);
			expect(await db.collection('banned_accounts').countDocuments({ ban_status: 'active' })).toBe(0);

			// actions without their own limits yet stay off
			const vote = await post('/modActionChallenge', { targetAction: 'reward', fullurl: 'https://x/@a/b', power: '100' });
			expect(vote.status).toBe(403);
		} finally {
			await db.collection('team').deleteMany({ name: 'alice' });
			await db.collection('banned_accounts').deleteMany({});
			await db.collection('team_transactions').deleteMany({});
			await db.collection('verified_newbie').deleteMany({});
			await db.collection('mod_action_challenges').deleteMany({});
		}
	}, 60000); // about 20 requests through the real app
	test('/modAction: free signup links - signed, limited to 3 a day, expiring, no referral', async () => {
		await db.collection('team').insertOne({ name: 'alice', title: 'moderator', status: 'active' });
		const post = (route, body) => request(app).post(route).set('X-Forwarded-For', nextIp()).set('x-acti-token', token).send(body);
		const signed = async (fields) => {
			const c = await post('/modActionChallenge', fields);
			if (c.status !== 200) return c;
			return post('/modAction', { nonce: c.body.nonce, signature: sign(ACTIVE, c.body.message) });
		};
		const fields = (n) => ({ targetAction: 'freesignup', signusername: 'newguy' + n, txlink: 'https://x.com/req/' + n });
		try {
			const first = await signed(fields(1));
			expect(first.status).toBe(200);
			expect(first.body.status).toBe('success');
			expect(first.body.link).toMatch(/^https:\/\/actifit\.io\/signup\?promo=[A-Za-z0-9_-]{16}$/);
			expect(first.body.audit).toBeUndefined();
			const code = await db.collection('signup_promo_codes').findOne({ created_by: 'alice' });
			expect(code).toMatchObject({ entries: 1, delegation: true, signup_reward: true, referrer_reward: false,
				for_user: 'newguy1', txlink: 'https://x.com/req/1', source: 'moderator' });
			expect(code.assigned_user).toBeUndefined();
			expect(code.expires_at.getTime() - code.date.getTime()).toBe(modActions.FREE_SIGNUP_TTL_MS);
			const audit = await db.collection('team_transactions').findOne({ action: 'freesignup' });
			expect(audit).toMatchObject({ moderator: 'alice', user: 'newguy1', result: 'success', signed_by: pub(ACTIVE) });
			expect(String(audit.promo_id)).toBe(String(code._id));
			expect(String(code.audit_id)).toBe(String(audit._id));

			expect((await signed(fields(2))).body.status).toBe('success');
			expect((await signed(fields(3))).body.status).toBe('success');
			// the fourth is refused before Keychain is asked
			const fourth = await post('/modActionChallenge', fields(4));
			expect(fourth.status).toBe(429);
			expect(fourth.body.error).toMatch(/3 free signup links a day/);

			// approvals asked for while under the limit are re-checked when the link is made
			await db.collection('signup_promo_codes').deleteMany({ for_user: 'newguy3' });
			const a = await post('/modActionChallenge', fields(5));
			const b = await post('/modActionChallenge', fields(6));
			expect([a.status, b.status]).toEqual([200, 200]);
			expect((await post('/modAction', { nonce: a.body.nonce, signature: sign(ACTIVE, a.body.message) })).body.status).toBe('success');
			const late = await post('/modAction', { nonce: b.body.nonce, signature: sign(ACTIVE, b.body.message) });
			expect(late.status).toBe(429);
			expect(await db.collection('signup_promo_codes').countDocuments({ created_by: 'alice' })).toBe(3);
			expect(await db.collection('team_transactions').countDocuments({ action: 'freesignup', result: 'refused: limit reached' })).toBe(1);

			// a week's limit counts older links too
			await db.collection('signup_promo_codes').updateMany({ created_by: 'alice' }, { $set: { date: new Date(Date.now() - 2 * 86400000) } });
			await db.collection('signup_promo_codes').insertMany([...Array(7)].map((_, i) => ({ code: 'old' + i, created_by: 'alice', source: 'moderator', entries: 0, date: new Date(Date.now() - 3 * 86400000) })));
			const week = await post('/modActionChallenge', fields(7));
			expect(week.status).toBe(429);
			expect(week.body.error).toMatch(/10 free signup links a week/);

			// the moderator sees their own links and whether each was used
			const mine = await request(app).get('/modFreeSignups').set('X-Forwarded-For', nextIp()).set('x-acti-token', token);
			expect(mine.status).toBe(200);
			expect(mine.body.links).toHaveLength(10);
			expect(mine.body.links.filter((l) => l.state === 'used')).toHaveLength(7);
			expect(mine.body.links.filter((l) => l.state === 'unused')).toHaveLength(3);
			// a session alone never gets usable codes back: only their first characters
			for (const l of mine.body.links) {
				expect(l.link).toBeUndefined();
				expect(l.code_start).toHaveLength(4);
			}
			expect(JSON.stringify(mine.body)).not.toContain(first.body.link.split('=')[1]);
		} finally {
			await db.collection('team').deleteMany({ name: 'alice' });
			await db.collection('signup_promo_codes').deleteMany({});
			await db.collection('team_transactions').deleteMany({});
			await db.collection('mod_action_challenges').deleteMany({});
		}
	}, 60000);
});
