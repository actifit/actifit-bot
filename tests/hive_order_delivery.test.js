// hive_order_delivery.js: a paid HIVE gadget order is recorded once per trx and delivered step by
// step; a retry of the same trx (or the sweep) after a failure part-way resumes it, never giving a
// copy, a ticket or a stock decrement twice.
const { ObjectId } = require('mongodb');
const hod = require('../hive_order_delivery');
const { createFakeDb } = require('./helpers/fake_mongo');

const P1 = new ObjectId().toHexString();
const P2 = new ObjectId().toHexString();
const products = {
	[P1]: { _id: P1, name: 'Shoe', level: 1, type: 'ticket', price: [{ price: 100, currency: 'AFIT' }], benefits: { time_span: 3, time_unit: 'posts' } },
	[P2]: { _id: P2, name: 'Band', level: 2, type: 'ticket', price: [{ price: 50, currency: 'AFIT' }], benefits: { time_span: 5, time_unit: 'posts' } },
};

function setup({ tokens = 1000, flagged = false, banned = false, claimRecovery = false } = {}) {
	const f = createFakeDb();
	let clock = Date.parse('2026-12-27T12:00:00Z');
	let n = 0;
	const out = { badges: [], stock: [], notices: [], logs: [] };
	const delivery = hod.createHiveOrderDelivery({
		getDb: () => f.db,
		ObjectId,
		grabProductInfo: async (id) => products[id] || null,
		grabUserTokens: async () => (tokens === null ? null : { tokens: String(tokens) }),
		minTicketTokens: () => 100,
		afitHivePrice: () => 0.5,
		grantBadge: async (user, p) => { out.badges.push(user + ':' + p.name); },
		takeStock: async (p, order) => { out.stock.push(p.name + ':' + order.trxID); },
		notifyTicket: (user, p) => out.notices.push(user + ':' + p.name),
		isAgeFlagged: async () => flagged,
		isBanned: async () => banned,
		claimRecoveryOn: () => claimRecovery,
		log: (m) => out.logs.push(String(m)),
		now: () => clock,
		token: () => 'lease' + (++n),
	});
	// What the routes do: build the order with newOrderFields, then recordAndDeliver.
	function build(fields, prices) {
		const order = { user: 'alice', trxID: 'trx1', bchain: 'HIVE', hive_paid: 75, date: new Date(clock), ...fields };
		const ids = hod.orderProductIds(order);
		return Object.assign(order, delivery.newOrderFields(order.trxID, ids, prices || ids.map(() => ({ afit: 100, hive: 49.999 }))));
	}
	const order = (trx = 'trx1') => f.rows('gadget_transactions_hive').find((o) => o.trxID === trx);
	return { f, delivery, out, build, order, tick: (ms) => { clock += ms; }, setFlag: (v) => { flagged = v; } };
}

