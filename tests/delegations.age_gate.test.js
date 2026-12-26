/**
 * Age assurance (18+) in the reward runs (delegations.js): flagged accounts are SKIPPED
 * (count logged, never names), nothing else changes. Uses tests/test-config.json for
 * config.json, and a real MongoDB (set MONGO_TEST_URI) for the delegator rewards.
 */

const path = require('path');
const os = require('os');

// the weekly HIVE/HBD file is written with fs.writeFile: captured here, never written to disk.
// `onDisk` stands for the files already there (existsSync, and the 'wx' flag); `failWrite`
// makes the next write fail.
const written = [];
const onDisk = new Set();
let failWrite = null;
// a name another process creates between the name check and the write
let createdMeanwhile = null;
const isRewardsFile = (name) => /rewards\d{4}-\d{2}-\d{2}(-\d+)?\.json$/.test(String(name));
for (const m of ['node:fs', 'fs']) {
	jest.doMock(m, () => {
		const actual = jest.requireActual('fs');
		return {
			...actual,
			existsSync: jest.fn((p) => (isRewardsFile(p) ? onDisk.has(p) : actual.existsSync(p))),
			writeFile: jest.fn((name, data, opts, cb) => {
				if (typeof opts === 'function') { cb = opts; opts = {}; }
				if (failWrite) { const e = failWrite; failWrite = null; return cb(e); }
				if (createdMeanwhile && createdMeanwhile.has(name)) { createdMeanwhile.delete(name); onDisk.add(name); }
				if (opts && opts.flag === 'wx' && onDisk.has(name)) { const e = new Error('EEXIST: file already exists'); e.code = 'EEXIST'; return cb(e); }
				onDisk.add(name);
				written.push({ name, data, opts });
				cb(null);
			}),
			readFileSync: jest.fn((p, o) => (path.basename(p) === 'config.json'
				? actual.readFileSync(path.join(__dirname, 'test-config.json'), o)
				: actual.readFileSync(p, o))),
		};
	});
}
jest.doMock('firebase-admin', () => ({ initializeApp: jest.fn(), credential: { cert: jest.fn() }, messaging: jest.fn(() => ({})) }));
jest.doMock('web3', () => { const W = jest.fn(() => ({ eth: { Contract: jest.fn(() => ({ methods: {} })), accounts: { wallet: { add: jest.fn(), create: jest.fn() } } }, utils: {} })); W.Web3 = W; return W; });
jest.doMock('sscjs', () => jest.fn(() => ({ find: jest.fn(() => Promise.resolve([])) })));

const dhive = require('@hiveio/dhive');
const { ObjectId } = require('mongodb');
const { createMockDb } = require('./helpers/mock-db');
const utils = require('../utils');
const d = require('../delegations');
const ag = require('../age_gate');

const MONGO_URI = process.env.MONGO_TEST_URI;

