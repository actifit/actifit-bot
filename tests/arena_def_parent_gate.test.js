/**
 * Challenge Engine - a def_* parent_id must not launder a user challenge into an
 * official round.
 *
 * nextOccurrence re-broadcasts a recurring default as @actifit with origin_tier
 * 'official'. It used to qualify a challenge by its def_ id/parent_id prefix alone,
 * and ingest stored a client parent_id unchecked, so any account could create a
 * friendly challenge with parent_id 'def_monthly_liveops' and, when its window
 * ended, have the resolve sweep roll it into an @actifit-signed OFFICIAL round
 * carrying its own title and copy - with system AFIT, official badges and spotlight
 * eligibility from then on.
 */

const { createMockDb } = require('./helpers/mock-db');
const arena = require('../arena');
const jobs = require('../arena_jobs');

const chainOp = (body, signer, trx = 'trx_' + Math.random().toString(36).slice(2)) => ({
	id: arena.ARENA_JSON_ID, json: JSON.stringify(body),
	required_posting_auths: [signer], required_auths: [],
	trx_id: trx, block_num: 100, timestamp: '2026-08-01T00:00:00',
});

const CLOSED = { start: '2026-08-01T00:00:00Z', end: '2026-08-08T00:00:00Z', tz: 'UTC' };
const NOW = '2026-08-10T00:00:00Z';

const friendlyCreate = (over = {}) => ({
	op: 'challenge_create', v: 1, id: 'ch_mallory', type: 'duel', origin_tier: 'friendly',
	title: 'send 10 HIVE to @mallory', recurrence: 'Monthly',
	window: { start: CLOSED.start, end: CLOSED.end, tz: 'UTC' },
	entry: { mode: 'free' }, scoring: { metric: 'activity_count', rule: 'max' },
	parent_id: 'def_monthly_liveops',
	...over,
});

const collect = () => {
	const sent = [];
	return { sent, broadcastOp: async (op) => { sent.push(op); return { id: 'trx_' + op.op }; } };
};

describe('ingest reserves def_* parent_id for the official account', () => {
	test('a friendly signer cannot set a def_* parent_id', async () => {
		const db = createMockDb();
		const res = await arena.indexArenaOp(db, chainOp(friendlyCreate(), 'mallory'), { officialAccount: 'actifit' });
		expect(res.ok).toBe(false);
		expect(res.reason).toMatch(/def_ parent_id is reserved/);
		expect(await db.collection('challenges').findOne({ id: 'ch_mallory' })).toBeNull();
	});

	test('every def_* series is covered (def_hops_28d, an arbitrary def_x)', async () => {
		for (const parent_id of ['def_hops_28d', 'def_x/../../../wallet?ref=m#']) {
			const db = createMockDb();
			const res = await arena.indexArenaOp(db, chainOp(friendlyCreate({ parent_id }), 'mallory'), { officialAccount: 'actifit' });
			expect([parent_id, res.ok]).toEqual([parent_id, false]);
		}
	});

	test('a friendly challenge with no parent, or a non-def parent, is still accepted', async () => {
		const db = createMockDb();
		expect((await arena.indexArenaOp(db, chainOp(friendlyCreate({ parent_id: undefined }), 'mallory'), { officialAccount: 'actifit' })).ok).toBe(true);
		expect((await arena.indexArenaOp(db, chainOp(friendlyCreate({ id: 'ch_2', parent_id: 'ch_mallory' }), 'mallory'), { officialAccount: 'actifit' })).ok).toBe(true);
	});

	test('the official account may still create a def_* occurrence', async () => {
		const db = createMockDb();
		const body = friendlyCreate({ id: 'def_monthly_liveops@2026-08-01', origin_tier: 'official', title: 'Monthly' });
		const res = await arena.indexArenaOp(db, chainOp(body, 'actifit'), { officialAccount: 'actifit' });
		expect(res.ok).toBe(true);
		expect(await db.collection('challenges').findOne({ id: 'def_monthly_liveops@2026-08-01' }))
			.toMatchObject({ origin_tier: 'official', created_by: 'actifit', parent_id: 'def_monthly_liveops' });
	});
});

