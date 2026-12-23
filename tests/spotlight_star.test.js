/**
 * Spotlight Star (spotlight_star.js). Pure helpers always run; the sweep runs against a real
 * MongoDB (set MONGO_TEST_URI): the unique reward_key is what makes a re-run safe.
 */

const { MongoClient, ObjectId } = require('mongodb');
const ss = require('../spotlight_star');
const ir = require('../invite_rewards');

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse('2027-01-10T12:00:00Z');

describe('pure helpers', () => {
	test('optionsFromConfig: off by default, tolerant numbers, test accounts excluded', () => {
		const d = ss.optionsFromConfig({});
		expect(d.enabled).toBe(false);
		expect(d.since).toBe('2026-12-24T00:00:00Z');
		expect(d.lookbackDays).toBe(14);
		const o = ss.optionsFromConfig({ spotlight_star_enabled: 'true', spotlight_star_lookback_days: '3',
			arena_test_accounts: ['tester'] });
		expect(o.enabled).toBe(true);
		expect(o.lookbackDays).toBe(3);
		expect(o.exclude.has('tester')).toBe(true);
	});

	test('notice text says Spotlight, never an amount', () => {
		const prod = { name: 'Spotlight Star', benefits: { time_span: 3 } };
		expect(ss.noticeText(prod, 'c1', true)).toBe('You were drawn in the Arena Spotlight. You get a Spotlight Star: it is active now, for your next 3 reports.');
		expect(ss.noticeText(prod, 'c1', false)).toMatch(/waiting in your gadgets/);
		expect(ss.noticeText(prod, 'c1', true)).not.toMatch(/AFIT|SPORTS/);
	});

	test('runSpotlightStar does nothing while off', async () => {
		expect(await ss.runSpotlightStar({}, {})).toEqual({ ok: true, disabled: true });
	});
});

const MONGO_URI = process.env.MONGO_TEST_URI;
const maybe = MONGO_URI ? describe : describe.skip;