describe('hive_order_delivery', () => {
	test('a multi order is recorded under its trx and delivered in full', async () => {
		const t = setup();
		const o = t.build({ product_ids: [P1, P2] }, [{ afit: 100, hive: 49.999 }, { afit: 50, hive: 24.999 }]);
		expect(await t.delivery.recordAndDeliver(o)).toEqual({ status: 'Success' });
		expect(t.order()._id).toBe('hive_order:trx1');
		const gadgets = t.f.rows('user_gadgets');
		expect(gadgets.map((g) => g.gadget_name)).toEqual(['Shoe', 'Band']);
		expect(gadgets.map((g) => String(g._id))).toEqual(o.gadget_row_ids.map(String));
		expect(gadgets[0]).toMatchObject({ user: 'alice', status: 'bought', span: 3, span_unit: 'posts', consumed: 0, purchase_trx: 'trx1' });
		expect(String(gadgets[1].gadget)).toBe(P2);
		const tickets = t.f.rows('gadget_buy_tickets');
		expect(tickets.map((x) => [x.product_id, x.product_price_afit, x.product_price_hive, x.multi_transaction])).toEqual([[P1, 100, 49.999, true], [P2, 50, 24.999, true]]);
		expect(t.out.notices).toEqual(['alice:Shoe', 'alice:Band']);
		expect(t.out.badges).toEqual(['alice:Shoe', 'alice:Band']);
		expect(t.out.stock).toEqual(['Shoe:trx1', 'Band:trx1']);
		expect(t.order()).toMatchObject({ status: 'delivered', tickets_done: true, delivered_idx: [0, 1], stock_idx: [0, 1] });
		expect(t.order().lease_until).toBeUndefined();
		expect(t.order().lease_token).toBeUndefined();
	});

	test('a single order: the ticket keeps the route\'s rounded price, no multi flag and no notice (as before)', async () => {
		const t = setup();
		expect(await t.delivery.recordAndDeliver(t.build({ product_id: P1 }, [{ afit: 100, hive: 0.199 }]))).toEqual({ status: 'Success' });
		expect(t.f.rows('user_gadgets')).toHaveLength(1);
		const [ticket] = t.f.rows('gadget_buy_tickets');
		expect(ticket.product_price_hive).toBe(0.199);
		expect(ticket.multi_transaction).toBeUndefined();
		expect(t.out.notices).toEqual([]);
	});

	test('no ticket under the token minimum or without a balance row', async () => {
		for (const tokens of [10, null]) {
			const t = setup({ tokens });
			expect(await t.delivery.recordAndDeliver(t.build({ product_ids: [P1] }))).toEqual({ status: 'Success' });
			expect(t.f.rows('gadget_buy_tickets')).toHaveLength(0);
			expect(t.f.rows('user_gadgets')).toHaveLength(1);
		}
	});

	test('the order row cannot be written: nothing delivered, logged, and retryable only with the claim recovery on', async () => {
		const t = setup();
		t.f.failNext('gadget_transactions_hive', 'insertOne');
		const off = await t.delivery.recordAndDeliver(t.build({ product_ids: [P1] }));
		expect(off).toEqual(hod.NOT_RECORDED);
		expect(off.retryable).toBeUndefined();
		expect(t.f.rows('user_gadgets')).toHaveLength(0);
		expect(t.out.logs.join('\n')).toMatch(/!!! gadget HIVE buy: order NOT recorded for alice trx trx1/);
		const on = setup({ claimRecovery: true });
		on.f.failNext('gadget_transactions_hive', 'insertOne');
		expect(await on.delivery.recordAndDeliver(on.build({ product_ids: [P1] }))).toEqual({ ...hod.NOT_RECORDED, retryable: true });
	});

	test('a trx recorded by a parallel request: in progress while its lease holds, already verified once delivered', async () => {
		const t = setup();
		await t.f.db.collection('gadget_transactions_hive').insertOne(t.build({ product_ids: [P1] }));
		expect(await t.delivery.recordAndDeliver(t.build({ product_ids: [P1] }))).toEqual(hod.IN_PROGRESS);
		t.tick(hod.LEASE_MS + 1);
		expect(await t.delivery.recordAndDeliver(t.build({ product_ids: [P1] }))).toEqual({ status: 'Success' });
		expect(await t.delivery.recordAndDeliver(t.build({ product_ids: [P1] }))).toEqual(hod.ALREADY_VERIFIED);
		expect(t.f.rows('user_gadgets')).toHaveLength(1);
	});

	test('the database drops after the first gadget: retryable answer, and a retry delivers only the rest', async () => {
		const t = setup();
		t.f.failOn('user_gadgets', 'insertOne', 2);
		expect(await t.delivery.recordAndDeliver(t.build({ product_ids: [P1, P2] }))).toEqual(hod.DELIVERY_FAILED);
		expect(t.f.rows('user_gadgets').map((g) => g.gadget_name)).toEqual(['Shoe']);
		expect(t.order()).toMatchObject({ status: 'pending', delivered_idx: [0] });
		expect(t.order().lease_until).toBeUndefined(); // released, so a retry need not wait
		expect(t.out.logs.join('\n')).toMatch(/delivery stopped for alice trx trx1/);

		const found = hod.pendingOrder([t.order()]);
		expect(await t.delivery.resume(found)).toEqual({ status: 'Success' });
		expect(t.f.rows('user_gadgets').map((g) => g.gadget_name)).toEqual(['Shoe', 'Band']);
		expect(t.f.rows('gadget_buy_tickets')).toHaveLength(2);
		expect(t.out.notices).toEqual(['alice:Shoe', 'alice:Band']);
		expect(t.out.stock).toEqual(['Shoe:trx1', 'Band:trx1']);
		expect(t.order().status).toBe('delivered');
		expect(hod.pendingOrder([t.order()])).toBeNull();
	});

	test('a failure after an item\'s stock is taken: the retry writes no second row and takes no second stock', async () => {
		const t = setup();
		// updateOne calls on the order: 1 tickets_done, 2 stock mark, 3 delivered mark
		t.f.failOn('gadget_transactions_hive', 'updateOne', 3);
		expect(await t.delivery.recordAndDeliver(t.build({ product_ids: [P1] }))).toEqual(hod.DELIVERY_FAILED);
		expect(t.out.stock).toEqual(['Shoe:trx1']);
		expect(await t.delivery.resume(t.order())).toEqual({ status: 'Success' });
		expect(t.f.rows('user_gadgets')).toHaveLength(1);
		expect(t.out.stock).toEqual(['Shoe:trx1']);
		expect(t.order().status).toBe('delivered');
	});

	test('a failure while writing tickets: the retry writes the missing ones only', async () => {
		const t = setup();
		t.f.failOn('gadget_buy_tickets', 'insertOne', 2);
		expect(await t.delivery.recordAndDeliver(t.build({ product_ids: [P1, P2] }))).toEqual(hod.DELIVERY_FAILED);
		expect(t.f.rows('gadget_buy_tickets')).toHaveLength(1);
		expect(t.f.rows('user_gadgets')).toHaveLength(0);
		expect(await t.delivery.resume(t.order())).toEqual({ status: 'Success' });
		expect(t.f.rows('gadget_buy_tickets').map((x) => x.product_id)).toEqual([P1, P2]);
		expect(t.out.notices).toEqual(['alice:Shoe', 'alice:Band']);
		expect(t.f.rows('user_gadgets')).toHaveLength(2);
	});

	test('a delivery that outlived its lease cannot clear the lease a resume took', async () => {
		const t = setup();
		const stale = t.build({ product_ids: [P1] });
		await t.f.db.collection('gadget_transactions_hive').insertOne({ ...stale });
		await t.f.db.collection('gadget_transactions_hive').updateOne({ _id: stale._id }, { $set: { lease_token: 'other' } });
		t.f.failNext('gadget_buy_tickets', 'insertOne');
		expect(await t.delivery.deliver(stale)).toEqual(hod.DELIVERY_FAILED);
		expect(t.order().lease_token).toBe('other');
	});

	test('an error while taking the lease answers retryable', async () => {
		const t = setup();
		await t.f.db.collection('gadget_transactions_hive').insertOne(t.build({ product_ids: [P1] }));
		t.f.failNext('gadget_transactions_hive', 'findOneAndUpdate');
		expect(await t.delivery.resume(t.order())).toEqual(hod.DELIVERY_FAILED);
	});

	test('a resume uses the order\'s own user and gadgets', async () => {
		const t = setup();
		await t.f.db.collection('gadget_transactions_hive').insertOne(t.build({ product_ids: [P2], user: 'bob' }));
		t.tick(hod.LEASE_MS + 1);
		expect(await t.delivery.resume({ ...t.order(), user: 'mallory', product_ids: [P1, P1] })).toEqual({ status: 'Success' });
		expect(t.f.rows('user_gadgets').map((g) => g.user + ':' + g.gadget_name)).toEqual(['bob:Band']);
	});

	test('a resume for an account flagged since: recorded as refused for a refund, with what was delivered, and never resumed', async () => {
		const t = setup();
		t.f.failOn('user_gadgets', 'insertOne', 2);
		await t.delivery.recordAndDeliver(t.build({ product_ids: [P1, P2] }));
		t.setFlag(true);
		expect(await t.delivery.resume(t.order())).toEqual({ refusal: 'age_flagged' });
		expect(t.order()).toMatchObject({ status: 'refused', refund_pending: true, reason: 'inactive', refuse_reason_internal: 'ineligible', delivered_idx: [0] });
		expect(t.order().note).toMatch(/1 of 2 items delivered/);
		expect(t.order().lease_token).toBeUndefined();
		t.setFlag(false); // cleared later: a retry still delivers nothing more
		expect(hod.pendingOrder([t.order()])).toBeNull();
		expect(t.f.rows('user_gadgets')).toHaveLength(1);
	});

	test('an account banned since it paid: a resumed order is refused for a refund, nothing more delivered', async () => {
		const t = setup({ banned: true });
		await t.f.db.collection('gadget_transactions_hive').insertOne(t.build({ product_ids: [P1, P2] }));
		t.tick(hod.LEASE_MS + 1);
		expect(await t.delivery.resume(t.order())).toEqual({ refusal: 'banned' });
		expect(t.order()).toMatchObject({ status: 'refused', refund_pending: true, reason: 'banned', refuse_reason_internal: 'banned' });
		expect(t.order().note).toMatch(/0 of 2 items delivered/);
		expect(t.f.rows('user_gadgets')).toHaveLength(0);
	});

	test('the ban list cannot be read on resume: retryable, the order stays pending', async () => {
		const t = setup({ banned: null });
		await t.f.db.collection('gadget_transactions_hive').insertOne(t.build({ product_ids: [P1] }));
		t.tick(hod.LEASE_MS + 1);
		expect(await t.delivery.resume(t.order())).toEqual({ refusal: 'ban_lookup_failed' });
		expect(t.order().status).toBe('pending');
		expect(t.order().lease_token).toBeUndefined();
		expect(t.f.rows('user_gadgets')).toHaveLength(0);
	});

	test('a failed age lookup on resume is retryable and keeps the order pending', async () => {
		const t = setup({ flagged: null });
		await t.f.db.collection('gadget_transactions_hive').insertOne(t.build({ product_ids: [P1] }));
		t.tick(hod.LEASE_MS + 1);
		expect(await t.delivery.resume(t.order())).toEqual({ refusal: 'age_lookup_failed' });
		expect(t.order().status).toBe('pending');
		expect(t.order().lease_token).toBeUndefined();
	});

	test('a product that cannot be read stops delivery (retryable) rather than crashing', async () => {
		const t = setup();
		expect(await t.delivery.recordAndDeliver(t.build({ product_ids: [P1, new ObjectId().toHexString()] }))).toEqual(hod.DELIVERY_FAILED);
		expect(t.order().status).toBe('pending');
	});

	test('the sweep completes old pending orders with a free lease, and leaves fresh ones', async () => {
		const t = setup();
		t.f.failOn('user_gadgets', 'insertOne', 1);
		await t.delivery.recordAndDeliver(t.build({ product_ids: [P1] })); // stopped, lease released
		await t.f.db.collection('gadget_transactions_hive').insertOne(t.build({ product_ids: [P2], trxID: 'trx2' })); // leased
		expect(await t.delivery.sweep()).toBe(0); // both too recent
		t.tick(hod.SWEEP_AFTER_MS + 1);
		expect(await t.delivery.sweep()).toBe(2); // trx2's lease ran out too
		expect(t.order('trx1').status).toBe('delivered');
		expect(t.order('trx2').status).toBe('delivered');
		expect(await t.delivery.sweep()).toBe(0);
		expect(t.out.logs.join('\n')).toMatch(/sweep: 2 of 2 pending orders completed/);
	});

	test('the final delivered mark does not overwrite an order changed meanwhile', async () => {
		const t = setup();
		const o = t.build({ product_ids: [P1] });
		await t.f.db.collection('gadget_transactions_hive').insertOne({ ...o });
		await t.f.db.collection('gadget_transactions_hive').updateOne({ _id: o._id }, { $set: { status: 'refused' } });
		expect(await t.delivery.deliver(o)).toEqual({ status: 'Success' });
		expect(t.order().status).toBe('refused');
		expect(t.out.logs.join('\n')).toMatch(/!!! .*FULLY DELIVERED.*do NOT refund/);
	});

	test('the final delivered mark needs the lease token it was delivered under', async () => {
		const t = setup();
		const o = t.build({ product_ids: [P1] });
		await t.f.db.collection('gadget_transactions_hive').insertOne({ ...o });
		await t.f.db.collection('gadget_transactions_hive').updateOne({ _id: o._id }, { $set: { lease_token: 'someone-else' } });
		await t.delivery.deliver(o);
		expect(t.order().status).toBe('pending');
	});

	test('a stock mark left by an earlier attempt is logged for a check by hand', async () => {
		const t = setup();
		t.f.failOn('gadget_transactions_hive', 'updateOne', 3); // after the stock mark and the stock
		await t.delivery.recordAndDeliver(t.build({ product_ids: [P1] }));
		await t.delivery.resume(t.order());
		expect(t.out.stock).toEqual(['Shoe:trx1']);
		expect(t.out.logs.join('\n')).toMatch(/stock for Shoe trx trx1 was marked by an earlier attempt/);
	});

	test('a refusal counts the gadget rows actually written', async () => {
		const t = setup();
		t.f.failOn('gadget_transactions_hive', 'updateOne', 2); // the stock mark, after the gadget row
		await t.delivery.recordAndDeliver(t.build({ product_ids: [P1, P2] }));
		t.setFlag(true);
		await t.delivery.resume(t.order());
		expect(t.order().note).toMatch(/1 of 2 items delivered/);
	});

	test('the sweep leaves an old order whose lease is still held', async () => {
		const t = setup();
		await t.f.db.collection('gadget_transactions_hive').insertOne(t.build({ product_ids: [P1] }));
		t.tick(hod.SWEEP_AFTER_MS + 1);
		await t.f.db.collection('gadget_transactions_hive').updateOne({ _id: 'hive_order:trx1' }, { $set: { lease_until: new Date(Date.parse('2027-06-01')) } });
		// were it picked, taking its lease would fail here and the sweep would count an attempt
		t.f.failNext('gadget_transactions_hive', 'findOneAndUpdate');
		expect(await t.delivery.sweep()).toBe(0);
		expect(t.order().status).toBe('pending');
		expect(t.order().sweep_attempts).toBeUndefined();
	});

	test('an order that keeps failing waits longer before each new sweep attempt', async () => {
		const t = setup();
		const missing = new ObjectId().toHexString();
		await t.delivery.recordAndDeliver(t.build({ product_ids: [missing], trxID: 'bad' })); // a deleted product: always fails
		t.tick(hod.SWEEP_AFTER_MS + 1);
		expect(await t.delivery.sweep()).toBe(0);
		expect(t.order('bad')).toMatchObject({ status: 'pending', sweep_attempts: 1 });
		t.tick(60 * 1000);
		expect(await t.delivery.sweep()).toBe(0);
		expect(t.order('bad').sweep_attempts).toBe(1); // not tried again yet
		t.tick(5 * 60 * 1000);
		await t.delivery.sweep();
		expect(t.order('bad').sweep_attempts).toBe(2);
		expect(t.order('bad').sweep_next_at.getTime() - (Date.parse('2026-12-27T12:00:00Z') + hod.SWEEP_AFTER_MS + 1 + 6 * 60 * 1000)).toBe(10 * 60 * 1000);
	});

	test('ensureIndexes creates each index even when the other fails', async () => {
		const t = setup();
		t.f.failOn('gadget_transactions_hive', 'createIndex', 1);
		await t.delivery.ensureIndexes();
		expect(t.f.indexes('gadget_transactions_hive').map((i) => i.name)).toEqual(['pending_orders']);
		expect(t.out.logs.join('\n')).toMatch(/gadget HIVE order index/);
	});

	test('pendingOrder ignores old orders (no status), refused and delivered ones', () => {
		expect(hod.pendingOrder([{ trxID: 'a' }, { status: 'refused' }, { status: 'delivered' }])).toBeNull();
		expect(hod.pendingOrder([])).toBeNull();
		expect(hod.pendingOrder(null)).toBeNull();
		const p = { status: 'pending' };
		expect(hod.pendingOrder([{ status: 'refused' }, p])).toBe(p);
	});

	test('the public projection hides every internal field', () => {
		const t = setup();
		const fields = Object.keys(t.build({ product_ids: [P1] })).filter((k) => !['user', 'trxID', 'bchain', 'hive_paid', 'date', 'product_ids', '_id', 'status'].includes(k));
		for (const k of fields) expect(hod.PUBLIC_PROJECTION[k]).toBe(0);
	});
});

