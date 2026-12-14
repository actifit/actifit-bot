/**
 * Earned free-signup links (earned_signups.js) against a real MongoDB (set MONGO_TEST_URI):
 * the claim lock relies on the server's real upsert/_id behaviour, which a mock cannot prove.
 */

const { MongoClient } = require('mongodb');
const es = require('../earned_signups');

const MONGO_URI = process.env.MONGO_TEST_URI;
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-14T12:00:00Z');
const OLD = async () => '2020-01-01T00:00:00Z'; // a long-standing Hive account
// the rules under test, with an old account unless a test says otherwise
const claim = (db, user, o = {}) => es.claim(db, user, Object.assign({ getAccountCreated: OLD }, o));
const eligibility = (db, user, o = {}) => es.eligibility(db, user, Object.assign({ getAccountCreated: OLD }, o));

(MONGO_URI ? describe : describe.skip)('earned free-signup links (real MongoDB)', () => {
	let mc, db;
	const posts = (user, n, at) => db.collection('token_transactions').insertMany(
		Array.from({ length: n }, (_, i) => ({ user, reward_activity: 'Post', token_count: 1, date: new Date(at + i * 1000) })));
	const codesOf = (user) => db.collection('signup_promo_codes').find({ assigned_user: user }).toArray();

	beforeAll(async () => {
		mc = await MongoClient.connect(MONGO_URI);
		db = mc.db('earned_signups_test_' + Date.now());
	});
	afterAll(async () => {
		if (db) await db.dropDatabase();
		if (mc) await mc.close();
	});
	beforeEach(async () => {
		for (const c of ['token_transactions', 'signup_promo_codes', 'last_signups_claimed', es.LOCKS, es.CAPS, 'banned_accounts', 'signup_transactions', 'signup_claims', 'settings']) await db.collection(c).deleteMany({});
		await db.collection('settings').insertOne({ _id: 'signup_with_keys', enabled: true, promo_enabled: true });
	});

	test('a first claim with more than 5 rewarded reports gets 5 single-use, expiring codes', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		const out = await claim(db, 'alice', { nowMs: NOW });
		expect(out.status).toBe('success');
		expect(out.codes).toHaveLength(5);
		const codes = await codesOf('alice');
		expect(codes).toHaveLength(5);
		expect(new Set(codes.map((c) => c.code)).size).toBe(5);
		for (const c of codes) {
			expect(c).toMatchObject({ entries: 1, delegation: true, signup_reward: true, referrer_reward: false, source: 'earned' });
			expect(c.code.length).toBeGreaterThanOrEqual(16);
			expect(c.expires_at.getTime()).toBe(NOW + es.CODE_TTL_MS);
		}
		expect((await db.collection(es.LOCKS).findOne({ _id: 'alice' })).last_claim.getTime()).toBe(NOW);
		expect((await db.collection('last_signups_claimed').findOne({ user: 'alice' })).claimDate.getTime()).toBe(NOW);
	});

	test('5 rewarded reports are not enough', async () => {
		await posts('alice', 5, NOW - 10 * DAY);
		expect(await claim(db, 'alice', { nowMs: NOW })).toMatchObject({ error: 'not eligible', reason: 'not_enough_reports' });
		expect(await codesOf('alice')).toHaveLength(0);
		expect(await db.collection(es.LOCKS).countDocuments({})).toBe(0);
	});

	test('only reports rewarded strictly after the last claim count (legacy claim date honoured)', async () => {
		const last = NOW - 40 * DAY;
		await db.collection('last_signups_claimed').insertOne({ user: 'alice', claimDate: new Date(last) });
		await posts('alice', 50, last - 100 * DAY); // old history: must not count
		await db.collection('token_transactions').insertOne({ user: 'alice', reward_activity: 'Post', date: new Date(last) }); // at the claim: not after it
		await posts('alice', 5, last + DAY);
		await posts('bob', 10, last + DAY); // someone else's reports
		await db.collection('token_transactions').insertOne({ user: 'alice', reward_activity: 'Signup Referral', date: new Date(last + DAY) });
		let e = await eligibility(db, 'alice', { nowMs: NOW });
		expect(e).toMatchObject({ eligible: false, reason: 'not_enough_reports', rewarded: 5 });
		await posts('alice', 1, last + 2 * DAY);
		e = await eligibility(db, 'alice', { nowMs: NOW });
		expect(e).toMatchObject({ eligible: true, rewarded: 6 });
	});

	test("the legacy 'YYYYMMDD' claim date parses", () => {
		expect(es.toDate('20240110').toISOString()).toBe('2024-01-10T00:00:00.000Z');
		expect(es.toDate('')).toBeNull();
		expect(es.toDate('garbage')).toBeNull();
	});

	test('30-day cooldown, then unused codes still block, then a new batch', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		expect((await claim(db, 'alice', { nowMs: NOW })).status).toBe('success');
		await posts('alice', 20, NOW + DAY);
		const soon = await claim(db, 'alice', { nowMs: NOW + 29 * DAY });
		expect(soon).toMatchObject({ reason: 'cooldown', next_claim_at: new Date(NOW + es.COOLDOWN_MS).toISOString() });
		// codes expire with the cooldown; an unexpired unused earned one blocks
		await db.collection('signup_promo_codes').insertOne({ code: 'legacy1', entries: 1, assigned_user: 'alice', source: 'earned' });
		expect(await claim(db, 'alice', { nowMs: NOW + 31 * DAY })).toMatchObject({ reason: 'unused_codes' });
		await db.collection('signup_promo_codes').updateOne({ code: 'legacy1' }, { $set: { entries: 0 } });
		expect((await claim(db, 'alice', { nowMs: NOW + 31 * DAY })).status).toBe('success');
		expect(await codesOf('alice')).toHaveLength(11);
	});

	test('two (or ten) claims at once create exactly one batch', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		const outs = await Promise.all(Array.from({ length: 10 }, () => claim(db, 'alice', { nowMs: NOW })));
		expect(outs.filter((o) => o.status === 'success')).toHaveLength(1);
		for (const o of outs.filter((x) => x.error)) expect(['cooldown', 'unused_codes']).toContain(o.reason);
		expect(await codesOf('alice')).toHaveLength(5);
		expect(await db.collection(es.LOCKS).countDocuments({ _id: 'alice' })).toBe(1);
	});

	test('banned and phishing-listed accounts cannot claim', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		await db.collection('banned_accounts').insertOne({ user: 'alice', ban_status: 'active' });
		expect(await claim(db, 'alice', { nowMs: NOW })).toMatchObject({ reason: 'banned' });
		await db.collection('banned_accounts').updateOne({ user: 'alice' }, { $set: { ban_status: 'lifted' } });
		expect(await claim(db, 'alice', { nowMs: NOW, isBlocked: (u) => u === 'alice' })).toMatchObject({ reason: 'blocked' });
		expect(await codesOf('alice')).toHaveLength(0);
	});

	test('a failed code insert gives the claim back (first claim and repeat claim)', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		const real = db.collection.bind(db);
		const failing = Object.create(db);
		failing.collection = (name) => {
			const c = real(name);
			if (name !== 'signup_promo_codes') return c;
			return Object.assign(Object.create(c), {
				insertMany: async (docs) => { await c.insertOne(docs[0]); throw new Error('write failed'); },
				countDocuments: c.countDocuments.bind(c), deleteMany: c.deleteMany.bind(c),
			});
		};
		await expect(claim(failing, 'alice', { nowMs: NOW, log: () => {} })).rejects.toThrow('write failed');
		expect(await codesOf('alice')).toHaveLength(0);
		expect(await db.collection(es.LOCKS).findOne({ _id: 'alice' })).toBeNull();
		expect((await claim(db, 'alice', { nowMs: NOW })).status).toBe('success');

		// a later claim that fails restores the earlier claim date
		await db.collection('signup_promo_codes').updateMany({}, { $set: { entries: 0 } });
		await posts('alice', 6, NOW + DAY);
		await expect(claim(failing, 'alice', { nowMs: NOW + 31 * DAY, log: () => {} })).rejects.toThrow('write failed');
		expect((await db.collection(es.LOCKS).findOne({ _id: 'alice' })).last_claim.getTime()).toBe(NOW);
		expect(await codesOf('alice')).toHaveLength(5);
	});

	const wrapPromos = (over) => {
		const real = db.collection.bind(db);
		const w = Object.create(db);
		w.collection = (name) => {
			const c = real(name);
			if (name !== 'signup_promo_codes') return c;
			return Object.assign(Object.create(c), { countDocuments: c.countDocuments.bind(c), deleteMany: c.deleteMany.bind(c) }, over(c));
		};
		return w;
	};

	test('a stalled insert that lands after a recovery took the lock is withdrawn (one batch per cycle)', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		const stalled = wrapPromos((c) => ({
			insertMany: async (docs, opts) => {
				// meanwhile another claim recovered the lock under a new claim id
				await db.collection(es.LOCKS).updateOne({ _id: 'alice' }, { $set: { claim_id: 'recovered' } });
				return c.insertMany(docs, opts);
			},
		}));
		expect(await claim(stalled, 'alice', { nowMs: NOW, log: () => {} })).toMatchObject({ error: 'not eligible', reason: 'cooldown' });
		expect(await codesOf('alice')).toHaveLength(0);
	});

	test('a failed insert whose codes cannot be removed keeps the lock (no second batch)', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		const broken = wrapPromos((c) => ({
			insertMany: async (docs) => { await c.insertOne(docs[0]); throw new Error('write failed'); },
			deleteMany: async () => { throw new Error('delete failed'); },
		}));
		await expect(claim(broken, 'alice', { nowMs: NOW, log: () => {} })).rejects.toThrow('write failed');
		expect(await db.collection(es.LOCKS).findOne({ _id: 'alice' })).not.toBeNull();
		expect(await codesOf('alice')).toHaveLength(1);
		// the code that landed means this is not a crashed claim: no recovery hands out more
		expect(await claim(db, 'alice', { nowMs: NOW + 20 * 60 * 1000 })).toMatchObject({ reason: 'cooldown' });
	});

	test('an account created by a promo signup whose record failed to write still cannot claim', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		await db.collection('signup_claims').insertOne({ _id: 'memo1', new_account: 'alice', path: 'promo', status: 'created' });
		expect(await claim(db, 'alice', { nowMs: NOW })).toMatchObject({ reason: 'promo_account' });
		await db.collection('signup_claims').updateOne({ _id: 'memo1' }, { $set: { path: 'paid' } });
		expect((await claim(db, 'alice', { nowMs: NOW })).status).toBe('success');
	});

	test('codes carry an explicit, configurable signup reward (never the promo maximum)', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		await claim(db, 'alice', { nowMs: NOW });
		expect((await codesOf('alice')).every((c) => c.signup_reward_amount === es.DEFAULTS.signupAfit)).toBe(true);
		await posts('bob', 6, NOW - 10 * DAY);
		await claim(db, 'bob', { nowMs: NOW, limits: es.limitsFromConfig({ earned_signups_signup_afit: '7.5' }) });
		expect((await codesOf('bob')).every((c) => c.signup_reward_amount === 7.5)).toBe(true);
	});

	test('the account must be old enough on Hive, and an unreadable account fails closed', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		expect(await claim(db, 'alice', { nowMs: NOW, getAccountCreated: async () => new Date(NOW - 89 * DAY).toISOString() }))
			.toMatchObject({ reason: 'account_too_new' });
		expect(await claim(db, 'alice', { nowMs: NOW, getAccountCreated: async () => { throw new Error('node down'); } }))
			.toMatchObject({ reason: 'account_unverified' });
		expect(await claim(db, 'alice', { nowMs: NOW, getAccountCreated: undefined })).toMatchObject({ reason: 'account_unverified' });
		expect(await claim(db, 'alice', { nowMs: NOW, getAccountCreated: async () => 'not a date' })).toMatchObject({ reason: 'account_unverified' });
		expect(await claim(db, 'alice', { nowMs: NOW, limits: es.limitsFromConfig({ earned_signups_min_account_age_days: 30 }),
			getAccountCreated: async () => new Date(NOW - 31 * DAY).toISOString() })).toMatchObject({ status: 'success' });
	});

	test.each([
		[{ promo_used: true, promo_code: 'abc' }],
		[{ promo_used: 'true' }],
		[{ promo_code: 'xyz', promo_used: false }],
	])('an account created with a promo code cannot claim (%j)', async (row) => {
		await posts('alice', 6, NOW - 10 * DAY);
		await db.collection('signup_transactions').insertOne(Object.assign({ account_name: 'alice' }, row));
		expect(await claim(db, 'alice', { nowMs: NOW })).toMatchObject({ reason: 'promo_account' });
	});

	test('a paid signup (no promo) may claim', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		await db.collection('signup_transactions').insertOne({ account_name: 'alice', promo_used: false, promo_code: null, referrer: 'bob' });
		expect((await claim(db, 'alice', { nowMs: NOW })).status).toBe('success');
	});

	test('only reports from the recent window count (dormant accounts do not qualify at launch)', async () => {
		await posts('alice', 50, NOW - 61 * DAY);
		expect(await eligibility(db, 'alice', { nowMs: NOW })).toMatchObject({ reason: 'not_enough_reports', rewarded: 0 });
		await posts('alice', 6, NOW - 59 * DAY);
		expect(await eligibility(db, 'alice', { nowMs: NOW })).toMatchObject({ eligible: true, rewarded: 6 });
		expect(await eligibility(db, 'alice', { nowMs: NOW, limits: es.limitsFromConfig({ earned_signups_recent_days: 30 }) }))
			.toMatchObject({ reason: 'not_enough_reports' });
	});

	test('no claim while signups or promo codes are off (the 30-day slot is not used)', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		for (const doc of [null, { enabled: true, promo_enabled: false }, { enabled: false, promo_enabled: true }]) {
			await db.collection('settings').deleteMany({});
			if (doc) await db.collection('settings').insertOne(Object.assign({ _id: 'signup_with_keys' }, doc));
			expect(await claim(db, 'alice', { nowMs: NOW })).toMatchObject({ reason: 'signups_closed' });
		}
		expect(await db.collection(es.LOCKS).countDocuments({})).toBe(0);
	});

	test('codes from the retired route neither block a claim nor count as unused', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		await db.collection('signup_promo_codes').insertOne({ code: 'old1', entries: 1, assigned_user: 'alice', referrer_reward: true });
		expect((await claim(db, 'alice', { nowMs: NOW })).status).toBe('success');
	});

	test('a claim that crashed before writing any code is recovered after 10 minutes, counting from the claim before it', async () => {
		const earlier = NOW - 45 * DAY;
		await db.collection(es.LOCKS).insertOne({ _id: 'alice', last_claim: new Date(NOW - 20 * 60 * 1000), claim_id: 'crashed', previous_claim: new Date(earlier) });
		await posts('alice', 6, earlier + DAY);
		// just crashed: still inside the recovery wait
		expect(await claim(db, 'alice', { nowMs: NOW - 15 * 60 * 1000 })).toMatchObject({ reason: 'cooldown' });
		const out = await claim(db, 'alice', { nowMs: NOW });
		expect(out.status).toBe('success');
		const lock = await db.collection(es.LOCKS).findOne({ _id: 'alice' });
		expect(lock.last_claim.getTime()).toBe(NOW);
		expect(lock.previous_claim.getTime()).toBe(earlier);
		// a claim whose codes exist is never "crashed"
		await posts('bob', 6, NOW - 10 * DAY);
		await claim(db, 'bob', { nowMs: NOW });
		expect(await claim(db, 'bob', { nowMs: NOW + DAY })).toMatchObject({ reason: 'cooldown' });
	});

	test('limitsFromConfig: defaults, strings, negatives', () => {
		expect(es.limitsFromConfig({})).toEqual(es.DEFAULTS);
		expect(es.limitsFromConfig({ earned_signups_daily_cap: '3', earned_signups_owner_daily_cap: -1, earned_signups_min_account_age_days: 'x' }))
			.toMatchObject({ dailyCap: 3, ownerDailyCap: es.DEFAULTS.ownerDailyCap, minAccountAgeDays: 90 });
	});

	describe('redemption guard', () => {
		const guard = (cfg = { earned_signups_enabled: true }, isBlocked = () => false) =>
			es.createRedemptionGuard({ getDb: () => db, getConfig: () => cfg, isBlocked, now: () => NOW, log: () => {} });

		test('refuses earned codes while the feature is off or the owner is banned / phishing-listed', async () => {
			const code = { assigned_user: 'alice', source: 'earned' };
			expect(await guard({}).check(code)).toBe('earned_disabled');
			expect(await guard().check(code)).toBeNull();
			expect(await guard().check({ source: 'earned' })).toBe('earned_invalid');
			expect(await guard(undefined, (u) => u === 'alice').check(code)).toBe('owner_blocked');
			await db.collection('banned_accounts').insertOne({ user: 'alice', ban_status: 'active' });
			expect(await guard().check(code)).toBe('owner_banned');
		});

		test('per-owner and overall daily caps hold under concurrency, and released slots come back', async () => {
			const g = guard({ earned_signups_enabled: true, earned_signups_daily_cap: 5, earned_signups_owner_daily_cap: 2 });
			const alice = await Promise.all(Array.from({ length: 10 }, () => g.reserve('alice')));
			expect(alice.filter((r) => r.ok)).toHaveLength(2);
			const others = await Promise.all(['b1', 'b2', 'b3', 'b4', 'b5', 'b6'].map((u) => g.reserve(u)));
			expect(others.filter((r) => r.ok)).toHaveLength(3); // 5 a day in all
			await g.release(alice.find((r) => r.ok).keys);
			expect((await g.reserve('alice')).ok).toBe(true);
			expect((await db.collection(es.CAPS).findOne({ _id: 'day:2026-12-14' })).n).toBe(5);
		});
	});

	describe('my links', () => {
		test('lists only the session user\'s redeemable earned codes, without internal fields', async () => {
			const h = es.createHandlers({ getDb: () => db, getConfig: () => ({}), log: () => {} });
			await db.collection('signup_promo_codes').insertMany([
				{ code: 'live', entries: 1, assigned_user: 'alice', source: 'earned', claim_id: 'x', date: new Date(), expires_at: new Date(Date.now() + DAY) },
				{ code: 'used', entries: 0, assigned_user: 'alice', source: 'earned', date: new Date(), expires_at: new Date(Date.now() + DAY) },
				{ code: 'expired', entries: 1, assigned_user: 'alice', source: 'earned', date: new Date(), expires_at: new Date(Date.now() - DAY) },
				{ code: 'legacy', entries: 1, assigned_user: 'alice' },
				{ code: 'bobs', entries: 1, assigned_user: 'bob', source: 'earned', date: new Date(), expires_at: new Date(Date.now() + DAY) },
			]);
			const r = { send: (b) => { r.body = b; }, status: () => r };
			await h.myLinks({ user: { _id: 'alice' }, query: { user: 'alice' } }, r);
			expect(r.body.result.map((x) => x.code)).toEqual(['live']);
			expect(Object.keys(r.body.result[0]).sort()).toEqual(['code', 'date', 'expires_at']);
		});
	});

	describe('handlers', () => {
		const res = () => { const r = { code: 200 }; r.status = (c) => { r.code = c; return r; }; r.send = (b) => { r.body = b; return r; }; return r; };
		const req = (user) => ({ user: { _id: user }, params: { user }, query: { period: '100000', startDate: '2000-01-01' } });

		test('flag off: no claim and nothing written', async () => {
			await posts('alice', 6, NOW - 10 * DAY);
			for (const cfg of [{}, { earned_signups_enabled: 'true' }, { earned_signups_enabled: false }]) {
				const h = es.createHandlers({ getDb: () => db, getConfig: () => cfg, getAccountCreated: OLD });
				const r = res();
				await h.claimCodes(req('alice'), r);
				expect(r.code).toBe(403);
				const c = res();
				await h.claimable(req('alice'), c);
				expect(c.body).toEqual({ status: false, reason: 'disabled' });
			}
			expect(await codesOf('alice')).toHaveLength(0);
		});

		test('flag on: claims for the session user; query parameters do not change the count', async () => {
			await posts('alice', 5, Date.now() - 10 * DAY);
			const h = es.createHandlers({ getDb: () => db, getConfig: () => ({ earned_signups_enabled: true, earned_signups_referrer_reward: true }), getAccountCreated: OLD });
			let r = res();
			await h.claimCodes(req('alice'), r);
			expect(r.code).toBe(400);
			expect(r.body.reason).toBe('not_enough_reports');
			await posts('alice', 1, Date.now() - DAY);
			r = res();
			await h.claimable(req('alice'), r);
			expect(r.body).toMatchObject({ status: true, rewarded: 6, needed: 6 });
			r = res();
			await h.claimCodes(req('alice'), r);
			expect(r.body.status).toBe('success');
			expect((await codesOf('alice')).every((c) => c.referrer_reward === true)).toBe(true);
		});
	});
});
