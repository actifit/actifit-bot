/**
 * One HIVE gadget order at a time per buyer (withHiveBuyLock in app.js): two orders sent together
 * cannot both pass the per-user limit, and a buyer whose lock stays busy is told to retry before
 * the payment is used. Also the all-users /userSettings/ list, now for Actifit's services only.
 */

const { ObjectId } = require('mongodb');
const { bootHiveBuyApp, seedPayment, seedAfitBuy } = require('./helpers/app_on_fake_db');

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
    mockFake.rows('request_locks').push({ _id: 'gadget-buy:alice', owner: 'other', at: new Date() });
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
  mockFake.rows('request_locks').push({ _id: 'gadget-buy:alice', owner: 'other', at: new Date() });
  expect(await get(`/buyGadgetHive/bob/${P1}/1/r4/HIVE`)).toEqual({ status: 'Success' });
});

test('an order naming someone else\'s account takes no lock and is refused at once', async () => {
  // the payment is from mallory, the URL names alice: nothing waits on alice's lock
  seedPayment(mockFake, 'm1', 'mallory', P1, GADGET_ACCOUNT);
  mockFake.rows('request_locks').push({ _id: 'gadget-buy:alice', owner: 'other', at: new Date() });
  const t0 = Date.now();
  expect(await get(`/buyGadgetHive/alice/${P1}/1/m1/HIVE`)).toEqual({ status: 'error' });
  expect(Date.now() - t0).toBeLessThan(250);
  expect(mockFake.rows('consumed_tx')).toHaveLength(0);
});

test('the buyer\'s own payment already used by a finished order: answered at once, no lock taken', async () => {
  seedPayment(mockFake, 'u1', 'alice', P1, GADGET_ACCOUNT);
  mockFake.rows('gadget_transactions_hive').push({ _id: 'hive_order:u1', trxID: 'u1', user: 'alice', status: 'delivered' });
  mockFake.rows('request_locks').push({ _id: 'gadget-buy:alice', owner: 'other', at: new Date() });
  const t0 = Date.now();
  expect(await get(`/buyGadgetHive/alice/${P1}/1/u1/HIVE`)).toEqual({ error: 'Transaction already verified' });
  expect(Date.now() - t0).toBeLessThan(250);
  expect(mockFake.rows('request_locks')).toEqual([expect.objectContaining({ owner: 'other' })]);
});

test('the buyer\'s payment for another product: refused at once, no lock taken', async () => {
  const other = new ObjectId().toHexString();
  seedPayment(mockFake, 'o1', 'alice', other, GADGET_ACCOUNT);
  mockFake.rows('request_locks').push({ _id: 'gadget-buy:alice', owner: 'other', at: new Date() });
  const t0 = Date.now();
  expect(await get(`/buyGadgetHive/alice/${P1}/1/o1/HIVE`)).toEqual({ status: 'error' });
  expect(await get(`/buyMultiGadgetHive/alice/${P1}/1/o1/HIVE`)).toEqual({ status: 'error' });
  expect(Date.now() - t0).toBeLessThan(400);
  expect(mockFake.rows('request_locks')).toEqual([expect.objectContaining({ owner: 'other' })]);
  expect(mockFake.rows('consumed_tx')).toHaveLength(0);
});

test('one trx holds one place: a repeat of a trx already waiting answers busy at once', async () => {
  seedPayment(mockFake, 'q1', 'alice', P1, GADGET_ACCOUNT);
  mockFake.rows('request_locks').push({ _id: 'gadget-buy:alice', owner: 'other', at: new Date() });
  const t0 = Date.now();
  const first = get(`/buyGadgetHive/alice/${P1}/1/q1/HIVE`).then((b) => ({ b, ms: Date.now() - t0 }));
  await sleep(20);
  const repeat = await get(`/buyGadgetHive/alice/${P1}/1/q1/HIVE`);
  const repeatMs = Date.now() - t0;
  expect(repeat).toMatchObject({ reason: 'busy', retryable: true });
  const done = await first;
  // the first waited out its lock wait (300 ms here); the repeat did not
  expect(done.b).toMatchObject({ reason: 'busy' });
  expect(repeatMs).toBeLessThan(done.ms);
  expect(repeatMs).toBeLessThan(200);
  // once nothing holds it, the same trx goes through
  mockFake.rows('request_locks').length = 0;
  expect(await get(`/buyGadgetHive/alice/${P1}/1/q1/HIVE`)).toEqual({ status: 'Success' });
});

