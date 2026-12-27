// hive_order_delivery.js: a paid HIVE gadget order is delivered step by step, and a retry of the
// same trx after a failure part-way resumes it, never giving a copy twice.
const { ObjectId } = require('mongodb');
const hod = require('../hive_order_delivery');

// A small in-memory stand-in for the collections the delivery writes. `failOn(name, op, n)` makes the
// n-th call (1-based) of that op on that collection throw, as a dropped database would.
function fakeDb() {
	const data = {};
	const fails = [];
	const calls = {};
	const rows = (name) => (data[name] = data[name] || []);
	const key = (v) => String(v);
	function maybeFail(name, op) {
		const k = name + '.' + op;
		calls[k] = (calls[k] || 0) + 1;
		if (fails.some((f) => f.k === k && f.n === calls[k])) throw new Error('connection reset');
	}
	function matches(doc, filter) {
		return Object.entries(filter).every(([f, v]) => {
			if (f === '$or') return v.some((alt) => matches(doc, alt));
			if (v && typeof v === 'object' && !(v instanceof ObjectId) && !(v instanceof Date)) {
				if ('$exists' in v) return (doc[f] !== undefined) === v.$exists;
				if ('$lt' in v) return doc[f] !== undefined && doc[f] < v.$lt;
			}
			return key(doc[f]) === key(v);
		});
	}
	function apply(doc, update) {
		Object.assign(doc, update.$set || {});
		for (const f of Object.keys(update.$unset || {})) delete doc[f];
		for (const [f, v] of Object.entries(update.$addToSet || {})) {
			doc[f] = doc[f] || [];
			if (!doc[f].includes(v)) doc[f].push(v);
		}
	}
	const db = {
		collection: (name) => ({
			insertOne: async (doc) => {
				maybeFail(name, 'insertOne');
				const d = { _id: new ObjectId(), ...doc };
				if (rows(name).some((r) => key(r._id) === key(d._id))) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
				rows(name).push(d);
				return { insertedId: d._id };
			},
			updateOne: async (filter, update) => {
				maybeFail(name, 'updateOne');
				const d = rows(name).find((r) => matches(r, filter));
				if (d) apply(d, update);
				return { matchedCount: d ? 1 : 0 };
			},
			findOneAndUpdate: async (filter, update, opts = {}) => {
				maybeFail(name, 'findOneAndUpdate');
				const d = rows(name).find((r) => matches(r, filter));
				if (d) apply(d, update);
				const doc = d ? { ...d } : null;
				return opts.includeResultMetadata === false ? doc : { value: doc, ok: 1 }; // driver 5 default: metadata
			},
		}),
	};
	return { db, rows, failOn: (name, op, n) => fails.push({ k: name + '.' + op, n }) };
}

const P1 = new ObjectId().toHexString();
const P2 = new ObjectId().toHexString();
const products = {
	[P1]: { _id: P1, name: 'Shoe', level: 1, type: 'ticket', price: [{ price: 100, currency: 'AFIT' }], benefits: { time_span: 3, time_unit: 'posts' } },
	[P2]: { _id: P2, name: 'Band', level: 2, type: 'ticket', price: [{ price: 50, currency: 'AFIT' }], benefits: { time_span: 5, time_unit: 'posts' } },
};

function setup({ tokens = 1000, flagged = false } = {}) {
	const f = fakeDb();
	let clock = Date.parse('2026-12-27T12:00:00Z');
	const out = { badges: [], stock: [], notices: [], logs: [] };
	const delivery = hod.createHiveOrderDelivery({
		getDb: () => f.db,
		ObjectId,
		grabProductInfo: async (id) => products[id] || null,
		grabUserTokens: async () => ({ tokens: String(tokens) }),
		minTicketTokens: () => 100,
		afitHivePrice: () => 0.5,
		grantBadge: async (user, p) => { out.badges.push(user + ':' + p.name); },
		takeStock: async (p, order) => { out.stock.push(p.name + ':' + order.trxID); },
		notifyTicket: (user, p) => out.notices.push(user + ':' + p.name),
		isAgeFlagged: async () => (typeof flagged === 'function' ? flagged() : flagged),
		log: (m) => out.logs.push(m),
		now: () => clock,
	});
	// What the route does: record the order (leased to this request), then deliver.
	async function record(fields) {
		const order = { user: 'alice', trxID: 'trx1', bchain: 'HIVE', hive_paid: 75, date: new Date(clock), ...fields };
		Object.assign(order, delivery.newOrderFields(hod.orderProductIds(order)));
		const r = await f.db.collection('gadget_transactions_hive').insertOne(order);
		order._id = r.insertedId;
		return order;
	}
	const order = () => f.rows('gadget_transactions_hive')[0];
	return { f, delivery, out, record, order, tick: (ms) => { clock += ms; } };
}