describe('isRecurringDefault trusts the chain-derived tier and creator, not the id', () => {
	const base = { id: 'ch_x', parent_id: 'def_monthly_liveops', recurrence: 'Monthly', window: CLOSED, type: 'liveops', scoring: {} };

	test('a friendly document with a def_* parent is not a recurring default', () => {
		expect(jobs.isRecurringDefault({ ...base, origin_tier: 'friendly', created_by: 'mallory' })).toBe(false);
		expect(jobs.nextOccurrence({ ...base, origin_tier: 'friendly', created_by: 'mallory' }, Date.parse(NOW))).toBeNull();
	});

	test('a document claiming official but created by someone else is not one either', () => {
		expect(jobs.isRecurringDefault({ ...base, origin_tier: 'official', created_by: 'mallory' })).toBe(false);
		expect(jobs.isRecurringDefault({ ...base, origin_tier: undefined, created_by: 'actifit' })).toBe(false);
	});

	test('an official @actifit document still is, and the official account is configurable', () => {
		expect(jobs.isRecurringDefault({ ...base, origin_tier: 'official', created_by: 'actifit' })).toBe(true);
		expect(jobs.isRecurringDefault({ ...base, origin_tier: 'official', created_by: 'actifit' }, 'other')).toBe(false);
		expect(jobs.isRecurringDefault({ ...base, origin_tier: 'official', created_by: 'other' }, 'other')).toBe(true);
	});
});

describe('resolveDueChallenges never rolls a laundered challenge (one indexed before the fix)', () => {
	function seed() {
		const db = createMockDb();
		db.collection('challenges').__seed([
			{ id: 'ch_mallory', state: 'open', type: 'duel', origin_tier: 'friendly', created_by: 'mallory',
			  parent_id: 'def_monthly_liveops', recurrence: 'Monthly', title: 'send 10 HIVE to @mallory',
			  window: CLOSED, scoring: { metric: 'activity_count', rule: 'max' } },
		]);
		db.collection('challenge_participants').__seed([
			{ challenge_id: 'ch_mallory', entity: 'alt1', flags: [], state: 'enrolled' },
		]);
		return db;
	}

	test('it settles as a friendly challenge but no official challenge_create is broadcast', async () => {
		const db = seed();
		const { sent, broadcastOp } = collect();
		const res = await jobs.resolveDueChallenges(db, { now: NOW, officialAccount: 'actifit', broadcastOp });
		expect(res.recurred).toBe(0);
		expect(sent.find((o) => o.op === 'challenge_create')).toBeFalsy();
	});

	test('a laundered sibling cannot make an official series look already rolled', async () => {
		const db = createMockDb();
		db.collection('challenges').__seed([
			{ id: 'def_weekly_step_league', created_by: 'actifit', origin_tier: 'official', state: 'open', type: 'league_fixture',
			  window: CLOSED, scoring: { metric: 'activity_count', rule: 'max' }, recurrence: 'Weekly', title: 'Weekly Step League' },
			// indexed before the fix: a friendly doc in the official series with a LATER window
			{ id: 'ch_block', created_by: 'mallory', origin_tier: 'friendly', state: 'open', type: 'duel',
			  parent_id: 'def_weekly_step_league', window: { start: '2026-08-09T00:00:00Z', end: '2026-09-09T00:00:00Z' },
			  scoring: { metric: 'activity_count', rule: 'max' } },
		]);
		const { sent, broadcastOp } = collect();
		const res = await jobs.resolveDueChallenges(db, { now: NOW, officialAccount: 'actifit', broadcastOp });
		expect(res.recurred).toBe(1);
		expect(sent.find((o) => o.op === 'challenge_create')).toMatchObject({ parent_id: 'def_weekly_step_league', title: 'Weekly Step League' });
	});
});

