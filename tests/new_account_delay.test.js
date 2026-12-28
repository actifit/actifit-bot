/**
 * new_account_delay.js: the age check, the creator review list, and the message.
 */
const nad = require('../new_account_delay');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-28T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString().slice(0, 19); // chain format, no zone

function fakeDb() {
	const rows = new Map();
	return {
		rows,
		collection: (name) => ({
			updateOne: jest.fn(async (q, u) => {
				expect(name).toBe(nad.REVIEWS);
				if (rows.has(q._id)) return { upsertedCount: 0 };
				rows.set(q._id, { _id: q._id, ...u.$setOnInsert });
				return { upsertedCount: 1 };
			}),
		}),
	};
}

const created = (user, creator, op = 'account_create') => [[0, { op: [op, { creator, new_account_name: user }] }]];

function checker(over = {}) {
	const db = fakeDb();
	const deps = {
		getDb: () => db,
		getConfig: () => ({}),
		getAccountCreated: jest.fn(async () => iso(NOW - 2 * DAY)),
		getFirstHistory: jest.fn(async (u) => created(u, 'maker')),
		isBanned: jest.fn(async (u) => u === 'banned.one'),
		log: jest.fn(),
		now: () => NOW,
		...over,
	};
	return { db, deps, c: nad.createChecker(deps) };
}
const settle = () => new Promise((r) => setImmediate(r));

describe('delayDays', () => {
	test('7 by default; 0 turns it off; a bad value keeps 7', () => {
		expect(nad.delayDays({})).toBe(7);
		expect(nad.delayDays(undefined)).toBe(7);
		expect(nad.delayDays({ new_account_delay_days: 0 })).toBe(0);
		expect(nad.delayDays({ new_account_delay_days: '3' })).toBe(3);
		expect(nad.delayDays({ new_account_delay_days: -1 })).toBe(7);
		expect(nad.delayDays({ new_account_delay_days: 'x' })).toBe(7);
		expect(nad.delayDays({ new_account_delay_days: '' })).toBe(7);
		// only real numbers: blanks, booleans, lists and absurd values keep 7
		for (const v of [' ', false, true, [], [3], {}, 1e9, Infinity, '1e9']) expect(nad.delayDays({ new_account_delay_days: v })).toBe(7);
		expect(nad.delayDays({ new_account_delay_days: 365 })).toBe(365);
	});
});

describe('check', () => {
	test('an account 7 days old or more passes; a younger one is refused until 7 days after creation', async () => {
		const { c, deps } = checker();
		deps.getAccountCreated.mockResolvedValueOnce(iso(NOW - 7 * DAY));
		expect(await c.check('old')).toEqual({ ok: true });
		const r = await c.check('young');
		expect(r.ok).toBe(false);
		expect(r.until.toISOString()).toBe(new Date(NOW + 5 * DAY).toISOString());
	});

	test('the chain format without a zone is read as UTC', async () => {
		const { c } = checker({ getAccountCreated: async () => iso(NOW - 7 * DAY + 1000) });
		expect((await c.check('u')).ok).toBe(false);
	});

	test('an unreadable creation time refuses (retryable), and is read again next time', async () => {
		const getAccountCreated = jest.fn().mockRejectedValueOnce(new Error('node down')).mockResolvedValueOnce('not a date').mockResolvedValue(iso(NOW - 30 * DAY));
		const { c } = checker({ getAccountCreated });
		expect(await c.check('u')).toEqual({ ok: false, unknown: true });
		expect(await c.check('u')).toEqual({ ok: false, unknown: true });
		expect(await c.check('u')).toEqual({ ok: true });
	});

	test('an account the node says does not exist refuses with notFound, and is read again next time', async () => {
		const getAccountCreated = jest.fn().mockRejectedValueOnce(Object.assign(new Error('account not found'), { notFound: true }))
			.mockResolvedValue(iso(NOW - 30 * DAY));
		const { c, deps } = checker({ getAccountCreated });
		expect(await c.check('u')).toEqual({ ok: false, unknown: true, notFound: true });
		expect(deps.log).not.toHaveBeenCalled(); // the caller says it
		expect(await c.check('u')).toEqual({ ok: true });
	});

	test('a creation time is read once per account', async () => {
		const { c, deps } = checker();
		await c.check('u');
		await c.check('u');
		expect(deps.getAccountCreated).toHaveBeenCalledTimes(1);
	});

	test('off (0 days): no lookup at all', async () => {
		const { c, deps } = checker({ getConfig: () => ({ new_account_delay_days: 0 }) });
		expect(await c.check('u')).toEqual({ ok: true });
		expect(deps.getAccountCreated).not.toHaveBeenCalled();
		expect(deps.getFirstHistory).not.toHaveBeenCalled();
	});
});

