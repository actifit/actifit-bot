/**
 * The ban check on app.js routes (ban_check.js): a banned account's HIVE gadget order is refused and
 * recorded for a refund, activation is refused, and a security hold gets no session and no session
 * route. A failed ban list read refuses with a retry, before any payment is used.
 */

const { ObjectId } = require('mongodb');
const jwt = require('jsonwebtoken');
const { bootHiveBuyApp, seedPayment } = require('./helpers/app_on_fake_db');
const { hashToken } = require('../session_token');

const GADGET_ACCOUNT = 'gadget.payee';
const ctx = bootHiveBuyApp({ gadget_buy_account: GADGET_ACCOUNT });
const mockFake = ctx.fake;
const request = require('supertest');
const SECRET = JSON.parse(jest.requireActual('fs').readFileSync(require('path').join(__dirname, 'test-config.json'), 'utf8')).secret;

const P1 = new ObjectId().toHexString();
const get = (url, headers = {}) => request(ctx.app).get(url).set(headers);
const gadgetsOf = (user) => mockFake.rows('user_gadgets').filter((g) => g.user === user);
const ban = (user, extra = {}) => mockFake.rows('banned_accounts').push({ user, ban_status: 'active', ban_reason: 'x', ...extra });

// the ban list is read once a minute: move the clock past that before each test
const realNow = Date.now;
let offset = 0;
beforeAll(() => jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offset));
beforeEach(() => {
  offset += 61 * 1000;
  mockFake.reset();
  mockFake.rows('products').push({ _id: new ObjectId(P1), name: 'Shoe', level: 1, type: 'ticket', active: true, count: 5,
    price: [{ price: 100, currency: 'AFIT' }], benefits: { time_span: 3, time_unit: 'posts' } });
});

describe.each([
  ['single', (u, trx) => `/buyGadgetHive/${u}/${P1}/1/${trx}/HIVE`],
  ['multi keychain', (u, trx) => `/buyMultiGadgetHiveKeychain/${u}/${P1}/${trx}/HIVE`],
])('HIVE order, %s', (_n, url) => {
  test('a banned buyer\'s paid order is refused, recorded for a refund, nothing delivered', async () => {
    ban('alice');
    seedPayment(mockFake, 'b1', 'alice', P1, GADGET_ACCOUNT);
    const res = (await get(url('alice', 'b1'))).body;
    expect(res).toMatchObject({ reason: 'banned', refund_pending: true });
    expect(gadgetsOf('alice')).toHaveLength(0);
    expect(mockFake.rows('gadget_transactions_hive')).toEqual([expect.objectContaining({ _id: 'hive_order:b1', status: 'refused', reason: 'banned' })]);
  });

  test('the ban list cannot be read: retryable, payment not used, then delivered', async () => {
    seedPayment(mockFake, 'b2', 'bob', P1, GADGET_ACCOUNT);
    // a failed read is covered by the last list for 10 minutes: past that, the lookup fails
    offset += 11 * 60 * 1000;
    mockFake.failNext('banned_accounts', 'find');
    const res = (await get(url('bob', 'b2'))).body;
    expect(res.reason).toBe('requirements_unavailable');
    expect(mockFake.rows('consumed_tx')).toHaveLength(0);
    offset += 61 * 1000;
    expect((await get(url('bob', 'b2'))).body).toEqual({ status: 'Success' });
    expect(gadgetsOf('bob')).toHaveLength(1);
  });
});

test('an account not banned buys as before', async () => {
  ban('someone_else');
  seedPayment(mockFake, 'b3', 'carol', P1, GADGET_ACCOUNT);
  expect((await get(`/buyGadgetHive/carol/${P1}/1/b3/HIVE`)).body).toEqual({ status: 'Success' });
});

test('a banned account cannot switch a gadget on (before its transaction is used)', async () => {
  ban('alice');
  const gid = new ObjectId().toHexString();
  expect((await get(`/activateGadget/alice/${gid}/1/a1/HIVE`)).body).toEqual({ error: 'This account cannot buy or use gadgets', reason: 'banned' });
  expect((await get(`/activateMultiGadget/alice/${gid}/1/a2/HIVE`)).body).toEqual({ error: 'This account cannot buy or use gadgets', reason: 'banned' });
  expect(mockFake.rows('consumed_tx')).toHaveLength(0);
});

describe('sessions', () => {
  const sessionFor = (user) => {
    const token = jwt.sign({ username: user }, SECRET, { expiresIn: '1h' });
    mockFake.rows('user_login_token').push({ user, token_hash: hashToken(token) });
    return { 'x-acti-token': 'Bearer ' + token };
  };
  const settingsCall = (user, headers) => get(`/updateSettings/?user=${user}&settings=${encodeURIComponent('{"post":true}')}`, headers);

  test('a security hold: every session route answers 403 account_suspended', async () => {
    ban('held', { ban_type: 'security_hold' });
    const res = await settingsCall('held', sessionFor('held'));
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'account_suspended' });
    expect(mockFake.rows('user_settings')).toHaveLength(0);
  });

  test('a plain (non-hold) ban keeps its session', async () => {
    ban('spammer');
    const res = await settingsCall('spammer', sessionFor('spammer'));
    expect(res.body).toEqual({ success: true });
    expect(mockFake.rows('user_settings')).toEqual([expect.objectContaining({ user: 'spammer', settings: { post: true } })]);
  });

  test('the ban list cannot be read: 503, nothing written', async () => {
    const headers = sessionFor('dave');
    offset += 11 * 60 * 1000;
    mockFake.failNext('banned_accounts', 'find');
    const res = await settingsCall('dave', headers);
    expect(res.status).toBe(503);
    expect(mockFake.rows('user_settings')).toHaveLength(0);
  });

  test('login of a security hold: 403 account_suspended, no session written', async () => {
    ban('held', { ban_type: 'security_hold' });
    jest.spyOn(ctx.utils, 'validateAccountLogin').mockResolvedValueOnce({ result: true, account: { name: 'held' } });
    const res = await request(ctx.app).post('/loginAuth').send({ username: 'held', ppkey: 'k' });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'account_suspended' });
    expect(mockFake.rows('user_login_token')).toHaveLength(0);
  });
});

describe('admin password routes', () => {
  test('rate limited per IP', async () => {
    let last;
    for (let i = 0; i < 21; i++) last = await get('/updateProdStatus?specPass=wrong' + i + '&user=x&status=s&trx_id=1');
    expect(last.status).toBe(429);
  });
});
