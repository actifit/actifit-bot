/**
 * AFIT balance writers through the real app.js routes, against a real MongoDB (set
 * MONGO_TEST_URI): gadget buys, workout buys, deposit credits, the balance rebuild, web
 * rewards and the admin-secret gates. Chain checks are stubbed on utils.
 */

const { seedSignedBuy } = require('../helpers/signed_buy');
const path = require('path');

const MONGO_URI = process.env.MONGO_TEST_URI;
const DB_NAME = 'afit_routes_test_' + Date.now();
const ADMIN_TOKEN = 'test-admin-ops-token';
const WALLET = 'wallet.test';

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
					hive_engine_trans_acct_his: 'https://history.example.invalid/accountHistory',
					hive_engine_actifit_he: WALLET, steem_engine_actifit_se: WALLET,
					workoutGenerationFeesAFIT: 5,
					actifitWebVoteToken: 'vote-token', actifitWebEditRewardAmount: 2, gadget_buy_account: 'gadget.payee',
					max_afit_steem_upvotes_per_session: 2,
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
jest.doMock('firebase-admin', () => ({ initializeApp: jest.fn(), credential: { cert: jest.fn() }, messaging: jest.fn(() => ({})) }));
jest.doMock('@hiveio/dhive', () => {
	const actual = jest.requireActual('@hiveio/dhive');
	return { ...actual, Client: jest.fn(() => ({ database: { call: jest.fn(async (m) => (m === 'get_account_history' ? [] : null)) } })) };
});
jest.doMock('web3', () => { const W = jest.fn(() => ({ eth: { Contract: jest.fn(() => ({ methods: {} })), accounts: { wallet: { add: jest.fn(), create: jest.fn() } } }, utils: {} })); W.Web3 = W; return W; });
jest.doMock('sscjs', () => jest.fn(() => ({ find: jest.fn(() => Promise.resolve([])), findOne: jest.fn(() => Promise.resolve(null)) })));

const dhive = jest.requireActual('@hiveio/dhive');
const KEY = dhive.PrivateKey.fromSeed('afit-routes-key');
const pub = (k) => k.createPublic().toString();

