/**
 * The four HIVE gadget buy routes, booted from app.js on an in-memory database: a normal order, a
 * retry after a delivery that stopped part-way (also on the Keychain routes, whose retry finds the
 * trx already stored), a claim whose order row was never written, and a trx someone else used first.
 * The chain is not called: findVerifyTrx is stubbed and verified_tx is seeded; the payment check
 * itself (utils.verifyGadgetPayTransaction, with its consumed_tx claim) is the real one, with fixed
 * prices because the AFIT price is not loaded in tests.
 */

const path = require('path');
const { ObjectId } = require('mongodb');
const { createFakeDb } = require('./helpers/fake_mongo');

const mockFake = createFakeDb();

// the test config plus a payee for gadget payments and the claim recovery switched on
const mockConfigJson = () => JSON.stringify({ ...JSON.parse(jest.requireActual('fs').readFileSync(path.join(__dirname, 'test-config.json'), 'utf8')),
  gadget_buy_account: 'gadget.payee', hive_order_claim_recovery: true });
const mockReadConfig = () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    readFileSync: jest.fn((filePath, options) => (path.basename(filePath) === 'config.json'
      ? mockConfigJson()
      : actual.readFileSync(filePath, options))),
  };
};
jest.doMock('node:fs', mockReadConfig);
jest.doMock('fs', mockReadConfig);
jest.doMock('firebase-admin', () => ({
  initializeApp: jest.fn(),
  credential: { cert: jest.fn(() => 'mock-cert') },
  messaging: jest.fn(() => ({ sendEach: jest.fn(() => Promise.resolve({ successCount: 1, failureCount: 0 })) })),
}));
const mockChain = () => ({
  api: { setOptions: jest.fn(), getAccountsAsync: jest.fn(() => Promise.resolve([{}])), getDynamicGlobalPropertiesAsync: jest.fn(() => Promise.resolve({})) },
  broadcast: {},
  database: { getDynamicGlobalProperties: jest.fn(() => Promise.resolve({})) },
});
jest.doMock('dsteem', () => ({ Client: jest.fn(mockChain) }));
jest.doMock('@hiveio/dhive', () => ({ Client: jest.fn(mockChain) }));
jest.doMock('dblurt', () => ({ Client: jest.fn(() => ({})) }));
jest.doMock('@hiveio/hive-js', () => ({ config: { set: jest.fn() }, ...mockChain() }));
jest.doMock('@blurtfoundation/blurtjs', () => mockChain());
jest.doMock('web3', () => {
  const MockWeb3 = jest.fn(() => ({
    eth: { Contract: jest.fn(() => ({ methods: {} })), accounts: { wallet: { add: jest.fn(), create: jest.fn() } } },
    utils: { fromWei: jest.fn((v) => v), toWei: jest.fn((v) => v) },
  }));
  MockWeb3.Web3 = MockWeb3;
  return MockWeb3;
});
jest.doMock('sscjs', () => jest.fn(() => ({ find: jest.fn(() => Promise.resolve([])) })));
jest.doMock('mongodb', () => {
  const actual = jest.requireActual('mongodb');
  const { EventEmitter: MockEmitter } = require('events');
  const MockMongoClient = jest.fn(() => {
    const client = new MockEmitter();
    client.db = () => mockFake.db;
    client.connect = jest.fn(() => {
      client.emit('topologyDescriptionChanged', { newDescription: { hasDataBearingServers: true } });
      return Promise.resolve(client);
    });
    return client;
  });
  return { ...actual, MongoClient: MockMongoClient };
});

process.on('unhandledRejection', () => {});

const request = require('supertest');
let app;
let utils;

const P1 = new ObjectId().toHexString();
const P2 = new ObjectId().toHexString();
const GADGET_ACCOUNT = 'gadget.payee';