(MONGO_URI ? describe : describe.skip)('daily delegator AFIT rewards skip flagged accounts', () => {
	const { MongoClient } = jest.requireActual('mongodb');
	const TRX = 'hive_delegation_transactions';
	const ACT = 'hive_active_delegations';
	const longAgo = new Date('2025-01-01T00:00:00Z');
	const start = new Date('2026-10-20T00:00:00Z');
	const end = new Date('2026-10-22T00:00:00Z');
	let client, db, chainHp, logs;
	const fakeNode = { database: { call: async (m, [delegator, delegatee]) => {
		const hp = chainHp[delegator] || 0;
		return hp > 0 ? [{ delegator, delegatee, vesting_shares: hp.toFixed(6) + ' VESTS' }] : [];
	} } };

	beforeAll(async () => {
		client = await new MongoClient(MONGO_URI).connect();
		db = client.db('deleg_age_test_' + Date.now());
		d.__setTestDb(db);
	});
	afterAll(async () => { if (db) await db.dropDatabase(); if (client) await client.close(); });
	beforeEach(async () => {
		await db.dropDatabase();
		onDisk.clear();
		written.length = 0;
		failWrite = null;
		createdMeanwhile = null;
		d.__setChainTotals(1, 1);
		chainHp = { alice: 1000, kid: 500, bob: 200 };
		const rows = [['alice', 1000], ['kid', 500], ['bob', 200]];
		await db.collection(TRX).insertMany(rows.map(([delegator, steem_power]) => ({ delegator, steem_power, tx_date: longAgo, vesting_shares: steem_power + ' VESTS' })));
		await db.collection(ACT).insertMany(rows.map(([delegator, steem_power]) => ({ _id: delegator, delegator, steem_power, tx_date: longAgo })));
		await db.collection(ag.COLLECTION).insertOne({ _id: 'kid', under18: true, seen_at: new Date().toISOString(), source: 'app_signal' });
		jest.spyOn(utils, 'rewardCap').mockReturnValue(1600 / 2); // 2 days x 800 = 1600 < 1700 HP: multiplier < 1
		logs = [];
		jest.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
	});
	afterEach(() => { jest.restoreAllMocks(); delete utils.getConfig().age_gate_enabled; });

	test('the flagged delegator is skipped; the others get exactly what they would have', async () => {
		const r = await d.computeDelegationRewards('HIVE', fakeNode, TRX, ACT, start, end, 2);
		const by = Object.fromEntries(r.rows.map((x) => [x.orig_account, x.token_count]));
		expect(by.kid).toBeUndefined();
		// multiplier from ALL chain HP (1700), so nobody else's share moves
		expect(r.multiplier).toBeCloseTo(800 / 1700, 6);
		expect(by.alice).toBeCloseTo(+(2000 * 800 / 1700).toFixed(3), 3);
		expect(by.bob).toBeCloseTo(+(400 * 800 / 1700).toFixed(3), 3);
		expect(logs).toContain('delegator rewards: skipped 1 age-restricted account(s)');
		expect(logs.join('\n')).not.toMatch(/\bkid\b.*age|age.*\bkid\b/);
		// nothing deleted, moved or written for the flagged account
		expect(await db.collection('token_transactions').countDocuments({})).toBe(0);
		expect(await db.collection(ag.COLLECTION).countDocuments({ _id: 'kid' })).toBe(1);
	});

	test('a flagged ALT beneficiary is skipped too', async () => {
		const alt = d.ALT_BENEFICIARIES.find((a) => a.reward_benefit === '1');
		if (!alt) return; // the pinned list has no AFIT redirect
		chainHp[alt.delegator] = 300;
		await db.collection(TRX).insertOne({ delegator: alt.delegator, steem_power: 300, tx_date: longAgo, vesting_shares: '300 VESTS' });
		await db.collection(ACT).insertOne({ _id: alt.delegator, delegator: alt.delegator, steem_power: 300, tx_date: longAgo });
		await db.collection(ag.COLLECTION).insertOne({ _id: alt.alt_account, under18: true });
		const r = await d.computeDelegationRewards('HIVE', fakeNode, TRX, ACT, start, end, 2);
		expect(r.rows.map((x) => x.orig_account)).not.toContain(alt.delegator);
	});

	test('weekly HIVE/HBD file: the flagged payee is skipped, the others get exactly what they would have', async () => {
		const start = new Date('2026-10-19T00:00:00Z');
		const ts = (d) => new Date(d).toISOString().slice(0, 19);
		const node = {
			database: {
				getDynamicGlobalProperties: async () => ({ total_vesting_fund_hive: '1.000 HIVE', total_vesting_shares: '1.000000 VESTS' }),
				call: async (method, params) => {
					if (method === 'get_vesting_delegations') return fakeNode.database.call(method, params);
					// oldest first, as the node answers: one benefactor reward in the week, one older entry
					return [
						[1, { timestamp: ts(start.getTime() - 30 * 86400000), op: ['transfer', {}] }],
						[2, { timestamp: ts(start.getTime() - 3 * 86400000), op: ['comment_benefactor_reward', { vesting_payout: '100.000000 VESTS', hive_payout: '0.000 HIVE', hbd_payout: '10.000 HBD' }] }],
					];
				},
			},
		};
		const run = async () => {
			written.length = 0;
			await d.processSteemRewards('HIVE', 1000, node, null, TRX, ACT, start);
			expect(written).toHaveLength(1);
			return JSON.parse(written[0].data);
		};
		utils.getConfig().age_gate_enabled = false;
		const all = await run();
		delete utils.getConfig().age_gate_enabled;
		// the file's record lists everyone: dropped here, so kid reads as not paid this week
		expect(await db.collection(ag.WEEKLY_PAYEES).countDocuments({})).toBe(3);
		await db.collection(ag.WEEKLY_PAYEES).deleteMany({});
		const gated = await run();
		expect(all.map((r) => r.user).sort()).toEqual(['alice', 'bob', 'kid']);
		expect(all.find((r) => r.user === 'alice').steem).toBeGreaterThan(0);
		const byUser = (a, b) => a.user.localeCompare(b.user);
		// row order varies between runs (equal amounts): compare sorted by user
		expect([...gated].sort(byUser)).toEqual(all.filter((r) => r.user !== 'kid').sort(byUser));
		expect(logs).toContain('weekly file: skipped 1 age-restricted account(s)');
		// what kid would have been paid is held (HIVE and HBD), once across reruns
		const kid = all.find((r) => r.user === 'kid');
		await run();
		const held = await db.collection(ag.HELD_COLLECTION).find({}).sort({ _id: 1 }).toArray();
		// keyed on the run's start (a Monday), not on the day it ran
		const day = '2026-10-19';
		expect(held.map((h) => [h._id, h.user, h.kind, h.amount, h.currency, h.status])).toEqual([
			['weekly_reward:HIVE:' + day + ':kid:HBD', 'kid', 'weekly_delegation_reward', kid.sbd, 'HBD', 'held'],
			['weekly_reward:HIVE:' + day + ':kid:HIVE', 'kid', 'weekly_delegation_reward', kid.steem, 'HIVE', 'held'],
		].filter((h) => h[3] > 0));
		expect(held.length).toBeGreaterThan(0);
		expect(held[0].ref).toEqual({ chain: 'HIVE', date: day, orig_account: 'kid' });
	});

	test('weekly file: an opted-out flagged delegator has nothing held (it would not have been paid)', async () => {
		const node = { database: {
			getDynamicGlobalProperties: async () => ({ total_vesting_fund_hive: '1.000 HIVE', total_vesting_shares: '1.000000 VESTS' }),
			call: async (method, params) => (method === 'get_vesting_delegations' ? fakeNode.database.call(method, params)
				// oldest first, as the node answers; the older entry ends the history walk
				: [[1, { timestamp: '2026-09-22T00:00:00', op: ['transfer', {}] }],
					[2, { timestamp: '2026-10-16T00:00:00', op: ['comment_benefactor_reward', { vesting_payout: '100.000000 VESTS', hive_payout: '0.000 HIVE', hbd_payout: '10.000 HBD' }] }]]),
		} };
		const run = () => d.processSteemRewards('HIVE', 1000, node, null, TRX, ACT, new Date('2026-10-19T00:00:00Z'));
		// not opted out: something is held (so the check below is not empty)
		await run();
		expect(await db.collection(ag.HELD_COLLECTION).countDocuments({})).toBeGreaterThan(0);
		await db.collection(ag.HELD_COLLECTION).deleteMany({});
		const cfg = utils.getConfig();
		const before = cfg.exclude_rewards;
		cfg.exclude_rewards = [...(before || []), 'kid'];
		try {
			await run();
		} finally { cfg.exclude_rewards = before; }
		expect(await db.collection(ag.HELD_COLLECTION).countDocuments({})).toBe(0);
	});

	test('daily AFIT: what the flagged delegator would have been paid is held once across reruns; nobody pays it', async () => {
		utils.getConfig().age_gate_enabled = false;
		const all = await d.computeDelegationRewards('HIVE', fakeNode, TRX, ACT, start, end, 2);
		delete utils.getConfig().age_gate_enabled;
		const kidWould = all.rows.find((x) => x.orig_account === 'kid').token_count;
		const r = await d.processTokenRewards('HIVE', fakeNode, null, TRX, ACT, start, end, 2);
		await d.processTokenRewards('HIVE', fakeNode, null, TRX, ACT, start, end, 2);
		expect(r.held).toHaveLength(1);
		const held = await db.collection(ag.HELD_COLLECTION).find({}).toArray();
		expect(held).toEqual([expect.objectContaining({ _id: 'delegation_reward:HIVE:2026-10-22:kid', user: 'kid', kind: 'delegation_reward',
			amount: kidWould, currency: 'AFIT', status: 'held', ref: { chain: 'HIVE', date: '2026-10-22', orig_account: 'kid' } })]);
		expect(await db.collection('token_transactions').countDocuments({ user: 'kid' })).toBe(0);
		expect(await db.collection('token_transactions').countDocuments({ user: 'alice' })).toBe(1);
	});

	const weeklyNode = { database: {
		getDynamicGlobalProperties: async () => ({ total_vesting_fund_hive: '1.000 HIVE', total_vesting_shares: '1.000000 VESTS' }),
		call: async (method, params) => (method === 'get_vesting_delegations' ? fakeNode.database.call(method, params)
			: [[1, { timestamp: '2026-09-22T00:00:00', op: ['transfer', {}] }],
				[2, { timestamp: '2026-10-16T00:00:00', op: ['comment_benefactor_reward', { vesting_payout: '100.000000 VESTS', hive_payout: '0.000 HIVE', hbd_payout: '10.000 HBD' }] }]]),
	} };
	const MONDAY = new Date('2026-10-19T00:00:00Z');
	const weekly = async () => {
		written.length = 0;
		await d.processSteemRewards('HIVE', 1000, weeklyNode, null, TRX, ACT, MONDAY);
		return JSON.parse(written[0].data).map((r) => r.user).sort();
	};
	const unflag = () => ag.clearFlag(db, 'kid', { by: 'helper', source: ag.SUPPORT_SOURCE });
	const heldRows = async () => (await db.collection(ag.HELD_COLLECTION).find({}).sort({ _id: 1 }).toArray());

	test('weekly file rerun: listed in this week\'s file, then flagged: held with a note naming that file; held, then cleared: left out of the file', async () => {
		await unflag();
		expect(await weekly()).toEqual(['alice', 'bob', 'kid']);
		const first = written[0].name;
		const listedRow = await db.collection(ag.WEEKLY_PAYEES).findOne({ _id: ag.weeklyPayeeId('HIVE', '2026-10-19', 'kid') });
		expect(listedRow).toMatchObject({ user: 'kid', orig_account: 'kid', week: '2026-10-19', file: first, host: os.hostname() });
		await ag.flag(db, 'kid');
		expect(await weekly()).toEqual(['alice', 'bob']);
		// a rerun the same day writes a new file; the first one is kept
		expect(written[0].name).not.toBe(first);
		expect(onDisk.has(first)).toBe(true);
		const note = 'listed by an earlier run in ' + first + ' on ' + listedRow.listed_at.slice(0, 10) + ' (host ' + os.hostname()
			+ '); pay unless the file that was actually PAID (the local run\'s) contains them';
		expect((await heldRows()).map((h) => [h._id, h.note])).toEqual([
			['weekly_reward:HIVE:2026-10-19:kid:HBD', note], ['weekly_reward:HIVE:2026-10-19:kid:HIVE', note]]);
		// a new week's record is not this one: held without a note, then the clear does not put kid back in
		await db.collection(ag.HELD_COLLECTION).deleteMany({});
		await db.collection(ag.WEEKLY_PAYEES).deleteMany({});
		expect(await weekly()).toEqual(['alice', 'bob']);
		expect((await heldRows()).map((h) => h.note)).toEqual([undefined, undefined]);
		await unflag();
		expect(await weekly()).toEqual(['alice', 'bob']);
		expect(logs).toContain('weekly file: left out 1 delegator(s) with a held item');
		expect(await db.collection(ag.WEEKLY_PAYEES).countDocuments({ orig_account: 'kid' })).toBe(0);
	});

	test('weekly file: only HBD held (a write that stopped part-way): left out, and the HIVE item is held too', async () => {
		await unflag();
		await ag.holdReward(db, { id: 'weekly_reward:HIVE:2026-10-19:kid:HBD', user: 'kid', kind: 'weekly_delegation_reward', amount: 1, currency: 'HBD',
			ref: { chain: 'HIVE', date: '2026-10-19', orig_account: 'kid' } });
		expect(await weekly()).toEqual(['alice', 'bob']);
		expect(logs).toContain('weekly file: left out 1 delegator(s) with a held item');
		const held = await heldRows();
		expect(held.map((h) => [h._id, h.user, h.currency])).toEqual([
			['weekly_reward:HIVE:2026-10-19:kid:HBD', 'kid', 'HBD'], ['weekly_reward:HIVE:2026-10-19:kid:HIVE', 'kid', 'HIVE']]);
		expect(held[1].amount).toBeGreaterThan(0);
		expect(held[0].amount).toBe(1); // the item already there is not changed
	});

	test('weekly file: a held write is retried; three failures stop before the record and the file', async () => {
		d.__setHoldRetryMs(1);
		const real = ag.holdRewards;
		let fails = 2;
		const spy = jest.spyOn(ag, 'holdRewards').mockImplementation(async (...a) => { if (fails-- > 0) throw new Error('db down'); return real(...a); });
		try {
			expect(await weekly()).toEqual(['alice', 'bob']);
			expect(spy).toHaveBeenCalledTimes(3);
			expect((await heldRows()).length).toBe(2);
			await db.collection(ag.HELD_COLLECTION).deleteMany({});
			await db.collection(ag.WEEKLY_PAYEES).deleteMany({});
			fails = 3;
			spy.mockClear();
			written.length = 0;
			await expect(d.processSteemRewards('HIVE', 1000, weeklyNode, null, TRX, ACT, MONDAY)).rejects.toThrow('db down');
			expect(spy).toHaveBeenCalledTimes(3);
			expect(written).toHaveLength(0);
			expect(await db.collection(ag.WEEKLY_PAYEES).countDocuments({})).toBe(0);
		} finally { d.__setHoldRetryMs(500); }
	});

	test('weekly file: a held write that the DB rejects is retried; three failures stop before the record and the file', async () => {
		d.__setHoldRetryMs(1);
		const { Collection } = jest.requireActual('mongodb');
		const realBulk = Collection.prototype.bulkWrite;
		let calls = 0;
		const spy = jest.spyOn(Collection.prototype, 'bulkWrite').mockImplementation(function (...a) {
			if (this.collectionName === ag.HELD_COLLECTION) { calls++; return Promise.reject(new Error('held db down')); }
			return realBulk.apply(this, a);
		});
		try {
			await expect(d.processSteemRewards('HIVE', 1000, weeklyNode, null, TRX, ACT, MONDAY)).rejects.toThrow('held db down');
			expect(calls).toBe(3);
			expect(written).toHaveLength(0);
			expect(await db.collection(ag.WEEKLY_PAYEES).countDocuments({})).toBe(0);
			// the daily AFIT run: nothing paid
			calls = 0;
			await expect(d.processTokenRewards('HIVE', fakeNode, null, TRX, ACT, start, end, 2)).rejects.toThrow('held db down');
			expect(calls).toBe(3);
			expect(await db.collection('token_transactions').countDocuments({})).toBe(0);
		} finally { spy.mockRestore(); d.__setHoldRetryMs(500); }
		expect(await db.collection(ag.HELD_COLLECTION).countDocuments({})).toBe(0);
	});

	test('weekly file: the record write is retried; three failures stop before the file', async () => {
		d.__setHoldRetryMs(1);
		const { Collection } = jest.requireActual('mongodb');
		const realBulk = Collection.prototype.bulkWrite;
		let fails = 2;
		const spy = jest.spyOn(Collection.prototype, 'bulkWrite').mockImplementation(function (...a) {
			if (this.collectionName === ag.WEEKLY_PAYEES && fails-- > 0) return Promise.reject(new Error('db down'));
			return realBulk.apply(this, a);
		});
		try {
			expect(await weekly()).toEqual(['alice', 'bob']);
			expect(await db.collection(ag.WEEKLY_PAYEES).countDocuments({})).toBe(2);
			await db.collection(ag.WEEKLY_PAYEES).deleteMany({});
			fails = 3;
			written.length = 0;
			await expect(d.processSteemRewards('HIVE', 1000, weeklyNode, null, TRX, ACT, MONDAY)).rejects.toThrow('db down');
			expect(written).toHaveLength(0);
		} finally { spy.mockRestore(); d.__setHoldRetryMs(500); }
	});

	test('weekly file: a failed file write fails the run', async () => {
		failWrite = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
		await expect(d.processSteemRewards('HIVE', 1000, weeklyNode, null, TRX, ACT, MONDAY)).rejects.toThrow('ENOSPC');
	});

	test('weekly file: an earlier file of the same day is never replaced', async () => {
		await weekly();
		const first = written[0].name;
		expect(first).toMatch(/^HIVErewards\d{4}-\d{2}-\d{2}\.json$/);
		expect(written[0].opts).toEqual({ flag: 'wx' });
		expect(logs.join('\n')).not.toMatch(/earlier file/);
		await weekly();
		expect(written[0].name).toBe(first.replace('.json', '-2.json'));
		expect(logs).toContain('weekly file: WARNING an earlier file of the same day exists (' + first + '), kept as it is; pay ONLY the file named in the last "fileName:" line');
		await weekly();
		expect(written[0].name).toBe(first.replace('.json', '-3.json'));
		expect(logs).toContain('weekly file: WARNING an earlier file of the same day exists (' + first.replace('.json', '-2.json') + '), kept as it is; pay ONLY the file named in the last "fileName:" line');
	});

	test('weekly file: a name created by someone else after it was chosen: the next free name is used, and the record follows it', async () => {
		await unflag();
		const today = 'HIVErewards' + new Date().toISOString().slice(0, 10);
		createdMeanwhile = new Set([today + '.json', today + '-2.json']);
		expect(await weekly()).toEqual(['alice', 'bob', 'kid']);
		expect(written[0].name).toBe(today + '-3.json');
		expect(written[0].opts).toEqual({ flag: 'wx' });
		const fileLines = logs.filter((l) => l.startsWith('fileName:'));
		expect(fileLines[fileLines.length - 1]).toBe('fileName:' + today + '-3.json');
		expect((await db.collection(ag.WEEKLY_PAYEES).find({}).toArray()).map((r) => r.file)).toEqual([today + '-3.json', today + '-3.json', today + '-3.json']);
		// bounded: every name taken meanwhile fails the run after the last one
		onDisk.clear();
		createdMeanwhile = new Set(Array.from({ length: 50 }, (_, i) => today + (i ? '-' + (i + 1) : '') + '.json'));
		written.length = 0;
		await expect(d.processSteemRewards('HIVE', 1000, weeklyNode, null, TRX, ACT, MONDAY)).rejects.toThrow(/no free file name/);
		expect(written).toHaveLength(0);
	});

	test('weekly file: a start that is not a Monday (UTC) is refused, nothing written or held', async () => {
		for (const day of ['2026-10-22T00:00:00Z', '2026-10-18T23:00:00Z', '2026-10-20T00:00:00Z']) {
			await expect(d.processSteemRewards('HIVE', 1000, weeklyNode, null, TRX, ACT, new Date(day))).rejects.toThrow(/is not a Monday/);
			await expect(d.processSteemRewards('HIVE', 1000, weeklyNode, null, TRX, ACT, new Date(day))).rejects.toThrow(
				'Run again on Monday after 00:00 UTC (02:00 Beirut in winter, 03:00 in summer).');
		}
		expect(written).toHaveLength(0);
		expect(await db.collection(ag.HELD_COLLECTION).countDocuments({})).toBe(0);
	});

	test('weekly file: a flagged delegator with an alt account: the held items name the alt as payee, the delegator in ref', async () => {
		const alt = d.ALT_BENEFICIARIES.find((a) => a.steem_reward_benefit === '1' && !d.ALT_BENEFICIARIES.some((b) => b.delegator === a.delegator && b !== a));
		chainHp[alt.delegator] = 300;
		await db.collection(TRX).insertOne({ delegator: alt.delegator, steem_power: 300, tx_date: longAgo, vesting_shares: '300 VESTS' });
		await db.collection(ACT).insertOne({ _id: alt.delegator, delegator: alt.delegator, steem_power: 300, tx_date: longAgo });
		await ag.flag(db, alt.delegator);
		const users = await weekly();
		expect(users).not.toContain(alt.alt_account);
		const held = (await heldRows()).filter((h) => h.ref.orig_account === alt.delegator);
		expect(held.map((h) => [h._id, h.user, h.currency])).toEqual([
			['weekly_reward:HIVE:2026-10-19:' + alt.delegator + ':HBD', alt.alt_account, 'HBD'],
			['weekly_reward:HIVE:2026-10-19:' + alt.delegator + ':HIVE', alt.alt_account, 'HIVE']]);
		expect((await ag.heldRewards(db, alt.alt_account)).length).toBe(2);
	});

	test('daily AFIT rerun the same day: paid, then flagged: nothing held, the row stays', async () => {
		await unflag();
		await d.processTokenRewards('HIVE', fakeNode, null, TRX, ACT, start, end, 2);
		expect(await db.collection('token_transactions').countDocuments({ orig_account: 'kid' })).toBe(1);
		await ag.flag(db, 'kid');
		const r = await d.processTokenRewards('HIVE', fakeNode, null, TRX, ACT, start, end, 2);
		expect(r.held).toHaveLength(1); // computed, but its payout record shows it paid
		expect(await db.collection(ag.HELD_COLLECTION).countDocuments({})).toBe(0);
		expect(await db.collection('token_transactions').countDocuments({ orig_account: 'kid' })).toBe(1);
	});

	test('daily AFIT rerun the same day: held, then cleared: the reward is left out (support pays it by hand)', async () => {
		await d.processTokenRewards('HIVE', fakeNode, null, TRX, ACT, start, end, 2);
		await unflag();
		const r = await d.processTokenRewards('HIVE', fakeNode, null, TRX, ACT, start, end, 2);
		expect(r.rows.map((x) => x.orig_account)).toContain('kid');
		expect(await db.collection('token_transactions').countDocuments({ orig_account: 'kid' })).toBe(0);
		expect(await db.collection('token_transactions').countDocuments({ orig_account: 'alice' })).toBe(1);
		expect(logs).toContain('delegator rewards: left out 1 reward(s) with a held item');
		expect(await db.collection(ag.HELD_COLLECTION).findOne({ _id: d.delegationHeldId('HIVE', '2026-10-22', 'kid') })).toMatchObject({ status: 'held' });
	});

	test('a failed held write is retried; three failures stop the day before anything is paid', async () => {
		d.__setHoldRetryMs(1);
		const real = ag.holdReward;
		let fails = 2;
		const spy = jest.spyOn(ag, 'holdReward').mockImplementation(async (...a) => { if (fails-- > 0) throw new Error('db down'); return real(...a); });
		await d.processTokenRewards('HIVE', fakeNode, null, TRX, ACT, start, end, 2);
		expect(spy).toHaveBeenCalledTimes(3);
		expect(await db.collection(ag.HELD_COLLECTION).countDocuments({})).toBe(1);
		expect(await db.collection('token_transactions').countDocuments({ orig_account: 'alice' })).toBe(1);
		await db.dropDatabase();
		await db.collection(ag.COLLECTION).insertOne({ _id: 'kid', under18: true, source: 'app_signal' });
		const rows = [['alice', 1000], ['kid', 500], ['bob', 200]];
		await db.collection(TRX).insertMany(rows.map(([delegator, steem_power]) => ({ delegator, steem_power, tx_date: longAgo, vesting_shares: steem_power + ' VESTS' })));
		await db.collection(ACT).insertMany(rows.map(([delegator, steem_power]) => ({ _id: delegator, delegator, steem_power, tx_date: longAgo })));
		fails = 3;
		spy.mockClear();
		await expect(d.processTokenRewards('HIVE', fakeNode, null, TRX, ACT, start, end, 2)).rejects.toThrow('db down');
		expect(spy).toHaveBeenCalledTimes(3);
		expect(await db.collection('token_transactions').countDocuments({})).toBe(0);
		d.__setHoldRetryMs(500);
	});

	test('age_gate_enabled: false pays the flagged account as before', async () => {
		utils.getConfig().age_gate_enabled = false;
		const r = await d.computeDelegationRewards('HIVE', fakeNode, TRX, ACT, start, end, 2);
		expect(r.rows.map((x) => x.orig_account).sort()).toEqual(['alice', 'bob', 'kid']);
	});
});

