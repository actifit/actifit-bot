/**
 * gadget_rules.js: the parts that need no database (sale window, stock, rank and AFIT
 * requirements with stubbed lookups). The DB-backed rules run through the real routes in
 * tests/integration/afit-balance-routes.test.js.
 */
const rules = require('../gadget_rules');

const NOW = Date.parse('2026-12-20T12:00:00Z');
const noDb = { collection: () => { throw new Error('no db in this test'); } };
const deps = (rank, bal) => ({ getRank: async () => rank, getBalance: async () => bal });

describe('saleCheck', () => {
	test('active is required (true, not truthy)', () => {
		expect(rules.saleCheck({ active: true }, NOW).ok).toBe(true);
		expect(rules.saleCheck({ active: 'true' }, NOW).reason).toBe('inactive');
		expect(rules.saleCheck(null, NOW).reason).toBe('inactive');
	});
	test('window edges: sale_start inclusive, sale_end exclusive', () => {
		const p = { active: true, sale_start: '2026-12-20T12:00:00Z', sale_end: '2026-12-21T00:00:00Z' };
		expect(rules.saleCheck(p, NOW).ok).toBe(true);
		expect(rules.saleCheck(p, NOW - 1).reason).toBe('not_started');
		expect(rules.saleCheck(p, Date.parse('2026-12-21T00:00:00Z')).reason).toBe('ended');
	});
	test('a seasonal product needs a sale_end; an unreadable date is refused', () => {
		expect(rules.saleCheck({ active: true, specialevent: true }, NOW).reason).toBe('no_sale_window');
		expect(rules.saleCheck({ active: true, specialevent: true, sale_end: new Date(NOW + 1) }, NOW).ok).toBe(true);
		expect(rules.saleCheck({ active: true, sale_start: 'soon' }, NOW).reason).toBe('inactive');
	});
});

describe('stockCheck', () => {
	test('a numeric count limits; no count means no limit', () => {
		expect(rules.stockCheck({ count: 2 }, 2).ok).toBe(true);
		expect(rules.stockCheck({ count: 2 }, 3).reason).toBe('sold_out');
		expect(rules.stockCheck({ count: 0 }, 1).reason).toBe('sold_out');
		expect(rules.stockCheck({}, 50).ok).toBe(true);
	});
});

describe('requirementsCheck (rank and AFIT)', () => {
	const p = { requirements: [{ count: 1, item: 'User Rank', level: 40 }, { item: 'AFIT', count: '100' }] };
	test('both met / rank short / balance short', async () => {
		expect((await rules.requirementsCheck(noDb, 'a', p, deps(40, 100))).ok).toBe(true);
		expect((await rules.requirementsCheck(noDb, 'a', p, deps(39.9, 100))).reason).toBe('requirements');
		expect((await rules.requirementsCheck(noDb, 'a', p, deps(50, 99))).reason).toBe('requirements');
	});
	test('a partial rank (BSC unreadable): enough lets the buy through, short of it is retryable, not refused', async () => {
		const partial = (rank) => ({ getRank: async () => ({ rank, partial: true }), getBalance: async () => 100 });
		expect((await rules.requirementsCheck(noDb, 'a', p, partial(40))).ok).toBe(true);
		expect((await rules.requirementsCheck(noDb, 'a', p, partial(39.9))).reason).toBe('requirements_unavailable');
		expect((await rules.requirementsCheck(noDb, 'a', p, partial(NaN))).reason).toBe('requirements_unavailable');
		expect((await rules.requirementsCheck(noDb, 'a', p, { getRank: async () => ({ rank: 39.9 }), getBalance: async () => 100 })).reason).toBe('requirements');
	});
	test('a lookup that fails or returns no number refuses, never lets the buy through', async () => {
		const boom = { getRank: async () => { throw new Error('rank down'); }, getBalance: async () => 1e9 };
		const log = jest.spyOn(console, 'log').mockImplementation(() => {});
		try {
			expect((await rules.requirementsCheck(noDb, 'a', p, boom)).reason).toBe('requirements_unavailable');
		} finally {
			log.mockRestore();
		}
		expect((await rules.requirementsCheck(noDb, 'a', p, deps(NaN, 1e9))).reason).toBe('requirements_unavailable');
	});
	test('the empty shapes in live records ("", [{}], [{item: null}]) mean no requirement', async () => {
		for (const requirements of ['', [{}], [{ item: null }], undefined]) {
			expect((await rules.requirementsCheck(noDb, 'a', { requirements }, deps(0, 0))).ok).toBe(true);
		}
	});
});

describe('rankFrom', () => {
	test('reads calcRank\'s JSON string answer as well as an object', () => {
		expect(rules.rankFrom(JSON.stringify({ user: 'a', user_rank: '41.5' }))).toBe(41.5);
		expect(rules.rankFrom({ user_rank: 12 })).toBe(12);
		expect(Number.isNaN(rules.rankFrom('{}'))).toBe(true);
	});
});

describe('maxPerUserCheck: paid HIVE orders not yet delivered count', () => {
	const { ObjectId } = require('mongodb');
	const { createFakeDb } = require('./helpers/fake_mongo');
	const pid = new ObjectId();
	const other = new ObjectId();
	test('pending copies count, delivered items and other orders do not', async () => {
		const f = createFakeDb();
		const product = { _id: pid, max_per_user: 2 };
		await f.db.collection('user_gadgets').insertOne({ user: 'alice', gadget: pid });
		expect((await rules.maxPerUserCheck(f.db, 'alice', product, 1)).ok).toBe(true);
		// a stalled order for one copy: owned 1 + pending 1 + this 1 > 2
		await f.db.collection('gadget_transactions_hive').insertOne({ _id: 'hive_order:t1', user: 'alice', status: 'pending', product_id: String(pid), delivered_idx: [] });
		expect((await rules.maxPerUserCheck(f.db, 'alice', product, 1)).reason).toBe('max_per_user');
		// its item delivered (now a user_gadgets row): not counted twice
		await f.db.collection('gadget_transactions_hive').updateOne({ _id: 'hive_order:t1' }, { $set: { delivered_idx: [0] } });
		expect((await rules.maxPerUserCheck(f.db, 'alice', product, 1)).ok).toBe(true);
		// refused orders, other products, other buyers: not counted
		await f.db.collection('gadget_transactions_hive').insertMany([
			{ _id: 'hive_order:t2', user: 'alice', status: 'refused', product_id: String(pid) },
			{ _id: 'hive_order:t3', user: 'alice', status: 'pending', product_ids: [String(other), String(other)], delivered_idx: [] },
			{ _id: 'hive_order:t4', user: 'bob', status: 'pending', product_id: String(pid), delivered_idx: [] },
		]);
		expect((await rules.maxPerUserCheck(f.db, 'alice', product, 1)).ok).toBe(true);
		await f.db.collection('gadget_transactions_hive').insertOne({ _id: 'hive_order:t5', user: 'alice', status: 'pending', product_ids: [String(other), String(pid)], delivered_idx: [0] });
		expect((await rules.maxPerUserCheck(f.db, 'alice', product, 1)).reason).toBe('max_per_user');
	});
});
