/**
 * badge_claims.js: what a user can claim now, and the once-per-badge reminder job.
 */
const badges = require('../badges');
const bc = require('../badge_claims');

const NOW = Date.parse('2026-12-20T12:00:00Z');
// every first-wave stat at zero
const zeroStats = () => {
	const s = {};
	for (const f of badges.FAMILIES) s[f.stat] = 0;
	for (const l of badges.LIMITED) s[l.stat] = 0;
	return s;
};

describe('rewardedLevel matches the /claimBadge rules', () => {
	test.each([[0, 0], [9, 0], [10, 1], [29, 1], [30, 2], [1079, 9], [1080, 10], [5000, 10], ['35', 2], ['', 0], [null, 0], [undefined, 0], ['x', 0]])(
		'%p rewarded reports → level %p', (count, level) => {
			expect(bc.rewardedLevel(count)).toBe(level);
		});
});

describe('legacyClaimable', () => {
	test('every earned activity level not held, then ISO / Doubled UP / Charity', () => {
		const claimed = new Set(['rewarded_activity_lev_1', 'charity_badge']);
		const list = bc.legacyClaimable({ rewardedCount: 65, iso: true, lucky: false, charity: true }, claimed);
		expect(list.map((b) => b.badge)).toEqual(['rewarded_activity_lev_2', 'rewarded_activity_lev_3', 'iso']);
		expect(list[0].name).toBe('Rewarded Activity level 2');
	});
	test('nothing earned, nothing listed', () => {
		expect(bc.legacyClaimable({ rewardedCount: 3 }, new Set())).toEqual([]);
	});
});

describe('familyClaimable', () => {
	test('the next level of each family that reached its target, and an open limited badge', () => {
		const stats = Object.assign(zeroStats(), { longestStreak: 923, endorphinReports: 20 });
		const list = bc.familyClaimable(stats, new Set(['on_fire_lev_1']), NOW);
		expect(list).toEqual([
			{ badge: 'on_fire_lev_2', name: 'On Fire level 2' },
			{ badge: 'endorphin_rush', name: 'Endorphin Rush' },
		]);
		// after the limited claim window only the family is left
		expect(bc.familyClaimable(stats, new Set(['on_fire_lev_1']), Date.parse('2027-02-01T00:00:00Z')).map((b) => b.badge))
			.toEqual(['on_fire_lev_2']);
	});
});

describe('reminderText', () => {
	test('one badge is named; several are counted with the first named', () => {
		expect(bc.reminderText([{ name: 'On Fire level 1' }], 1)).toBe('You earned the On Fire level 1 badge. Claim it on your Actifit profile.');
		expect(bc.reminderText([{ name: 'ISO' }], 4)).toBe('You have 4 badges ready to claim, including ISO. Claim them on your Actifit profile.');
	});
});

// a small DB: just what runReminders and legacyFacts read and write
function fakeDb({ authors, rewarded = {}, iso = [], lucky = [], charity = [], reminded = [] }) {
	const reminders = reminded.map((r) => Object.assign({}, r));
	const cursor = (rows) => ({ project: () => cursor(rows), toArray: async () => rows });
	return {
		reminders,
		collection(name) {
			if (name === 'verified_posts') return { distinct: jest.fn(async () => authors) };
			if (name === 'iso_participants') return { distinct: async () => iso, findOne: async ({ user }) => (iso.includes(user) ? { user } : null) };
			if (name === 'token_transactions') {
				return {
					distinct: async (field) => (field === 'giver' ? charity : lucky),
					countDocuments: async ({ user }) => rewarded[user] || 0,
					findOne: async (q) => ((q.giver ? charity.includes(q.giver) : lucky.includes(q.user)) ? {} : null),
				};
			}
			if (name === 'badge_reminders') {
				return {
					createIndex: async () => {},
					find: (q) => cursor(reminders.filter((r) => r.user === q.user && q.badge.$in.includes(r.badge))),
					insertMany: async (docs) => { reminders.push(...docs); },
				};
			}
			throw new Error('unexpected collection ' + name);
		},
	};
}