describe('hive_order_delivery', () => {
	test('a multi order is delivered in full: tickets, gadgets, badges, stock, then delivered', async () => {
		const t = setup();
		const o = await t.record({ product_ids: [P1, P2] });
		expect(await t.delivery.deliver(o)).toEqual({ status: 'Success' });
		const gadgets = t.f.rows('user_gadgets');
		expect(gadgets.map((g) => g.gadget_name)).toEqual(['Shoe', 'Band']);
		expect(gadgets.map((g) => String(g._id))).toEqual(o.gadget_row_ids.map(String));
		expect(gadgets[0]).toMatchObject({ user: 'alice', status: 'bought', span: 3, span_unit: 'posts', consumed: 0, purchase_trx: 'trx1' });
		expect(String(gadgets[1].gadget)).toBe(P2);
		const tickets = t.f.rows('gadget_buy_tickets');
		expect(tickets).toHaveLength(2);
		expect(tickets[0]).toMatchObject({ product_id: P1, product_price_afit: 100, product_price_hive: 50, hive_paid: 75, multi_transaction: true, count: 1 });
		expect(t.out.notices).toEqual(['alice:Shoe', 'alice:Band']);
		expect(t.out.badges).toEqual(['alice:Shoe', 'alice:Band']);
		expect(t.out.stock).toEqual(['Shoe:trx1', 'Band:trx1']);
		expect(t.order()).toMatchObject({ status: 'delivered', tickets_done: true, delivered_idx: [0, 1] });
		expect(t.order().lease_until).toBeUndefined();
	});

	test('a single order gets one gadget and a ticket without the multi flag or a notice (as before)', async () => {
		const t = setup();
		const o = await t.record({ product_id: P1 });
		expect(await t.delivery.deliver(o)).toEqual({ status: 'Success' });
		expect(t.f.rows('user_gadgets')).toHaveLength(1);
		expect(t.f.rows('gadget_buy_tickets')[0].multi_transaction).toBeUndefined();
		expect(t.out.notices).toEqual([]);
	});

	test('no ticket under the token minimum', async () => {
		const t = setup({ tokens: 10 });
		expect(await t.delivery.deliver(await t.record({ product_ids: [P1] }))).toEqual({ status: 'Success' });
		expect(t.f.rows('gadget_buy_tickets')).toHaveLength(0);
		expect(t.f.rows('user_gadgets')).toHaveLength(1);
	});

	test('the database drops after the first gadget: retryable answer, and a retry delivers only the rest', async () => {
		const t = setup();
		const o = await t.record({ product_ids: [P1, P2] });
		t.f.failOn('user_gadgets', 'insertOne', 2);
		expect(await t.delivery.deliver(o)).toEqual(hod.DELIVERY_FAILED);
		expect(t.f.rows('user_gadgets').map((g) => g.gadget_name)).toEqual(['Shoe']);
		expect(t.order()).toMatchObject({ status: 'pending', delivered_idx: [0] });
		expect(t.order().lease_until).toBeUndefined(); // released, so a retry need not wait
		expect(t.out.logs.join('\n')).toMatch(/delivery stopped for alice trx trx1/);

		const found = hod.pendingOrder([t.order()]);
		expect(found).not.toBeNull();
		expect(await t.delivery.resume(found)).toEqual({ status: 'Success' });
		expect(t.f.rows('user_gadgets').map((g) => g.gadget_name)).toEqual(['Shoe', 'Band']);
		expect(t.f.rows('gadget_buy_tickets')).toHaveLength(2);
		expect(t.out.notices).toEqual(['alice:Shoe', 'alice:Band']);
		expect(t.out.stock).toEqual(['Shoe:trx1', 'Band:trx1']);
		expect(t.order().status).toBe('delivered');
		expect(hod.pendingOrder([t.order()])).toBeNull();
	});

	test('a gadget row written before the failure is not written twice (its badge and stock are still taken once)', async () => {
		const t = setup();
		const o = await t.record({ product_ids: [P1] });
		t.f.failOn('gadget_transactions_hive', 'updateOne', 2); // the delivered_idx mark after item 0
		expect(await t.delivery.deliver(o)).toEqual(hod.DELIVERY_FAILED);
		expect(t.f.rows('user_gadgets')).toHaveLength(1);
		expect(await t.delivery.resume(t.order())).toEqual({ status: 'Success' });
		expect(t.f.rows('user_gadgets')).toHaveLength(1);
		expect(t.order().status).toBe('delivered');
	});

	test('a failure while writing tickets: the retry writes the missing ones only', async () => {
		const t = setup();
		const o = await t.record({ product_ids: [P1, P2] });
		t.f.failOn('gadget_buy_tickets', 'insertOne', 2);
		expect(await t.delivery.deliver(o)).toEqual(hod.DELIVERY_FAILED);
		expect(t.f.rows('gadget_buy_tickets')).toHaveLength(1);
		expect(t.f.rows('user_gadgets')).toHaveLength(0);
		expect(await t.delivery.resume(t.order())).toEqual({ status: 'Success' });
		expect(t.f.rows('gadget_buy_tickets').map((x) => x.product_id)).toEqual([P1, P2]);
		expect(t.out.notices).toEqual(['alice:Shoe', 'alice:Band']);
		expect(t.f.rows('user_gadgets')).toHaveLength(2);
	});

	test('a retry while another request holds the lease answers in-progress and delivers nothing', async () => {
		const t = setup();
		await t.record({ product_ids: [P1] }); // recorded and leased, delivery still running elsewhere
		expect(await t.delivery.resume(t.order())).toEqual(hod.IN_PROGRESS);
		expect(t.f.rows('user_gadgets')).toHaveLength(0);
		t.tick(hod.LEASE_MS + 1); // that request died without releasing: the lease runs out
		expect(await t.delivery.resume(t.order())).toEqual({ status: 'Success' });
		expect(t.f.rows('user_gadgets')).toHaveLength(1);
	});

	test('a resume uses the order\'s own user and gadgets', async () => {
		const t = setup();
		await t.record({ product_ids: [P2], user: 'bob' });
		t.tick(hod.LEASE_MS + 1);
		expect(await t.delivery.resume({ ...t.order(), user: 'mallory', product_ids: [P1, P1] })).toEqual({ status: 'Success' });
		expect(t.f.rows('user_gadgets').map((g) => g.user + ':' + g.gadget_name)).toEqual(['bob:Band']);
	});

	test('a resume for an age-flagged account delivers nothing and keeps the order pending', async () => {
		const t = setup({ flagged: true });
		await t.record({ product_ids: [P1] });
		t.tick(hod.LEASE_MS + 1);
		expect(await t.delivery.resume(t.order())).toEqual({ refusal: 'age_flagged' });
		expect(t.f.rows('user_gadgets')).toHaveLength(0);
		expect(t.order().status).toBe('pending');
		expect(t.order().lease_until).toBeUndefined();
		expect(t.out.logs.join('\n')).toMatch(/age-flagged account NOT delivered/);
	});

	test('a failed age lookup on resume is retryable and keeps the order pending', async () => {
		const t = setup({ flagged: null });
		await t.record({ product_ids: [P1] });
		t.tick(hod.LEASE_MS + 1);
		expect(await t.delivery.resume(t.order())).toEqual({ refusal: 'age_lookup_failed' });
		expect(t.order().status).toBe('pending');
	});

	test('a product that cannot be read stops delivery (retryable) rather than crashing', async () => {
		const t = setup();
		const missing = new ObjectId().toHexString();
		expect(await t.delivery.deliver(await t.record({ product_ids: [P1, missing] }))).toEqual(hod.DELIVERY_FAILED);
		expect(t.order().status).toBe('pending');
	});

	test('pendingOrder ignores old orders (no status), refused and delivered ones', () => {
		expect(hod.pendingOrder([{ trxID: 'a' }, { status: 'refused' }, { status: 'delivered' }])).toBeNull();
		expect(hod.pendingOrder([])).toBeNull();
		expect(hod.pendingOrder(null)).toBeNull();
		const p = { status: 'pending' };
		expect(hod.pendingOrder([{ status: 'refused' }, p])).toBe(p);
	});

});
