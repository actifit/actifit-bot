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
	// the check /claimBadge runs (app.js), with the level below already held
	const claimAccepts = (count, level) => bc.rewardedVerdict('rewarded_activity_lev_' + level, count, new Set(['rewarded_activity_lev_' + (level - 1)])).ok;
	test('a level is listed exactly when /claimBadge accepts it', () => {
		for (const count of [0, 9, 10, 29, 30, 59, 60, 1079, 1080, 1081, 4000]) {
			for (let level = 1; level <= 10; level++) {
				expect(level <= bc.rewardedLevel(count)).toBe(claimAccepts(count, level));
			}
		}
	});

	test('level 11: /claimBadge still accepts it past 1080 reports, but it is never listed (no art, no client offers it)', () => {
		expect(claimAccepts(1081, 11)).toBe(true);
		expect(bc.rewardedLevel(1081)).toBe(10);
		expect(bc.legacyClaimable({ rewardedCount: 5000 }, new Set()).map((b) => b.badge)).not.toContain('rewarded_activity_lev_11');
	});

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
	test('a skipped lower level is listed (levels can be held out of order)', () => {
		const list = bc.legacyClaimable({ rewardedCount: 200 }, new Set(['rewarded_activity_lev_3']));
		expect(list.map((b) => b.badge)).toEqual(['rewarded_activity_lev_1', 'rewarded_activity_lev_2', 'rewarded_activity_lev_4', 'rewarded_activity_lev_5', 'rewarded_activity_lev_6']);
	});
	test('nothing earned, nothing listed', () => {
		expect(bc.legacyClaimable({ rewardedCount: 3 }, new Set())).toEqual([]);
	});
});

describe('familyClaimable', () => {
	test('every level a family reached above the ones held, and an open limited badge', () => {
		const stats = Object.assign(zeroStats(), { longestStreak: 923, endorphinReports: 20, lifetimeSteps: 6000000 });
		const list = bc.familyClaimable(stats, new Set(['on_fire_lev_1']), NOW);
		expect(list).toEqual([
			{ badge: 'on_fire_lev_2', name: 'On Fire level 2' },
			{ badge: 'on_fire_lev_3', name: 'On Fire level 3' },
			{ badge: 'on_fire_lev_4', name: 'On Fire level 4' },
			{ badge: 'on_fire_lev_5', name: 'On Fire level 5' },
			{ badge: 'million_stepper_lev_1', name: 'Million Stepper level 1' },
			{ badge: 'million_stepper_lev_2', name: 'Million Stepper level 2' },
			{ badge: 'endorphin_rush', name: 'Endorphin Rush' },
		]);
		// after the limited claim window the families are left
		expect(bc.familyClaimable(stats, new Set(['on_fire_lev_1']), Date.parse('2027-02-01T00:00:00Z')).map((b) => b.badge))
			.not.toContain('endorphin_rush');
		// every listed badge is one badges.canClaim accepts once the ones before it are held
		const held = new Set(['on_fire_lev_1']);
		for (const b of list) {
			expect(badges.canClaim(b.badge, stats, held, NOW)).toMatchObject({ ok: true });
			held.add(b.badge);
		}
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
					deleteMany: async (q) => {
						for (let i = reminders.length - 1; i >= 0; i--) {
							const r = reminders[i];
							if (r.user === q.user && q.badge.$in.includes(r.badge) && +r.date === +q.date) reminders.splice(i, 1);
						}
					},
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
		const first = await bc.runReminders(db, notify, { now: NOW, pauseMs: 0, log: () => {} });
		expect(first).toMatchObject({ users: 2, notified: 2, badges: 3, failed: 0, capped: false });
		expect(notify).toHaveBeenCalledWith('alice', 'You have 2 badges ready to claim, including On Fire level 1. Claim them on your Actifit profile.',
			'https://actifit.io/alice?tab=badges');
		expect(notify).toHaveBeenCalledWith('bob', 'You earned the ISO badge. Claim it on your Actifit profile.', 'https://actifit.io/bob?tab=badges');

		notify.mockClear();
		const again = await bc.runReminders(db, notify, { now: NOW + 86400000, pauseMs: 0, log: () => {} });
		expect(again.notified).toBe(0);
		expect(notify).not.toHaveBeenCalled();

		// a newly reached level is announced, and the total counts the older unclaimed ones too
		stats.alice = { longestStreak: 40 };
		claimed.alice = ['on_fire_lev_1'];
		await bc.runReminders(db, notify, { now: NOW + 2 * 86400000, pauseMs: 0, log: () => {} });
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0][1]).toBe('You have 2 badges ready to claim, including On Fire level 2. Claim them on your Actifit profile.');
	});

	test('notifications switched off: nothing is remembered, so nothing is lost', async () => {
		const db = fakeDb({ authors: ['bob'], iso: ['bob'] });
		const off = jest.fn(async () => false);
		expect((await bc.runReminders(db, off, { now: NOW, pauseMs: 0, log: () => {} })).notified).toBe(0);
		expect(db.reminders).toEqual([]);
		const on = jest.fn(async () => true);
		expect((await bc.runReminders(db, on, { now: NOW, pauseMs: 0, log: () => {} })).notified).toBe(1);
	});

	test('a send that throws is forgotten again, and the run goes on', async () => {
		const db = fakeDb({ authors: ['amy', 'bob'], iso: ['amy', 'bob'] });
		const notify = jest.fn(async (user) => { if (user === 'amy') throw new Error('fcm'); return true; });
		const s = await bc.runReminders(db, notify, { now: NOW, pauseMs: 0, log: () => {} });
		expect(s.notified).toBe(1);
		expect(db.reminders.map((r) => r.user)).toEqual(['bob']);
	});

	test('the per-run cap leaves the rest for the next run', async () => {
		const db = fakeDb({ authors: ['amy', 'bob', 'cat'], iso: ['amy', 'bob', 'cat'] });
		const notify = jest.fn(async () => true);
		expect(await bc.runReminders(db, notify, { now: NOW, max: 2, pauseMs: 0, log: () => {} })).toMatchObject({ notified: 2, capped: true });
		expect(await bc.runReminders(db, notify, { now: NOW, max: 2, pauseMs: 0, log: () => {} })).toMatchObject({ notified: 1, capped: false });
		expect(notify.mock.calls.map((c) => c[0])).toEqual(['amy', 'bob', 'cat']);
	});

	test('one user failing does not stop the run', async () => {
		const db = fakeDb({ authors: ['amy', 'bob'], iso: ['amy', 'bob'] });
		badges.userStats.mockImplementation(async (d, user) => { if (user === 'amy') throw new Error('boom'); return zeroStats(); });
		const log = jest.fn();
		const s = await bc.runReminders(db, jest.fn(async () => true), { now: NOW, pauseMs: 0, log });
		expect(s).toMatchObject({ notified: 1, failed: 1 });
		expect(log).toHaveBeenCalledWith(expect.stringContaining('amy'));
	});
});

