/**
 * The ban check on app.js routes (ban_check.js): a banned account's HIVE gadget order is refused and
 * recorded for a refund, activation is refused, and a security hold gets no session and no session
 * route. A failed ban list read refuses with a retry, before any payment is used.
 */

const { ObjectId } = require('mongodb');
const jwt = require('jsonwebtoken');
const { bootHiveBuyApp, seedPayment, seedAfitBuy } = require('./helpers/app_on_fake_db');
const { hashToken } = require('../session_token');

const GADGET_ACCOUNT = 'gadget.payee';
const ctx = bootHiveBuyApp({ gadget_buy_account: GADGET_ACCOUNT, actifitWebVoteToken: 'vote-secret' });
const mockFake = ctx.fake;
const request = require('supertest');
const TEST_CONFIG = JSON.parse(jest.requireActual('fs').readFileSync(require('path').join(__dirname, 'test-config.json'), 'utf8'));
const SECRET = TEST_CONFIG.secret;

const P1 = new ObjectId().toHexString();
const get = (url, headers = {}) => request(ctx.app).get(url).set(headers);
const gadgetsOf = (user) => mockFake.rows('user_gadgets').filter((g) => g.user === user);
const ban = (user, extra = {}) => mockFake.rows('banned_accounts').push({ user, ban_status: 'active', ban_reason: 'x', ...extra });

