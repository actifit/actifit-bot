/**
 * Sleigh Bell invite rewards (invite_rewards.js). Pure helpers always run; the sweep runs
 * against a real MongoDB (set MONGO_TEST_URI): unique keys and upserts are what make it
 * safe to re-run, and the shared mock does not model them.
 */

const { MongoClient, ObjectId } = require('mongodb');
const ir = require('../invite_rewards');
const gadgetRules = require('../gadget_rules');

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse('2027-01-10T12:00:00Z');

describe('pure helpers', () => {
	test('qualifies: official, public, individual, verified metric only', () => {
		const base = { id: 'c1', origin_tier: 'official', scoring: { metric: 'steps' } };
		expect(ir.qualifies(base)).toBe(true);
		expect(ir.qualifies({ ...base, origin_tier: 'community' })).toBe(false);
		expect(ir.qualifies({ ...base, origin_tier: 'user' })).toBe(false);
		expect(ir.qualifies({ ...base, visibility: 'private' })).toBe(false);
		expect(ir.qualifies({ ...base, participants_kind: 'team' })).toBe(false);
		expect(ir.qualifies({ ...base, scoring: { metric: 'routine_completion' } })).toBe(false);
		// daily rounds are too cheap a finish
		expect(ir.qualifies({ ...base, recurrence: 'Daily' })).toBe(false);
		expect(ir.qualifies({ ...base, id: 'def_daily_focus@2027-01-02' })).toBe(false);
		expect(ir.qualifies({ ...base, window: { start: '2027-01-02T00:00:00Z', end: '2027-01-03T00:00:00Z' } })).toBe(false);
		expect(ir.qualifies({ ...base, window: { start: '2027-01-02T00:00:00Z', end: '2027-01-09T00:00:00Z' } })).toBe(true);
		expect(ir.qualifies(null)).toBe(false);
	});

	test('inviterOf: referrer, else earned code owner; never the invitee or a bad name', () => {
		expect(ir.inviterOf({ account_name: 'newbie', referrer: '@Alice ' })).toBe('alice');
		expect(ir.inviterOf({ account_name: 'newbie', referrer: '', earned_code_owner: 'bob' })).toBe('bob');
		expect(ir.inviterOf({ account_name: 'newbie', referrer: 'newbie' })).toBe(null);
		expect(ir.inviterOf({ account_name: 'newbie', referrer: 'x' })).toBe(null);
		expect(ir.inviterOf({ account_name: 'newbie' })).toBe(null);
		expect(ir.inviterOf(null)).toBe(null);
	});

	test('monthOf is the UTC month', () => {
		expect(ir.monthOf(Date.parse('2027-01-31T23:59:59Z'))).toBe('2027-01');
		expect(ir.monthOf(Date.parse('2027-02-01T00:00:00Z'))).toBe('2027-02');
	});

	test('optionsFromConfig: off by default, tolerant numbers, test accounts excluded', () => {
		const d = ir.optionsFromConfig({});
		expect(d.enabled).toBe(false);
		expect(d.maxPerInviterMonth).toBe(3);
		expect(d.since).toBe('2026-12-23T00:00:00Z');
		const o = ir.optionsFromConfig({ sleigh_bell_enabled: 'true', sleigh_bell_max_per_inviter_month: '2',
			arena_test_accounts: ['tester'] });
		expect(o.enabled).toBe(true);
		expect(o.maxPerInviterMonth).toBe(2);
		expect(o.exclude.has('tester')).toBe(true);
	});

	test('a reward-only product is never sold, whatever its sale window', () => {
		const p = { active: true, reward_only: true, sale_start: '2026-01-01T00:00:00Z', sale_end: '2030-01-01T00:00:00Z' };
		expect(gadgetRules.saleCheck(p, NOW)).toMatchObject({ ok: false, reason: 'no_sale_window' });
		expect(gadgetRules.saleCheck({ ...p, reward_only: false }, NOW)).toMatchObject({ ok: true });
	});

	test('notice text names the invitee for the inviter, never an amount of AFIT', () => {
		const prod = { name: 'Sleigh Bell', benefits: { time_span: 5 } };
		expect(ir.noticeText(prod, 'invitee:newbie', true)).toMatch(/^@newbie, who you invited/);
		expect(ir.noticeText(prod, 'c1', false)).toMatch(/You both get a Sleigh Bell: it is waiting in your gadgets/);
		// the inviter was over their monthly cap: no "both"
		expect(ir.noticeText(prod, 'c1', true, false)).toMatch(/You get a Sleigh Bell: it is active now/);
		expect(ir.noticeText(prod, 'c1', true, false)).not.toMatch(/AFIT/);
	});

	test('runInviteRewards does nothing while off', async () => {
		expect(await ir.runInviteRewards({}, {})).toEqual({ ok: true, disabled: true });
	});
});

const MONGO_URI = process.env.MONGO_TEST_URI;
const maybe = MONGO_URI ? describe : describe.skip;

