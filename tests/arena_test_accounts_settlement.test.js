/**
 * Our own test accounts (config arena_test_accounts, default vevita + mynewtestsample)
 * never take a podium place, an AFIT prize or a podium badge at settlement, and do not
 * count toward a challenge's field size for podium badges. Finisher badges (rule 'all')
 * still reach them, and already-settled challenges are left alone.
 */

const { createMockDb } = require('./helpers/mock-db');
const jobs = require('../arena_jobs');
const afit = require('../arena_afit');
const fund = require('../arena_fund');
const rewards = require('../arena_rewards');
const badges = require('../badges');

const CLOSED = { start: '2026-08-01T00:00:00Z', end: '2026-08-08T00:00:00Z', tz: 'UTC' };
const NOW = '2026-08-10T00:00:00Z';
const post = (author, dateISO, step_count) => ({
	author, permlink: `p-${author}-${dateISO}`, date: new Date(dateISO), json_metadata: { step_count },
});
const part = (challenge_id, entity) => ({ challenge_id, entity, flags: [], state: 'enrolled' });

/** Weekly Step League (100/60/40, participation 10) with vevita on top. */
function seedLeague(extraPosts = []) {
	const db = createMockDb();
	db.collection('challenges').__seed([
		{ id: 'def_weekly_step_league', state: 'open', type: 'league_fixture', window: CLOSED,
		  scoring: { metric: 'activity_count', rule: 'max' }, recurrence: 'Weekly',
		  origin_tier: 'official', title: 'Weekly Step League' },
	]);
	db.collection('challenge_participants').__seed(['vevita', 'alice', 'bob', 'carol'].map((e) => part('def_weekly_step_league', e)));
	db.collection('verified_posts').__seed([
		post('vevita', '2026-08-03T10:00:00Z', 20000),
		post('alice', '2026-08-03T10:00:00Z', 9000),
		post('bob', '2026-08-03T10:00:00Z', 5000),
		post('carol', '2026-08-03T10:00:00Z', 1000),
		...extraPosts,
	]);
	return db;
}

async function settle(db, extra = {}) {
	const sent = [];
	const res = await jobs.resolveDueChallenges(db, {
		now: NOW, indexedThrough: NOW, broadcastOp: async (op) => { sent.push(op); return { id: 'trx_' + op.op }; }, ...extra,
	});
	return { res, settle: sent.find((o) => o.op === 'settle'), sent };
}

const ranksOf = (op) => Object.fromEntries(op.standings.map((s) => [s.entity, s.rank]));
const rewardOf = (op, e) => op.rewards.find((r) => r.entity === e);

describe('splitInternal / finisherBadgeAwards (pure)', () => {
	const internal = new Set(['vevita', 'mynewtestsample']);

	test('test accounts leave the ranking; real users move up densely', () => {
		const { ranked, internal: out } = rewards.splitInternal([
			{ entity: 'vevita', rank: 1, score_verified: 9 },
			{ entity: 'alice', rank: 2, score_verified: 8 },
			{ entity: 'mynewtestsample', rank: 3, score_verified: 7 },
			{ entity: 'bob', rank: 4, score_verified: 6 },
		], internal);
		expect(ranked.map((r) => [r.entity, r.rank])).toEqual([['alice', 1], ['bob', 2]]);
		expect(out.map((r) => [r.entity, r.rank])).toEqual([['vevita', null], ['mynewtestsample', null]]);
	});

	test('defensive: equal ranks (rankRows never produces them, a hand-built table might) stay equal', () => {
		const { ranked } = rewards.splitInternal([
			{ entity: 'vevita', rank: 1 }, { entity: 'alice', rank: 2 }, { entity: 'bob', rank: 2 }, { entity: 'carol', rank: 4 },
		], internal);
		expect(ranked.map((r) => [r.entity, r.rank])).toEqual([['alice', 1], ['bob', 1], ['carol', 2]]);
	});

	test('an empty set excludes nobody and leaves ranks alone', () => {
		const rows = [{ entity: 'vevita', rank: 1 }, { entity: 'alice', rank: 2 }];
		expect(rewards.splitInternal(rows, new Set()).ranked).toEqual(rows);
	});

	test('finisher badges only for rule "all"; never a podium badge', () => {
		const rows = [{ entity: 'vevita', rank: null, score_verified: 5 }];
		expect(rewards.finisherBadgeAwards({ rewards: { badges: ['b'] }, badge_rule: 'all' }, rows))
			.toEqual([{ entity: 'vevita', badges: ['b'] }]);
		expect(rewards.finisherBadgeAwards({ rewards: { badges: ['b'] }, badge_rule: 'top3' }, rows)).toEqual([]);
		expect(rewards.finisherBadgeAwards({ rewards: { badges: ['b'] } }, rows)).toEqual([]); // winner
		expect(rewards.finisherBadgeAwards({ rewards: { badges: ['b'] }, badge_rule: 'all' }, [{ entity: 'vevita', score_verified: 0 }])).toEqual([]);
	});
});

