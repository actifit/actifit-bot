/**
 * Age assurance (18+), round 9: turning 18 at login (an app-signal flag cleared once the key
 * is proven), support flags and clears (scripts/age_flag.js, age_clear.js), and held rewards
 * (age_held_rewards: Sleigh Bell, Spotlight Star, ad rewards, web rewards; the delegation
 * runs are in delegations.age_gate.test.js, the routes in integration/age-gate-routes.test.js).
 *
 * The Arena part (no prize is held: the flagged player is set aside) runs on the shared mock
 * DB; the rest against a real MongoDB (MONGO_TEST_URI).
 */

const { ObjectId } = require('mongodb');
const dhive = require('@hiveio/dhive');
const ag = require('../age_gate');
const lc = require('../login_challenge');
const jobs = require('../arena_jobs');
const afit = require('../arena_afit');
const ir = require('../invite_rewards');
const ss = require('../spotlight_star');
const ageFlag = require('../scripts/age_flag');
const ageClear = require('../scripts/age_clear');
const ageHeld = require('../scripts/age_held_rewards');
const { createMockDb } = require('./helpers/mock-db');

const quiet = () => {};
const T = Date.parse('2026-12-25T10:00:00Z');

function mockRes() {
	return {
		statusCode: 200, body: null,
		status(c) { this.statusCode = c; return this; },
		json(b) { this.body = b; return this; },
		send(b) { this.body = b; return this; },
	};
}

describe('arena settlement: a flagged player is set aside, nothing is held (owner decision)', () => {
	const CLOSED = { start: '2026-08-01T00:00:00Z', end: '2026-08-08T00:00:00Z', tz: 'UTC' };
	const NOW = '2026-08-10T00:00:00Z';
	const LATER = '2026-08-11T00:00:00Z';
	const post = (author, step_count) => ({ author, permlink: `p-${author}`, date: new Date('2026-08-03T10:00:00Z'), json_metadata: { step_count } });
	const seed = () => {
		const db = createMockDb();
		db.collection('challenges').__seed([{ id: 'def_weekly_step_league', state: 'open', type: 'league_fixture', window: CLOSED,
			scoring: { metric: 'activity_count', rule: 'max' }, recurrence: 'Weekly', origin_tier: 'official', title: 'Weekly Step League' }]);
		db.collection('challenge_participants').__seed(['kid', 'alice', 'bob', 'carol'].map((e) => ({ challenge_id: 'def_weekly_step_league', entity: e, flags: [], state: 'enrolled' })));
		db.collection('verified_posts').__seed([post('kid', 20000), post('alice', 9000), post('bob', 5000), post('carol', 1000)]);
		return db;
	};
	const settle = async (db, flagged, now = NOW) => {
		const sent = [];
		const res = await jobs.resolveDueChallenges(db, { now, indexedThrough: now, testAccounts: [], log: quiet,
			broadcastOp: async (op) => { sent.push(op); return { id: 'trx_' + op.op + '_' + sent.length }; }, restrictedAmong: async () => new Set(flagged) });
		return { res, sent, op: sent.find((o) => o.op === 'settle') };
	};

	test('kid would have won 1st: left out, everyone else moves up, the prizes go to the others', async () => {
		const db = seed();
		const { op } = await settle(db, ['kid']);
		expect(op.standings.map((s) => s.entity)).not.toContain('kid');
		expect(Object.fromEntries(op.standings.map((s) => [s.entity, s.rank]))).toMatchObject({ alice: 1, bob: 2, carol: 3 });
		expect(await afit.balanceOf(db, 'kid')).toBe(0);
		expect(await afit.balanceOf(db, 'alice')).toBe(100);
		// no Arena prize is held
		expect(db.collection(ag.HELD_COLLECTION).__data()).toEqual([]);
		expect(jobs.heldArenaPrizes).toBeUndefined();
	});

	test('clearing the flag after the round is settled brings back no place or prize for it', async () => {
		const db = seed();
		const first = await settle(db, ['kid']);
		expect(first.op).toBeDefined();
		const alice = await afit.balanceOf(db, 'alice');
		// the flag is cleared: the resolve path runs again, with nobody flagged
		const again = await settle(db, [], LATER);
		expect(again.sent.filter((o) => o.op === 'settle')).toEqual([]);
		expect(await afit.balanceOf(db, 'kid')).toBe(0);
		expect(await afit.balanceOf(db, 'alice')).toBe(alice);
		expect(db.collection(ag.HELD_COLLECTION).__data()).toEqual([]);
	});
});