maybe('sweep against MongoDB', () => {
	let client, db, n = 0;
	const productId = new ObjectId();
	const product = { _id: productId, name: 'Spotlight Star', level: 1, type: 'ingame', reward_only: true, active: true,
		specialevent: true, benefits: { time_span: 3, time_unit: 'activity reports',
			boosts: [{ boost_type: 'percent_reward', boost_unit: 'SPORTS', boost_amount: 25, boost_beneficiary: 'self' }] } };
	let notices;

	beforeAll(async () => { client = await MongoClient.connect(MONGO_URI); });
	afterAll(async () => { if (client) await client.close(); });
	beforeEach(async () => {
		ir.resetForTests();
		db = client.db('spotlight_star_test_' + Date.now() + '_' + (n++));
		await db.collection('products').insertOne(product);
		notices = [];
	});
	afterEach(async () => { await db.dropDatabase(); });

	const opts = (extra = {}) => Object.assign({
		enabled: true, productId: String(productId), nowMs: NOW, maxActive: 6,
		exclude: new Set(['tester']), notify: async (u, t) => { notices.push([u, t]); },
		lock: async () => ({ release: async () => {} }),
	}, extra);
	const at = (msAgo) => new Date(NOW - msAgo).toISOString();
	const draw = async (id, candidates, metric = 'steps') => {
		await db.collection('challenges').insertOne({ id, origin_tier: 'official', scoring: { metric } });
		await db.collection('arena_spotlight').insertOne({ challenge_id: id, candidates });
	};
	const rows = (user) => db.collection('user_gadgets').find({ user }).toArray();

	test('each voted winner gets one copy per round won, once; others nothing', async () => {
		await draw('def_weekly@a', [
			{ username: 'alice', status: 'voted', voted_at: at(DAY) },
			{ username: 'bob', status: 'pending' },
			{ username: 'carol', status: 'skipped' },
			{ username: 'dave', status: 'waiting', waiting_since: at(DAY) },
		]);
		await draw('def_weekly@b', [{ username: 'alice', status: 'voted', voted_at: at(2 * DAY) }]);
		const s = await ss.runSpotlightStar(db, opts());
		expect(s).toMatchObject({ ok: true, rounds: 2, granted: 2, refused: 0 });
		const mine = await rows('alice');
		expect(mine).toHaveLength(2);
		expect(mine.map((r) => r.reward_ref).sort()).toEqual(['def_weekly@a', 'def_weekly@b']);
		expect(mine[0]).toMatchObject({ source: 'reward', reward: 'spotlight_star', span: 3, consumed: 0 });
		// one active at a time: the second copy waits
		expect(mine.map((r) => r.status).sort()).toEqual(['active', 'bought']);
		for (const u of ['bob', 'carol', 'dave']) expect(await rows(u)).toHaveLength(0);
		expect(notices).toHaveLength(2);
		expect(notices[0][1]).toMatch(/Arena Spotlight/);
		// a re-run gives nothing more
		expect(await ss.runSpotlightStar(db, opts())).toMatchObject({ granted: 0 });
		expect(await rows('alice')).toHaveLength(2);
		expect(notices).toHaveLength(2);
	});

	test('a winner who becomes voted later gets theirs on a later tick', async () => {
		await draw('def_weekly@a', [{ username: 'bob', status: 'waiting', waiting_since: at(DAY) }]);
		expect(await ss.runSpotlightStar(db, opts())).toMatchObject({ rounds: 0, granted: 0 });
		await db.collection('arena_spotlight').updateOne({ challenge_id: 'def_weekly@a' },
			{ $set: { 'candidates.0.status': 'voted', 'candidates.0.voted_at': at(60000) } });
		expect(await ss.runSpotlightStar(db, opts())).toMatchObject({ granted: 1 });
		expect(await rows('bob')).toHaveLength(1);
	});

	test('old wins (before since or past the lookback) pay nothing', async () => {
		await draw('def_weekly@old', [{ username: 'alice', status: 'voted', voted_at: at(20 * DAY) }]);
		await draw('def_weekly@pre', [{ username: 'bob', status: 'voted', voted_at: '2026-12-23T23:00:00Z' }]);
		const s = await ss.runSpotlightStar(db, opts({ nowMs: Date.parse('2026-12-25T00:00:00Z') }));
		expect(s).toMatchObject({ granted: 0 });
		expect(await ss.runSpotlightStar(db, opts())).toMatchObject({ granted: 0 });
		expect(await rows('alice')).toHaveLength(0);
		expect(await rows('bob')).toHaveLength(0);
	});

	test('the lookback alone holds back a win after since but older than lookbackDays', async () => {
		// since is 2026-12-24; NOW is 2027-01-10; 16 days ago (12-25) is after since, outside 14 days
		await draw('def_weekly@old', [{ username: 'alice', status: 'voted', voted_at: at(16 * DAY) }]);
		expect(await ss.runSpotlightStar(db, opts())).toMatchObject({ granted: 0 });
		expect(await ss.runSpotlightStar(db, opts({ lookbackDays: 30 }))).toMatchObject({ granted: 1 });
	});

	test('a round mixing an old winner and a recent one pays only the recent one', async () => {
		await draw('def_weekly@a', [
			{ username: 'alice', status: 'voted', voted_at: '2026-12-23T10:00:00Z' },
			{ username: 'bob', status: 'voted', voted_at: at(DAY) },
			{ username: 'carol', status: 'voted', voted_at: new Date(NOW - DAY) }, // not an ISO string
		]);
		expect(await ss.runSpotlightStar(db, opts())).toMatchObject({ granted: 1 });
		expect(await rows('alice')).toHaveLength(0);
		expect(await rows('bob')).toHaveLength(1);
		expect(await rows('carol')).toHaveLength(0);
	});

	test('check-in rounds and rounds with no challenge doc pay nothing; names must be Hive names', async () => {
		await draw('def_hold_strong', [{ username: 'alice', status: 'voted', voted_at: at(DAY) }], 'routine_completion');
		await db.collection('arena_spotlight').insertOne({ challenge_id: 'gone',
			candidates: [{ username: 'bob', status: 'voted', voted_at: at(DAY) }] });
		await draw('def_weekly@a', [{ username: { name: 'alice' }, status: 'voted', voted_at: at(DAY) },
			{ username: 'x:y', status: 'voted', voted_at: at(DAY) }]);
		expect(await ss.runSpotlightStar(db, opts())).toMatchObject({ granted: 0 });
		expect(await db.collection('user_gadgets').countDocuments({})).toBe(0);
	});

	test('banned, phishing-listed and excluded winners get nothing; @ and case are normalised', async () => {
		await db.collection('banned_accounts').insertOne({ user: 'Banned', ban_status: 'active' });
		await draw('def_weekly@a', [
			{ username: 'banned', status: 'voted', voted_at: at(DAY) },
			{ username: 'phish', status: 'voted', voted_at: at(DAY) },
			{ username: '@Tester', status: 'voted', voted_at: at(DAY) },
			{ username: '@Erin', status: 'voted', voted_at: at(DAY) },
		]);
		const s = await ss.runSpotlightStar(db, opts({ isBlocked: async (u) => u === 'phish' }));
		expect(s).toMatchObject({ granted: 1, refused: 3 });
		expect((await rows('erin'))[0]).toMatchObject({ reward_key: 'spotlight_star:def_weekly@a:erin' });
	});

	test('refuses a product that is not reward_only, and waits for the phishing list', async () => {
		const other = new ObjectId();
		await db.collection('products').insertOne({ ...product, _id: other, reward_only: false });
		expect(await ss.runSpotlightStar(db, opts({ productId: String(other) }))).toMatchObject({ ok: false });
		await draw('def_weekly@a', [{ username: 'alice', status: 'voted', voted_at: at(DAY) }]);
		expect(await ss.runSpotlightStar(db, opts({ blockListReady: () => false }))).toMatchObject({ ok: true, waiting: expect.any(String) });
		expect(await rows('alice')).toHaveLength(0);
	});

	test('does not touch Sleigh Bell copies, and Sleigh Bell keeps its own reward name', async () => {
		await draw('def_weekly@a', [{ username: 'alice', status: 'voted', voted_at: at(DAY) }]);
		await ss.runSpotlightStar(db, opts());
		await ir.grantCopy(db, product, 'alice', 'sleigh_bell:self:alice', 'def_weekly@a', opts({ log: () => {} }));
		const r = (await rows('alice')).map((x) => x.reward).sort();
		expect(r).toEqual(['sleigh_bell', 'spotlight_star']);
	});
});