describe('claimableFor (the /badgeClaimable answer)', () => {
	afterEach(() => { jest.restoreAllMocks(); bc.resetForTests(); });
	test('first wave first, then the older badges, read per user', async () => {
		jest.spyOn(badges, 'userStats').mockResolvedValue(Object.assign(zeroStats(), { lifetimeSteps: 2000000 }));
		jest.spyOn(badges, 'claimedSet').mockResolvedValue(new Set());
		const db = fakeDb({ authors: [], rewarded: { zed: 31 }, charity: ['zed'] });
		const list = await bc.claimableFor(db, 'zed', { now: NOW });
		expect(list.map((b) => b.badge)).toEqual(['million_stepper_lev_1', 'rewarded_activity_lev_1', 'rewarded_activity_lev_2', 'charity_badge']);
	});
});

describe('rewardedVerdict: older activity levels go in order, under their exact name', () => {
	const P = 'rewarded_activity_lev_';
	test('level 1 needs only the reports', () => {
		expect(bc.rewardedVerdict(P + '1', 10, new Set())).toEqual({ ok: true });
		expect(bc.rewardedVerdict(P + '1', 9, new Set())).toEqual({ ok: false, reason: 'requirements' });
	});
	test('a higher level needs the one below held, even with the reports', () => {
		expect(bc.rewardedVerdict(P + '3', 200, new Set())).toEqual({ ok: false, reason: 'previous_level' });
		expect(bc.rewardedVerdict(P + '3', 200, new Set([P + '1']))).toEqual({ ok: false, reason: 'previous_level' });
		expect(bc.rewardedVerdict(P + '3', 200, new Set([P + '2']))).toEqual({ ok: true });
	});
	test('holding the level below is not enough without the reports', () => {
		expect(bc.rewardedVerdict(P + '4', 89, new Set([P + '3']))).toEqual({ ok: false, reason: 'requirements' });
		expect(bc.rewardedVerdict(P + '4', 90, new Set([P + '3']))).toEqual({ ok: true });
	});
	test.each(['01', '1x', ' 1', '1 ', '+1', '1.0', '0', '12', '', 'abc'])('name variant %p is refused', (suffix) => {
		expect(bc.rewardedVerdict(P + suffix, 5000, new Set([P + '1']))).toEqual({ ok: false, reason: 'unknown' });
	});
	test('prefixed names are refused', () => {
		expect(bc.rewardedVerdict('x' + P + '1', 5000, new Set())).toEqual({ ok: false, reason: 'unknown' });
	});
	test('a count given as a string is read as a number', () => {
		expect(bc.rewardedVerdict(P + '2', '30', new Set([P + '1']))).toEqual({ ok: true });
		expect(bc.rewardedVerdict(P + '2', 'x', new Set([P + '1']))).toEqual({ ok: false, reason: 'requirements' });
	});
	test('claiming the listed badges in list order always passes', () => {
		for (const [count, held] of [[200, []], [200, [P + '3']], [1080, [P + '5', P + '9']], [65, [P + '1']]]) {
			const claimed = new Set(held);
			for (const b of bc.legacyClaimable({ rewardedCount: count }, claimed)) {
				expect([b.badge, bc.rewardedVerdict(b.badge, count, claimed)]).toEqual([b.badge, { ok: true }]);
				claimed.add(b.badge);
			}
		}
	});
});