describe('runReminders', () => {
	let stats;
	let claimed;
	beforeEach(() => {
		stats = {};
		claimed = {};
		jest.spyOn(badges, 'userStats').mockImplementation(async (db, user) => Object.assign(zeroStats(), stats[user] || {}));
		jest.spyOn(badges, 'claimedSet').mockImplementation(async (db, user) => new Set(claimed[user] || []));
	});
	afterEach(() => jest.restoreAllMocks());

	test('one notification per user for all new badges; never the same badge twice', async () => {
		stats.alice = { longestStreak: 10 };
		const db = fakeDb({ authors: ['alice', 'bob', 'Not A User'], rewarded: { alice: 12 }, iso: ['bob'] });
		const notify = jest.fn(async () => true);
		const first = await bc.runReminders(db, notify, { now: NOW, log: () => {} });
		expect(first).toMatchObject({ users: 2, notified: 2, badges: 3, failed: 0, capped: false });
		expect(notify).toHaveBeenCalledWith('alice', 'You have 2 badges ready to claim, including On Fire level 1. Claim them on your Actifit profile.',
			'https://actifit.io/alice?tab=badges');
		expect(notify).toHaveBeenCalledWith('bob', 'You earned the ISO badge. Claim it on your Actifit profile.', 'https://actifit.io/bob?tab=badges');

		notify.mockClear();
		const again = await bc.runReminders(db, notify, { now: NOW + 86400000, log: () => {} });
		expect(again.notified).toBe(0);
		expect(notify).not.toHaveBeenCalled();

		// a newly reached level is announced, and the total counts the older unclaimed ones too
		stats.alice = { longestStreak: 40 };
		claimed.alice = ['on_fire_lev_1'];
		await bc.runReminders(db, notify, { now: NOW + 2 * 86400000, log: () => {} });
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0][1]).toBe('You have 2 badges ready to claim, including On Fire level 2. Claim them on your Actifit profile.');
	});

	test('notifications switched off: nothing is remembered, so nothing is lost', async () => {
		const db = fakeDb({ authors: ['bob'], iso: ['bob'] });
		const off = jest.fn(async () => false);
		expect((await bc.runReminders(db, off, { now: NOW, log: () => {} })).notified).toBe(0);
		expect(db.reminders).toEqual([]);
		const on = jest.fn(async () => true);
		expect((await bc.runReminders(db, on, { now: NOW, log: () => {} })).notified).toBe(1);
	});

	test('the per-run cap leaves the rest for the next run', async () => {
		const db = fakeDb({ authors: ['amy', 'bob', 'cat'], iso: ['amy', 'bob', 'cat'] });
		const notify = jest.fn(async () => true);
		expect(await bc.runReminders(db, notify, { now: NOW, max: 2, log: () => {} })).toMatchObject({ notified: 2, capped: true });
		expect(await bc.runReminders(db, notify, { now: NOW, max: 2, log: () => {} })).toMatchObject({ notified: 1, capped: false });
		expect(notify.mock.calls.map((c) => c[0])).toEqual(['amy', 'bob', 'cat']);
	});

	test('one user failing does not stop the run', async () => {
		const db = fakeDb({ authors: ['amy', 'bob'], iso: ['amy', 'bob'] });
		badges.userStats.mockImplementation(async (d, user) => { if (user === 'amy') throw new Error('boom'); return zeroStats(); });
		const log = jest.fn();
		const s = await bc.runReminders(db, jest.fn(async () => true), { now: NOW, log });
		expect(s).toMatchObject({ notified: 1, failed: 1 });
		expect(log).toHaveBeenCalledWith(expect.stringContaining('amy'));
	});
});

describe('claimableFor (the /badgeClaimable answer)', () => {
	afterEach(() => jest.restoreAllMocks());
	test('first wave first, then the older badges, read per user', async () => {
		jest.spyOn(badges, 'userStats').mockResolvedValue(Object.assign(zeroStats(), { lifetimeSteps: 2000000 }));
		jest.spyOn(badges, 'claimedSet').mockResolvedValue(new Set());
		const db = fakeDb({ authors: [], rewarded: { zed: 31 }, charity: ['zed'] });
		const list = await bc.claimableFor(db, 'zed', { now: NOW });
		expect(list.map((b) => b.badge)).toEqual(['million_stepper_lev_1', 'rewarded_activity_lev_1', 'rewarded_activity_lev_2', 'charity_badge']);
	});
});