// the ban list is read once a minute, and a list under 10 minutes old answers while it refreshes
// in the background: move the clock past 10 minutes before each test, so each reads its own bans
const realNow = Date.now;
let offset = 0;
beforeAll(() => jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offset));
beforeEach(() => {
  offset += 11 * 60 * 1000;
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

test('a banned account\'s AFIT gadget buy is refused before the trx is used', async () => {
  ban('alice');
  seedAfitBuy(mockFake, 'af1', 'alice', P1);
  expect((await get(`/buyGadget/alice/${P1}/1/af1/HIVE`)).body).toEqual({ error: 'This account cannot buy or use gadgets', reason: 'banned' });
  expect(mockFake.rows('consumed_tx')).toHaveLength(0);
  expect(gadgetsOf('alice')).toHaveLength(0);
});

test('the buy pre-check tells a banned account it cannot buy (before it pays)', async () => {
  ban('alice');
  expect((await get(`/productBuyCheck/alice/${P1}`)).body).toEqual({ ok: false, reason: 'banned', error: 'This account cannot buy or use gadgets' });
  expect((await get(`/productBuyCheck/carol/${P1}`)).body).toEqual({ ok: true });
});

test('a pending order of an account banned since it paid is refused on retry, for a refund', async () => {
  seedPayment(mockFake, 'p1', 'erin', P1, GADGET_ACCOUNT);
  mockFake.rows('gadget_transactions_hive').push({ _id: 'hive_order:p1', trxID: 'p1', user: 'erin', status: 'pending', product_id: P1,
    date: new Date(), ticket_row_ids: [new ObjectId()], gadget_row_ids: [new ObjectId()], stock_idx: [], delivered_idx: [] });
  ban('erin');
  const res = (await get(`/buyGadgetHive/erin/${P1}/1/p1/HIVE`)).body;
  expect(res).toMatchObject({ reason: 'banned', refund_pending: true });
  expect(mockFake.rows('gadget_transactions_hive')[0]).toMatchObject({ status: 'refused', reason: 'banned', refund_pending: true });
  expect(gadgetsOf('erin')).toHaveLength(0);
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

  test('web rewards: a security hold earns nothing with an old session; others go on to the checks', async () => {
    const votes = jest.spyOn(ctx.utils, 'countActifitVotesToday').mockResolvedValue(0);
    jest.spyOn(ctx.utils, 'hiveAccountExists').mockResolvedValue(true);
    ban('held', { ban_type: 'security_hold' });
    const held = await get('/rewardActifitWebVote/held?url=x&web_vote_token=vote-secret', sessionFor('held'));
    expect(held.body).toMatchObject({ rewarded: false });
    expect(votes).not.toHaveBeenCalled();
    await get('/rewardActifitWebVote/frank?url=x&web_vote_token=vote-secret', sessionFor('frank'));
    expect(votes).toHaveBeenCalledWith('frank');
    expect(mockFake.rows('token_transactions')).toHaveLength(0);
    votes.mockRestore();
  });

  test('a BSC wallet must be a BSC address to be stored', async () => {
    const store = (wallet) => get('/storeUserWalletAddress?user=hank&wallet=' + encodeURIComponent(wallet), sessionFor('hank'));
    expect((await store('my wallet')).body).toEqual({ error: 'incorrect address' });
    expect((await store('0x' + 'a'.repeat(39))).body).toEqual({ error: 'incorrect address' });
    expect(mockFake.rows('user_wallet_address')).toHaveLength(0);
    // a mixed-case address with a wrong checksum (web3 would throw on it)
    expect((await store('0x' + 'aB3'.repeat(13) + 'c')).body).toEqual({ error: 'incorrect address' });
    expect(mockFake.rows('user_wallet_address')).toHaveLength(0);
    // a real address goes on to be stored, with 0x added when it is missing (the fake DB does not
    // report `acknowledged`, so the answer is not checked)
    expect((await store('ab3'.repeat(13) + 'c')).body).not.toEqual({ error: 'incorrect address' });
    expect(mockFake.rows('user_wallet_address')).toEqual([expect.objectContaining({ user: 'hank', chain: 'BSC', wallet: '0x' + 'ab3'.repeat(13) + 'c' })]);
  });

  test('settings saved through Keychain keep known keys only', async () => {
    ctx.utils.findVerifyTrx.mockResolvedValueOnce({ operations: [['custom_json',
      { required_posting_auths: ['gina'], id: 'actifit-settings', json: JSON.stringify({ post: true, probe: 'x', 'user_tokens.tokens': 9 }) }]] });
    expect((await get('/updateSettingsKeychain/k1?user=gina&operation=1')).body).toEqual({ success: true });
    expect(mockFake.rows('user_settings')).toEqual([expect.objectContaining({ user: 'gina', settings: { post: true } })]);
  });

  test('settings saved with a session keep known keys only', async () => {
    const res = await get(`/updateSettings/?user=hank&settings=${encodeURIComponent('{"post":false,"probe_marker":"i1"}')}`, sessionFor('hank'));
    expect(res.body).toEqual({ success: true });
    expect(mockFake.rows('user_settings')).toEqual([expect.objectContaining({ user: 'hank', settings: { post: false } })]);
  });

  test('login of a plain (non-hold) ban goes ahead', async () => {
    ban('spammer');
    jest.spyOn(ctx.utils, 'validateAccountLogin').mockResolvedValueOnce({ result: true, account: { name: 'spammer' } });
    const res = await request(ctx.app).post('/loginAuth').set('X-Forwarded-For', '10.1.0.1').send({ username: 'spammer', ppkey: 'k' });
    expect(res.status).toBe(200);
    expect(mockFake.rows('user_login_token').filter((r) => r.user === 'spammer')).toHaveLength(1);
  });

  test('login when the ban list cannot be read: 503, no session written', async () => {
    offset += 11 * 60 * 1000;
    mockFake.failNext('banned_accounts', 'find');
    jest.spyOn(ctx.utils, 'validateAccountLogin').mockResolvedValueOnce({ result: true, account: { name: 'ivy' } });
    const res = await request(ctx.app).post('/loginAuth').set('X-Forwarded-For', '10.1.0.2').send({ username: 'ivy', ppkey: 'k' });
    expect(res.status).toBe(503);
    expect(mockFake.rows('user_login_token')).toHaveLength(0);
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
  const from = { 'X-Forwarded-For': '10.2.0.1' };
  test('wrong passwords are rate limited per IP, on all three routes', async () => {
    let last;
    for (let i = 0; i < 21; i++) last = await get('/updateProdStatus?specPass=wrong' + i + '&user=x&status=s&trx_id=1', from);
    expect(last.status).toBe(429);
    expect((await get('/cancelAFITBuy?specPass=wrong', from)).status).toBe(429);
    expect((await get('/refundPurchase?specPass=wrong', from)).status).toBe(429);
    expect((await get('/cancelAFITBuy?specPass=wrong', { 'X-Forwarded-For': '10.2.0.2' })).status).not.toBe(429);
  });

  test('the right password is not counted or blocked', async () => {
    const res = await get('/cancelAFITBuy?specPass=' + encodeURIComponent(TEST_CONFIG.specPass), from);
    expect(res.status).not.toBe(429);
  });
});
