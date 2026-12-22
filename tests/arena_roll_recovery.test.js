/**
 * Challenge Engine - roll recovery for settled official rounds.
 *
 * The roll is the last step of a challenge's turn in resolveDueChallenges. If the
 * process stops after the settle broadcast, or the roll broadcast fails, the tailer
 * flips the challenge to settled and the main loop never sees it again, so the series
 * silently ends. Seen in production: def_monthly_liveops@2026-11-22 settled on
 * 2026-12-22 during a sweep cut short by a restart, and no next round was published.
 */

const { createMockDb } = require('./helpers/mock-db');
const jobs = require('../arena_jobs');

const DAY = 24 * 60 * 60 * 1000;
const NOW = '2026-12-23T10:00:00.000Z';

const monthly = (over = {}) => ({
	id: 'def_monthly_liveops@2026-11-22', parent_id: 'def_monthly_liveops',
	origin_tier: 'official', created_by: 'actifit', state: 'settled', type: 'liveops',
	recurrence: 'Monthly', title: 'Monthly Live-Ops Event', scoring: { metric: 'activity_count', rule: 'max' },
	window: { start: '2026-11-22T13:06:00.000Z', end: '2026-12-22T13:06:00.000Z', tz: 'UTC' },
	...over,
});

function seed({ challenges = [monthly()], resolutions = [{ challenge_id: 'def_monthly_liveops@2026-11-22', settle_trx: 'abc' }] } = {}) {
	const db = createMockDb();
	db.collection('challenges').__seed(challenges);
	db.collection('challenge_resolutions').__seed(resolutions);
	return db;
}

const collect = (fail = false) => {
	const sent = [];
	return { sent, broadcastOp: async (op) => { if (fail) throw new Error('rpc down'); sent.push(op); return { id: 'trx_' + op.op }; } };
};

const sweep = (db, broadcastOp, now = NOW) => jobs.resolveDueChallenges(db, { now, officialAccount: 'actifit', broadcastOp, indexedThrough: now });

describe('resolveDueChallenges roll recovery', () => {
	test('a settled official round that never rolled is rolled into the current window', async () => {
		const db = seed();
		const { sent, broadcastOp } = collect();
		const res = await sweep(db, broadcastOp);
		expect(res.recovered).toBe(1);
		const create = sent.find((o) => o.op === 'challenge_create');
		expect(create).toMatchObject({ id: 'def_monthly_liveops@2026-12-22', parent_id: 'def_monthly_liveops', origin_tier: 'official', title: 'Monthly Live-Ops Event' });
		expect(create.window).toMatchObject({ start: '2026-12-22T13:06:00.000Z', end: '2027-01-21T13:06:00.000Z' });
		const marker = await db.collection('challenge_resolutions').findOne({ challenge_id: 'def_monthly_liveops@2026-11-22' });
		expect(marker.recurred_to).toBe('def_monthly_liveops@2026-12-22');
	});

	test('a second sweep does not roll it again', async () => {
		const db = seed();
		const { sent, broadcastOp } = collect();
		await sweep(db, broadcastOp);
		await sweep(db, broadcastOp);
		expect(sent.filter((o) => o.op === 'challenge_create')).toHaveLength(1);
	});

	test('a failed roll broadcast is retried on the next sweep', async () => {
		const db = seed();
		const down = collect(true);
		expect((await sweep(db, down.broadcastOp)).recovered).toBe(0);
		const up = collect();
		expect((await sweep(db, up.broadcastOp)).recovered).toBe(1);
		expect(up.sent.filter((o) => o.op === 'challenge_create')).toHaveLength(1);
	});

	test('nothing is rolled when the series already has a later official round', async () => {
		const db = seed({ challenges: [monthly(), monthly({ id: 'def_monthly_liveops@2026-12-22', state: 'open',
			window: { start: '2026-12-22T13:06:00.000Z', end: '2027-01-21T13:06:00.000Z', tz: 'UTC' } })] });
		const { sent, broadcastOp } = collect();
		const res = await sweep(db, broadcastOp);
		expect(res.recovered).toBe(0);
		expect(sent.find((o) => o.op === 'challenge_create')).toBeFalsy();
	});

	test('a round that already rolled, has no resolution, is too old, or is not official is left alone', async () => {
		const cases = [
			{ resolutions: [{ challenge_id: 'def_monthly_liveops@2026-11-22', settle_trx: 'abc', recurred_to: 'def_monthly_liveops@2026-12-22' }] },
			{ resolutions: [] },
			{ challenges: [monthly({ window: { start: '2026-10-01T00:00:00.000Z', end: '2026-10-31T00:00:00.000Z', tz: 'UTC' } })] },
			{ challenges: [monthly({ origin_tier: 'friendly', created_by: 'mallory' })] },
			{ challenges: [monthly({ created_by: 'mallory' })] },
		];
		for (const c of cases) {
			const db = seed(c);
			const { sent, broadcastOp } = collect();
			const res = await sweep(db, broadcastOp);
			expect([JSON.stringify(c).slice(0, 60), res.recovered, sent.length]).toEqual([JSON.stringify(c).slice(0, 60), 0, 0]);
		}
	});

	test('a non-recurring official round (Hold Strong) is never rolled', async () => {
		const db = seed({
			challenges: [{ id: 'def_hold_strong', origin_tier: 'official', created_by: 'actifit', state: 'settled', type: 'daily_focus',
				recurrence: 'Series', window: { start: '2026-11-25T00:00:00.000Z', end: '2026-12-20T00:00:00.000Z', tz: 'UTC' } }],
			resolutions: [{ challenge_id: 'def_hold_strong', settle_trx: 'x' }],
		});
		const { sent, broadcastOp } = collect();
		expect((await sweep(db, broadcastOp)).recovered).toBe(0);
		expect(sent).toHaveLength(0);
	});

	test('without a broadcaster nothing is attempted', async () => {
		const db = seed();
		const res = await jobs.resolveDueChallenges(db, { now: NOW, officialAccount: 'actifit' });
		expect(res.recovered).toBe(0);
		expect((await db.collection('challenge_resolutions').findOne({ challenge_id: 'def_monthly_liveops@2026-11-22' })).recurred_to).toBeUndefined();
	});
});