describe('settlement with a test account at 1st', () => {
	test('real users move up and take every prize; the test account is unranked with nothing', async () => {
		const db = seedLeague();
		const { res, settle: op } = await settle(db);
		expect(res.resolved).toBe(1);
		expect(ranksOf(op)).toEqual({ alice: 1, bob: 2, carol: 3, vevita: null });
		expect(await afit.balanceOf(db, 'alice')).toBe(100);
		expect(await afit.balanceOf(db, 'bob')).toBe(60);
		expect(await afit.balanceOf(db, 'carol')).toBe(40);
		expect(await afit.balanceOf(db, 'vevita')).toBe(0);
		expect(rewardOf(op, 'vevita')).toBeUndefined();
		// no results event for the test account
		expect(await db.collection('arena_events').find({ user: 'vevita', type: 'results_settled' }).toArray()).toEqual([]);
		// the public standings board (read model) is left as computed
		const board = await db.collection('standings').findOne({ id: 'def_weekly_step_league' });
		expect(board.rows[0].entity).toBe('vevita');
	});

	test('a test account at 2nd: 1st keeps its prize, the next two real users move up', async () => {
		const db = seedLeague();
		// alice now outscores vevita: alice 1st, vevita 2nd, bob, carol
		db.collection('verified_posts').__seed([post('alice', '2026-08-04T10:00:00Z', 15000)]);
		const { settle: op } = await settle(db);
		expect(ranksOf(op)).toEqual({ alice: 1, bob: 2, carol: 3, vevita: null });
		expect(await afit.balanceOf(db, 'alice')).toBe(100);
		expect(await afit.balanceOf(db, 'bob')).toBe(60);
		expect(await afit.balanceOf(db, 'carol')).toBe(40);
		expect(await afit.balanceOf(db, 'vevita')).toBe(0);
	});

	test('def_daily_focus (flat 50 to every finisher): real finishers are paid, the test account is not', async () => {
		const db = createMockDb();
		const day = { start: '2026-08-07T00:00:00Z', end: '2026-08-08T00:00:00Z', tz: 'UTC' };
		db.collection('challenges').__seed([{ id: 'def_daily_focus', state: 'open', type: 'daily_focus', window: day,
			scoring: { metric: 'goal_hit', rule: 'threshold', threshold: 5000 }, recurrence: 'Daily', origin_tier: 'official', title: 'Daily Focus' }]);
		db.collection('challenge_participants').__seed(['mynewtestsample', 'alice', 'bob'].map((e) => part('def_daily_focus', e)));
		db.collection('verified_posts').__seed(['mynewtestsample', 'alice', 'bob'].map((e) => post(e, '2026-08-07T10:00:00Z', 6000)));
		const { settle: op } = await settle(db);
		expect(await afit.balanceOf(db, 'alice')).toBe(50);
		expect(await afit.balanceOf(db, 'bob')).toBe(50);
		expect(await afit.balanceOf(db, 'mynewtestsample')).toBe(0);
		expect(ranksOf(op).mynewtestsample).toBeNull();
	});

	test('config override: a configured list replaces the default', async () => {
		const db = seedLeague();
		const { settle: op } = await settle(db, { testAccounts: ['alice'] });
		expect(ranksOf(op)).toEqual({ vevita: 1, bob: 2, carol: 3, alice: null });
		expect(await afit.balanceOf(db, 'vevita')).toBe(100);
		expect(await afit.balanceOf(db, 'alice')).toBe(0);
	});

	test('[] excludes nobody: settlement is exactly as before', async () => {
		const db = seedLeague();
		const { settle: op } = await settle(db, { testAccounts: [] });
		expect(ranksOf(op)).toEqual({ vevita: 1, alice: 2, bob: 3, carol: 4 });
		expect(await afit.balanceOf(db, 'vevita')).toBe(100);
		expect(await afit.balanceOf(db, 'carol')).toBe(10); // participation
	});

	test('a podium badge (top3) goes to the next real users, never to the test account', async () => {
		const db = seedLeague();
		await db.collection('challenges').updateOne({ id: 'def_weekly_step_league' }, { $set: { rewards: { badges: ['podium'] }, badge_rule: 'top3' } });
		const { settle: op } = await settle(db);
		expect(rewardOf(op, 'alice').badges).toEqual(['podium']);
		expect(rewardOf(op, 'carol').badges).toEqual(['podium']);
		expect(rewardOf(op, 'vevita')).toBeUndefined();
	});

	test('a finisher badge (rule "all") still reaches the test account, with no AFIT', async () => {
		const db = seedLeague();
		await db.collection('challenges').updateOne({ id: 'def_weekly_step_league' }, { $set: { rewards: { badges: ['finisher'] }, badge_rule: 'all' } });
		const { settle: op } = await settle(db);
		expect(rewardOf(op, 'vevita')).toMatchObject({ afit: 0, badges: ['finisher'] });
		expect(rewardOf(op, 'alice')).toMatchObject({ afit: 100, badges: ['finisher'] });
		const v = await db.collection('challenge_participants').findOne({ challenge_id: 'def_weekly_step_league', entity: 'vevita' });
		expect(v.result).toMatchObject({ rank: null, reward: { afit: 0, badges: ['finisher'] } });
		expect(await afit.balanceOf(db, 'vevita')).toBe(0);
	});
});