test('a purchase that runs long renews its lock every 30 s, and stops renewing after 5 minutes', async () => {
  const afit = require('../afit_balance');
  seedPayment(mockFake, 'w1', 'alice', P1, GADGET_ACCOUNT);
  let finish;
  const gate = new Promise((r) => { finish = r; });
  require('../gadget_rules').purchaseCheck.mockImplementation(async () => { await gate; return { ok: true }; });
  // the harness stubs setInterval: keep the renewal callback (the only 30 s interval) to run it by hand
  let tick = null;
  const handle = { unref: jest.fn() };
  setInterval.mockImplementation((fn, ms) => (ms === 30 * 1000 ? ((tick = fn), handle) : null));
  const clear = jest.spyOn(global, 'clearInterval');
  const clearedHandle = () => clear.mock.calls.filter((c) => c[0] === handle).length;
  const row = () => mockFake.rows('request_locks').find((r) => r._id === 'gadget-buy:alice');
  try {
    const pending = get(`/buyGadgetHive/alice/${P1}/1/w1/HIVE`);
    while (!tick) await sleep(5);
    expect(handle.unref).toHaveBeenCalled();
    // a lock old enough to be taken over is brought back by a renewal
    const stale = new Date(Date.now() - afit.LOCK_STALE_MS - 1000);
    row().at = stale;
    tick();
    await sleep(5);
    expect(row().at.getTime()).toBeGreaterThan(stale.getTime());
    expect(await afit.acquireLock(mockFake.db, 'gadget-buy:alice')).toBeNull();
    expect(clearedHandle()).toBe(0);
    // past 5 minutes the timer stops itself and the lock is left to go stale
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 5 * 60 * 1000 + 1);
    try {
      row().at = stale;
      tick();
      await sleep(5);
      expect(row().at).toBe(stale);
      expect(clearedHandle()).toBe(1);
    } finally { clock.mockRestore(); }
    // the purchase ends: the timer is cleared (again) and the lock released
    finish();
    expect(await pending).toEqual({ status: 'Success' });
    expect(clearedHandle()).toBe(2);
    expect(mockFake.rows('request_locks')).toHaveLength(0);
  } finally {
    setInterval.mockImplementation(() => null);
    clear.mockRestore();
  }
});

test('no stored payment: refused at once, no lock taken', async () => {
  expect(await get(`/buyGadgetHive/alice/${P1}/1/nope/HIVE`)).toEqual({ status: 'error' });
  expect(mockFake.rows('request_locks')).toHaveLength(0);
});

test('an AFIT gadget buy waits on the same per-buyer gadget lock', async () => {
  mockFake.rows('request_locks').push({ _id: 'gadget-buy:alice', owner: 'other', at: new Date() });
  seedAfitBuy(mockFake, 'afit1', 'alice', P1);
  const res = await get(`/buyGadget/alice/${P1}/1/afit1/HIVE`);
  expect(res.error).toMatch(/still being processed/);
  expect(mockFake.rows('consumed_tx')).toHaveLength(0);
});