describe('runRewardJobs: the daily AFIT run and the weekly file', () => {
	let logs;
	beforeEach(() => { logs = []; jest.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); }); });
	afterEach(() => jest.restoreAllMocks());
	const fail = (msg) => async () => { throw new Error(msg); };

	test('a failed daily run is logged at once, the weekly file still runs, then the daily error is thrown', async () => {
		const weekly = jest.fn(async () => {});
		await expect(d.runRewardJobs(fail('afit down'), weekly)).rejects.toThrow('afit down');
		expect(weekly).toHaveBeenCalledTimes(1);
		expect(logs).toContain('daily AFIT rewards failed: afit down');
	});

	test('both fail: the error names both', async () => {
		await expect(d.runRewardJobs(fail('afit down'), fail('file down'))).rejects.toThrow('daily AFIT rewards failed: afit down; weekly file failed: file down');
		expect(logs).toContain('daily AFIT rewards failed: afit down');
	});

	test('only the weekly file fails: its own error; none fails: no error', async () => {
		const daily = jest.fn(async () => {});
		await expect(d.runRewardJobs(daily, fail('file down'))).rejects.toThrow(/^file down$/);
		await expect(d.runRewardJobs(daily, null)).resolves.toBeUndefined();
		await expect(d.runRewardJobs(null, async () => {})).resolves.toBeUndefined();
		expect(daily).toHaveBeenCalledTimes(2);
	});
});

