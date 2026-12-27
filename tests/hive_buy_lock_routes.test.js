/**
 * One HIVE gadget order at a time per buyer (withHiveBuyLock in app.js): two orders sent together
 * cannot both pass the per-user limit, and a buyer whose lock stays busy is told to retry before
 * the payment is used. Also the all-users /userSettings/ list, now for Actifit's services only.
 */

const { ObjectId } = require('mongodb');
const { bootHiveBuyApp, seedPayment } = require('./helpers/app_on_fake_db');

const GADGET_ACCOUNT = 'gadget.payee';
const ctx = bootHiveBuyApp({ gadget_buy_account: GADGET_ACCOUNT, hive_order_claim_recovery: true,
  hive_buy_lock_wait_ms: 300, admin_ops_token: 'ops-secret' });
const mockFake = ctx.fake;
const request = require('supertest');

const P1 = new ObjectId().toHexString();
const get = (url, headers = {}) => request(ctx.app).get(url).set(headers).then((r) => r.body);
const gadgetsOf = (user) => mockFake.rows('user_gadgets').filter((g) => g.user === user);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  mockFake.reset();
  mockFake.rows('products').push({ _id: new ObjectId(P1), name: 'Globe', level: 1, type: 'ticket', active: true, count: 50,
    max_per_user: 1, price: [{ price: 100, currency: 'AFIT' }], benefits: { time_span: 3, time_unit: 'posts' } });
  // a limit of one copy, checked slowly enough that two requests overlap without the lock
  require('../gadget_rules').purchaseCheck.mockImplementation(async (_db, user) => {
    const owned = gadgetsOf(user).length;
    await sleep(60);
    return owned >= 1 ? { ok: false, error: 'Limit reached', reason: 'max_per_user' } : { ok: true };
  });
});
afterEach(() => require('../gadget_rules').purchaseCheck.mockResolvedValue({ ok: true }));

describe.each([
  ['single', (trx) => `/buyGadgetHive/alice/${P1}/1/${trx}/HIVE`],
  ['single keychain', (trx) => `/buyGadgetHiveKeychain/alice/${P1}/${trx}/HIVE`],
  ['multi', (trx) => `/buyMultiGadgetHive/alice/${P1}/1/${trx}/HIVE`],
  ['multi keychain', (trx) => `/buyMultiGadgetHiveKeychain/alice/${P1}/${trx}/HIVE`],
])('%s route', (_name, url) => {
  test('two orders sent together: one is delivered, the other refused for a refund', async () => {
    seedPayment(mockFake, 'r1', 'alice', P1, GADGET_ACCOUNT);
    seedPayment(mockFake, 'r2', 'alice', P1, GADGET_ACCOUNT);
    const answers = await Promise.all([get(url('r1')), get(url('r2'))]);
    expect(gadgetsOf('alice')).toHaveLength(1);
    expect(answers.filter((a) => a.status === 'Success')).toHaveLength(1);
    expect(answers.filter((a) => a.refund_pending === true && a.reason === 'max_per_user')).toHaveLength(1);
    expect(mockFake.rows('request_locks')).toHaveLength(0);
  });

  test('a lock that stays busy answers retryable and leaves the payment unused', async () => {
    seedPayment(mockFake, 'r3', 'alice', P1, GADGET_ACCOUNT);
    mockFake.rows('request_locks').push({ _id: 'gadget-buy-hive:alice', owner: 'other', at: new Date() });
    expect(await get(url('r3'))).toEqual({ error: expect.any(String), reason: 'busy', retryable: true });
    expect(mockFake.rows('consumed_tx')).toHaveLength(0);
    expect(mockFake.rows('gadget_transactions_hive')).toHaveLength(0);
    mockFake.rows('request_locks').length = 0;
    expect(await get(url('r3'))).toEqual({ status: 'Success' });
    expect(gadgetsOf('alice')).toHaveLength(1);
  });
});

test('the lock is per buyer: another account is not held up', async () => {
  seedPayment(mockFake, 'r4', 'bob', P1, GADGET_ACCOUNT);
  mockFake.rows('request_locks').push({ _id: 'gadget-buy-hive:alice', owner: 'other', at: new Date() });
  expect(await get(`/buyGadgetHive/bob/${P1}/1/r4/HIVE`)).toEqual({ status: 'Success' });
});

test('the lock key ignores case', async () => {
  seedPayment(mockFake, 'r5', 'Alice', P1, GADGET_ACCOUNT);
  mockFake.rows('request_locks').push({ _id: 'gadget-buy-hive:alice', owner: 'other', at: new Date() });
  expect((await get(`/buyGadgetHive/Alice/${P1}/1/r5/HIVE`)).reason).toBe('busy');
});

describe('/userSettings/ (every user)', () => {
  beforeEach(() => {
    mockFake.rows('user_settings').push(
      { user: 'alice', settings: { post: true, notifications_active: false, probe: 'x', 'user_tokens.tokens': 9 } },
      { user: 'bob', settings: { a: [{ b: { $inc: 1 } }] } });
  });

  test('without the admin token: an empty list', async () => {
    expect(await get('/userSettings/')).toEqual([]);
    expect(await get('/userSettings')).toEqual([]);
    expect(await get('/userSettings/', { 'x-admin-token': 'wrong' })).toEqual([]);
    expect(await get('/userSettings/?token=ops-secret')).toEqual([]);
  });

  test('with the admin token: every user, known keys only', async () => {
    expect(await get('/userSettings/', { 'x-admin-token': 'ops-secret' })).toEqual([
      { user: 'alice', settings: { post: true, notifications_active: false } },
      { user: 'bob', settings: {} },
    ]);
  });

  test('one user: known keys only, {} when there is none', async () => {
    expect(await get('/userSettings/alice')).toEqual({ user: 'alice', settings: { post: true, notifications_active: false } });
    expect(await get('/userSettings/nobody')).toEqual({});
  });
});