describe('AFIT orders that are not the buyer\'s are refused before any lock', () => {
  const noLocks = () => expect(mockFake.rows('request_locks')).toHaveLength(0);
  test('a made-up trx', async () => {
    expect(await get(`/buyGadget/alice/${P1}/1/junk1/HIVE`)).toEqual({ error: 'error verifying trx' });
    expect(await get(`/buyMultiGadget/alice/${P1}-${P1}/1/junk2/HIVE`)).toEqual({ status: 'error' });
    noLocks();
  });
  test('someone else\'s signed buy, or one for other gadgets', async () => {
    seedAfitBuy(mockFake, 'm1', 'mallory', P1);
    seedAfitBuy(mockFake, 'm2', 'alice', P1 + '-' + P1);
    expect(await get(`/buyGadget/alice/${P1}/1/m1/HIVE`)).toEqual({ error: 'error verifying trx' });
    expect(await get(`/buyGadget/alice/${P1}/1/m2/HIVE`)).toEqual({ error: 'error verifying trx' });
    noLocks();
  });
  test('a trx already used', async () => {
    seedAfitBuy(mockFake, 'u1', 'alice', P1);
    mockFake.rows('consumed_tx').push({ _id: 'u1', purpose: 'buy-gadget', at: new Date() });
    expect(await get(`/buyGadget/alice/${P1}/1/u1/HIVE`)).toEqual({ error: 'error verifying trx' });
    noLocks();
  });
  test('the buyer\'s own signed buy goes through', async () => {
    seedAfitBuy(mockFake, 'ok1', 'alice', P1);
    mockFake.rows('user_tokens').push({ _id: 'alice', tokens: 1000 });
    expect(await get(`/buyGadget/alice/${P1}/1/ok1/HIVE`)).toMatchObject({ status: 'Success' });
  });
});

test('more than 60 items in one AFIT order is refused at once', async () => {
  const many = Array(61).fill(P1).join('-');
  seedAfitBuy(mockFake, 'big1', 'alice', many);
  expect(await get(`/buyMultiGadget/alice/${many}/1/big1/HIVE`)).toEqual({ error: expect.stringMatching(/at most 60/), reason: 'too_many_items' });
  expect(mockFake.rows('request_locks')).toHaveLength(0);
  expect(mockFake.rows('consumed_tx')).toHaveLength(0);
});

test('a paid HIVE order is never refused for its size (a memo names about 81 ids); over 100 is', async () => {
  const paid = Array(81).fill(P1).join('-');
  seedPayment(mockFake, 'big2', 'alice', paid, GADGET_ACCOUNT);
  const res = await get(`/buyMultiGadgetHive/alice/${paid}/1/big2/HIVE`);
  expect(res.reason).not.toBe('too_many_items');
  expect(mockFake.rows('gadget_transactions_hive')).toHaveLength(1); // recorded: delivered or refused for a refund
  const huge = Array(101).fill(P1).join('-');
  seedPayment(mockFake, 'big3', 'alice', huge, GADGET_ACCOUNT);
  expect(await get(`/buyMultiGadgetHive/alice/${huge}/1/big3/HIVE`)).toEqual({ error: expect.stringMatching(/at most 100/), reason: 'too_many_items' });
});

test('a stored trx the claim would not accept (not from Hive, or too old) is refused before any lock', async () => {
  seedAfitBuy(mockFake, 'bl1', 'alice', P1);
  mockFake.rows('verified_tx').find((r) => r.tx_id === 'bl1').chain = 'BLURT';
  seedAfitBuy(mockFake, 'old1', 'alice', P1);
  Object.assign(mockFake.rows('verified_tx').find((r) => r.tx_id === 'old1'), { date: new Date(Date.now() - 7 * 3600 * 1000),
    tx: { ...mockFake.rows('verified_tx').find((r) => r.tx_id === 'old1').tx, expiration: new Date(Date.now() - 7 * 3600 * 1000).toISOString().slice(0, 19) } });
  mockFake.rows('request_locks').push({ _id: 'gadget-buy:alice', owner: 'other', at: new Date() });
  expect(await get(`/buyGadget/alice/${P1}/1/bl1/HIVE`)).toEqual({ error: 'error verifying trx' });
  expect(await get(`/buyGadget/alice/${P1}/1/old1/HIVE`)).toEqual({ error: 'error verifying trx' });
  // a HIVE payment recorded from another chain is not a payment
  seedPayment(mockFake, 'bl2', 'alice', P1, GADGET_ACCOUNT);
  mockFake.rows('verified_tx').find((r) => r.tx_id === 'bl2').chain = 'BLURT';
  mockFake.rows('request_locks').length = 0;
  expect((await get(`/buyGadgetHive/alice/${P1}/1/bl2/HIVE`)).status).toBe('error');
  expect(mockFake.rows('request_locks')).toHaveLength(0);
  expect(mockFake.rows('consumed_tx')).toHaveLength(0);
});