maybe('sweep against MongoDB', () => {
	let client, db, n = 0;
	const productId = new ObjectId();
	const product = { _id: productId, name: 'Sleigh Bell', level: 1, type: 'ext', reward_only: true, active: true,
		specialevent: true, benefits: { time_span: 5, time_unit: 'reports',
			boosts: [{ boost_type: 'percent_reward', boost_unit: 'AFIT', boost_amount: 20, boost_beneficiary: 'self' }] } };
	let notices;

	beforeAll(async () => { client = await MongoClient.connect(MONGO_URI); });
	afterAll(async () => { if (client) await client.close(); });
	beforeEach(async () => {
		ir.resetForTests();
		db = client.db('invite_rewards_test_' + Date.now() + '_' + (n++));
		await db.collection('products').insertOne(product);
		notices = [];
	});
	afterEach(async () => { await db.dropDatabase(); });

	const opts = (extra = {}) => Object.assign({
		enabled: true, productId: String(productId), nowMs: NOW, maxActive: 6,
		exclude: new Set(['tester']), notify: async (u, t) => { notices.push([u, t]); },
		lock: async () => ({ release: async () => {} }),
	}, extra);

	let round = 0;
	async function settledRound(finishers, extra = {}) {
		const id = 'def_weekly@' + (round++);
		const end = new Date(NOW - 2 * DAY + round * 60000).toISOString();
		await db.collection('challenges').insertOne(Object.assign({ id, origin_tier: 'official',
			scoring: { metric: 'steps' }, window: { start: new Date(NOW - 9 * DAY).toISOString(), end } }, extra));
		await db.collection('challenge_resolutions').insertOne({ challenge_id: id, at: end, settle_trx: 'tx' + id,
			settlePayload: { standings: finishers.map((f) => ({ entity: f, score_verified: 1000 })) } });
		return id;
	}
	const signup = (name, fields) => db.collection('signup_transactions').insertOne(Object.assign(
		{ account_name: name, account_created: true, date: new Date(NOW - 5 * DAY) }, fields));
	const rows = (user) => db.collection('user_gadgets').find({ user }).toArray();

	test('first official finish: invitee and inviter each get one active copy, once', async () => {
		await signup('newbie', { referrer: 'alice' });
		const id = await settledRound(['newbie', 'oldtimer']);
		const s = await ir.runInviteRewards(db, opts());
		expect(s).toMatchObject({ ok: true, rounds: 1, both: 1 });
		const mine = await rows('newbie');
		expect(mine).toHaveLength(1);
		expect(mine[0]).toMatchObject({ status: 'active', source: 'reward', reward: 'sleigh_bell', reward_ref: id,
			span: 5, span_unit: 'reports', consumed: 0 });
		expect(String(mine[0].gadget)).toBe(String(productId));
		expect((await rows('alice'))[0]).toMatchObject({ reward_ref: 'invitee:newbie', status: 'active' });
		expect(await rows('oldtimer')).toHaveLength(0);
		expect(notices.map((x) => x[0]).sort()).toEqual(['alice', 'newbie']);
		// a later finish, and a re-run, give nothing more
		await settledRound(['newbie']);
		await ir.runInviteRewards(db, opts());
		await ir.runInviteRewards(db, opts());
		expect(await rows('newbie')).toHaveLength(1);
		expect(await rows('alice')).toHaveLength(1);
		expect(notices).toHaveLength(2);
	});

	test('a re-run after a crash between steps finishes the job without doubles', async () => {
		await signup('newbie', { referrer: 'alice' });
		const id = await settledRound(['newbie']);
		await db.collection('invite_rewards').insertOne({ _id: 'newbie', inviter: 'alice', challenge_id: id, month: '2027-01' });
		await ir.runInviteRewards(db, opts());
		await db.collection('invite_reward_rounds').deleteMany({});
		await ir.runInviteRewards(db, opts());
		expect(await rows('newbie')).toHaveLength(1);
		expect(await rows('alice')).toHaveLength(1);
	});

	test('inviter capped at 3 a month; invitees still get theirs', async () => {
		const kids = ['kida', 'kidb', 'kidc', 'kidd'];
		for (const k of kids) await signup(k, { referrer: 'alice' });
		await settledRound(kids);
		const s = await ir.runInviteRewards(db, opts());
		expect(s).toMatchObject({ both: 3, invitee_only: 1 });
		// the fourth invitee is not told "you both get" (alphabetical order: kidd is last)
		expect(notices.find((x) => x[0] === 'kidd')[1]).toMatch(/ You get a /);
		expect(notices.find((x) => x[0] === 'kida')[1]).toMatch(/ You both get a /);
		const a = await rows('alice');
		expect(a).toHaveLength(3);
		// one active (no twin active copies); the rest wait as bought
		expect(a.filter((r) => r.status === 'active')).toHaveLength(1);
		for (const k of kids) expect(await rows(k)).toHaveLength(1);
	});

	test('earned code owner counts as the inviter', async () => {
		await signup('newbie', { referrer: '', earned_code_owner: 'bob' });
		await settledRound(['newbie']);
		await ir.runInviteRewards(db, opts());
		expect(await rows('bob')).toHaveLength(1);
	});

	test('no reward: old signups, community or check-in rounds, unsettled rounds, refused accounts', async () => {
		await signup('oldkid', { referrer: 'alice', date: new Date('2026-12-01T00:00:00Z') });
		await signup('kidc', { referrer: 'alice' });
		await signup('kidr', { referrer: 'alice' });
		await signup('kidu', { referrer: 'alice' });
		await signup('kidb', { referrer: 'banned1' });
		await signup('tester', { referrer: 'alice' });
		await signup('kidp', { referrer: 'phish1' });
		await db.collection('banned_accounts').insertOne({ user: 'banned1', ban_status: 'active' });
		await settledRound(['oldkid', 'kidb', 'tester', 'kidp']);
		await settledRound(['kidc'], { origin_tier: 'community' });
		await settledRound(['kidr'], { scoring: { metric: 'routine_completion', threshold: 1 } });
		const uid = 'def_weekly@unsettled';
		await db.collection('challenges').insertOne({ id: uid, origin_tier: 'official', scoring: { metric: 'steps' },
			window: { end: new Date(NOW - DAY).toISOString() } });
		await db.collection('challenge_resolutions').insertOne({ challenge_id: uid, at: new Date(NOW - DAY).toISOString(),
			settlePayload: { standings: [{ entity: 'kidu', score_verified: 5 }] } });
		const s = await ir.runInviteRewards(db, opts({ isBlocked: async (u) => u === 'phish1' }));
		expect(s.both).toBe(0);
		expect(await db.collection('user_gadgets').countDocuments({})).toBe(0);
	});

	test('the copy waits as bought when the user is at the active cap or the lock is busy', async () => {
		await signup('newbie', { referrer: 'alice' });
		for (let i = 0; i < 6; i++) await db.collection('user_gadgets').insertOne({ user: 'newbie', gadget: new ObjectId(), status: 'active' });
		await settledRound(['newbie']);
		await ir.runInviteRewards(db, opts({ lock: async (u) => (u === 'alice' ? null : { release: async () => {} }) }));
		expect((await db.collection('user_gadgets').findOne({ user: 'newbie', reward: 'sleigh_bell' })).status).toBe('bought');
		expect((await rows('alice'))[0].status).toBe('bought');
	});

	test('refuses to run with a product that is not reward_only', async () => {
		await db.collection('products').updateOne({ _id: productId }, { $set: { reward_only: true, gift_pair: true } });
		expect(await ir.runInviteRewards(db, opts())).toMatchObject({ ok: false });
		await db.collection('products').updateOne({ _id: productId }, { $set: { reward_only: false, gift_pair: false } });
		expect(await ir.runInviteRewards(db, opts())).toMatchObject({ ok: false });
		expect(await ir.runInviteRewards(db, opts({ productId: 'nope' }))).toMatchObject({ ok: false });
	});

	test('waits (grants nothing, marks nothing) until the phishing list has loaded', async () => {
		await signup('newbie', { referrer: 'alice' });
		await settledRound(['newbie']);
		expect(await ir.runInviteRewards(db, opts({ blockListReady: () => false }))).toMatchObject({ ok: true, waiting: expect.any(String) });
		expect(await db.collection('user_gadgets').countDocuments({})).toBe(0);
		expect(await db.collection('invite_reward_rounds').countDocuments({})).toBe(0);
		expect(await ir.runInviteRewards(db, opts({ blockListReady: () => true }))).toMatchObject({ both: 1 });
	});

	test('excluded names match however they are written in config', async () => {
		await signup('newbie', { referrer: 'alice' });
		await settledRound(['newbie']);
		await ir.runInviteRewards(db, opts({ exclude: new Set(['@Alice ']) }));
		expect(await db.collection('user_gadgets').countDocuments({})).toBe(0);
	});

	test('a daily round finish gives nothing', async () => {
		await signup('newbie', { referrer: 'alice' });
		await settledRound(['newbie'], { recurrence: 'Daily' });
		await ir.runInviteRewards(db, opts());
		expect(await db.collection('user_gadgets').countDocuments({})).toBe(0);
	});

	test('a round that fails is logged and retried; the next round still goes through', async () => {
		await signup('kida', { referrer: 'alice' });
		await signup('kidb', { referrer: 'bob' });
		await settledRound(['kida']);
		await settledRound(['kidb']);
		const logs = [];
		let calls = 0;
		const s = await ir.runInviteRewards(db, opts({ log: (m) => logs.push(m),
			lock: async () => { if (calls++ === 0) throw new Error('lock store down'); return { release: async () => {} }; } }));
		expect(s.failed).toBe(1);
		expect(logs.join(' ')).toMatch(/failed: lock store down/);
		expect(await rows('kidb')).toHaveLength(1);
		await ir.runInviteRewards(db, opts());
		expect(await rows('kida')).toHaveLength(1);
		expect(await rows('alice')).toHaveLength(1);
	});
});