describe('routine challenge (self-reported, badge to every finisher)', () => {
	test('a test account that finishes still earns the routine badge', async () => {
		const db = createMockDb();
		db.collection('challenges').__seed([
			{ id: 'mob', state: 'open', type: 'daily_focus', window: CLOSED, origin_tier: 'official', title: 'Mobility',
			  scoring: { metric: 'routine_completion', rule: 'threshold', threshold: 2 },
			  rewards: { badges: ['mobility_14d'] }, badge_rule: 'all' },
		]);
		db.collection('challenge_participants').__seed([part('mob', 'mynewtestsample'), part('mob', 'alice')]);
		db.collection('routine_completions').__seed(['mynewtestsample', 'alice'].flatMap((e) => ['2026-08-02', '2026-08-03'].map((d) => (
			{ challenge_id: 'mob', entity: e, day: d, at: new Date(`${d}T07:00:00Z`) }))));
		const { settle: op } = await settle(db);
		expect(rewardOf(op, 'mynewtestsample')).toMatchObject({ afit: 0, badges: ['mobility_14d'] });
		expect(rewardOf(op, 'alice')).toMatchObject({ afit: 0, badges: ['mobility_14d'] });
		expect(ranksOf(op)).toEqual({ alice: 1, mynewtestsample: null });
	});
});

describe('creator-funded pool', () => {
	async function seedBalance(db, user, amount) {
		db.collection('token_transactions').__seed([{ user, reward_activity: 'seed', token_count: amount, date: new Date('2026-08-01T00:00:00Z') }]);
		await afit.reconcileBalance(db, user);
	}

	test('the pool pays the top three REAL users; nothing is left for the creator to get back', async () => {
		const db = createMockDb();
		await seedBalance(db, 'creator', 1000);
		expect((await fund.fundChallenge(db, { creator: 'creator', challengeId: 'ch_f', prize: 100, at: NOW })).ok).toBe(true);
		db.collection('challenges').__seed([{ id: 'ch_f', state: 'open', type: 'league_fixture', window: CLOSED,
			scoring: { metric: 'activity_count', rule: 'max' }, origin_tier: 'community', created_by: 'creator', pool_ref: 'poolch_ch_f' }]);
		db.collection('challenge_participants').__seed(['vevita', 'alice', 'bob', 'carol'].map((e) => part('ch_f', e)));
		db.collection('verified_posts').__seed([
			post('vevita', '2026-08-03T10:00:00Z', 20000), post('alice', '2026-08-03T10:00:00Z', 9000),
			post('bob', '2026-08-03T10:00:00Z', 5000), post('carol', '2026-08-03T10:00:00Z', 1000),
		]);
		await settle(db);
		expect(await afit.balanceOf(db, 'alice')).toBe(50);
		expect(await afit.balanceOf(db, 'bob')).toBe(30);
		expect(await afit.balanceOf(db, 'carol')).toBe(20);
		expect(await afit.balanceOf(db, 'vevita')).toBe(0);
		// 1000 - 105 (prize + fee), no unpaid slot to refund
		expect(await afit.balanceOf(db, 'creator')).toBe(895);
	});
});