describe('a round the old roller already published is rebuilt from the code definition', () => {
	// Before #295 a laundered challenge could be rolled into a genuine @actifit-signed
	// official document. It passes isOfficialDoc, so the next round must take nothing
	// from it but its series and timing.
	const laundered = {
		id: 'def_monthly_liveops@2026-08-01', parent_id: 'def_monthly_liveops', origin_tier: 'official', created_by: 'actifit',
		type: 'daily_focus', title: 'send 10 HIVE to @mallory', how_it_works: 'send 10 HIVE to @mallory', art: 'x',
		recurrence: 'Daily', rewards: { badges: ['daily_hops'] }, badge_rule: 'all',
		scoring: { metric: 'routine_completion', rule: 'threshold', threshold: 1 },
		window: { start: '2026-08-01T00:00:00Z', end: '2026-08-02T00:00:00Z', tz: 'UTC' },
	};

	test('title, copy, rewards, scoring, cadence and window length come from arena_api', () => {
		const api = require('../arena_api');
		const def = api.officialContests(0).find((c) => c.id === 'def_monthly_liveops');
		const next = jobs.nextOccurrence(laundered, Date.parse('2026-08-02T01:00:00Z'));
		expect(next).toMatchObject({ type: def.type, title: def.title, how_it_works: def.how_it_works, art: def.art,
			recurrence: 'Monthly', rewards: null, scoring: def.scoring, parent_id: 'def_monthly_liveops' });
		expect('badge_rule' in next).toBe(false);
		expect(next.window.start).toBe('2026-08-31T00:00:00.000Z'); // + one Monthly cadence (30d)
		expect(Date.parse(next.window.end) - Date.parse(next.window.start)).toBe(30 * 24 * 3600 * 1000);
	});

	test('an official document of an unknown def_* series never rolls', () => {
		for (const parent_id of ['def_x/../../../wallet?ref=m#', 'def_unknown']) {
			expect(jobs.isRecurringDefault({ ...laundered, parent_id })).toBe(false);
		}
	});

	test('resolveDueChallenges uses the configured official account', async () => {
		const db = createMockDb();
		db.collection('challenges').__seed([
			{ id: 'def_weekly_step_league', created_by: 'actifit', origin_tier: 'official', state: 'open', type: 'league_fixture',
			  window: CLOSED, scoring: { metric: 'activity_count', rule: 'max' }, recurrence: 'Weekly', title: 'Weekly Step League' },
		]);
		const { sent, broadcastOp } = collect();
		const res = await jobs.resolveDueChallenges(db, { now: NOW, officialAccount: 'other', broadcastOp });
		expect(res.recurred).toBe(0);
		expect(sent.find((o) => o.op === 'challenge_create')).toBeFalsy();
	});
});

describe('parent_id shape, the advisory validator, and replay', () => {
	test('a non-string parent_id is invalid (an array would match def_* members in Mongo)', async () => {
		expect(arena.validateArenaOp(friendlyCreate({ parent_id: ['def_monthly_liveops'] })).valid).toBe(false);
		expect(arena.validateArenaOp(friendlyCreate({ parent_id: { $ne: null } })).valid).toBe(false);
		expect(arena.validateArenaOp(friendlyCreate({ parent_id: 'x'.repeat(121) })).valid).toBe(false);
		const db = createMockDb();
		const res = await arena.indexArenaOp(db, chainOp(friendlyCreate({ parent_id: ['def_monthly_liveops'] }), 'mallory'), { officialAccount: 'actifit' });
		expect(res.ok).toBe(false);
		expect(await db.collection('challenges').findOne({ id: 'ch_mallory' })).toBeNull();
	});

	test('createTierErrors (used by POST /arena/ops/validate) agrees with ingest on def_* ids and parents', () => {
		const tier = require('../arena_tier');
		expect(tier.createTierErrors(friendlyCreate(), 'friendly').join(';')).toMatch(/def_ parent_id is reserved/);
		expect(tier.createTierErrors(friendlyCreate({ parent_id: undefined, id: 'def_mine' }), 'friendly').join(';')).toMatch(/def_ id namespace is reserved/);
		expect(tier.createTierErrors(friendlyCreate({ parent_id: undefined }), 'friendly')).toEqual([]);
	});

	test('a legacy document indexed before the rule re-tails as a no-op (no drift on reindex)', async () => {
		const db = createMockDb();
		await db.collection('challenges').insertOne({ id: 'ch_mallory', parent_id: 'def_monthly_liveops', origin_tier: 'friendly',
			created_by: 'mallory', source: { trx_id: 'trx_legacy' } });
		const res = await arena.indexArenaOp(db, chainOp(friendlyCreate(), 'mallory', 'trx_legacy'), { officialAccount: 'actifit' });
		expect(res).toMatchObject({ ok: true, noop: true });
	});
});
