/**
 * The four HIVE gadget buy routes on app.js (see helpers/app_on_fake_db.js), with the claim recovery
 * on: a normal order, a retry after a delivery that stopped part-way (also on the Keychain routes,
 * whose retry finds the trx already stored), a claim whose order row was never written, a trx
 * someone else used first, refusals and the purchase list.
 */

const { ObjectId } = require('mongodb');
const { bootHiveBuyApp, seedPayment } = require('./helpers/app_on_fake_db');

const GADGET_ACCOUNT = 'gadget.payee';
const ctx = bootHiveBuyApp({ gadget_buy_account: GADGET_ACCOUNT, hive_order_claim_recovery: true });
const mockFake = ctx.fake;
const request = require('supertest');

const P1 = new ObjectId().toHexString();
const P2 = new ObjectId().toHexString();

function seed() {
  mockFake.reset();
  const product = (id, name) => ({ _id: new ObjectId(id), name, level: 1, type: 'ticket', active: true, count: 5,
    price: [{ price: 100, currency: 'AFIT' }], benefits: { time_span: 3, time_unit: 'posts' } });
  mockFake.rows('products').push(product(P1, 'Shoe'), product(P2, 'Band'));
}

const paid = (trx, from, memoIds, to = GADGET_ACCOUNT) => seedPayment(mockFake, trx, from, memoIds, to);

const ROUTES = {
  single: (user, trx) => `/buyGadgetHive/${user}/${P1}/1/${trx}/HIVE`,
  singleKeychain: (user, trx) => `/buyGadgetHiveKeychain/${user}/${P1}/${trx}/HIVE`,
  multi: (user, trx) => `/buyMultiGadgetHive/${user}/${P1}-${P2}/1/${trx}/HIVE`,
  multiKeychain: (user, trx) => `/buyMultiGadgetHiveKeychain/${user}/${P1}-${P2}/${trx}/HIVE`,
};
const memoOf = (route) => (route.startsWith('multi') ? `${P1}-${P2}` : P1);
const itemsOf = (route) => (route.startsWith('multi') ? 2 : 1);
const get = (url) => request(ctx.app).get(url).then((r) => r.body);
const gadgetsOf = (user) => mockFake.rows('user_gadgets').filter((g) => g.user === user);


beforeEach(seed);