describe('daily AFIT -> Hive-Engine move skips flagged accounts (order left as it is)', () => {
	const KEY = dhive.PrivateKey.fromSeed('age-gate-afit-move').toString();
	const CONFIG = { account: 'actifit', active_key: KEY, max_afit_to_se_day: 5000, free_movable_afit_day: 300, afitx_afit_move_ratio: 100, afit_powerdown_days: 7 };

	test('the flagged account is skipped and nothing is sent for it', async () => {
		const db = createMockDb();
		d.__setTestDb(db);
		db.collection('user_tokens').__seed([{ _id: 'kid', user: 'kid', tokens: 1000 }]);
		const order = { _id: new ObjectId(), user: 'kid', daily_afit_transfer: 100, date: new Date() };
		db.collection('powering_down_he').__seed([order]);
		db.collection(ag.COLLECTION).__seed([{ _id: 'kid', under18: true }]);
		const hsc = { findOne: jest.fn(async () => ({ balance: '10000' })), getTransactionInfo: jest.fn(async () => null) };
		const hiveClient = new dhive.Client('http://127.0.0.1:1');
		hiveClient.broadcast.send = jest.fn(async () => ({ id: 'x' }));
		const spy = jest.spyOn(console, 'log').mockImplementation(() => {});
		try {
			const out = await d.processAfitMoves(true, { config: CONFIG, hsc, ssc: null, hiveClient, sleep: async () => {}, gapMs: 0, resolveOpts: { now: () => 0, attempts: 1 } });
			expect(out.sent).toBe(0);
			expect(out.skipped).toBe(1);
			expect(hiveClient.broadcast.send).not.toHaveBeenCalled();
			expect(db.collection('powering_down_he').__data()).toHaveLength(1);
			expect(db.collection('user_tokens').__data()[0].tokens).toBe(1000);
			expect(spy.mock.calls.map((c) => c.join(' '))).toContain('AFIT move: age-restricted account. Skip');
		} finally { spy.mockRestore(); }
	});
});