describe('claimWithoutOrder', () => {
	const NOW = Date.parse('2026-12-27T12:00:00Z');
	const opts = { enabled: true, maxAgeMs: 6 * 60 * 60 * 1000, now: () => NOW };
	function db(claim, order) {
		const f = createFakeDb();
		if (claim) f.rows('consumed_tx').push({ _id: 'trx1', ...claim });
		if (order) f.rows('gadget_transactions_hive').push({ _id: 'x', trxID: 'trx1' });
		return f.db;
	}
	const recent = { purpose: 'buy-gadget-hive', at: new Date(NOW - 60 * 1000) };

	test('a recent claim of this purpose with no order may continue', async () => {
		expect(await hod.claimWithoutOrder(db(recent), 'trx1', 'buy-gadget-hive', opts)).toBe(true);
	});

	test('not while switched off', async () => {
		expect(await hod.claimWithoutOrder(db(recent), 'trx1', 'buy-gadget-hive', { ...opts, enabled: false })).toBe(false);
	});

	test('not for an older claim, another purpose, no claim time, no claim, or an existing order', async () => {
		const check = (claim, order) => hod.claimWithoutOrder(db(claim, order), 'trx1', 'buy-gadget-hive', opts);
		expect(await check({ purpose: 'buy-gadget-hive', at: new Date(NOW - 6 * 60 * 60 * 1000 - 1) })).toBe(false);
		expect(await check({ purpose: 'activate-gadget', at: new Date(NOW) })).toBe(false);
		expect(await check({ purpose: 'buy-gadget-hive' })).toBe(false);
		expect(await check(null)).toBe(false);
		expect(await check(recent, true)).toBe(false);
	});
});