describe.each(Object.keys(ROUTES))('%s route', (route) => {
  test('a normal order is delivered once; a repeat answers already verified', async () => {
    paid('t1', 'alice', memoOf(route));
    expect(await get(ROUTES[route]('alice', 't1'))).toEqual({ status: 'Success' });
    expect(gadgetsOf('alice')).toHaveLength(itemsOf(route));
    expect(mockFake.rows('gadget_transactions_hive')[0]).toMatchObject({ _id: 'hive_order:t1', status: 'delivered' });
    expect(await get(ROUTES[route]('alice', 't1'))).toEqual({ error: 'Transaction already verified' });
    expect(gadgetsOf('alice')).toHaveLength(itemsOf(route));
    expect(mockFake.rows('products').map((p) => p.count)).toEqual(route.startsWith('multi') ? [4, 4] : [4, 5]);
  });

  test('a delivery that stops part-way answers retryable, and a retry of the same trx completes it', async () => {
    paid('t2', 'alice', memoOf(route));
    mockFake.failNext('user_gadgets', 'insertOne');
    const first = await get(ROUTES[route]('alice', 't2'));
    expect(first.retryable).toBe(true);
    expect(gadgetsOf('alice')).toHaveLength(0);
    expect(mockFake.rows('gadget_transactions_hive')[0].status).toBe('pending');
    expect(await get(ROUTES[route]('alice', 't2'))).toEqual({ status: 'Success' });
    expect(gadgetsOf('alice')).toHaveLength(itemsOf(route));
    expect(mockFake.rows('gadget_transactions_hive')).toHaveLength(1);
  });

  test('the trx was claimed but its order row was never written: a retry records and delivers it', async () => {
    paid('t3', 'alice', memoOf(route));
    mockFake.failNext('gadget_transactions_hive', 'insertOne');
    expect(await get(ROUTES[route]('alice', 't3'))).toEqual({ error: 'Error performing buy action. DB storing issue', retryable: true });
    expect(mockFake.rows('consumed_tx').map((c) => c._id)).toEqual(['t3']);
    expect(mockFake.rows('gadget_transactions_hive')).toHaveLength(0);
    expect(await get(ROUTES[route]('alice', 't3'))).toEqual({ status: 'Success' });
    expect(gadgetsOf('alice')).toHaveLength(itemsOf(route));
  });

  test('a call with someone else\'s trx is refused and does not block the payer', async () => {
    paid('t4', 'alice', memoOf(route));
    expect((await get(ROUTES[route]('mallory', 't4'))).status).toBe('error');
    expect(mockFake.rows('gadget_transactions_hive')).toHaveLength(0);
    expect(await get(ROUTES[route]('alice', 't4'))).toEqual({ status: 'Success' });
    expect(gadgetsOf('alice')).toHaveLength(itemsOf(route));
    expect(gadgetsOf('mallory')).toHaveLength(0);
  });

  test('a pending order of an account flagged since is not delivered further, and is recorded for a refund', async () => {
    paid('t5', 'alice', memoOf(route));
    mockFake.failNext('user_gadgets', 'insertOne');
    await get(ROUTES[route]('alice', 't5'));
    mockFake.rows('age_restrictions').push({ _id: 'alice', under18: true, source: 'app_signal', seen_at: new Date().toISOString() });
    const res = await get(ROUTES[route]('alice', 't5'));
    expect(res.refund_pending).toBe(true);
    expect(gadgetsOf('alice')).toHaveLength(0);
    expect(mockFake.rows('gadget_transactions_hive')[0]).toMatchObject({ status: 'refused', refund_pending: true });
  });
});

describe('payment checks', () => {
  test('a transfer to another account is refused', async () => {
    paid('t8', 'alice', P1, 'someone.else');
    expect(await get(ROUTES.single('alice', 't8'))).toEqual({ status: 'error' });
    expect(mockFake.rows('consumed_tx')).toHaveLength(0);
  });

  test('a claim older than 6 h, or of another purpose, does not continue to an order', async () => {
    paid('t9', 'alice', P1);
    mockFake.rows('consumed_tx').push({ _id: 't9', purpose: 'buy-gadget-hive', at: new Date(Date.now() - 7 * 60 * 60 * 1000) });
    expect(await get(ROUTES.single('alice', 't9'))).toEqual({ status: 'error' });
    paid('t10', 'alice', P1);
    mockFake.rows('consumed_tx').push({ _id: 't10', purpose: 'activate-gadget', at: new Date() });
    expect(await get(ROUTES.singleKeychain('alice', 't10'))).toEqual({ status: 'error' });
    expect(mockFake.rows('gadget_transactions_hive')).toHaveLength(0);
    expect(gadgetsOf('alice')).toHaveLength(0);
  });
});

describe('refused orders', () => {
  test('a refused paid order is recorded under its trx for a refund', async () => {
    const gadgetRules = require('../gadget_rules');
    gadgetRules.purchaseCheck.mockResolvedValueOnce({ ok: false, error: 'Sold out', reason: 'sold_out' });
    paid('t11', 'alice', P1);
    const res = await get(ROUTES.single('alice', 't11'));
    expect(res).toMatchObject({ reason: 'sold_out', refund_pending: true });
    expect(mockFake.rows('gadget_transactions_hive')[0]).toMatchObject({ _id: 'hive_order:t11', status: 'refused', refund_pending: true });
  });

  test('a refusal that finds the trx already recorded by a parallel request answers from that order', async () => {
    const gadgetRules = require('../gadget_rules');
    paid('t12', 'alice', P1);
    // the parallel request's order, not yet visible to this request's first lookup by trx
    mockFake.rows('gadget_transactions_hive').push({ _id: 'hive_order:t12', trxID: 'not-yet-visible', status: 'delivered' });
    gadgetRules.purchaseCheck.mockResolvedValueOnce({ ok: false, error: 'Limit reached', reason: 'max_per_user' });
    expect(await get(ROUTES.single('alice', 't12'))).toEqual({ error: 'Transaction already verified' });
    expect(mockFake.rows('gadget_transactions_hive')).toHaveLength(1);
  });
});