describe('BSC bridge: a flagged account\'s entries are held (stay pending)', () => {
	const seed = () => {
		const db = createMockDb();
		d.__setTestDb(db);
		db.collection('bsc_bridge_queue').__seed([
			{ _id: 1, user: 'alice', status: 'pending', date: new Date('2026-12-01') },
			{ _id: 2, user: 'kid', status: 'pending', date: new Date('2026-12-02') },
			{ _id: 3, user: 'bob', status: 'done', date: new Date('2026-12-03') },
		]);
		db.collection(ag.COLLECTION).__seed([{ _id: 'kid', under18: true }]);
		return db;
	};
	afterEach(() => { delete utils.getConfig().age_gate_enabled; });

	test('only the unflagged pending entries are processed; the flagged one is left as it is', async () => {
		const db = seed();
		const spy = jest.spyOn(console, 'log').mockImplementation(() => {});
		try {
			expect((await d.bridgeEntriesToProcess()).map((e) => e.user)).toEqual(['alice']);
			expect(spy.mock.calls.map((c) => c.join(' '))).toContain('BSC bridge: held 1 age-restricted entr(ies)');
		} finally { spy.mockRestore(); }
		expect(db.collection('bsc_bridge_queue').__data().find((e) => e.user === 'kid').status).toBe('pending');
	});

	test('age_gate_enabled: false processes every pending entry', async () => {
		seed();
		utils.getConfig().age_gate_enabled = false;
		expect((await d.bridgeEntriesToProcess()).map((e) => e.user)).toEqual(['alice', 'kid']);
	});
});