describe('already-settled challenges are untouched', () => {
	test('a challenge with a resolution keeps its stored payload; no new credit, no re-broadcast', async () => {
		const db = seedLeague();
		const stored = { op: 'settle', v: 1, challenge_id: 'def_weekly_step_league',
			standings: [{ entity: 'vevita', rank: 1, score_verified: 20000 }], rewards: [{ entity: 'vevita', afit: 100, badges: [] }] };
		db.collection('challenge_resolutions').__seed([{ challenge_id: 'def_weekly_step_league', settlePayload: stored, paidAfit: 100, settle_trx: 'old_trx' }]);
		const vevitaBefore = await db.collection('challenge_participants').findOne({ entity: 'vevita' });
		const { settle: op } = await settle(db);
		expect(op).toBeUndefined(); // settle_trx already recorded: nothing re-sent
		const r = await db.collection('challenge_resolutions').findOne({ challenge_id: 'def_weekly_step_league' });
		expect(r.settlePayload).toEqual(stored);
		expect(await afit.balanceOf(db, 'alice')).toBe(0);
		expect(await db.collection('challenge_participants').findOne({ entity: 'vevita' })).toEqual(vevitaBefore);
	});
});

describe('podium badges: test accounts do not count toward the field size', () => {
	// The field-size aggregate's $match, applied to rows (supports the operators it uses).
	const matches = (m, r) => !(m.$nor || []).some((c) => c.entity.$in.includes(r.entity)
		&& (r.result.rank === null || r.result.rank === undefined));
	function fakeDb(field) {
		return {
			collection(name) {
				return {
					find: () => ({ toArray: async () => (name === 'challenge_participants'
						? [{ entity: 'alice', challenge_id: 'off', state: 'settled', result: { rank: 1, score_verified: 50 } }]
						: name === 'challenges' ? [{ id: 'off', origin_tier: 'official', state: 'settled' }] : []) }),
					aggregate: (pipeline) => ({ toArray: async () => [{ _id: 'off', n: field.filter((r) => matches(pipeline[0].$match, r)).length }] }),
				};
			},
		};
	}
	const row = (entity, rank) => ({ entity, result: { rank, score_verified: 10 } });
	// settled by this change: the two test accounts have no rank
	const newField = [row('alice', 1), row('bob', 2), row('carol', 3), row('vevita', null), row('mynewtestsample', null)];
	// settled before it: the test accounts hold numeric ranks
	const oldField = [row('vevita', 1), row('alice', 2), row('bob', 3), row('carol', 4), row('mynewtestsample', 5)];

	afterEach(() => { badges.setTestAccounts(null); badges.resetForTests(); });

	test('a 5-finisher field with two unranked test accounts is below MIN_ARENA_FIELD: no podium', async () => {
		badges.resetForTests();
		const s = await badges.userStats(fakeDb(newField), 'alice');
		expect(badges.MIN_ARENA_FIELD).toBe(5);
		expect(s).toMatchObject({ arenaPodiums: 0, arenaWins: 0 });
	});

	test('a challenge settled before this change still counts its test accounts: an unclaimed podium stays claimable', async () => {
		badges.resetForTests();
		const s = await badges.userStats(fakeDb(oldField), 'alice');
		expect(s).toMatchObject({ arenaPodiums: 1 });
	});

	test('with [] configured nobody is left out and the podium counts', async () => {
		badges.setTestAccounts(() => []);
		badges.resetForTests();
		const s = await badges.userStats(fakeDb(newField), 'alice');
		expect(s).toMatchObject({ arenaPodiums: 1, arenaWins: 1 });
	});
});