function seed() {
  mockFake.reset();
  const product = (id, name) => ({ _id: new ObjectId(id), name, level: 1, type: 'ticket', active: true, count: 5,
    price: [{ price: 100, currency: 'AFIT' }], benefits: { time_span: 3, time_unit: 'posts' } });
  mockFake.rows('products').push(product(P1, 'Shoe'), product(P2, 'Band'));
}

// A HIVE transfer as findVerifyTrx stores it once found on chain.
function paid(trx, from, memoIds, to = GADGET_ACCOUNT) {
  const exp = new Date(Date.now() + 30 * 60 * 1000).toISOString().slice(0, 19);
  mockFake.rows('verified_tx').push({ tx_id: trx, chain: 'HIVE', date: new Date(),
    tx: { expiration: exp, operations: [['transfer', { from, to, amount: '5.000 HIVE', memo: 'buy-gadget:' + memoIds }]] } });
}

const ROUTES = {
  single: (user, trx) => `/buyGadgetHive/${user}/${P1}/1/${trx}/HIVE`,
  singleKeychain: (user, trx) => `/buyGadgetHiveKeychain/${user}/${P1}/${trx}/HIVE`,
  multi: (user, trx) => `/buyMultiGadgetHive/${user}/${P1}-${P2}/1/${trx}/HIVE`,
  multiKeychain: (user, trx) => `/buyMultiGadgetHiveKeychain/${user}/${P1}-${P2}/${trx}/HIVE`,
};
const memoOf = (route) => (route.startsWith('multi') ? `${P1}-${P2}` : P1);
const itemsOf = (route) => (route.startsWith('multi') ? 2 : 1);
const get = (url) => request(app).get(url).then((r) => r.body);
const gadgetsOf = (user) => mockFake.rows('user_gadgets').filter((g) => g.user === user);

beforeAll((done) => {
  const origSetTimeout = global.setTimeout;
  jest.spyOn(global, 'setTimeout').mockImplementation((fn, delay) => (typeof delay === 'number' && delay > 5000 ? null : origSetTimeout(fn, delay)));
  jest.spyOn(global, 'setInterval').mockImplementation(() => null);
  const express = require('express');
  const origListen = express.application.listen;
  express.application.listen = jest.fn(() => ({ setTimeout: jest.fn(), close: jest.fn() }));
  global.client = mockChain();

  app = require('../app');
  utils = require('../utils');
  utils.getAccountData = jest.fn(() => Promise.resolve({}));
  utils.getChainInfo = jest.fn(() => Promise.resolve({}));
  utils.sendNotification = jest.fn();
  const realVerify = utils.verifyGadgetPayTransaction;
  jest.spyOn(utils, 'verifyGadgetPayTransaction').mockImplementation((u, g, _p, _alt, ...rest) => realVerify(u, g, 1, 1, ...rest));
  // the Keychain routes' chain lookup: a trx is "found" the first time, then already stored
  jest.spyOn(utils, 'findVerifyTrx').mockImplementation(async (req) => (
    mockFake.rows('keychain_seen').some((r) => r._id === req.params.trxID)
      ? { error: 'trx already exists' }
      : (mockFake.rows('keychain_seen').push({ _id: req.params.trxID }), { success: true })));
  const gadgetRules = require('../gadget_rules');
  jest.spyOn(gadgetRules, 'purchaseCheck').mockResolvedValue({ ok: true });

  express.application.listen = origListen;
  origSetTimeout(done, 300);
}, 30000);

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

describe('start-up', () => {
  test('the order indexes are created on connect', () => {
    // seed() resets rows only; the index calls from boot are kept
    expect(mockFake.indexes('gadget_transactions_hive').map((i) => i.name).sort()).toEqual(['pending_orders', 'trxID']);
  });
});

describe('Keychain routes', () => {
  test('a chain check that fails for another reason still answers error', async () => {
    paid('t6', 'alice', P1);
    utils.findVerifyTrx.mockResolvedValueOnce({ error: 'verification unavailable' }).mockResolvedValueOnce(false);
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