(MONGO_URI ? describe : describe.skip)('AFIT balance writers (real app, real MongoDB)', () => {
	const request = require('supertest');
	const { MongoClient, ObjectId } = jest.requireActual('mongodb');
	let app, mc, db, utils, token, ipN = 0;
	const ip = () => '198.51.100.' + ((ipN++ % 250) + 1);
	const bal = async (u) => { const d = await db.collection('user_tokens').findOne({ _id: u }); return d ? d.tokens : undefined; };
	const setBal = (u, tokens) => db.collection('user_tokens').replaceOne({ _id: u }, { _id: u, user: u, tokens }, { upsert: true });
	const ledger = (q) => db.collection('token_transactions').find(q).toArray();
	let logSpy;

	beforeAll(async () => {
		const origSetTimeout = global.setTimeout;
		jest.spyOn(global, 'setTimeout').mockImplementation((fn, d) => ((typeof d === 'number' && d > 20000) ? null : origSetTimeout(fn, d)));
		jest.spyOn(global, 'setInterval').mockImplementation(() => null);
		const express = require('express');
		const listen = express.application.listen;
		express.application.listen = jest.fn(() => ({ setTimeout: jest.fn(), close: jest.fn() }));
		app = require('../../app');
		express.application.listen = listen;
		utils = require('../../utils');
		utils.getAccountData = jest.fn(async () => ({ HIVE: { name: 'alice', posting: { weight_threshold: 1, account_auths: [], key_auths: [[pub(KEY), 1]] } } }));
		utils.validateAccountLogin = jest.fn(async (u, k) => ({ result: u === 'alice' && k === KEY.toString(), account: { name: 'alice' } }));
		utils.sendNotification = jest.fn(async () => true);
		mc = await MongoClient.connect(MONGO_URI);
		db = mc.db(DB_NAME);
		for (let i = 0; i < 60; i++) {
			const r = await request(app).get('/userSettings/nobody');
			if (r.status === 200) break;
			await new Promise((res) => origSetTimeout(res, 500));
		}
		// the startup index check is fire-and-forget: wait for the TTL index it adds
		for (let i = 0; i < 40; i++) {
			const idx = await db.collection('request_locks').indexes().catch(() => []);
			if (idx.some((x) => x.name === 'request_locks_ttl')) break;
			await new Promise((res) => origSetTimeout(res, 250));
		}
		const login = await request(app).post('/loginAuth').set('X-Forwarded-For', ip()).send({ username: 'alice', ppkey: KEY.toString() });
		token = login.body.token;
	}, 120000);
	afterAll(async () => {
		if (db) await db.dropDatabase();
		if (mc) await mc.close();
		await Promise.all(appClients.map((c) => c.close().catch(() => {})));
	});
	beforeEach(async () => {
		logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
		for (const c of ['user_tokens', 'token_transactions', 'user_gadgets', 'products', 'request_locks', 'exchange_afit_steem', 'banned_accounts', 'verified_tx']) {
			await db.collection(c).deleteMany({});
		}
		utils.verifyGadgetTransaction = jest.fn(async () => true);
		utils.verifyWorkoutTransaction = jest.fn(async () => true);
	});
	afterEach(() => logSpy.mockRestore());
	// a gadget buy, with its signed transaction stored first (the routes look it up before any lock)
	const getBuy = (url) => {
		const headers = {};
		const t = {
			set(k, v) { Object.assign(headers, typeof k === 'object' ? k : { [k]: v }); return t; },
			then(ok, bad) { return seedSignedBuy(db, url, 'gadget.payee').then(() => request(app).get(url).set(headers)).then(ok, bad); },
		};
		return t;
	};

	test('startup does NOT build the ledger indexes; without them a deposit still credits once', async () => {
		expect(token).toBeTruthy();
		const names = (await db.collection('token_transactions').indexes()).map((i) => i.name);
		expect(names).not.toContain('afit_deposit_unique');
		expect(names).not.toContain('afit_web_reward_unique');
		expect((await db.collection('request_locks').indexes()).find((i) => i.name === 'request_locks_ttl')).toMatchObject({ expireAfterSeconds: 3600 });
		// the per-user lock + keyed upsert are the guard until the indexes are built by hand
		await setBal('alice', 0);
		utils.confirmSEAFITReceived = jest.fn(async () => ({ operation: 'tokens_transfer', from: 'alice', to: WALLET, symbol: 'AFIT', quantity: '4', transactionId: 'dep-noidx', timestamp: 1790000000 }));
		const rec = () => request(app).get('/confirmAFITSEReceipt?user=alice').set('X-Forwarded-For', ip()).set('x-acti-token', token);
		await Promise.all([rec(), rec(), rec(), rec()]);
		expect(await bal('alice')).toBe(4);
		expect(await ledger({ user: 'alice', se_trx_ref: 'dep-noidx' })).toHaveLength(1);
		// build them as the ops procedure would, for the rest of this file
		await require('../../afit_balance').createLedgerIndexes(db);
	});

	describe('gadget buys', () => {
		const gadget = (over = {}) => Object.assign({
			_id: new ObjectId(), name: 'Boost', level: 1, type: 'ingame', count: 10, active: true,
			price: [{ price: 100, currency: 'AFIT', actifit_percent_cut: 10 }],
			benefits: { time_span: 7, time_unit: 'days' },
		}, over);
		const buy = (user, id, trx) => getBuy('/buyGadget/' + user + '/' + id + '/1/' + trx + '/HIVE').set('X-Forwarded-For', ip());

		test('two concurrent buys with balance for one: exactly one succeeds, the other is refused', async () => {
			const p = gadget();
			await db.collection('products').insertOne(p);
			await setBal('alice', 150);
			const [a, b] = await Promise.all([buy('alice', p._id, 'trxA'), buy('alice', p._id, 'trxB')]);
			const bodies = [a.body, b.body];
			expect(bodies.filter((x) => x.status === 'Success')).toHaveLength(1);
			expect(bodies.find((x) => x.status === 'Success')).toEqual({ status: 'Success', user_tokens: 50 });
			expect(bodies.find((x) => x.status !== 'Success')).toEqual({ error: 'Account does not have enough AFIT funds' });
			expect(await bal('alice')).toBe(50);
			expect(await ledger({ user: 'alice', reward_activity: 'Buy Product' })).toHaveLength(1);
			expect(await db.collection('user_gadgets').countDocuments({ user: 'alice' })).toBe(1);
			expect((await db.collection('products').findOne({ _id: p._id })).count).toBe(9);
			expect(await db.collection('request_locks').countDocuments({})).toBe(0);
		});

		test('a product without benefits is refused before any AFIT is taken (and nothing crashes)', async () => {
			const p = gadget({ benefits: undefined });
			await db.collection('products').insertOne(p);
			await setBal('alice', 500);
			const r = await buy('alice', p._id, 'trxC');
			expect(r.body.error).toMatch(/no valid benefits/);
			expect(await bal('alice')).toBe(500);
			expect(await ledger({ user: 'alice' })).toHaveLength(0);
			// the app is still up
			expect((await request(app).get('/userSettings/nobody')).status).toBe(200);
		});

		test('a product that is not an in-game gadget, or has no valid price, is refused', async () => {
			const real = gadget({ type: 'real' });
			const free = gadget({ price: [{ price: -5, currency: 'AFIT' }] });
			await db.collection('products').insertMany([real, free]);
			await setBal('alice', 500);
			expect((await buy('alice', real._id, 'trxD')).body.error).toMatch(/not an in-game gadget/);
			expect((await buy('alice', free._id, 'trxE')).body.error).toMatch(/price is not valid/);
			expect(await bal('alice')).toBe(500);
			expect(await ledger({ user: 'alice' })).toHaveLength(0);
		});

		test('multi-gadget: the total is taken once; a balance short of the total buys nothing', async () => {
			const p1 = gadget({ price: [{ price: 40, currency: 'AFIT' }] });
			const p2 = gadget({ price: [{ price: 60, currency: 'AFIT' }] });
			await db.collection('products').insertMany([p1, p2]);
			await setBal('alice', 90);
			const multi = (trx) => getBuy('/buyMultiGadget/alice/' + p1._id + '-' + p2._id + '/1/' + trx + '/HIVE').set('X-Forwarded-For', ip());
			expect((await multi('trxM1')).body).toEqual({ error: 'Account does not have enough AFIT funds' });
			expect(await bal('alice')).toBe(90);
			expect(await ledger({ user: 'alice' })).toHaveLength(0);
			await setBal('alice', 130);
			expect((await multi('trxM2')).body).toEqual({ status: 'Success', user_tokens: 30 });
			expect((await ledger({ user: 'alice' })).map((x) => x.token_count).sort()).toEqual([-40, -60]);
			expect(await db.collection('user_gadgets').countDocuments({ user: 'alice' })).toBe(2);
		});

		test('multi-gadget partial delivery: the undelivered items are refunded and reported', async () => {
			const p1 = gadget({ price: [{ price: 10, currency: 'AFIT' }] });
			const p2 = gadget({ price: [{ price: 20, currency: 'AFIT' }] });
			const p3 = gadget({ price: [{ price: 40, currency: 'AFIT' }] });
			await db.collection('products').insertMany([p1, p2, p3]);
			await setBal('alice', 100);
			// make the user_gadgets insert fail for item 2 (and only item 2)
			await db.collection('user_gadgets').createIndex({ gadget: 1 }, { unique: true, name: 'test_fail_item2' });
			await db.collection('user_gadgets').insertOne({ user: 'someone-else', gadget: p2._id });
			try {
				const r = await getBuy('/buyMultiGadget/alice/' + p1._id + '-' + p2._id + '-' + p3._id + '/1/trxP/HIVE').set('X-Forwarded-For', ip());
				expect(r.body).toEqual({ error: 'Error performing buy action. DB storing issue', delivered: [String(p1._id)] });
				expect(await bal('alice')).toBe(90); // only item 1 charged
				const rows = await ledger({ user: 'alice' });
				expect(rows.map((x) => x.product_id)).toEqual([String(p1._id)]);
				expect(rows.map((x) => x.token_count)).toEqual([-10]);
				const owned = await db.collection('user_gadgets').find({ user: 'alice' }).toArray();
				expect(owned.map((g) => String(g.gadget))).toEqual([String(p1._id)]);
				expect(logSpy.mock.calls.some((c) => /PARTIALLY DELIVERED/.test(String(c[0])))).toBe(true);
			} finally {
				await db.collection('user_gadgets').dropIndex('test_fail_item2');
			}
		});

		test('multi-gadget: a stock reservation that throws charges nothing and gives back what was reserved', async () => {
			const { Collection } = jest.requireActual('mongodb');
			const p1 = gadget({ price: [{ price: 10, currency: 'AFIT' }], count: 5 });
			const p2 = gadget({ price: [{ price: 20, currency: 'AFIT' }], count: 5 });
			const p3 = gadget({ price: [{ price: 40, currency: 'AFIT' }], count: 5 });
			await db.collection('products').insertMany([p1, p2, p3]);
			await setBal('alice', 100);
			const realUpdateOne = Collection.prototype.updateOne;
			// the stock reservation of item 2 (and only item 2) throws, as a DB blip would
			const spy = jest.spyOn(Collection.prototype, 'updateOne').mockImplementation(function (filter, update, ...rest) {
				if (this.collectionName === 'products' && filter && String(filter._id) === String(p2._id) && update && update.$inc && update.$inc.count < 0) {
					return Promise.reject(new Error('stock update exploded'));
				}
				return realUpdateOne.call(this, filter, update, ...rest);
			});
			try {
				const r = await getBuy('/buyMultiGadget/alice/' + p1._id + '-' + p2._id + '-' + p3._id + '/1/trxStock/HIVE').set('X-Forwarded-For', ip());
				expect(r.body).toEqual({ error: 'Error performing buy action' });
			} finally {
				spy.mockRestore();
			}
			expect(await bal('alice')).toBe(100);
			expect(await ledger({ user: 'alice' })).toHaveLength(0);
			expect(await db.collection('user_gadgets').countDocuments({ user: 'alice' })).toBe(0);
			const counts = Object.fromEntries((await db.collection('products').find({}).toArray()).map((x) => [String(x._id), x.count]));
			expect(counts).toEqual({ [String(p1._id)]: 5, [String(p2._id)]: 5, [String(p3._id)]: 5 });
			expect(await db.collection('request_locks').countDocuments({})).toBe(0);
		});

		describe('purchase rules (checked on the server, before the signed transaction is used)', () => {
			const DAY = 24 * 3600 * 1000;
			const refused = async (p, trx, pattern, reason, bal0 = 500) => {
				await setBal('alice', bal0);
				const rowsBefore = (await ledger({ user: 'alice' })).length;
				utils.verifyGadgetTransaction.mockClear();
				const r = await buy('alice', p._id, trx);
				expect(r.body.error).toMatch(pattern);
				expect(r.body.reason).toBe(reason);
				expect(utils.verifyGadgetTransaction).not.toHaveBeenCalled();
				expect(await bal('alice')).toBe(bal0);
				expect(await ledger({ user: 'alice' })).toHaveLength(rowsBefore);
			};

			test('an inactive product is refused', async () => {
				const p = gadget({ active: false });
				await db.collection('products').insertOne(p);
				await refused(p, 'trxR1', /no longer available/, 'inactive');
				const q = gadget({ active: undefined });
				await db.collection('products').insertOne(q);
				await refused(q, 'trxR1b', /no longer available/, 'inactive');
			});

			test('the sale window: before sale_start, from sale_end on, and a seasonal product with no sale_end', async () => {
				const early = gadget({ sale_start: new Date(Date.now() + DAY).toISOString() });
				const over = gadget({ sale_end: new Date(Date.now() - 1000).toISOString() });
				const seasonal = gadget({ specialevent: true, event: 'Christmas' });
				const junk = gadget({ sale_end: 'next tuesday' });
				await db.collection('products').insertMany([early, over, seasonal, junk]);
				await refused(early, 'trxR2', /not on sale yet/, 'not_started');
				await refused(over, 'trxR3', /no longer available/, 'ended');
				await refused(seasonal, 'trxR4', /no longer available/, 'no_sale_window');
				await refused(junk, 'trxR4b', /no longer available/, 'inactive');
			});

			test('a seasonal product inside its window sells', async () => {
				const p = gadget({ specialevent: true, sale_start: new Date(Date.now() - DAY).toISOString(), sale_end: new Date(Date.now() + DAY).toISOString() });
				await db.collection('products').insertOne(p);
				await setBal('alice', 500);
				expect((await buy('alice', p._id, 'trxR5')).body).toEqual({ status: 'Success', user_tokens: 400 });
			});

			test('sold out: count 0, and a cart asking for more than is left', async () => {
				const none = gadget({ count: 0 });
				const one = gadget({ count: 1, price: [{ price: 10, currency: 'AFIT' }] });
				await db.collection('products').insertMany([none, one]);
				await refused(none, 'trxR6', /sold out/, 'sold_out');
				const r = await getBuy('/buyMultiGadget/alice/' + one._id + '-' + one._id + '/1/trxR7/HIVE').set('X-Forwarded-For', ip());
				expect(r.body.reason).toBe('sold_out');
				expect(await bal('alice')).toBe(500);
				expect((await db.collection('products').findOne({ _id: one._id })).count).toBe(1);
			});

			test('max_per_user counts copies already owned and the ones in this order', async () => {
				const p = gadget({ max_per_user: 2, price: [{ price: 10, currency: 'AFIT' }] });
				await db.collection('products').insertOne(p);
				await db.collection('user_gadgets').insertOne({ user: 'alice', gadget: p._id, status: 'consumed' });
				await setBal('alice', 500);
				const r = await getBuy('/buyMultiGadget/alice/' + p._id + '-' + p._id + '/1/trxR8/HIVE').set('X-Forwarded-For', ip());
				expect(r.body.reason).toBe('max_per_user');
				expect((await buy('alice', p._id, 'trxR9')).body.status).toBe('Success');
				await refused(p, 'trxR10', /maximum/, 'max_per_user', 490);
			});

			test('requirements: consumed copies of another gadget, and an AFIT balance', async () => {
				const p = gadget({ requirements: [{ item: 'Boost', level: 1, count: 2 }, { item: 'AFIT', count: 300 }] });
				await db.collection('products').insertOne(p);
				await db.collection('user_gadgets').insertMany([
					{ user: 'alice', gadget_name: 'Boost', gadget_level: 1, status: 'consumed' },
					{ user: 'alice', gadget_name: 'Boost', gadget_level: 1, status: 'active' },
				]);
				await refused(p, 'trxR11', /Requirements/, 'requirements');
				await db.collection('user_gadgets').insertOne({ user: 'alice', gadget_name: 'Boost', gadget_level: 1, status: 'consumed' });
				await refused(p, 'trxR12', /Requirements/, 'requirements', 250);
				await setBal('alice', 500);
				expect((await buy('alice', p._id, 'trxR13')).body.status).toBe('Success');
			});

			test('a stock count stored as text is enforced (and stored back as a number)', async () => {
				const zero = gadget({ count: '0' });
				const one = gadget({ count: '1', price: [{ price: 10, currency: 'AFIT' }] });
				const junk = gadget({ count: '0x10' });
				await db.collection('products').insertMany([zero, one, junk]);
				await refused(zero, 'trxS1', /sold out/, 'sold_out');
				await refused(junk, 'trxS2', /sold out/, 'sold_out');
				await setBal('alice', 500);
				expect((await buy('alice', one._id, 'trxS3')).body.status).toBe('Success');
				expect((await db.collection('products').findOne({ _id: one._id })).count).toBe(0);
				expect((await buy('alice', one._id, 'trxS4')).body.reason).toBe('sold_out');
			});

			test('requirements count old "@user" rows and a level stored as text; a gadget requirement with no level is refused', async () => {
				const bad = gadget({ requirements: [{ item: 'Cap', count: 1 }] });
				await db.collection('products').insertOne(bad);
				await refused(bad, 'trxQ0', /Requirements/, 'requirements');
				const p = gadget({ requirements: [{ item: 'Boost', level: 2, count: 2 }, { item: 'Cap', level: 4, count: 1 }] });
				await db.collection('products').insertOne(p);
				await db.collection('user_gadgets').insertMany([
					{ user: '@alice', gadget_name: 'Boost', gadget_level: 2, status: 'consumed' },
					{ user: 'alice', gadget_name: 'Boost', gadget_level: '2', status: 'consumed' },
					{ user: 'alice', gadget_name: 'Cap', gadget_level: 4, status: 'consumed' },
				]);
				await setBal('alice', 500);
				expect((await buy('alice', p._id, 'trxQ1')).body.status).toBe('Success');
			});

			test('/productBuyCheck also refuses what the buy would refuse for the product itself', async () => {
				const p = gadget({ price: [{ price: -1, currency: 'AFIT' }] });
				await db.collection('products').insertOne(p);
				expect((await request(app).get('/productBuyCheck/alice/' + p._id)).body).toEqual({ ok: false, reason: 'invalid', error: 'Product price is not valid' });
			});

			test('/activeCosmetics answers a bare array: a held or used-up Snow Globe while it shows, [] for anyone else', async () => {
				const globe = gadget({ name: 'Snow Globe', cosmetic: { kind: 'frame', id: 'snow_globe' }, cosmetic_until: '2099-01-06T00:00:00Z' });
				const gone = gadget({ name: 'Old Globe', cosmetic: { kind: 'frame', id: 'old_globe' }, cosmetic_until: '2020-01-01T00:00:00Z' });
				await db.collection('products').insertMany([globe, gone]);
				await db.collection('user_gadgets').insertMany([{ user: 'alice', gadget: globe._id, status: 'bought' }, { user: 'alice', gadget: gone._id, status: 'active' },
					{ user: 'carol', gadget: globe._id, status: 'consumed' }, { user: 'carol', gadget: gone._id, status: 'consumed' }]);
				const r = await request(app).get('/activeCosmetics/alice').set('X-Forwarded-For', ip());
				expect(r.status).toBe(200);
				expect(r.body).toEqual([{ id: 'snow_globe', kind: 'frame', until: '2099-01-06T00:00:00.000Z' }]);
				const used = await request(app).get('/activeCosmetics/carol').set('X-Forwarded-For', ip());
				expect(used.body).toEqual([{ id: 'snow_globe', kind: 'frame', until: '2099-01-06T00:00:00.000Z' }]); // used up, still before cosmetic_until
				for (const u of ['nobody', '@ALICE.', 'x']) {
					const e = await request(app).get('/activeCosmetics/' + encodeURIComponent(u)).set('X-Forwarded-For', ip());
					expect([e.status, e.body]).toEqual([200, []]);
				}
			});

			test('/productBuyCheck answers with the same rules', async () => {
				const p = gadget({ count: 0 });
				await db.collection('products').insertOne(p);
				expect((await request(app).get('/productBuyCheck/alice/' + p._id)).body).toEqual({ ok: false, reason: 'sold_out', error: 'This item is sold out' });
				await db.collection('products').updateOne({ _id: p._id }, { $set: { count: 3 } });
				expect((await request(app).get('/productBuyCheck/alice/' + p._id)).body).toEqual({ ok: true });
				expect((await request(app).get('/productBuyCheck/alice/0123456789abcdef01234567')).body.reason).toBe('not_found');
			});

			test('a partial delivery gives the stock of the undelivered items back', async () => {
				const p1 = gadget({ price: [{ price: 10, currency: 'AFIT' }], count: 5 });
				const p2 = gadget({ price: [{ price: 20, currency: 'AFIT' }], count: 5 });
				await db.collection('products').insertMany([p1, p2]);
				await setBal('alice', 100);
				await db.collection('user_gadgets').createIndex({ gadget: 1 }, { unique: true, name: 'test_fail_p2' });
				await db.collection('user_gadgets').insertOne({ user: 'someone-else', gadget: p2._id });
				try {
					const r = await getBuy('/buyMultiGadget/alice/' + p1._id + '-' + p2._id + '/1/trxR14/HIVE').set('X-Forwarded-For', ip());
					expect(r.body.delivered).toEqual([String(p1._id)]);
				} finally {
					await db.collection('user_gadgets').dropIndex('test_fail_p2');
				}
				expect((await db.collection('products').findOne({ _id: p1._id })).count).toBe(4);
				expect((await db.collection('products').findOne({ _id: p2._id })).count).toBe(5);
			});
		});

		describe('activation cap', () => {
			const act = (id, trx) => request(app).get('/activateGadget/alice/' + id + '/1/' + trx + '/HIVE').set('X-Forwarded-For', ip());
			const actMulti = (ids, trx) => request(app).get('/activateMultiGadget/alice/' + ids.join('-') + '/1/' + trx + '/HIVE').set('X-Forwarded-For', ip());

			test('no more than 6 active at once (by default); the signed transaction is not used when refused', async () => {
				const ids = Array.from({ length: 8 }, () => new ObjectId());
				await db.collection('user_gadgets').insertMany(ids.map((g, i) => ({ user: 'alice', gadget: g, status: i < 5 ? 'active' : 'bought' })));
				utils.verifyGadgetTransaction.mockClear();
				const two = await actMulti([ids[5], ids[6]], 'trxA1');
				expect(two.body).toEqual({ error: 'Too many active gadgets (max 6)', reason: 'max_active' });
				expect(utils.verifyGadgetTransaction).not.toHaveBeenCalled();
				expect(await db.collection('user_gadgets').countDocuments({ user: 'alice', status: 'active' })).toBe(5);
				expect((await act(ids[5], 'trxA2')).body).toEqual({ status: 'success' });
				expect((await act(ids[6], 'trxA3')).body).toEqual({ error: 'Too many active gadgets (max 6)', reason: 'max_active' });
				expect(await db.collection('user_gadgets').countDocuments({ user: 'alice', status: 'active' })).toBe(6);
			});

			test('concurrent activations cannot pass the cap', async () => {
				const ids = Array.from({ length: 8 }, () => new ObjectId());
				await db.collection('user_gadgets').insertMany(ids.map((g, i) => ({ user: 'alice', gadget: g, status: i < 5 ? 'active' : 'bought' })));
				const out = await Promise.all([5, 6, 7].map((i) => act(ids[i], 'trxC' + i)));
				expect(out.filter((r) => r.body.status === 'success')).toHaveLength(1);
				expect(await db.collection('user_gadgets').countDocuments({ user: 'alice', status: 'active' })).toBe(6);
			});
		});

		describe('holiday features: purchase badge, gift copies, listing, Arena requirement', () => {
			const act = (id, trx, benefic) => request(app).get('/activateGadget/alice/' + id + '/1/' + trx + '/HIVE' + (benefic ? '/' + encodeURIComponent(benefic) : '')).set('X-Forwarded-For', ip());
			const actMulti = (ids, trx, benefic) => request(app).get('/activateMultiGadget/alice/' + ids.join('-') + '/1/' + trx + '/HIVE/' + encodeURIComponent(benefic)).set('X-Forwarded-For', ip());
			const frosty = () => gadget({ name: 'Frosty Friend', gift_pair: true, max_per_user: 3,
				benefits: { time_span: 3, time_unit: 'activity reports', boosts: [{ boost_unit: 'AFIT', boost_type: 'percent_reward', boost_amount: 25, boost_beneficiary: 'self' }] } });
			const bought = (p) => ({ _id: new ObjectId(), user: 'alice', gadget: p._id, gadget_name: p.name, gadget_level: 1, product_type: 'ingame', status: 'bought', span: 3, span_unit: 'activity reports', consumed: 0, posts_consumed: [] });
			beforeEach(async () => {
				for (const c of ['user_badges', 'challenges', 'challenge_resolutions', 'gadget_transactions_hive']) await db.collection(c).deleteMany({});
				utils.sendNotification.mockClear();
			});

			test('a gadget with grants_badge gives that purchase badge once; a non-purchase badge is never given', async () => {
				const yule = gadget({ name: 'Yule Log', grants_badge: 'yule_log_2026', max_per_user: 2 });
				const odd = gadget({ name: 'Odd', grants_badge: 'endorphin_rush' });
				await db.collection('products').insertMany([yule, odd]);
				await setBal('alice', 500);
				expect((await buy('alice', yule._id, 'trxY1')).body.status).toBe('Success');
				expect((await buy('alice', yule._id, 'trxY2')).body.status).toBe('Success');
				expect((await buy('alice', odd._id, 'trxY3')).body.status).toBe('Success');
				const rows = await db.collection('user_badges').find({ user: 'alice' }).toArray();
				expect(rows.map((r) => [r.badge, r.source])).toEqual([['yule_log_2026', 'purchase']]);
			});

			test('a gift_pair gadget switched on with a friend gives the friend an active copy and a gift notice', async () => {
				const p = frosty();
				await db.collection('products').insertOne(p);
				const row = bought(p);
				await db.collection('user_gadgets').insertOne(row);
				expect((await act(p._id, 'trxF1', '@Bob')).body).toEqual({ status: 'success' });
				const mine = await db.collection('user_gadgets').findOne({ _id: row._id });
				expect(mine).toMatchObject({ status: 'active', gifted_to: 'bob' });
				const gift = await db.collection('user_gadgets').find({ user: 'bob' }).toArray();
				expect(gift).toHaveLength(1);
				expect(gift[0]).toMatchObject({ gadget: p._id, status: 'active', source: 'gift', gifted_by: 'alice', gift_of: row._id, span: 3, consumed: 0 });
				expect(utils.sendNotification).toHaveBeenCalledTimes(1);
				expect(utils.sendNotification.mock.calls[0].slice(1)).toEqual(['bob', 'alice', 'gadget_gift', 'friendship',
					'@alice sent you a Frosty Friend! It is active now: +25% AFIT on your next 3 reports.', 'https://actifit.io/market']);
			});

			test('the multi route gives the gift copy too; a friend name that cannot be a Hive account is refused before the transaction is used', async () => {
				const p = frosty();
				await db.collection('products').insertOne(p);
				await db.collection('user_gadgets').insertOne(bought(p));
				utils.verifyGadgetTransaction.mockClear();
				expect((await act(p._id, 'trxF2', 'no way!')).body).toEqual({ error: 'Friend account name is not valid', reason: 'invalid' });
				expect(utils.verifyGadgetTransaction).not.toHaveBeenCalled();
				expect((await actMulti([p._id], 'trxF3', 'carol')).body).toEqual({ status: 'success' });
				expect(await db.collection('user_gadgets').countDocuments({ user: 'carol', source: 'gift', status: 'active' })).toBe(1);
			});

			test('the buyer\'s row keeps the friend as gifted_to, not benefic (no beneficiary boost on top)', async () => {
				const p = frosty();
				await db.collection('products').insertOne(p);
				const row = bought(p);
				await db.collection('user_gadgets').insertOne(row);
				expect((await act(p._id, 'trxG1', 'bob')).body).toEqual({ status: 'success' });
				const mine = await db.collection('user_gadgets').findOne({ _id: row._id });
				expect(mine.benefic).toBeUndefined();
				expect(mine.gifted_to).toBe('bob');
			});

			test('a gift copy is never given on (no chaining): refused before the transaction is used', async () => {
				const p = frosty();
				await db.collection('products').insertOne(p);
				await db.collection('user_gadgets').insertOne({ ...bought(p), user: 'alice', source: 'gift', gifted_by: 'bob', gift_of: new ObjectId() });
				utils.verifyGadgetTransaction.mockClear();
				expect((await act(p._id, 'trxG2', 'carol')).body).toEqual({ error: 'A gadget you were given cannot be gifted on', reason: 'invalid' });
				expect(utils.verifyGadgetTransaction).not.toHaveBeenCalled();
				expect(await db.collection('user_gadgets').countDocuments({ user: 'carol' })).toBe(0);
				// switched on for themselves it works (the gift copy is theirs to use)
				expect((await act(p._id, 'trxG2b')).body).toEqual({ status: 'success' });
			});

			test('a gadget already active cannot be switched on again (or twice in one call): the voter would boost twice', async () => {
				const p = frosty();
				await db.collection('products').insertOne(p);
				const r1 = bought(p); const r2 = bought(p);
				await db.collection('user_gadgets').insertMany([r1, r2]);
				utils.verifyGadgetTransaction.mockClear();
				expect((await actMulti([p._id, p._id], 'trxD1', 'bob')).body).toEqual({ error: 'This gadget is already active', reason: 'already_active' });
				expect((await act(p._id, 'trxD2', 'bob')).body).toEqual({ status: 'success' });
				expect(utils.verifyGadgetTransaction).toHaveBeenCalledTimes(1);
				expect((await act(p._id, 'trxD3', 'carol')).body).toEqual({ error: 'This gadget is already active', reason: 'already_active' });
				expect(utils.verifyGadgetTransaction).toHaveBeenCalledTimes(1);
			});

			test('with a friend the own copy is switched on (and gifted); alone, a gift copy is used first', async () => {
				const p = frosty();
				await db.collection('products').insertOne(p);
				const own = bought(p);
				const gift = { ...bought(p), source: 'gift', gifted_by: 'bob', gift_of: new ObjectId() };
				await db.collection('user_gadgets').insertMany([gift, own]);
				expect((await act(p._id, 'trxS1', 'carol')).body).toEqual({ status: 'success' });
				expect((await db.collection('user_gadgets').findOne({ _id: own._id })).status).toBe('active');
				expect((await db.collection('user_gadgets').findOne({ _id: gift._id })).status).toBe('bought');
				expect(await db.collection('user_gadgets').countDocuments({ user: 'carol', gift_of: own._id })).toBe(1);
				await db.collection('user_gadgets').updateOne({ _id: own._id }, { $set: { status: 'consumed' } });
				const p2 = frosty();
				await db.collection('products').insertOne(p2);
				const own2 = bought(p2);
				const gift2 = { ...bought(p2), source: 'gift', gifted_by: 'bob', gift_of: new ObjectId() };
				await db.collection('user_gadgets').insertMany([own2, gift2]);
				expect((await act(p2._id, 'trxS2')).body).toEqual({ status: 'success' });
				expect((await db.collection('user_gadgets').findOne({ _id: gift2._id })).status).toBe('active');
				expect((await db.collection('user_gadgets').findOne({ _id: own2._id })).status).toBe('bought');
			});

			test('a bought copy of a friend gadget needs a friend; only a received gift copy switches on alone', async () => {
				const p = frosty();
				await db.collection('products').insertOne(p);
				const own = bought(p);
				await db.collection('user_gadgets').insertOne(own);
				utils.verifyGadgetTransaction.mockClear();
				const refused = { error: 'Choose a friend to share this gadget with', reason: 'friend_required' };
				expect((await act(p._id, 'trxR1')).body).toEqual(refused);
				expect((await actMulti([p._id], 'trxR2', '')).body).toEqual(refused);
				expect(utils.verifyGadgetTransaction).not.toHaveBeenCalled();
				expect((await db.collection('user_gadgets').findOne({ _id: own._id })).status).toBe('bought');
				// a received copy alongside: switched on alone, the received copy is the one used
				const gift = { ...bought(p), source: 'gift', gifted_by: 'bob', gift_of: new ObjectId() };
				await db.collection('user_gadgets').insertOne(gift);
				expect((await act(p._id, 'trxR3')).body).toEqual({ status: 'success' });
				expect((await db.collection('user_gadgets').findOne({ _id: gift._id })).status).toBe('active');
				expect((await db.collection('user_gadgets').findOne({ _id: own._id })).status).toBe('bought');
			});

			test.each(['ALICE', ' alice', '@Alice'])('the buyer cannot gift to themselves by writing their name as %j', async (name) => {
				const p = frosty();
				await db.collection('products').insertOne(p);
				await db.collection('user_gadgets').insertOne(bought(p));
				utils.verifyGadgetTransaction.mockClear();
				expect((await act(p._id, 'trxG3' + name.trim(), name)).body).toEqual({ error: 'User & friend cannot be the same account' });
				expect(utils.verifyGadgetTransaction).not.toHaveBeenCalled();
				expect(await db.collection('user_gadgets').countDocuments({ source: 'gift' })).toBe(0);
			});

			test('a friend at their active cap, or with that gadget already active, gets the copy waiting as bought', async () => {
				const p = frosty();
				await db.collection('products').insertOne(p);
				const r1 = bought(p); const r2 = bought(p);
				await db.collection('user_gadgets').insertMany([r1, r2]);
				// bob: 6 other gadgets active
				await db.collection('user_gadgets').insertMany(Array.from({ length: 6 }, () => ({ user: 'bob', gadget: new ObjectId(), status: 'active' })));
				expect((await act(p._id, 'trxG4', 'bob')).body).toEqual({ status: 'success' });
				expect(await db.collection('user_gadgets').findOne({ user: 'bob', source: 'gift' })).toMatchObject({ status: 'bought' });
				expect(utils.sendNotification.mock.calls[0][5]).toBe('@alice sent you a Frosty Friend! It is waiting in your gadgets: switch it on for +25% AFIT on your next 3 reports.');
				// dave already has that gadget active (a second Frosty Friend product, so alice's first stays apart)
				const q = frosty();
				await db.collection('products').insertOne(q);
				await db.collection('user_gadgets').insertMany([bought(q), { user: 'dave', gadget: q._id, status: 'active' }]);
				expect((await act(q._id, 'trxG5', 'dave')).body).toEqual({ status: 'success' });
				expect(await db.collection('user_gadgets').findOne({ user: 'dave', source: 'gift' })).toMatchObject({ status: 'bought' });
			});

			test('a missed purchase badge can be claimed by a buyer of its gadget (not by a gift receiver)', async () => {
				const yule = gadget({ name: 'Yule Log', grants_badge: 'yule_log_2026' });
				await db.collection('products').insertOne(yule);
				const claim = () => request(app).get('/claimBadge/?user=alice&badge=yule_log_2026').set('X-Forwarded-For', ip()).set('x-acti-token', token);
				// the badge's claim window (17 Dec 2026 - 12 Jan 2027); after it every claim is 'closed'
				const open = Date.now() >= Date.parse('2026-12-17T00:00:00Z') && Date.now() <= Date.parse('2027-01-12T23:59:59Z');
				const refusal = { status: 'error', reason: open ? 'requirements' : 'closed' };
				expect((await claim()).body).toMatchObject(refusal);
				await db.collection('user_gadgets').insertOne({ user: 'alice', gadget: yule._id, status: 'active', source: 'gift' });
				expect((await claim()).body).toMatchObject(refusal);
				await db.collection('user_gadgets').insertOne({ user: 'alice', gadget: yule._id, status: 'bought' });
				expect((await claim()).body).toMatchObject(open ? { status: 'success', badge: 'yule_log_2026' } : refusal);
			});

			test.each([
				['single', (ids, trx) => '/buyGadgetHive/alice/' + ids[0] + '/1/' + trx + '/HIVE'],
				['multi', (ids, trx) => '/buyMultiGadgetHive/alice/' + ids.join('-') + '/1/' + trx + '/HIVE'],
			])('%s HIVE buy: the same purchase rules; a refused order that was paid is recorded for a refund; a product without a count stays unlimited; the purchase badge is given', async (kind, url) => {
				const DAY = 24 * 3600 * 1000;
				const buyHive = (ids, trx) => getBuy(url(ids, trx)).set('X-Forwarded-For', ip());
				const soon = gadget({ name: 'Soon', sale_start: new Date(Date.now() + DAY).toISOString() });
				const free = gadget({ name: 'Free', count: null, grants_badge: 'yule_log_2026' });
				await db.collection('products').insertMany([soon, free]);
				// not paid: the rules answer, nothing recorded
				utils.verifyGadgetPayTransaction = jest.fn(async () => ({ success: false }));
				expect((await buyHive([soon._id], kind + 'H0')).body).toMatchObject({ reason: 'not_started' });
				expect(await db.collection('gadget_transactions_hive').countDocuments({})).toBe(0);
				// paid: refused, recorded once for a refund, nothing delivered
				utils.verifyGadgetPayTransaction = jest.fn(async () => ({ success: true, amount_hive: 1 }));
				const r = (await buyHive([soon._id], kind + 'H1')).body;
				expect(r).toMatchObject({ reason: 'not_started', refund_pending: true });
				expect(await db.collection('gadget_transactions_hive').findOne({ trxID: kind + 'H1' })).toMatchObject({ status: 'refused', refund_pending: true });
				expect((await buyHive([soon._id], kind + 'H1')).body).toEqual({ error: 'Transaction already verified' });
				expect(await db.collection('user_gadgets').countDocuments({ gadget: soon._id })).toBe(0);
				expect((await buyHive([free._id], kind + 'H2')).body).toEqual({ status: 'Success' });
				const open = Date.now() <= Date.parse('2027-01-12T23:59:59Z');
				expect(await db.collection('user_badges').countDocuments({ user: 'alice', badge: 'yule_log_2026' })).toBe(open ? 1 : 0);
				const after = await db.collection('products').findOne({ _id: free._id });
				expect(after.count).toBeNull(); // not NaN, which reads as sold out
				expect((await request(app).get('/productBuyCheck/alice/' + free._id).set('X-Forwarded-For', ip())).body).toEqual({ ok: true });
			});

			test.each([
				['single', (ids, trx) => '/buyGadgetHive/alice/' + ids[0] + '/1/' + trx + '/HIVE'],
				['multi', (ids, trx) => '/buyMultiGadgetHive/alice/' + ids.join('-') + '/1/' + trx + '/HIVE'],
			])('%s HIVE buy: a temporary lookup failure answers before the payment is used, so it can be retried; refused orders stay out of /gadgetPurchaseTrx', async (kind, url) => {
				const buyHive = (ids, trx) => getBuy(url(ids, trx)).set('X-Forwarded-For', ip());
				const arenaSpotlight = require('../../arena_spotlight');
				const loose = gadget({ name: 'Gated', requirements: [{ item: 'Arena Challenge', level: 1, count: 1 }], arena_requirement: { challenge_id: 'def_x' } });
				await db.collection('challenges').insertOne({ id: 'def_x', scoring: { metric: 'steps' } });
				await db.collection('challenge_resolutions').insertOne({ challenge_id: 'def_x', settlePayload: { standings: [] } });
				const soon = gadget({ name: 'Soon', sale_start: new Date(Date.now() + 24 * 3600 * 1000).toISOString() });
				const free = gadget({ name: 'Free', count: null });
				await db.collection('products').insertMany([loose, soon, free]);
				utils.verifyGadgetPayTransaction = jest.fn(async () => ({ success: true, amount_hive: 1 }));
				const boom = jest.spyOn(arenaSpotlight, 'finishersOf').mockImplementation(() => { throw new Error('lookup down'); });
				try {
					const r = (await buyHive([loose._id], kind + 'U1')).body;
					expect(r).toMatchObject({ reason: 'requirements_unavailable' });
					expect(r.error).toMatch(/try again shortly/);
				} finally {
					boom.mockRestore();
				}
				expect(utils.verifyGadgetPayTransaction).not.toHaveBeenCalled();
				expect(await db.collection('gadget_transactions_hive').countDocuments({})).toBe(0);
				// a refused paid order, then a real one: only the real one is a purchase
				expect((await buyHive([soon._id], kind + 'U2')).body).toMatchObject({ refund_pending: true });
				expect((await buyHive([free._id], kind + 'U3')).body).toEqual({ status: 'Success' });
				// an explicit start (the route's default is the server's LOCAL date, which can be a day ahead of UTC)
				const since = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString().slice(0, 10);
				const listed = (await request(app).get('/gadgetPurchaseTrx?startDate=' + since).set('X-Forwarded-For', ip())).body.map((x) => x.trxID);
				expect(listed).toContain(kind + 'U3');
				expect(listed).not.toContain(kind + 'U2');
				// a retry of a refused order whose record was lost still says a refund is due
				utils.verifyGadgetPayTransaction = jest.fn(async () => ({ success: false }));
				expect((await buyHive([soon._id], kind + 'U4')).body.error).toMatch(/contact support for a refund/);
			});

			test('an id written in upper case is refused before the transaction is used (one gadget cannot pass the checks under two spellings)', async () => {
				const p = frosty();
				await db.collection('products').insertOne(p);
				await db.collection('user_gadgets').insertMany([bought(p), bought(p)]);
				const lower = String(p._id); const upper = lower.toUpperCase();
				utils.verifyGadgetTransaction.mockClear();
				expect((await actMulti([lower, upper], 'trxC1', 'bob')).body).toEqual({ error: 'Product not found' });
				expect((await act(upper, 'trxC2', 'bob')).body).toEqual({ error: 'Product not found' });
				expect(utils.verifyGadgetTransaction).not.toHaveBeenCalled();
				expect(await db.collection('user_gadgets').countDocuments({ status: 'active' })).toBe(0);
			});

			test('while the friend\'s own gadget action holds their lock, the gift copy waits as bought', async () => {
				const afitBalance = require('../../afit_balance');
				const p = frosty();
				await db.collection('products').insertOne(p);
				await db.collection('user_gadgets').insertOne(bought(p));
				const held = await afitBalance.acquireLock(db, 'gadget-activate:bob', { waitMs: 0 });
				expect(held).toBeTruthy();
				try {
					expect((await act(p._id, 'trxL1', 'bob')).body).toEqual({ status: 'success' });
				} finally {
					await held.release();
				}
				expect(await db.collection('user_gadgets').findOne({ user: 'bob', source: 'gift' })).toMatchObject({ status: 'bought' });
				// the lock is free again: bob can switch his own gadgets on
				const again = await afitBalance.acquireLock(db, 'gadget-activate:bob', { waitMs: 0 });
				expect(again).toBeTruthy();
				await again.release();
			});

			test('any other gadget with a friend still only names the beneficiary (no copy)', async () => {
				const p = gadget({ name: 'Friend Boost' });
				await db.collection('products').insertOne(p);
				await db.collection('user_gadgets').insertOne(bought(p));
				expect((await act(p._id, 'trxF4', 'bob')).body).toEqual({ status: 'success' });
				expect(await db.collection('user_gadgets').countDocuments({ user: 'bob' })).toBe(0);
				expect(utils.sendNotification.mock.calls[0][3]).toBe('gadget_beneficiary');
			});

			test('a gift copy does not use up the friend\'s own max_per_user', async () => {
				const p = gadget({ name: 'Frosty Friend', gift_pair: true, max_per_user: 1 });
				await db.collection('products').insertOne(p);
				await db.collection('user_gadgets').insertOne({ user: 'alice', gadget: p._id, status: 'active', source: 'gift', gifted_by: 'bob' });
				await setBal('alice', 500);
				expect((await buy('alice', p._id, 'trxF5')).body.status).toBe('Success');
				expect((await buy('alice', p._id, 'trxF6')).body.reason).toBe('max_per_user');
			});

			test('/products leaves out a product whose sale has not started, and keeps one whose sale ended', async () => {
				const DAY = 24 * 3600 * 1000;
				const soon = gadget({ name: 'Soon', sale_start: new Date(Date.now() + DAY).toISOString() });
				const now = gadget({ name: 'Now', sale_start: new Date(Date.now() - DAY).toISOString() });
				const over = gadget({ name: 'Over', specialevent: true, sale_end: new Date(Date.now() - DAY).toISOString() });
				await db.collection('products').insertMany([soon, now, over]);
				const names = (await request(app).get('/products')).body.map((x) => x.name).sort();
				expect(names).toEqual(['Now', 'Over']);
			});

			test('an Arena Challenge requirement needs a finish of the named round (finisher-badge rule)', async () => {
				const belt = gadget({ name: 'Hold Strong Belt', requirements: [{ item: 'Arena Challenge', level: 1, count: 1 }],
					arena_requirement: { challenge_id: 'def_hold_strong' } });
				const loose = gadget({ name: 'Loose', requirements: [{ item: 'Arena Challenge', level: 1, count: 1 }] });
				await db.collection('products').insertMany([belt, loose]);
				const check = async (id, user = 'alice') => (await request(app).get('/productBuyCheck/' + user + '/' + id).set('X-Forwarded-For', ip())).body;
				await db.collection('challenges').insertOne({ id: 'def_hold_strong', scoring: { metric: 'routine_sessions', rule: 'threshold', threshold: 10 } });
				// not resolved yet: refused as requirements, nothing to buy with
				expect(await check(belt._id)).toMatchObject({ ok: false, reason: 'requirements' });
				await db.collection('challenge_resolutions').insertOne({ challenge_id: 'def_hold_strong',
					settlePayload: { standings: [{ entity: 'alice', score_verified: 10 }, { entity: 'bob', score_verified: 9 }] } });
				expect(await check(belt._id)).toEqual({ ok: true });
				expect(await check(belt._id, 'bob')).toMatchObject({ ok: false, reason: 'requirements' });
				// no round named: a set-up error, refused (never 'try again')
				expect(await check(loose._id)).toMatchObject({ ok: false, reason: 'requirements' });
			});
		});

		test.each([
			['returns false', async () => false],
			['throws', async () => { throw new Error('refund exploded'); }],
		])('multi-gadget: when the refund %s, the answer says it is pending (not refunded), keeps delivered, and refunds once', async (_label, impl) => {
			const afitBalance = require('../../afit_balance');
			const p1 = gadget({ price: [{ price: 10, currency: 'AFIT' }] });
			const p2 = gadget({ price: [{ price: 20, currency: 'AFIT' }] });
			const p3 = gadget({ price: [{ price: 30, currency: 'AFIT' }] });
			await db.collection('products').insertMany([p1, p2, p3]);
			await setBal('alice', 100);
			// item 2 cannot be stored, and the refund of items 2-3 then fails
			await db.collection('user_gadgets').createIndex({ gadget: 1 }, { unique: true, name: 'test_fail_item2b' });
			await db.collection('user_gadgets').insertOne({ user: 'someone-else', gadget: p2._id });
			const restore = jest.spyOn(afitBalance, 'restoreAfit').mockImplementation(impl);
			try {
				const r = await getBuy('/buyMultiGadget/alice/' + p1._id + '-' + p2._id + '-' + p3._id + '/1/trxBoom/HIVE').set('X-Forwarded-For', ip());
				expect(r.body).toEqual({
					error: expect.stringMatching(/^Error performing buy action\. DB storing issue\. .*could not be returned yet; please contact support\.$/),
					delivered: [String(p1._id)],
					refund_pending: true,
				});
				expect(restore).toHaveBeenCalledTimes(1);
				expect(restore.mock.calls[0].slice(1, 3)).toEqual(['alice', 50]);
				expect(logSpy.mock.calls.some((c) => /REFUND FAILED \(manual fix needed\) for alice: 50 AFIT/.test(String(c[0])))).toBe(true);
				expect(logSpy.mock.calls.some((c) => /NOT refunded 50 AFIT/.test(String(c[0])))).toBe(true);
			} finally {
				restore.mockRestore();
				await db.collection('user_gadgets').dropIndex('test_fail_item2b');
			}
			expect(await bal('alice')).toBe(40); // 100 - 60; the 50 is owed, logged for repair
			expect(await db.collection('request_locks').countDocuments({})).toBe(0);
		});

		test('a refused buy does not consume the signed transaction (checks run before verification)', async () => {
			const bad = gadget({ benefits: { time_span: 'x' } });
			const p = gadget();
			await db.collection('products').insertMany([bad, p]);
			await setBal('alice', 50); // price 100
			expect((await buy('alice', bad._id, 'trxQ')).body.error).toMatch(/no valid benefits/);
			expect((await buy('alice', p._id, 'trxR')).body).toEqual({ error: 'Account does not have enough AFIT funds' });
			expect(utils.verifyGadgetTransaction).not.toHaveBeenCalled();
			// an unexpected (non ebook/real) type is logged, not refused
			const odd = gadget({ type: 'boost' });
			await db.collection('products').insertOne(odd);
			await setBal('alice', 500);
			expect((await buy('alice', odd._id, 'trxS')).body).toEqual({ status: 'Success', user_tokens: 400 });
			expect(utils.verifyGadgetTransaction).toHaveBeenCalledTimes(1);
		});

		test('an unverified transaction charges nothing', async () => {
			const p = gadget();
			await db.collection('products').insertOne(p);
			await setBal('alice', 500);
			utils.verifyGadgetTransaction = jest.fn(async () => false);
			expect((await buy('alice', p._id, 'trxF')).body).toEqual({ error: 'error verifying trx' });
			expect(await bal('alice')).toBe(500);
		});

		test('an exception inside the purchase answers {error} instead of crashing', async () => {
			const p = gadget();
			await db.collection('products').insertOne(p);
			await setBal('alice', 500);
			utils.verifyGadgetTransaction = jest.fn(async () => { throw new Error('rpc exploded'); });
			expect((await buy('alice', p._id, 'trxG')).body).toEqual({ error: 'Error performing buy action' });
			expect(await bal('alice')).toBe(500);
			expect(await db.collection('request_locks').countDocuments({})).toBe(0);
		});

		test('a gadget buy waits for a concurrent AFIT exchange of the same user, and they never overspend', async () => {
			const p = gadget({ price: [{ price: 50, currency: 'AFIT' }] });
			await db.collection('products').insertOne(p);
			// the exchange needs 10000 still held at its debit: whether both fit depends on the
			// order the lock hands them out; either way the balance must equal the ledger
			await setBal('alice', 10040);
			const [g, e] = await Promise.all([
				buy('alice', p._id, 'trxH'),
				request(app).post('/performAfitSteemExchange').set('X-Forwarded-For', ip()).set('x-acti-token', token).send({ user: 'alice', tokens: '50' }),
			]);
			const okCount = [g.body.status === 'Success', e.body.status === 'Success'].filter(Boolean).length;
			expect(okCount).toBeGreaterThanOrEqual(1);
			const after = await bal('alice');
			expect(after).toBe(10040 - 50 * okCount);
			expect(after).toBeGreaterThanOrEqual(0);
			const sum = (await ledger({ user: 'alice' })).reduce((s, x) => s + x.token_count, 0);
			expect(sum).toBe(-50 * okCount);
		});
	});

	test('workout buy: concurrent requests never overspend', async () => {
		await setBal('alice', 12); // the fee is 5: two fit, the third does not
		const results = await Promise.all(['w1', 'w2', 'w3'].map((trx) =>
			request(app).get('/generateWorkout/alice/1/' + trx + '/HIVE').set('X-Forwarded-For', ip()).set('x-acti-token', token)));
		const ok = results.filter((r) => r.body.status === 'Success');
		expect(ok).toHaveLength(2);
		expect(results.filter((r) => r.body.error === 'Account does not have enough AFIT funds')).toHaveLength(1);
		expect(await bal('alice')).toBe(2);
		expect(await ledger({ user: 'alice', reward_activity: 'Buy Workout' })).toHaveLength(2);
	});

	describe('deposits', () => {
		const deposit = { operation: 'tokens_transfer', from: 'alice', to: WALLET, symbol: 'AFIT', quantity: '25', transactionId: 'dep-1', timestamp: 1790000000 };
		const receipt = () => request(app).get('/confirmAFITSEReceipt?user=alice').set('X-Forwarded-For', ip()).set('x-acti-token', token);

		test('a receipt called twice (concurrently and again later) credits once', async () => {
			await setBal('alice', 10);
			utils.confirmSEAFITReceived = jest.fn(async () => Object.assign({}, deposit));
			const [a, b] = await Promise.all([receipt(), receipt()]);
			for (const r of [a, b]) expect(JSON.parse(r.text.trim())).toEqual({ afit_se_power: 'success', afit_amount: 0 });
			const again = await receipt();
			expect(JSON.parse(again.text.trim())).toEqual({ afit_se_power: 'success', afit_amount: 0 });
			expect(await bal('alice')).toBe(35);
			expect(await ledger({ user: 'alice', se_trx_ref: 'dep-1' })).toHaveLength(1);
		});

		test('the bulk job and a receipt racing for one deposit credit once; the bulk job awaits its credits', async () => {
			await setBal('alice', 0);
			const realFetch = global.fetch;
			global.fetch = jest.fn(async () => ({ json: async () => [
				Object.assign({}, deposit, { transactionId: 'dep-2' }),
				{ operation: 'tokens_transfer', from: 'bob', to: WALLET, symbol: 'AFIT', quantity: '7', transactionId: 'dep-3', timestamp: 1790000000 },
				{ operation: 'tokens_transfer', from: WALLET, to: 'carol', symbol: 'AFIT', quantity: '9', transactionId: 'dep-4', timestamp: 1790000000 }, // outgoing: skipped
				{ operation: 'tokens_transfer', from: 'dan', to: WALLET, symbol: 'OTHER', quantity: '1000', transactionId: 'dep-5', timestamp: 1790000000 }, // not AFIT: skipped
				{ operation: 'tokens_transfer', from: 'erin', to: WALLET, symbol: 'AFIT', quantity: 'NaN', transactionId: 'dep-6', timestamp: 1790000000 }, // bad amount: skipped
			] }));
			utils.confirmSEAFITReceived = jest.fn(async () => Object.assign({}, deposit, { transactionId: 'dep-2' }));
			try {
				const [bulk] = await Promise.all([
					request(app).get('/confirmAFITSEBulk').set('X-Forwarded-For', ip()).set('x-admin-token', ADMIN_TOKEN),
					receipt(),
				]);
				expect(JSON.parse(bulk.text)).toEqual({ status: 'done updating AFIT SE moves' });
				// awaited: by the time the bulk job answers, its credits are in
				expect(await bal('bob')).toBe(7);
				expect(await bal('alice')).toBe(25);
				expect(await ledger({ user: 'alice', se_trx_ref: 'dep-2' })).toHaveLength(1);
				for (const u of ['carol', 'dan', 'erin', WALLET]) expect(await bal(u)).toBeUndefined();
				// a second bulk run changes nothing
				await request(app).get('/confirmAFITSEBulk?token=' + ADMIN_TOKEN).set('X-Forwarded-For', ip());
				expect(await bal('bob')).toBe(7);
				expect(await bal('alice')).toBe(25);
			} finally {
				global.fetch = realFetch;
			}
		});
	});

	describe('deposit validation', () => {
		const receipt = () => request(app).get('/confirmAFITSEReceipt?user=alice').set('X-Forwarded-For', ip()).set('x-acti-token', token);
		const good = { operation: 'tokens_transfer', from: 'alice', to: WALLET, symbol: 'AFIT', quantity: '5', transactionId: 'ok-1', timestamp: 1790000000 };
		const bad = [
			['a stake to the receiving account', { operation: 'tokens_stake' }],
			['a delegation', { operation: 'tokens_delegate' }],
			['an entry with no operation', { operation: undefined }],
			['another token', { symbol: 'AFITX' }],
			['a transfer to another account', { to: 'someone.else' }],
			['a transfer by another user', { from: 'mallory' }],
			['an exponent quantity', { quantity: '1e6' }],
			['a hex quantity', { quantity: '0x10' }],
			['a padded quantity', { quantity: ' 5' }],
			['a negative quantity', { quantity: '-5' }],
			['a zero quantity', { quantity: '0' }],
			['too many decimals', { quantity: '1.123456789' }],
			['no transaction id', { transactionId: '' }],
		];

		test.each(bad)('the receipt route does not credit %s', async (_label, change) => {
			await setBal('alice', 1);
			utils.confirmSEAFITReceived = jest.fn(async () => Object.assign({}, good, change, { transactionId: change.transactionId === '' ? '' : 'bad-' + _label }));
			const r = await receipt();
			expect(r.text).toMatch(/Error adding AFIT tokens to user balance/);
			expect(await bal('alice')).toBe(1);
			expect(await ledger({ user: 'alice' })).toHaveLength(0);
		});

		test('the bulk job credits only the valid transfers in a mixed history', async () => {
			const realFetch = global.fetch;
			// (a transfer by another user is a valid deposit for THAT user, so it is left out here)
			const entries = bad.filter(([label]) => !/another user/.test(label)).map(([label, change], i) => Object.assign({}, good, { from: 'u' + i, transactionId: 'bulk-' + i }, change));
			entries.push(Object.assign({}, good, { from: 'valid', transactionId: 'bulk-valid', quantity: '12.12345678' }));
			global.fetch = jest.fn(async () => ({ json: async () => entries }));
			try {
				const r = await request(app).get('/confirmAFITSEBulk').set('X-Forwarded-For', ip()).set('x-admin-token', ADMIN_TOKEN);
				expect(JSON.parse(r.text)).toEqual({ status: 'done updating AFIT SE moves' });
			} finally {
				global.fetch = realFetch;
			}
			expect(await bal('valid')).toBe(12.12345678);
			const rows = await db.collection('token_transactions').find({}).toArray();
			expect(rows.map((x) => x.user)).toEqual(['valid']);
		});
	});

	describe('/recalculateUserTokens', () => {
		const recalc = () => request(app).get('/recalculateUserTokens?user=alice').set('X-Forwarded-For', ip()).set('x-acti-token', token);

		test('sets the balance to the exact ledger sum, negative included (no clamp to 0), keeping other fields', async () => {
			await db.collection('user_tokens').insertOne({ _id: 'alice', user: 'alice', tokens: 500, extra: 'kept' });
			await db.collection('token_transactions').insertMany([
				{ user: 'alice', token_count: 20 }, { user: 'alice', token_count: -50 }, { user: 'alice', token_count: NaN },
			]);
			const r = await recalc();
			expect(r.text).toBe('success recalculating & updating user token count: -30');
			expect(await db.collection('user_tokens').findOne({ _id: 'alice' })).toEqual({ _id: 'alice', user: 'alice', tokens: -30, extra: 'kept' });
		});

		test('another user\'s balance cannot be recalculated', async () => {
			await setBal('bob', 77);
			await db.collection('token_transactions').insertOne({ user: 'bob', token_count: 1 });
			const r = await request(app).get('/recalculateUserTokens?user=bob').set('X-Forwarded-For', ip()).set('x-acti-token', token);
			expect(r.body).toEqual({ error: 'User mismatch' });
			expect(await bal('bob')).toBe(77);
		});

		test('waits for the per-user AFIT lock, and reports busy rather than rebuilding mid-spend', async () => {
			await setBal('alice', 1);
			await db.collection('request_locks').insertOne({ _id: 'afit:alice', owner: 'someone-else', at: new Date() });
			const r = await recalc();
			expect(r.body).toEqual({ error: expect.stringMatching(/being processed/) });
			expect(await bal('alice')).toBe(1);
		}, 20000);
	});

	test('web rewards: concurrent requests record one reward per activity and day', async () => {
		const exists = utils.hiveAccountExists;
		const votes = utils.countActifitVotesToday;
		utils.hiveAccountExists = jest.fn(async () => true);
		utils.countActifitVotesToday = jest.fn(async () => 3);
		try {
			const results = await Promise.all([1, 2, 3, 4, 5].map(() =>
				request(app).get('/rewardActifitWebVote/alice?url=x&web_vote_token=vote-token').set('X-Forwarded-For', ip()).set('x-acti-token', token)));
			expect(results.filter((r) => r.body.rewarded === true)).toHaveLength(1);
			expect(await ledger({ user: 'alice', reward_activity: 'Web Vote' })).toHaveLength(1);
		} finally {
			utils.hiveAccountExists = exists;
			utils.countActifitVotesToday = votes;
		}
	});

	describe('admin-secret routes', () => {
		test('a missing or wrong token gets nothing; the header and the query parameter both work', async () => {
			const realFetch = global.fetch;
			global.fetch = jest.fn(async () => ({ json: async () => [] }));
			try {
				expect((await request(app).get('/confirmAFITSEBulk').set('X-Forwarded-For', ip())).body).toEqual({});
				expect((await request(app).get('/confirmAFITSEBulk?token=wrong').set('X-Forwarded-For', ip())).body).toEqual({});
				expect((await request(app).get('/confirmAFITSEBulk').set('x-admin-token', 'wrong').set('X-Forwarded-For', ip())).body).toEqual({});
				expect(global.fetch).not.toHaveBeenCalled();
				expect(JSON.parse((await request(app).get('/confirmAFITSEBulk').set('x-admin-token', ADMIN_TOKEN).set('X-Forwarded-For', ip())).text)).toEqual({ status: 'done updating AFIT SE moves' });
				expect(JSON.parse((await request(app).get('/confirmAFITSEBulk?token=' + ADMIN_TOKEN).set('X-Forwarded-For', ip())).text)).toEqual({ status: 'done updating AFIT SE moves' });
			} finally {
				global.fetch = realFetch;
			}
		});

		test('/refundPurchase and /cancelAFITBuy validate the amount and never go negative', async () => {
			const p = { _id: new ObjectId(), name: 'Shirt', type: 'real' };
			await db.collection('products').insertOne(p);
			await setBal('alice', 10);
			const q = (route, extra) => request(app).get(route + '?specPass=test-spec-pass&user=alice' + extra).set('X-Forwarded-For', ip());
			expect((await q('/refundPurchase', '&product_id=' + p._id + '&afit_paid=abc')).body).toEqual({ error: 'invalid user or AFIT amount' });
			expect((await q('/refundPurchase', '&product_id=' + p._id + '&afit_paid=-5')).body).toEqual({ error: 'invalid user or AFIT amount' });
			expect((await q('/refundPurchase', '&product_id=' + p._id + '&afit_paid=15')).body).toEqual({ status: 'success' });
			expect(await bal('alice')).toBe(25);
			expect((await q('/cancelAFITBuy', '&afit=100')).body).toEqual({ error: 'Account does not have enough AFIT funds' });
			expect(await bal('alice')).toBe(25);
			expect((await q('/cancelAFITBuy', '&afit=20')).body).toEqual({ status: 'success' });
			expect(await bal('alice')).toBe(5);
			expect((await ledger({ user: 'alice' })).map((x) => x.token_count).sort((a, b) => a - b)).toEqual([-20, 15]);
			// force=1: explicit ops claw-back may take the balance negative
			expect((await q('/cancelAFITBuy', '&afit=30&force=1')).body).toEqual({ status: 'success' });
			expect(await bal('alice')).toBe(-25);
			expect((await ledger({ user: 'alice', forced: true })).map((x) => x.token_count)).toEqual([-30]);
			expect((await request(app).get('/cancelAFITBuy?specPass=nope&user=alice&afit=1').set('X-Forwarded-For', ip())).body).toEqual({ error: 'error' });
		});

		describe('/refundPurchase', () => {
			let p, q;
			const ok = { status: 'success' };
			const EARLIER = /^An earlier refund/; const ALREADY = /^Already refunded/; const USED = /^This ref was already used for this product/; const TOO_MUCH = /^More than the order paid/;
			const order = async (afit_paid) => { const _id = new ObjectId(); await db.collection('products_bought').insertOne({ _id, user: 'alice', gadget: p._id, ...(afit_paid === undefined ? {} : { afit_paid }) }); return _id; };
			beforeEach(async () => {
				p = { _id: new ObjectId(), name: 'Shirt', type: 'real' };
				await db.collection('products').insertOne(p);
				await setBal('alice', 0);
				q = (extra) => request(app).get('/refundPurchase?user=alice&product_id=' + p._id + extra).set('x-spec-pass', 'test-spec-pass').set('X-Forwarded-For', ip()).then((r) => r.body);
			});
			afterEach(async () => {
				const rows = await ledger({ user: 'alice', reward_activity: 'Refund Product', product_name: 'Shirt' });
				expect(await bal('alice')).toBe(rows.reduce((a, r) => a + r.token_count, 0));
				await db.collection('token_transactions').deleteMany({ user: 'alice' });
			});

			test('no order on record: once, also when sent together; a new ref pays once more', async () => {
				const many = await Promise.all([1, 2, 3, 4].map(() => q('&afit_paid=10')));
				expect(many.filter((r) => r.status === 'success')).toHaveLength(1);
				expect((await q('&afit_paid=10')).error).toMatch(EARLIER);
				expect(await q('&afit_paid=10&ref=x')).toEqual(ok);
				expect((await q('&afit_paid=10&ref=x')).error).toMatch(USED);
				expect(await q('&afit_paid=10&ref=$bad')).toEqual({ error: 'Invalid ref' });
				expect(await bal('alice')).toBe(20);
			});

			test('a repeat is not paid when what is on record changed in between', async () => {
				// first with a ref, then without
				expect(await q('&afit_paid=10&ref=x')).toEqual(ok);
				expect((await q('&afit_paid=10')).error).toMatch(EARLIER);
				// the order row is added by hand afterwards
				const o = await order(30);
				expect((await q('&afit_paid=10')).error).toMatch(EARLIER);
				expect((await q('&afit_paid=10&trx_id=' + o)).error).toMatch(EARLIER);
				expect((await q('&afit_paid=10&ref=x')).error).toMatch(USED);
				// refunded as an order, then its row is removed
				expect(await q('&afit_paid=10&ref=y')).toEqual(ok);
				await db.collection('products_bought').deleteOne({ _id: o });
				expect((await q('&afit_paid=10')).error).toMatch(EARLIER);
				expect((await q('&afit_paid=10&ref=y')).error).toMatch(USED);
				expect(await bal('alice')).toBe(20);
			});

			test('two orders: each once by trx_id; a removed one does not open the other unasked', async () => {
				const o1 = await order(30); const o2 = await order(30);
				expect(await q('&afit_paid=30')).toEqual({ error: 'More than one order of this product: add trx_id' });
				expect(await q('&afit_paid=30&trx_id=' + o1)).toEqual(ok);
				expect((await q('&afit_paid=30&trx_id=' + o1)).error).toMatch(ALREADY);
				await db.collection('products_bought').deleteOne({ _id: o1 });
				expect((await q('&afit_paid=30')).error).toMatch(EARLIER);
				expect(await q('&afit_paid=30&trx_id=' + o2)).toEqual(ok);
				expect((await q('&afit_paid=30&trx_id=' + o2)).error).toMatch(ALREADY);
				expect(await q('&afit_paid=30&trx_id=' + new ObjectId())).toEqual({ error: 'Transaction not found' });
				expect(await q('&afit_paid=30&trx_id=zz')).toEqual({ error: 'Invalid transaction ID format' });
				expect(await bal('alice')).toBe(60);
			});

			test('a refund in parts needs a ref for each further part and never passes what was paid', async () => {
				await order(30);
				expect((await q('&afit_paid=31')).error).toMatch(TOO_MUCH);
				expect(await q('&afit_paid=10')).toEqual(ok);
				expect((await q('&afit_paid=20')).error).toMatch(ALREADY);
				expect((await q('&afit_paid=20.5&ref=rest')).error).toMatch(TOO_MUCH);
				const many = await Promise.all(['a', 'b', 'c'].map((r) => q('&afit_paid=20&ref=' + r)));
				expect(many.filter((r) => r.status === 'success')).toHaveLength(1);
				expect((await q('&afit_paid=1&ref=more')).error).toMatch(TOO_MUCH);
				expect(await bal('alice')).toBe(30);
			});

			test('the product id is recorded as text however it was sent, so the checks still find the refund', async () => {
				await order(100);
				const nested = (extra) => request(app).get('/refundPurchase?user=alice&product_id[id]=' + p._id + extra).set('x-spec-pass', 'test-spec-pass').set('X-Forwarded-For', ip()).then((r) => r.body);
				expect(await nested('&afit_paid=100&ref=a')).toEqual(ok);
				expect((await nested('&afit_paid=100&ref=a')).error).toMatch(USED);
				expect((await nested('&afit_paid=100&ref=b')).error).toMatch(TOO_MUCH);
				expect((await q('&afit_paid=100')).error).toMatch(ALREADY);
				expect((await ledger({ user: 'alice', reward_activity: 'Refund Product' })).map((r) => r.product_id)).toEqual([String(p._id)]);
			});

			test('an order without a usable price has no limit, but still needs a ref to pay again', async () => {
				await order(undefined);
				expect(await q('&afit_paid=5')).toEqual(ok);
				expect((await q('&afit_paid=5')).error).toMatch(ALREADY);
				expect(await q('&afit_paid=50&ref=x')).toEqual(ok);
				expect(await bal('alice')).toBe(55);
			});

			test.each([['small', (h) => h], ['capital', (h) => h.toUpperCase()]])('stops at a refund from before refund_key (id in %s letters)', async (_n, form) => {
				await db.collection('token_transactions').insertOne({ user: 'alice', reward_activity: 'Refund Product', product_id: form(String(p._id)), token_count: 5 });
				const o = await order(30);
				expect((await q('&afit_paid=5')).error).toMatch(EARLIER);
				expect((await q('&afit_paid=5&trx_id=' + o)).error).toMatch(EARLIER);
				expect(await q('&afit_paid=5&ref=checked')).toEqual(ok);
				expect(await bal('alice')).toBe(5);
			});
		});

		test('/cancelAFITBuy takes one amount back once, a new ref allows a further one', async () => {
			await setBal('alice', 100);
			const q = (extra) => request(app).get('/cancelAFITBuy?specPass=test-spec-pass&user=alice&afit=20' + extra).set('X-Forwarded-For', ip()).then((r) => r.body);
			const many = await Promise.all([1, 2, 3].map(() => q('')));
			expect(many.filter((r) => r.status === 'success')).toHaveLength(1);
			expect((await q('')).error).toMatch(/already taken back/);
			expect(await q('&ref=b')).toEqual({ status: 'success' });
			expect((await q('&ref=b')).error).toMatch(/ref was already used/);
			expect((await request(app).get('/cancelAFITBuy?specPass=test-spec-pass&user=alice&afit=5&ref=b').set('X-Forwarded-For', ip())).body.error).toMatch(/ref was already used/);
			expect((await q('&ref=a%20b')).error).toBe('Invalid ref');
			expect(await bal('alice')).toBe(60);
		});

		test('/cancelOutdatedAfitSteemExchange refunds each overdue exchange exactly once', async () => {
			await setBal('alice', 0);
			const old = new Date(Date.now() - 400 * 24 * 3600 * 1000);
			await db.collection('exchange_afit_steem').insertMany([
				{ user: 'alice', paid_afit: 50, upvote_processed: false, date: old },
				{ user: 'alice', paid_afit: 'junk', upvote_processed: false, date: old },
			]);
			const run = () => request(app).get('/cancelOutdatedAfitSteemExchange?token=' + ADMIN_TOKEN).set('X-Forwarded-For', ip());
			const [a, b] = await Promise.all([run(), run()]);
			const counts = [a.body.trans_refunded_count, b.body.trans_refunded_count];
			expect(counts.reduce((s, n) => s + n, 0)).toBe(1);
			expect(await bal('alice')).toBe(50);
			expect(await ledger({ user: 'alice', reward_activity: 'Refund Exchange AFIT To Upvote' })).toHaveLength(1);
		});
	});

	test('the public exchange queue leaves banned users out of the list, the numbering and the totals', async () => {
		const t = (m) => new Date(Date.UTC(2026, 9, 1, 0, m));
		await db.collection('banned_accounts').insertMany([
			{ user: 'mallory', ban_status: 'active' },
			{ user: 'oldban', ban_status: 'lifted' },
		]);
		await db.collection('exchange_afit_steem').insertMany([
			{ user: 'mallory', paid_afit: 200, upvote_processed: false, date: t(1) },
			{ user: 'alice', paid_afit: 50, upvote_processed: false, date: t(2) },
			{ user: 'oldban', paid_afit: 100, upvote_processed: null, date: t(3) },
			{ user: 'bob', paid_afit: 150, upvote_processed: false, date: t(4) },
			{ user: 'carol', paid_afit: 50, upvote_processed: true, date: t(5) },
		]);
		const r = (await request(app).get('/getPendingTokenSwapTrans/')).body;
		expect(r.pendingTransactions.map((e) => [e.user, e.order, e.reward_round])).toEqual([['alice', 1, 1], ['oldban', 2, 1], ['bob', 3, 2]]);
		expect(r.count).toBe(3);
		expect(r.afit_tokens_pending).toBe(300);
		expect((await request(app).get('/getPendingTokenSwapTransCount/')).body).toEqual({ pendingSwap: 3 });
	});

	test('a new user reads tokens as the same "x.xxx" string as everyone else', async () => {
		expect((await request(app).get('/user/brandnewuser')).body.tokens).toBe('0.000');
		await setBal('alice', 12.5);
		expect((await request(app).get('/user/alice')).body.tokens).toBe('12.500');
	});
});