describe('accounts created by a banned account are listed for review', () => {
	test('a creator banned later is seen on a later check (its history read once); an answer with no creation op is read again', async () => {
		let bannedNow = false;
		const getFirstHistory = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce([]).mockImplementation(async (u) => created(u, 'late.one'));
		const { c, db } = checker({ getFirstHistory, isBanned: jest.fn(async () => bannedNow) });
		for (let i = 0; i < 3; i++) { await c.check('kid4'); await settle(); }
		expect(getFirstHistory).toHaveBeenCalledTimes(3);
		expect(db.rows.size).toBe(0);
		bannedNow = true;
		await c.check('kid4');
		await settle();
		expect(db.rows.get('kid4')).toMatchObject({ creator: 'late.one', status: 'open' });
		expect(getFirstHistory).toHaveBeenCalledTimes(3);
	});

	test('a young account made by a banned account is listed once, with its creator', async () => {
		const { c, db, deps } = checker({ getFirstHistory: jest.fn(async (u) => created(u, 'banned.one', 'create_claimed_account')) });
		expect((await c.check('kid1')).ok).toBe(false);
		await settle();
		expect(db.rows.get('kid1')).toMatchObject({ user: 'kid1', creator: 'banned.one', reason: 'created_by_banned', status: 'open',
			created_at: new Date(Date.parse(iso(NOW - 2 * DAY) + 'Z')) });
		await c.check('kid1');
		await settle();
		expect(deps.getFirstHistory).toHaveBeenCalledTimes(1);
	});

	test('an account made by anyone else is not listed', async () => {
		const { c, db } = checker();
		await c.check('kid2');
		await settle();
		expect(db.rows.size).toBe(0);
	});

	test('an old account is never looked at', async () => {
		const { c, deps } = checker({ getAccountCreated: async () => iso(NOW - 90 * DAY) });
		await c.check('old');
		await settle();
		expect(deps.getFirstHistory).not.toHaveBeenCalled();
	});

	test('a failed history read does not change the answer and is tried again next time', async () => {
		const getFirstHistory = jest.fn().mockRejectedValueOnce(new Error('node down')).mockImplementation(async (u) => created(u, 'banned.one'));
		const { c, db } = checker({ getFirstHistory });
		expect((await c.check('kid3')).ok).toBe(false);
		await settle();
		expect(db.rows.size).toBe(0);
		await c.check('kid3');
		await settle();
		expect(db.rows.get('kid3')).toMatchObject({ creator: 'banned.one' });
	});

	test('creatorFrom reads only a creation op for that account', () => {
		expect(nad.creatorFrom(created('a', 'm'), 'a')).toBe('m');
		expect(nad.creatorFrom(created('a', 'm', 'account_create_with_delegation'), 'a')).toBe('m');
		expect(nad.creatorFrom(created('other', 'm'), 'a')).toBeNull();
		expect(nad.creatorFrom([[0, { op: ['transfer', { from: 'm', to: 'a' }] }]], 'a')).toBeNull();
		expect(nad.creatorFrom(null, 'a')).toBeNull();
	});
});

describe('chainLookups', () => {
	test('a node that never answers is given up after the timeout', async () => {
		const l = nad.chainLookups(() => new Promise(() => {}), { timeoutMs: 20 });
		await expect(l.getAccountCreated('a')).rejects.toThrow(/timed out/);
		await expect(l.getFirstHistory('a')).rejects.toThrow(/timed out/);
	});

	test('reads get_accounts and the first history entries', async () => {
		const call = jest.fn(async (m) => (m === 'get_accounts' ? [{ name: 'a', created: '2026-12-28T01:09:21' }] : created('a', 'm')));
		const l = nad.chainLookups(call);
		expect(await l.getAccountCreated('a')).toBe('2026-12-28T01:09:21Z');
		expect(call).toHaveBeenCalledWith('get_accounts', [['a']]);
		await l.getFirstHistory('a');
		expect(call).toHaveBeenCalledWith('get_account_history', ['a', 0, 1]);
		await expect(nad.chainLookups(async () => []).getAccountCreated('x')).rejects.toMatchObject({ message: 'account not found', notFound: true });
	});

	test('the oldest accounts are read', async () => {
		const l = nad.chainLookups(async () => [{ name: 'x', created: '2016-03-24T16:05:00' }]);
		expect(await l.getAccountCreated('x')).toBe('2016-03-24T16:05:00Z');
	});

	test('only an empty list is "not found"; no list, another account or no created time is a failed read', async () => {
		for (const answer of [null, undefined, {}, [null], [{}], [{ name: 'x', created: '' }], [{ name: 'x', created: '0' }], [{ name: 'x', created: '1' }],
			[{ name: 'x', created: 1451606400 }], [{ name: 'x', created: '1970-01-01T00:00:00' }], [{ name: 'x', created: '2016-03-23T23:59:59' }],
			[{ name: 'x', created: '2020-13-01T00:00:00' }], [{ name: 'x', created: '2020-01-01' }], [{ name: 'y', created: '2020-01-01T00:00:00' }]]) {
			const err = await nad.chainLookups(async () => answer).getAccountCreated('x').catch((e) => e);
			expect(err).toBeInstanceOf(Error);
			expect(err.notFound).toBeUndefined();
		}
	});
});

test('refusalMessage names the UTC time rounded up to the minute, or asks to retry', () => {
	expect(nad.refusalMessage({ ok: false, until: new Date('2027-01-04T01:09:21Z') }, 'move AFIT to Hive-Engine'))
		.toBe('New accounts can move AFIT to Hive-Engine from 2027-01-04 01:10 UTC.');
	expect(nad.refusalMessage({ ok: false, until: new Date('2027-01-04T01:09:00Z') }, 'x')).toMatch(/01:09 UTC/);
	expect(nad.refusalMessage({ ok: false, unknown: true }, 'x')).toMatch(/try again later/);
});