test('one product listed in different letter cases is one product for the rules (max_per_user)', async () => {
  const list = P1 + '-' + P1.toUpperCase();
  seedAfitBuy(mockFake, 'case1', 'alice', list);
  mockFake.rows('user_tokens').push({ _id: 'alice', tokens: 1000 });
  const check = require('../gadget_rules').purchaseCheck;
  check.mockClear();
  await get(`/buyMultiGadget/alice/${list}/1/case1/HIVE`);
  expect(check).toHaveBeenCalledTimes(1);
  expect(check.mock.calls[0][3]).toBe(2);
});

test('an AFIT trx gives its place back when its buy ends, whatever the outcome', async () => {
  seedAfitBuy(mockFake, 'rel1', 'alice', P1);
  // no AFIT: the buy ends refused
  expect((await get(`/buyGadget/alice/${P1}/1/rel1/HIVE`)).error).toMatch(/enough AFIT/);
  mockFake.rows('user_tokens').push({ _id: 'alice', tokens: 1000 });
  expect(await get(`/buyGadget/alice/${P1}/1/rel1/HIVE`)).toMatchObject({ status: 'Success' });
});

test('one AFIT trx holds one place: a repeat while the first waits answers busy at once', async () => {
  seedAfitBuy(mockFake, 'q2', 'alice', P1);
  mockFake.rows('request_locks').push({ _id: 'gadget-buy:alice', owner: 'other', at: new Date() });
  const t0 = Date.now();
  const first = get(`/buyGadget/alice/${P1}/1/q2/HIVE`).then((b) => ({ b, ms: Date.now() - t0 }));
  await sleep(20);
  const repeat = await get(`/buyGadget/alice/${P1}/1/q2/HIVE`);
  const repeatMs = Date.now() - t0;
  expect(repeat.error).toMatch(/still being processed/);
  const done = await first;
  expect(done.b.error).toMatch(/still being processed/);
  expect(repeatMs).toBeLessThan(done.ms);
});

test('a DB error while taking the lock answers busy (retryable)', async () => {
  seedPayment(mockFake, 'r6', 'alice', P1, GADGET_ACCOUNT);
  mockFake.failNext('request_locks', 'insertOne');
  expect(await get(`/buyGadgetHive/alice/${P1}/1/r6/HIVE`)).toMatchObject({ reason: 'busy', retryable: true });
  expect(mockFake.rows('consumed_tx')).toHaveLength(0);
});

test('the lock key ignores case', async () => {
  seedPayment(mockFake, 'r5', 'Alice', P1, GADGET_ACCOUNT);
  mockFake.rows('request_locks').push({ _id: 'gadget-buy:alice', owner: 'other', at: new Date() });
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

test('buying AFIT with HIVE is gone: the old address answers 404 and credits nothing', async () => {
  const r = await request(ctx.app).get('/buyAFITHive/alice/5/100/1/r9/HIVE');
  expect(r.status).toBe(404);
  for (const c of ['user_tokens', 'token_transactions', 'afit_buy_transactions_hive', 'request_locks']) expect(mockFake.rows(c)).toHaveLength(0);
});