const MONGO_URI = process.env.MONGO_TEST_URI;
(MONGO_URI ? describe : describe.skip)('real MongoDB', () => {
	const { MongoClient } = jest.requireActual('mongodb');
	let client, db, gate, cfg, t, n = 0, logs;
	beforeAll(async () => { client = await MongoClient.connect(MONGO_URI); });
	afterAll(async () => { if (client) await client.close(); });
	beforeEach(async () => {
		ag.resetCache();
		ir.resetForTests();
		db = client.db('age_held_test_' + Date.now() + '_' + (n++));
		cfg = {};
		t = T;
		logs = [];
		gate = ag.createAgeGate({ getDb: () => db, getConfig: () => cfg, log: (m) => logs.push(m), now: () => t });
	});
	afterEach(async () => { await db.dropDatabase(); });
	const row = (u) => db.collection(ag.COLLECTION).findOne({ _id: u });

	describe('turning 18 at login', () => {
		const key = dhive.PrivateKey.fromSeed('age-held-login-key');
		const other = dhive.PrivateKey.fromSeed('age-held-other-key');
		const sign = (k, m) => k.sign(dhive.cryptoUtils.sha256(Buffer.from(m, 'utf8'))).toString();
		let completeLogin, handlers;
		const call = async (fn, body) => { const res = mockRes(); await fn({ body }, res); return res; };
		beforeEach(() => {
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
			const res = await call(handlers.verify, { username: user, nonce: ch.body.nonce, signature: sign(signer, ch.body.message),
				...(atVerify !== undefined ? { age_bracket: atVerify } : {}) });
			return { stored, res };
		};

		test('18_plus at verify, after the signature: the app-signal flag is cleared (record kept) and the login succeeds normally', async () => {
			await ag.flag(db, 'grownup', { now: () => T - 86400000 });
			expect(await gate.isFlagged('grownup')).toBe(true); // cached as flagged
			t = T + 5000;
			const { res } = await login('grownup', { atVerify: '18_plus' });
			expect(res.statusCode).toBe(200);
			expect(res.body).toEqual({ success: true, token: 't' });
			expect(completeLogin).toHaveBeenCalledTimes(1);
			expect(await row('grownup')).toEqual({ _id: 'grownup', under18: false, seen_at: new Date(T - 86400000).toISOString(), source: 'app_signal',
				cleared_at: new Date(T + 5000).toISOString(), cleared_by: 'app_18_plus', cleared_source: 'app_signal' });
			// the 60s cache was invalidated: the session routes see it at once
			expect(await gate.isFlagged('grownup')).toBe(false);
			expect(logs.join('\n')).not.toMatch(/grownup/);
		});

		test('18_plus at the challenge only (kept as age_adult, never the bracket) clears it the same way', async () => {
			await ag.flag(db, 'grownup2');
			const { stored, res } = await login('grownup2', { atChallenge: '18_plus' });
			expect(stored.age_adult).toBe(true);
			expect(stored.age_under18).toBeUndefined();
			expect(JSON.stringify(stored)).not.toMatch(/18_plus/);
			expect(res.body).toMatchObject({ success: true });
			expect((await row('grownup2')).under18).toBe(false);
		});

		test('18_plus with a bad signature never touches the flag', async () => {
			await ag.flag(db, 'victim');
			const before = await row('victim');
			for (const where of ['atChallenge', 'atVerify']) {
				const { res } = await login('victim', { [where]: '18_plus', signer: other });
				expect(res.statusCode).toBe(403);
				expect(res.body).not.toEqual({ error: 'age_restricted' });
			}
			expect(await row('victim')).toEqual(before);
			expect(completeLogin).not.toHaveBeenCalled();
		});

		test('a support flag is not cleared by 18_plus; a flag with no source either', async () => {
			await ag.supportFlag(db, 'supkid', { by: 'helper' });
			await db.collection(ag.COLLECTION).insertOne({ _id: 'oldrow', under18: true });
			for (const u of ['supkid', 'oldrow']) {
				const before = await row(u);
				const { res } = await login(u, { atChallenge: '18_plus', atVerify: '18_plus' });
				expect(res.statusCode).toBe(403);
				expect(res.body).toEqual({ error: 'age_restricted' });
				expect(await row(u)).toEqual(before);
			}
			expect(completeLogin).not.toHaveBeenCalled();
		});

		test('no bracket or junk: still refused; under 18 anywhere wins over 18_plus', async () => {
			await ag.flag(db, 'kid1');
			for (const atVerify of [undefined, 'junk']) expect((await login('kid1', { atVerify })).res.statusCode).toBe(403);
			expect((await login('kid1', { atChallenge: '16_17', atVerify: '18_plus' })).res.statusCode).toBe(403);
			expect((await login('kid1', { atChallenge: '18_plus', atVerify: 'under_13' })).res.statusCode).toBe(403);
			expect((await row('kid1')).under18).toBe(true);
			// an unflagged adult who signals under 18 at verify after an 18_plus challenge is flagged
			expect((await login('fresh', { atChallenge: '18_plus', atVerify: '13_15' })).res.statusCode).toBe(403);
			expect((await row('fresh')).under18).toBe(true);
			expect(completeLogin).not.toHaveBeenCalled();
		});

		test('/loginAuth path (loginRefused with the body only): 18_plus clears, the record is kept', async () => {
			await ag.flag(db, 'keyuser');
			expect(await gate.loginRefused('keyuser', { age_bracket: '18_plus' })).toBe(false);
			expect(await row('keyuser')).toMatchObject({ under18: false, cleared_by: 'app_18_plus', cleared_source: 'app_signal' });
			// already cleared: an unflagged login, nothing rewritten
			expect(await gate.loginRefused('keyuser', { age_bracket: '18_plus' })).toBe(false);
		});

		test('a cleared account that signals under 18 again is flagged again as a new app signal', async () => {
			await ag.flag(db, 'again', { now: () => T - 1000 });
			await gate.loginRefused('again', { age_bracket: '18_plus' });
			t = T + 60000;
			expect(await gate.loginRefused('again', { age_bracket: 'under_13' })).toBe(true);
			expect(await row('again')).toMatchObject({ under18: true, source: 'app_signal', seen_at: new Date(T + 60000).toISOString() });
			const noClear = (r) => ['cleared_at', 'cleared_by', 'cleared_source'].filter((k) => k in r);
			expect(noClear(await row('again'))).toEqual([]); // the previous clear is dropped
			// and after a support clear too
			await ag.clearFlag(db, 'again', { by: 'helper', source: ag.SUPPORT_SOURCE });
			await ag.supportFlag(db, 'again', { by: 'helper' });
			expect(noClear(await row('again'))).toEqual([]);
			await ag.clearFlag(db, 'again', { by: 'helper', source: ag.SUPPORT_SOURCE });
			await ag.flag(db, 'again');
			expect((await row('again')).source).toBe('app_signal');
			expect(noClear(await row('again'))).toEqual([]);
			expect(await row('again')).not.toHaveProperty('flagged_by');
			expect(await row('again')).not.toHaveProperty('flagged_at');
		});

		test('gate off: 18_plus clears nothing', async () => {
			await ag.flag(db, 'offkid');
			cfg.age_gate_enabled = false;
			expect(await gate.loginRefused('offkid', { age_bracket: '18_plus' })).toBe(false);
			expect((await row('offkid')).under18).toBe(true);
		});
	});

	describe('clearFlag / supportFlag', () => {
		test('a cached "flagged" is read again: a clear made elsewhere is seen at once; "not flagged" stays cached', async () => {
			await ag.flag(db, 'elsewhere');
			expect(await ag.isFlagged(db, 'elsewhere')).toBe(true); // cached as flagged in this process
			// another process clears it (its own cache only)
			await db.collection(ag.COLLECTION).updateOne({ _id: 'elsewhere' }, { $set: { under18: false } });
			expect(await ag.isFlagged(db, 'elsewhere')).toBe(false);
			// now cached as not flagged: a flag written elsewhere waits for the cache (CACHE_MS), as before
			await db.collection(ag.COLLECTION).updateOne({ _id: 'elsewhere' }, { $set: { under18: true } });
			expect(await ag.isFlagged(db, 'elsewhere')).toBe(false);
			expect(await ag.isFlagged(db, 'elsewhere', { now: () => Date.now() + 61000 })).toBe(true);
		});

		test('clearFlag needs by and source; onlySource limits it', async () => {
			await ag.flag(db, 'kid1');
			expect(await ag.clearFlag(db, 'kid1', { source: 'support' })).toBe(false);
			expect(await ag.clearFlag(db, 'kid1', { by: 'x' })).toBe(false);
			expect(await ag.clearFlag(db, 'kid1', { by: 'x', source: 'support', onlySource: 'support' })).toBe(false);
			expect((await row('kid1')).under18).toBe(true);
			expect(await ag.clearFlag(db, 'kid1', { by: 'x', source: 'support', now: () => T })).toBe(true);
			expect(await row('kid1')).toMatchObject({ under18: false, cleared_by: 'x', cleared_source: 'support', cleared_at: new Date(T).toISOString() });
			expect(await ag.clearFlag(db, 'kid1', { by: 'x', source: 'support' })).toBe(false); // nothing left to clear
			expect(await ag.clearFlag(db, 'not a name', { by: 'x', source: 'support' })).toBe(false);
		});

		test('supportFlag: source support, who and when, sessions ended; turns an app flag into a support flag', async () => {
			await db.collection('user_login_token').insertMany([{ user: 'kid2', token_hash: 'a' }, { user: 'alice', token_hash: 'b' }]);
			await ag.flag(db, 'kid2', { now: () => T - 1000 });
			expect(await ag.supportFlag(db, 'Kid2', { by: 'helper', now: () => T })).toBe(true);
			expect(await row('kid2')).toEqual({ _id: 'kid2', under18: true, source: 'support', flagged_by: 'helper', flagged_at: new Date(T).toISOString(),
				seen_at: new Date(T - 1000).toISOString() });
			expect(await db.collection('user_login_token').countDocuments({ user: 'kid2' })).toBe(0);
			expect(await db.collection('user_login_token').countDocuments({ user: 'alice' })).toBe(1);
			expect(await ag.supportFlag(db, 'kid3', {})).toBe(false);
			expect(await row('kid3')).toBeNull();
		});

		test('flag() is one write: a standing support flag stays support (who, when, first seen kept); a cleared row becomes a new app signal', async () => {
			const { Collection } = jest.requireActual('mongodb');
			const spy = jest.spyOn(Collection.prototype, 'updateOne');
			try {
				await ag.supportFlag(db, 'sup', { by: 'helper', now: () => T - 5000 });
				// a stray clear field on a standing flag (a clear that raced an older flag) goes too
				await db.collection(ag.COLLECTION).updateOne({ _id: 'sup' }, { $set: { cleared_by: 'x' } });
				spy.mockClear();
				expect(await ag.flag(db, 'sup', { now: () => T })).toBe(true);
				expect(spy).toHaveBeenCalledTimes(1);
				expect(await row('sup')).toEqual({ _id: 'sup', under18: true, source: 'support', flagged_by: 'helper',
					flagged_at: new Date(T - 5000).toISOString(), seen_at: new Date(T - 5000).toISOString() });
				await ag.clearFlag(db, 'sup', { by: 'helper', source: ag.SUPPORT_SOURCE });
				spy.mockClear();
				await ag.flag(db, 'sup', { now: () => T + 1000 });
				expect(spy).toHaveBeenCalledTimes(1);
				expect(await row('sup')).toEqual({ _id: 'sup', under18: true, source: 'app_signal', seen_at: new Date(T + 1000).toISOString() });
				// a new account: a new app signal
				await ag.flag(db, 'brandnew', { now: () => T });
				expect(await row('brandnew')).toEqual({ _id: 'brandnew', under18: true, source: 'app_signal', seen_at: new Date(T).toISOString() });
			} finally { spy.mockRestore(); }
		});

		test('cache: a slow "not flagged" read never replaces a newer "flagged" written meanwhile', async () => {
			let release;
			const gateRead = new Promise((r) => { release = r; });
			const slowDb = { collection: (name) => {
				const real = db.collection(name);
				if (name !== ag.COLLECTION) return real;
				return Object.assign(Object.create(real), {
					findOne: async (...a) => { const r = await real.findOne(...a); await gateRead; return r; },
					updateOne: (...a) => real.updateOne(...a),
				});
			} };
			const reading = ag.isFlagged(slowDb, 'racer');
			await new Promise((r) => setTimeout(r, 20)); // the read has its (empty) answer, not yet returned
			await ag.flag(db, 'racer');
			release();
			expect(await reading).toBe(false);
			// the cache keeps "flagged": the next lookup reads the DB again and sees the flag
			expect(await ag.isFlagged(db, 'racer')).toBe(true);
		});

		test('reward paths read fresh: holdIfRestricted holds even when "not flagged" is cached', async () => {
			expect(await gate.isFlagged('freshkid')).toBe(false); // cached as not flagged
			await db.collection(ag.COLLECTION).insertOne({ _id: 'freshkid', under18: true, source: 'app_signal' }); // another process
			expect(await gate.isFlagged('freshkid')).toBe(false); // the cache, as documented
			expect(await gate.holdIfRestricted('freshkid', { id: 'ad_reward:fresh', kind: 'ad_reward', amount: 1, currency: 'AFIT' })).toBe(true);
			expect(await ag.heldExists(db, 'ad_reward:fresh')).toBe(true);
			expect(await gate.orRestricted(null)('freshkid')).toBe(true);
		});

		test('reward paths read fresh: orRestricted refuses even when "not flagged" is cached', async () => {
			const isBlocked = gate.orRestricted(() => false);
			expect(await isBlocked('freshkid2')).toBe(false); // cached as not flagged
			await db.collection(ag.COLLECTION).insertOne({ _id: 'freshkid2', under18: true, source: 'app_signal' }); // another process
			expect(await gate.isFlagged('freshkid2')).toBe(false); // the cache, as documented
			expect(await isBlocked('freshkid2')).toBe(true);
		});
	});

	describe('held rewards', () => {
		const item = (extra = {}) => Object.assign({ id: 'delegation_reward:HIVE:2026-12-24:kid', user: 'kid', kind: 'delegation_reward', amount: 1.5, currency: 'AFIT',
			ref: { chain: 'HIVE', date: '2026-12-24', orig_account: 'kid' } }, extra);

		test('holdReward: exact shape; idempotent on the key (a rerun with other values changes nothing)', async () => {
			expect(await ag.holdReward(db, item(), { now: () => T })).toBe('held');
			expect(await ag.holdReward(db, item({ amount: 99 }), { now: () => T + 1 })).toBe('held');
			const rows = await db.collection(ag.HELD_COLLECTION).find({}).toArray();
			expect(rows).toEqual([{ _id: 'delegation_reward:HIVE:2026-12-24:kid', user: 'kid', kind: 'delegation_reward', amount: 1.5, currency: 'AFIT',
				ref: { chain: 'HIVE', date: '2026-12-24', orig_account: 'kid' }, held_at: new Date(T).toISOString(), status: 'held' }]);
			// parallel writes of one item: one row
			await Promise.all([1, 2, 3].map(() => ag.holdReward(db, item({ id: 'x:1' }))));
			expect(await db.collection(ag.HELD_COLLECTION).countDocuments({ _id: 'x:1' })).toBe(1);
		});

		test('holdReward refuses a bad item', async () => {
			for (const bad of [item({ id: '' }), item({ user: 'not a name' }), item({ amount: 0 }), item({ amount: 'x' }), null]) {
				expect(await ag.holdReward(db, bad)).toBe(false);
			}
			expect(await db.collection(ag.HELD_COLLECTION).countDocuments({})).toBe(0);
		});

		test('heldRewards finds an item by payee or by the delegator behind it', async () => {
			await ag.holdReward(db, item({ id: 'a', user: 'altacct', ref: { orig_account: 'kid' } }));
			await ag.holdReward(db, item({ id: 'b' }));
			await ag.holdReward(db, item({ id: 'c', user: 'alice', ref: null }));
			expect((await ag.heldRewards(db, '@Kid')).map((h) => h._id).sort()).toEqual(['a', 'b']);
			expect((await ag.heldRewards(db, 'altacct')).map((h) => h._id)).toEqual(['a']);
		});

		test('markHeldPaid: refused while flagged (payee or delegator), then once only', async () => {
			await ag.flag(db, 'kid');
			await ag.holdReward(db, item({ id: 'a', user: 'altacct', ref: { orig_account: 'kid' } }));
			await ag.holdReward(db, item({ id: 'b' }));
			expect(await ag.markHeldPaid(db, 'b', { by: 'helper' })).toEqual({ ok: false, reason: 'the account is still flagged' });
			expect(await ag.markHeldPaid(db, 'a', { by: 'helper' })).toEqual({ ok: false, reason: 'the account is still flagged' });
			expect(await ag.markHeldPaid(db, 'b', {})).toMatchObject({ ok: false });
			await ag.clearFlag(db, 'kid', { by: 'helper', source: ag.SUPPORT_SOURCE });
			expect(await ag.markHeldPaid(db, 'b', { by: 'helper', now: () => T })).toEqual({ ok: true });
			expect(await db.collection(ag.HELD_COLLECTION).findOne({ _id: 'b' })).toMatchObject({ status: 'paid', paid_by: 'helper', paid_at: new Date(T).toISOString() });
			expect(await ag.markHeldPaid(db, 'b', { by: 'helper' })).toEqual({ ok: false, reason: 'already paid' });
			expect(await ag.markHeldPaid(db, 'nope', { by: 'helper' })).toEqual({ ok: false, reason: 'no such item' });
		});

		// one payout record per kind, as the automatic run writes it
		const ledgerCases = () => {
			const day = new Date('2026-12-24T00:00:00Z');
			const webDay = new Date('2026-12-24T05:00:00Z');
			return [
				[{ id: 'sleigh_bell:self:kid', kind: 'gadget_copy', ref: { reward_ref: 'c1' } },
					() => db.collection('user_gadgets').insertOne({ user: 'kid', reward_key: 'sleigh_bell:self:kid' })],
				[{ id: 'delegation_reward:HIVE:2026-12-24:kid', kind: 'delegation_reward', ref: { chain: 'HIVE', date: '2026-12-24', orig_account: 'kid' } },
					() => db.collection('token_transactions').insertOne({ user: 'kid', chain: 'HIVE', date: day, reward_activity: 'Delegation', orig_account: 'kid', token_count: 1 })],
				// an alt account's AFIT row ('Delegation On Behalf'), found by the delegator
				[{ id: 'delegation_reward:HIVE:2026-12-23:kid', kind: 'delegation_reward', user: 'kidalt', ref: { chain: 'HIVE', date: '2026-12-23', orig_account: 'kid' } },
					() => db.collection('token_transactions').insertOne({ user: 'kidalt', chain: 'HIVE', date: new Date('2026-12-23T00:00:00Z'), reward_activity: 'Delegation On Behalf', orig_account: 'kid', token_count: 1 })],
				[{ id: 'ad_reward:adreward:kid:3:2026-12-24', kind: 'ad_reward', ref: { row_id: 'adreward:kid:3:2026-12-24', tier: 3, day: '2026-12-24' } },
					() => db.collection('token_transactions').insertOne({ _id: 'adreward:kid:3:2026-12-24', user: 'kid', reward_activity: 'Ad Reward', tier: '3', date: day })],
				// an ad reward row from before the derived ids (ObjectId), same user, tier and day
				[{ id: 'ad_reward:adreward:kid:2:2026-12-24', kind: 'ad_reward', ref: { row_id: 'adreward:kid:2:2026-12-24', tier: 2, day: '2026-12-24' } },
					() => db.collection('token_transactions').insertOne({ user: 'kid', reward_activity: 'Ad Reward', tier: '2', date: new Date('2026-12-24T09:00:00Z') })],
				[{ id: 'web_reward:Web Edit:' + webDay.toISOString() + ':kid', kind: 'web_reward', ref: { activity: 'Web Edit', reward_date: webDay.toISOString() } },
					() => db.collection('token_transactions').insertOne({ user: 'kid', reward_activity: 'Web Edit', reward_date: webDay })],
			].map(([it, pay]) => [Object.assign({ user: 'kid', amount: 1, currency: 'AFIT' }, it), pay]);
		};

		test('holdReward: not held when the payout record shows it paid already (each kind); held otherwise', async () => {
			for (const [it, pay] of ledgerCases()) {
				expect(await ag.paidInLedger(db, it)).toBe(false);
				expect(await ag.holdReward(db, it)).toBe('held');
				await db.collection(ag.HELD_COLLECTION).deleteMany({});
				await pay();
				expect([it.kind, await ag.paidInLedger(db, it)]).toEqual([it.kind, true]);
				expect(await ag.holdReward(db, it)).toBe('paid');
				expect(await db.collection(ag.HELD_COLLECTION).countDocuments({})).toBe(0);
			}
			// another day, tier, delegator or key is not the same payout
			expect(await ag.paidInLedger(db, { ...ledgerCases()[1][0], ref: { chain: 'HIVE', date: '2026-12-25', orig_account: 'kid' } })).toBe(false);
			expect(await ag.paidInLedger(db, { ...ledgerCases()[3][0], ref: { row_id: 'adreward:kid:1:2026-12-24', tier: 1, day: '2026-12-24' } })).toBe(false);
			expect(await ag.paidInLedger(db, { id: 'x', kind: 'something_else', user: 'kid' })).toBe(false);
		});

		test('weekly file: being listed is not paid; the HIVE and HBD items are written in one write, with the note', async () => {
			const weekly = (currency, extra = {}) => Object.assign({ id: 'weekly_reward:HIVE:2026-12-21:kid:' + currency, user: 'kid', kind: 'weekly_delegation_reward',
				amount: 2, currency, ref: { chain: 'HIVE', date: '2026-12-21', orig_account: 'kid' } }, extra);
			await db.collection(ag.WEEKLY_PAYEES).insertOne({ _id: ag.weeklyPayeeId('HIVE', '2026-12-21', 'kid'), user: 'kid' });
			expect(await ag.paidInLedger(db, weekly('HIVE'))).toBe(false);
			const { Collection } = jest.requireActual('mongodb');
			const spy = jest.spyOn(Collection.prototype, 'bulkWrite');
			try {
				expect(await ag.holdRewards(db, [weekly('HIVE', { note: 'check it' }), weekly('HBD', { note: 'check it' }), weekly('X', { amount: 0 })])).toEqual(['held', 'held', false]);
				expect(spy).toHaveBeenCalledTimes(1);
			} finally { spy.mockRestore(); }
			expect((await db.collection(ag.HELD_COLLECTION).find({}).sort({ _id: 1 }).toArray()).map((h) => [h.currency, h.note])).toEqual([['HBD', 'check it'], ['HIVE', 'check it']]);
			expect(await ag.holdRewards(db, [weekly('HIVE', { amount: 9 })])).toEqual(['held']);
			expect((await db.collection(ag.HELD_COLLECTION).findOne({ _id: weekly('HIVE').id })).amount).toBe(2);
			// marking it paid by hand is not refused by the listing
			expect(await ag.markHeldPaid(db, weekly('HIVE').id, { by: 'helper' })).toEqual({ ok: true });
		});

		test('markHeldPaid is refused when the payout record shows it paid automatically (each kind)', async () => {
			for (const [it, pay] of ledgerCases()) {
				expect(await ag.holdReward(db, it)).toBe('held');
				await pay();
				expect(await ag.markHeldPaid(db, it.id, { by: 'helper' })).toEqual({ ok: false, reason: 'already paid automatically (see the payout records); nothing to pay by hand' });
				expect((await db.collection(ag.HELD_COLLECTION).findOne({ _id: it.id })).status).toBe('held');
			}
		});

		test('heldExists / heldIds: any status counts (the automatic run never pays it)', async () => {
			await ag.holdReward(db, item({ id: 'h1' }));
			await ag.holdReward(db, item({ id: 'h2' }));
			await ag.markHeldPaid(db, 'h2', { by: 'helper' });
			expect(await ag.heldExists(db, 'h1')).toBe(true);
			expect(await ag.heldExists(db, 'h2')).toBe(true);
			expect(await ag.heldExists(db, 'h3')).toBe(false);
			expect(await ag.heldExists(db, '')).toBe(false);
			expect([...(await ag.heldIds(db, ['h1', 'h2', 'h3', null]))].sort()).toEqual(['h1', 'h2']);
		});

		test('gate.holdIfRestricted: false when the payout record shows it paid; a function item is only called for a flagged account', async () => {
			await ag.flag(db, 'kid');
			const [[it, pay]] = ledgerCases();
			await pay();
			expect(await gate.holdIfRestricted('kid', it)).toBe(false);
			expect(await db.collection(ag.HELD_COLLECTION).countDocuments({})).toBe(0);
			const fn = jest.fn(async () => null);
			expect(await gate.holdIfRestricted('alice', fn)).toBe(false);
			expect(fn).not.toHaveBeenCalled();
			// flagged, but nothing would have been paid: true (skip), nothing recorded
			expect(await gate.holdIfRestricted('kid', fn)).toBe(true);
			expect(fn).toHaveBeenCalledTimes(1);
			expect(await db.collection(ag.HELD_COLLECTION).countDocuments({})).toBe(0);
		});

		test('gate.holdIfRestricted: records and answers true only for a flagged account; off with the gate', async () => {
			await ag.flag(db, 'kid');
			const it = { id: 'ad_reward:t1', kind: 'ad_reward', amount: 2, currency: 'AFIT', ref: null };
			expect(await gate.holdIfRestricted('alice', { ...it, id: 'ad_reward:t0' })).toBe(false);
			expect(await gate.holdIfRestricted('kid', it)).toBe(true);
			expect(await db.collection(ag.HELD_COLLECTION).find({}).toArray()).toEqual([expect.objectContaining({ _id: 'ad_reward:t1', user: 'kid', amount: 2 })]);
			cfg.age_gate_enabled = false;
			expect(await gate.holdIfRestricted('kid', { ...it, id: 'ad_reward:t2' })).toBe(false);
			expect(await db.collection(ag.HELD_COLLECTION).countDocuments({})).toBe(1);
		});
	});

	describe('support scripts', () => {
		const ledgerCasesForScripts = () => [[{ id: 'sleigh_bell:self:kid', user: 'kid', kind: 'gadget_copy', amount: 1, currency: 'gadget:x', ref: null },
			() => db.collection('user_gadgets').insertOne({ user: 'kid', reward_key: 'sleigh_bell:self:kid' })]];
		const out = () => { const lines = []; const print = (l) => lines.push(l); print.lines = lines; return print; };

		test('age_flag.js: a support flag; usage without --by', async () => {
			let p = out();
			expect(await ageFlag.run(db, ['kid'], p)).toBe(2);
			expect(await row('kid')).toBeNull();
			p = out();
			expect(await ageFlag.run(db, ['@Kid', '--by', 'helper'], p)).toBe(0);
			expect(await row('kid')).toMatchObject({ under18: true, source: 'support', flagged_by: 'helper' });
		});

		test('age_flag.js warns (and still flags) an account Actifit has never seen', async () => {
			let p = out();
			expect(await ageFlag.run(db, ['nobodyhere', '--by', 'helper'], p)).toBe(0);
			expect(p.lines[0]).toMatch(/^warning: @nobodyhere has never used Actifit/);
			expect((await row('nobodyhere')).under18).toBe(true);
			for (const [col, doc] of [['user_tokens', { _id: 'hasbal', tokens: 1 }], ['user_login_token', { user: 'hassess', token_hash: 'x' }]]) {
				await db.collection(col).insertOne(doc);
				const name = doc.user || doc._id;
				p = out();
				expect(await ageFlag.run(db, [name, '--by', 'helper'], p)).toBe(0);
				expect(p.lines.join('\n')).not.toMatch(/warning/);
			}
			p = out(); // already has an age record
			expect(await ageFlag.run(db, ['nobodyhere', '--by', 'helper'], p)).toBe(0);
			expect(p.lines.join('\n')).not.toMatch(/warning/);
		});

		test('age_clear.js: --dry-run changes nothing; a clear keeps the record and prints the held rewards and the app storage note', async () => {
			await ag.flag(db, 'kid');
			await ag.holdReward(db, { id: 'delegation_reward:HIVE:2026-12-24:kid', user: 'kid', kind: 'delegation_reward', amount: 100, currency: 'AFIT', ref: { chain: 'HIVE', date: '2026-12-24', orig_account: 'kid' } });
			const before = await row('kid');
			let p = out();
			expect(await ageClear.run(db, ['kid', '--by', 'helper', '--dry-run'], p)).toBe(0);
			expect(await row('kid')).toEqual(before);
			expect(p.lines.join('\n')).toMatch(/dry run/);
			expect(p.lines.join('\n')).toMatch(/delegation_reward:HIVE:2026-12-24:kid {2}delegation_reward {2}100 AFIT {2}held/);
			p = out();
			expect(await ageClear.run(db, ['kid', '--by', 'helper'], p)).toBe(0);
			expect(await row('kid')).toMatchObject({ under18: false, cleared_by: 'helper', cleared_source: 'support' });
			expect(p.lines.join('\n')).toMatch(/clear the Actifit app's storage \(or reinstall the app\)/);
			expect(p.lines.join('\n')).toMatch(/delegation_reward:HIVE:2026-12-24:kid/);
			p = out();
			expect(await ageClear.run(db, ['kid', '--by', 'helper'], p)).toBe(0);
			expect(p.lines[0]).toMatch(/not flagged/);
			expect(await ageClear.run(db, ['kid'], out())).toBe(2);
		});

		test('age_clear.js clears a support flag too', async () => {
			await ag.supportFlag(db, 'supkid', { by: 'a' });
			expect(await ageClear.run(db, ['supkid', '--by', 'b'], out())).toBe(0);
			expect(await row('supkid')).toMatchObject({ under18: false, cleared_by: 'b', cleared_source: 'support' });
		});

		test('age_held_rewards.js: lists; --mark-paid only for that account, refused while flagged', async () => {
			await ag.flag(db, 'kid');
			await ag.holdReward(db, { id: 'k1', user: 'kid', kind: 'ad_reward', amount: 2, currency: 'AFIT' });
			await ag.holdReward(db, { id: 'a1', user: 'alice', kind: 'ad_reward', amount: 3, currency: 'AFIT' });
			let p = out();
			expect(await ageHeld.run(db, ['kid'], p)).toBe(0);
			expect(p.lines.join('\n')).toMatch(/k1 {2}ad_reward {2}2 AFIT {2}held/);
			expect(p.lines.join('\n')).not.toMatch(/a1/);
			expect(await ageHeld.run(db, ['kid', '--mark-paid', 'k1', '--by', 'helper'], out())).toBe(1);
			await ag.clearFlag(db, 'kid', { by: 'helper', source: 'support' });
			expect(await ageHeld.run(db, ['kid', '--mark-paid', 'a1', '--by', 'helper'], out())).toBe(1);
			expect(await ageHeld.run(db, ['kid', '--mark-paid', 'k1'], out())).toBe(2);
			p = out();
			expect(await ageHeld.run(db, ['kid', '--mark-paid', 'k1', '--by', 'helper'], p)).toBe(0);
			expect(p.lines.join('\n')).toMatch(/k1 {2}ad_reward {2}2 AFIT {2}paid/);
			expect((await db.collection(ag.HELD_COLLECTION).findOne({ _id: 'a1' })).status).toBe('held');
			expect(await ageHeld.run(db, [], out())).toBe(2);
		});

		test('age_held_rewards.js marks an item its payout record shows paid, and prints an item\'s note', async () => {
			const [[it, pay]] = ledgerCasesForScripts();
			await ag.holdReward(db, it);
			await ag.holdReward(db, { id: 'weekly_reward:HIVE:2026-12-21:kid:HIVE', user: 'kid', kind: 'weekly_delegation_reward', amount: 2, currency: 'HIVE',
				ref: { chain: 'HIVE', date: '2026-12-21', orig_account: 'kid' }, note: 'listed by an earlier run in HIVErewards2026-12-21.json on 2026-12-21 (host h1); pay unless the file that was actually PAID (the local run\'s) contains them' });
			let p = out();
			await ageHeld.run(db, ['kid'], p);
			expect(p.lines.join('\n')).not.toMatch(/ALREADY PAID/);
			expect(p.lines.join('\n')).toMatch(/weekly_reward:HIVE:2026-12-21:kid:HIVE .* note: listed by an earlier run in HIVErewards2026-12-21\.json on 2026-12-21 \(host h1\); pay unless/);
			await pay();
			p = out();
			await ageHeld.run(db, ['kid'], p);
			const line = p.lines.find((l) => l.includes(it.id));
			expect(line).toMatch(/ {2}ALREADY PAID - do not pay/);
			expect(p.lines.filter((l) => /ALREADY PAID/.test(l))).toHaveLength(1);
			// age_clear.js prints the same marker
			p = out();
			await ageClear.run(db, ['kid', '--by', 'helper', '--dry-run'], p);
			expect(p.lines.find((l) => l.includes(it.id))).toMatch(/ {2}ALREADY PAID - do not pay/);
			// an item already marked paid by support is not marked
			await db.collection(ag.HELD_COLLECTION).updateOne({ _id: it.id }, { $set: { status: 'paid', paid_at: 'x', paid_by: 'helper' } });
			p = out();
			await ageHeld.run(db, ['kid'], p);
			expect(p.lines.find((l) => l.includes(it.id))).not.toMatch(/ALREADY PAID/);
		});

		test('parseArgs is strict: a typo never acts', async () => {
			const { parseArgs: parse } = require('../scripts/age_support');
			const parseArgs = (a) => parse(a, ['--by', '--dry-run', '--mark-paid']);
			expect(parseArgs(['@Kid', '--by', 'help.er_1'])).toMatchObject({ account: 'kid', by: 'help.er_1', error: null });
			for (const bad of [
				['kid', '--by', 'helper', '--dryrun'], // mistyped --dry-run
				['kid', '--by', 'helper', '--dry_run'],
				['kid', '--by', '--dry-run'], // option where a value belongs
				['kid', '--by'],
				['kid', '--mark-paid', '--by', 'helper'],
				['kid', '--mark-paid', '--dry-run', '--by', 'helper'], // an option is never taken as the item id
				['Bad Name!', 'kid', '--by', 'helper'], // a bad name never falls through to the next one
				['kid', 'other', '--by', 'helper'],
				['--by', 'helper'],
				['kid', '--by', 'a b'],
				['kid', '--by', '-x'],
				['kid', '--by', 'x'.repeat(33)],
				['kid', '--by', 'helper;rm'],
			]) {
				const a = parseArgs(bad);
				expect(a.error).toBeTruthy();
				expect(a.account).toBeNull();
			}
			// and the scripts then change nothing
			await ag.flag(db, 'kid');
			const before = await row('kid');
			const p = out();
			expect(await ageClear.run(db, ['kid', '--by', 'helper', '--dryrun'], p)).toBe(2);
			expect(p.lines[0]).toMatch(/^error: unknown option --dryrun/);
			expect(await row('kid')).toEqual(before);
			expect(await ageFlag.run(db, ['Bad Name!', 'other', '--by', 'helper'], out())).toBe(2);
			expect(await row('other')).toBeNull();
		});

		test('each script takes only its own options: --dry-run never reaches a script without one', async () => {
			let p = out();
			expect(await ageFlag.run(db, ['kid', '--by', 'sam', '--dry-run'], p)).toBe(2);
			expect(p.lines[0]).toMatch(/^error: unknown option --dry-run/);
			expect(await row('kid')).toBeNull();
			await ag.holdReward(db, { id: 'k9', user: 'kid', kind: 'ad_reward', amount: 2, currency: 'AFIT' });
			p = out();
			expect(await ageHeld.run(db, ['kid', '--mark-paid', 'k9', '--by', 'sam', '--dry-run'], p)).toBe(2);
			expect((await db.collection(ag.HELD_COLLECTION).findOne({ _id: 'k9' })).status).toBe('held');
			expect(await ageClear.run(db, ['kid', '--by', 'sam', '--mark-paid', 'k9'], out())).toBe(2);
			expect(await ageFlag.run(db, ['kid', '--by', 'sam', '--mark-paid', 'k9'], out())).toBe(2);
			expect(await row('kid')).toBeNull();
		});
	});

	describe('gadget reward copies are held, not granted', () => {
		const productId = new ObjectId();
		const product = { _id: productId, name: 'Sleigh Bell', level: 1, type: 'ext', reward_only: true, active: true,
			benefits: { time_span: 5, time_unit: 'reports', boosts: [] } };
		const NOW = Date.parse('2027-01-10T12:00:00Z');
		const DAY = 86400000;
		const opts = (extra = {}) => Object.assign({ enabled: true, productId: String(productId), nowMs: NOW, maxActive: 6,
			lock: async () => ({ release: async () => {} }), holdIfRestricted: gate.holdIfRestricted,
			isBlocked: async () => false }, extra);
		const copies = (user) => db.collection('user_gadgets').countDocuments({ user });
		const held = () => db.collection(ag.HELD_COLLECTION).find({}).sort({ _id: 1 }).toArray();

		test('Sleigh Bell: a flagged invitee or inviter gets a held copy, nobody gets one, once across reruns', async () => {
			await db.collection('products').insertOne(product);
			await ag.flag(db, 'kidinv');
			await ag.flag(db, 'kidref');
			const signup = (name, referrer) => db.collection('signup_transactions').insertOne({ account_name: name, account_created: true, date: new Date(NOW - 5 * DAY), referrer });
			await signup('kidinv', 'alice');
			await signup('bob', 'kidref');
			await signup('carl', 'dana');
			const end = new Date(NOW - 2 * DAY).toISOString();
			await db.collection('challenges').insertOne({ id: 'def_weekly@1', origin_tier: 'official', scoring: { metric: 'steps' }, window: { start: new Date(NOW - 9 * DAY).toISOString(), end } });
			await db.collection('challenge_resolutions').insertOne({ challenge_id: 'def_weekly@1', at: end, settle_trx: 'tx',
				settlePayload: { standings: ['kidinv', 'bob', 'carl'].map((f) => ({ entity: f, score_verified: 1000 })) } });
			const s = await ir.runInviteRewards(db, opts());
			expect(s).toMatchObject({ held: 2, both: 1 });
			for (const u of ['kidinv', 'alice', 'bob', 'kidref']) expect(await copies(u)).toBe(0);
			expect(await copies('carl')).toBe(1);
			expect(await copies('dana')).toBe(1);
			expect((await held()).map((h) => [h._id, h.user, h.kind, h.amount, h.currency])).toEqual([
				['sleigh_bell:inviter:bob', 'kidref', 'gadget_copy', 1, 'gadget:' + productId],
				['sleigh_bell:self:kidinv', 'kidinv', 'gadget_copy', 1, 'gadget:' + productId],
			]);
			await db.collection('invite_reward_rounds').deleteMany({});
			await ir.runInviteRewards(db, opts());
			expect(await held()).toHaveLength(2);
		});

		test('Sleigh Bell: the hold alone keeps the copy back (isBlocked not age-aware)', async () => {
			await db.collection('products').insertOne(product);
			await ag.flag(db, 'kidinv');
			await db.collection('signup_transactions').insertOne({ account_name: 'kidinv', account_created: true, date: new Date(NOW - 5 * DAY), referrer: 'alice' });
			const end = new Date(NOW - 2 * DAY).toISOString();
			await db.collection('challenges').insertOne({ id: 'def_weekly@2', origin_tier: 'official', scoring: { metric: 'steps' }, window: { start: new Date(NOW - 9 * DAY).toISOString(), end } });
			await db.collection('challenge_resolutions').insertOne({ challenge_id: 'def_weekly@2', at: end, settle_trx: 'tx',
				settlePayload: { standings: [{ entity: 'kidinv', score_verified: 1000 }] } });
			expect(await ir.runInviteRewards(db, opts({ isBlocked: async () => false }))).toMatchObject({ held: 1, both: 0 });
			expect(await copies('kidinv')).toBe(0);
			expect(await copies('alice')).toBe(0);
		});

		test('Spotlight Star: a flagged winner\'s copy is held under the reward key; others granted', async () => {
			const star = { ...product, name: 'Spotlight Star' };
			await db.collection('products').insertOne(star);
			await ag.flag(db, 'kidwin');
			await db.collection('challenges').insertOne({ id: 'def_weekly@a', origin_tier: 'official', scoring: { metric: 'steps' } });
			const at = new Date(NOW - DAY).toISOString();
			await db.collection('arena_spotlight').insertOne({ challenge_id: 'def_weekly@a', candidates: [
				{ username: 'kidwin', status: 'voted', voted_at: at }, { username: 'erin', status: 'voted', voted_at: at }] });
			const s = await ss.runSpotlightStar(db, opts());
			expect(s).toMatchObject({ granted: 1, held: 1, refused: 0 });
			expect(await copies('kidwin')).toBe(0);
			expect(await copies('erin')).toBe(1);
			expect((await held()).map((h) => [h._id, h.user, h.amount])).toEqual([['spotlight_star:def_weekly@a:kidwin', 'kidwin', 1]]);
			await ss.runSpotlightStar(db, opts());
			expect(await held()).toHaveLength(1);
		});

		const signup = (name, referrer) => db.collection('signup_transactions').insertOne({ account_name: name, account_created: true, date: new Date(NOW - 5 * DAY), referrer });
		const round = async (id, finishers) => {
			const end = new Date(NOW - 2 * DAY).toISOString();
			await db.collection('challenges').insertOne({ id, origin_tier: 'official', scoring: { metric: 'steps' }, window: { start: new Date(NOW - 9 * DAY).toISOString(), end } });
			await db.collection('challenge_resolutions').insertOne({ challenge_id: id, at: end, settle_trx: 'tx',
				settlePayload: { standings: finishers.map((f) => ({ entity: f, score_verified: 1000 })) } });
		};
		const spotlightRound = async (id, winners) => {
			await db.collection('challenges').insertOne({ id, origin_tier: 'official', scoring: { metric: 'steps' } });
			const at = new Date(NOW - DAY).toISOString();
			await db.collection('arena_spotlight').insertOne({ challenge_id: id, candidates: winners.map((username) => ({ username, status: 'voted', voted_at: at })) });
		};

		test('Sleigh Bell: refusals and the inviter cap come first: nothing held for a phishing-listed or over-cap flagged side', async () => {
			await db.collection('products').insertOne(product);
			await ag.flag(db, 'kidphish');
			await ag.flag(db, 'kidref');
			await signup('kidphish', 'alice');
			await signup('bob', 'kidref');
			await round('def_weekly@3', ['kidphish', 'bob']);
			const s = await ir.runInviteRewards(db, opts({ isBlocked: async (u) => u === 'kidphish', maxPerInviterMonth: 0 }));
			// kidphish: refused (phishing list); bob's inviter is flagged and over its cap: nobody gets one, nothing held
			expect(s).toMatchObject({ refused: 1, held: 1, both: 0, invitee_only: 0 });
			expect(await held()).toEqual([]);
			for (const u of ['kidphish', 'alice', 'bob', 'kidref']) expect(await copies(u)).toBe(0);
		});

		test('Sleigh Bell: a side granted before the flag is never held; the side not granted yet is held', async () => {
			await db.collection('products').insertOne(product);
			await signup('bob', 'kidref');
			await signup('kidinv', 'dana');
			await round('def_weekly@4', ['bob', 'kidinv']);
			// an earlier run granted the invitees' copies and stopped before the inviters'
			for (const [inv, ref] of [['bob', 'kidref'], ['kidinv', 'dana']]) {
				await db.collection('invite_rewards').insertOne({ _id: inv, inviter: ref, challenge_id: 'def_weekly@4', month: '2027-01', at: new Date(NOW), inviter_slot: true });
				await db.collection('user_gadgets').insertOne({ user: inv, reward_key: 'sleigh_bell:self:' + inv, gadget: productId, status: 'bought' });
			}
			await ag.flag(db, 'kidref');
			await ag.flag(db, 'kidinv');
			await ir.runInviteRewards(db, opts());
			expect((await held()).map((h) => h._id)).toEqual(['sleigh_bell:inviter:bob']);
			expect(await copies('kidref')).toBe(0);
			expect(await copies('bob')).toBe(1);
			expect(await copies('kidinv')).toBe(1);
			expect(await copies('dana')).toBe(1);
		});

		test('Sleigh Bell: a copy with a held item is not granted once the flag is gone (support grants it by hand)', async () => {
			await db.collection('products').insertOne(product);
			expect(await ag.holdReward(db, { ...ir.heldCopy(product, 'sleigh_bell:self:bob', 'def_weekly@5'), user: 'bob' })).toBe('held');
			await signup('bob', 'dana');
			await round('def_weekly@5', ['bob']);
			await ir.runInviteRewards(db, opts());
			expect(await copies('bob')).toBe(0);
			expect(await copies('dana')).toBe(1);
			expect((await held()).map((h) => [h._id, h.status])).toEqual([['sleigh_bell:self:bob', 'held']]);
		});

		test('Spotlight Star: held, then cleared: the next sweep does not grant it; held stays for support', async () => {
			await db.collection('products').insertOne({ ...product, name: 'Spotlight Star' });
			await ag.flag(db, 'kidwin');
			await spotlightRound('def_weekly@b', ['kidwin']);
			expect(await ss.runSpotlightStar(db, opts())).toMatchObject({ held: 1, granted: 0 });
			await ag.clearFlag(db, 'kidwin', { by: 'helper', source: ag.SUPPORT_SOURCE });
			expect(await ss.runSpotlightStar(db, opts())).toMatchObject({ held: 0, granted: 0 });
			expect(await copies('kidwin')).toBe(0);
			expect((await held()).map((h) => [h._id, h.status])).toEqual([['spotlight_star:def_weekly@b:kidwin', 'held']]);
		});

		test('Spotlight Star: granted before the flag: a later sweep holds nothing; a phishing-listed flagged winner has nothing held', async () => {
			await db.collection('products').insertOne({ ...product, name: 'Spotlight Star' });
			await spotlightRound('def_weekly@c', ['erin', 'kidphish']);
			await ag.flag(db, 'kidphish');
			expect(await ss.runSpotlightStar(db, opts({ isBlocked: async (u) => u === 'kidphish' }))).toMatchObject({ granted: 1, refused: 1, held: 0 });
			await ag.flag(db, 'erin');
			expect(await ss.runSpotlightStar(db, opts({ isBlocked: async (u) => u === 'kidphish' }))).toMatchObject({ granted: 0, held: 0 });
			expect(await held()).toEqual([]);
			expect(await copies('erin')).toBe(1);
		});
	});
});
