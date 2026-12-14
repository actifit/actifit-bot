/**
 * Earned free-signup links (earned_signups.js) against a real MongoDB (set MONGO_TEST_URI):
 * the claim lock relies on the server's real upsert/_id behaviour, which a mock cannot prove.
 */

const { MongoClient } = require('mongodb');
const es = require('../earned_signups');

const MONGO_URI = process.env.MONGO_TEST_URI;
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-14T12:00:00Z');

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
		for (const c of ['token_transactions', 'signup_promo_codes', 'last_signups_claimed', es.LOCKS, 'banned_accounts']) await db.collection(c).deleteMany({});
	});

	test('a first claim with more than 5 rewarded reports gets 5 single-use, expiring codes', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		const out = await es.claim(db, 'alice', { nowMs: NOW });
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
		expect(await es.claim(db, 'alice', { nowMs: NOW })).toMatchObject({ error: 'not eligible', reason: 'not_enough_reports' });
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
		let e = await es.eligibility(db, 'alice', { nowMs: NOW });
		expect(e).toMatchObject({ eligible: false, reason: 'not_enough_reports', rewarded: 5 });
		await posts('alice', 1, last + 2 * DAY);
		e = await es.eligibility(db, 'alice', { nowMs: NOW });
		expect(e).toMatchObject({ eligible: true, rewarded: 6 });
	});

	test("the legacy 'YYYYMMDD' claim date parses", () => {
		expect(es.toDate('20240110').toISOString()).toBe('2024-01-10T00:00:00.000Z');
		expect(es.toDate('')).toBeNull();
		expect(es.toDate('garbage')).toBeNull();
	});

	test('30-day cooldown, then unused codes still block, then a new batch', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		expect((await es.claim(db, 'alice', { nowMs: NOW })).status).toBe('success');
		await posts('alice', 20, NOW + DAY);
		const soon = await es.claim(db, 'alice', { nowMs: NOW + 29 * DAY });
		expect(soon).toMatchObject({ reason: 'cooldown', next_claim_at: new Date(NOW + es.COOLDOWN_MS).toISOString() });
		// codes expire with the cooldown; an unexpired unused one (e.g. a legacy code) blocks
		await db.collection('signup_promo_codes').insertOne({ code: 'legacy1', entries: 1, assigned_user: 'alice' });
		expect(await es.claim(db, 'alice', { nowMs: NOW + 31 * DAY })).toMatchObject({ reason: 'unused_codes' });
		await db.collection('signup_promo_codes').updateOne({ code: 'legacy1' }, { $set: { entries: 0 } });
		expect((await es.claim(db, 'alice', { nowMs: NOW + 31 * DAY })).status).toBe('success');
		expect(await codesOf('alice')).toHaveLength(11);
	});

	test('two (or ten) claims at once create exactly one batch', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		const outs = await Promise.all(Array.from({ length: 10 }, () => es.claim(db, 'alice', { nowMs: NOW })));
		expect(outs.filter((o) => o.status === 'success')).toHaveLength(1);
		for (const o of outs.filter((x) => x.error)) expect(['cooldown', 'unused_codes']).toContain(o.reason);
		expect(await codesOf('alice')).toHaveLength(5);
		expect(await db.collection(es.LOCKS).countDocuments({ _id: 'alice' })).toBe(1);
	});

	test('banned and phishing-listed accounts cannot claim', async () => {
		await posts('alice', 6, NOW - 10 * DAY);
		await db.collection('banned_accounts').insertOne({ user: 'alice', ban_status: 'active' });
		expect(await es.claim(db, 'alice', { nowMs: NOW })).toMatchObject({ reason: 'banned' });
		await db.collection('banned_accounts').updateOne({ user: 'alice' }, { $set: { ban_status: 'lifted' } });
		expect(await es.claim(db, 'alice', { nowMs: NOW, isBlocked: (u) => u === 'alice' })).toMatchObject({ reason: 'blocked' });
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
		await expect(es.claim(failing, 'alice', { nowMs: NOW, log: () => {} })).rejects.toThrow('write failed');
		expect(await codesOf('alice')).toHaveLength(0);
		expect(await db.collection(es.LOCKS).findOne({ _id: 'alice' })).toBeNull();
		expect((await es.claim(db, 'alice', { nowMs: NOW })).status).toBe('success');

		// a later claim that fails restores the earlier claim date
		await db.collection('signup_promo_codes').updateMany({}, { $set: { entries: 0 } });
		await posts('alice', 6, NOW + DAY);
		await expect(es.claim(failing, 'alice', { nowMs: NOW + 31 * DAY, log: () => {} })).rejects.toThrow('write failed');
		expect((await db.collection(es.LOCKS).findOne({ _id: 'alice' })).last_claim.getTime()).toBe(NOW);
		expect(await codesOf('alice')).toHaveLength(5);
	});

	describe('handlers', () => {
		const res = () => { const r = { code: 200 }; r.status = (c) => { r.code = c; return r; }; r.send = (b) => { r.body = b; return r; }; return r; };
		const req = (user) => ({ user: { _id: user }, params: { user }, query: { period: '100000', startDate: '2000-01-01' } });

		test('flag off: no claim and nothing written', async () => {
			await posts('alice', 6, NOW - 10 * DAY);
			for (const cfg of [{}, { earned_signups_enabled: 'true' }, { earned_signups_enabled: false }]) {
				const h = es.createHandlers({ getDb: () => db, getConfig: () => cfg });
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
			await posts('alice', 5, NOW - 10 * DAY);
			const h = es.createHandlers({ getDb: () => db, getConfig: () => ({ earned_signups_enabled: true, earned_signups_referrer_reward: true }) });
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