describe('refusals that meet an order recorded by a parallel request', () => {
  const gadgetRules = () => require('../gadget_rules');
  const refuse = () => gadgetRules().purchaseCheck.mockResolvedValueOnce({ ok: false, error: 'Limit reached', reason: 'max_per_user' });
  const logs = () => console.log.mock.calls.map((c) => String(c[0])).join('\n');
  beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => {}));
  afterEach(() => console.log.mockRestore());

  test('a pending order still being delivered: in progress, no refund logged', async () => {
    paid('t13', 'alice', P1);
    mockFake.rows('gadget_transactions_hive').push({ _id: 'hive_order:t13', trxID: 'not-yet-visible', user: 'alice', status: 'pending',
      lease_until: new Date(Date.now() + 60 * 1000), lease_token: 'theirs' });
    refuse();
    expect(await get(ROUTES.single('alice', 't13'))).toMatchObject({ retryable: true });
    expect(logs()).not.toMatch(/REFUSED AFTER PAYMENT/);
  });

  test('a refused order: the refund answer, logged once by the request that recorded it', async () => {
    paid('t14', 'alice', P1);
    mockFake.rows('gadget_transactions_hive').push({ _id: 'hive_order:t14', trxID: 'not-yet-visible', status: 'refused', refund_pending: true });
    refuse();
    expect(await get(ROUTES.single('alice', 't14'))).toMatchObject({ refund_pending: true, reason: 'max_per_user' });
    expect(logs()).not.toMatch(/REFUSED AFTER PAYMENT/);
    expect(mockFake.rows('gadget_transactions_hive')).toHaveLength(1);
  });

  test('the refund is logged after the refused row is written', async () => {
    paid('t15', 'alice', P1);
    refuse();
    await get(ROUTES.single('alice', 't15'));
    expect(logs()).toMatch(/!!! gadget HIVE buy REFUSED AFTER PAYMENT \(refund needed\) for alice: max_per_user, trx t15/);
    expect(mockFake.rows('gadget_transactions_hive')[0].status).toBe('refused');
  });
});

describe('start-up', () => {
  test('the order indexes are created on connect', () => {
    // seed() resets rows only; the index calls from boot are kept
    expect(mockFake.indexes('gadget_transactions_hive').map((i) => i.name).sort()).toEqual(['pending_orders', 'trxID']);
  });
});

describe('Keychain routes', () => {
  test('a chain check that fails for another reason still answers error', async () => {
    paid('t6', 'alice', P1);
    ctx.utils.findVerifyTrx.mockResolvedValueOnce({ error: 'verification unavailable' }).mockResolvedValueOnce(false);
    expect(await get(ROUTES.singleKeychain('alice', 't6'))).toEqual({ status: 'error' });
    expect(await get(ROUTES.multiKeychain('alice', 't6'))).toEqual({ status: 'error' });
    expect(mockFake.rows('gadget_transactions_hive')).toHaveLength(0);
  });
});

describe('/gadgetPurchaseTrx', () => {
  test('lists orders without the internal delivery fields', async () => {
    paid('t7', 'alice', P1);
    await get(ROUTES.single('alice', 't7'));
    const list = await get('/gadgetPurchaseTrx?startDate=' + new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ trxID: 't7', status: 'delivered' });
    for (const k of ['lease_token', 'gadget_row_ids', 'ticket_row_ids', 'ticket_prices', 'delivered_idx', 'stock_idx', 'tickets_done']) expect(list[0][k]).toBeUndefined();
  });
});
