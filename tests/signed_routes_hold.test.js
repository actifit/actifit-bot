/**
 * The routes that take a signed transaction instead of a session follow a security hold like the
 * session routes do, and the wallet routes keep and show BSC addresses only.
 */

const { ObjectId } = require('mongodb');
const jwt = require('jsonwebtoken');
const ethutil = require('ethereumjs-util');
const { bootHiveBuyApp } = require('./helpers/app_on_fake_db');
const { hashToken } = require('../session_token');

const ctx = bootHiveBuyApp();
const mockFake = ctx.fake;
const request = require('supertest');
const SECRET = JSON.parse(jest.requireActual('fs').readFileSync(require('path').join(__dirname, 'test-config.json'), 'utf8')).secret;

const get = (url, headers = {}) => request(ctx.app).get(url).set(headers);
const ban = (user, extra = {}) => mockFake.rows('banned_accounts').push({ user, ban_status: 'active', ban_reason: 'x', ...extra });
const hold = (user) => ban(user, { ban_type: 'security_hold' });

// each test reads its own bans: past 10 minutes the cached list is not used (as in ban_routes.test.js)
const realNow = Date.now;
let offset = 0;
beforeAll(() => jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offset));
beforeEach(() => {
  offset += 11 * 60 * 1000;
  mockFake.reset();
  ctx.utils.findVerifyTrx.mockClear();
});

const GID = new ObjectId().toHexString();
const ROUTES = [
  ['updateSettingsKeychain', (u) => `/updateSettingsKeychain/t1?user=${u}&operation=1`],
  ['deleteAccountKeychain', (u) => `/deleteAccountKeychain/t1?user=${u}&operation=1`],
  ['verifySignBSCAddKeychain', (u) => `/verifySignBSCAddKeychain/t1?user=${u}&operation=1&wallet=w&nonce=n&sign=s`],
  ...['addFriend', 'cancelFriendRequest', 'acceptFriend', 'dropFriendship'].flatMap((r) => [
    [r, (u) => `/${r}/${u}/bob/1/t1/HIVE`],
    [r + 'HiveKeychain', (u) => `/${r}HiveKeychain/${u}/bob/1/t1/HIVE`],
  ]),
  ['deactivateGadget', (u) => `/deactivateGadget/${u}/${GID}/1/t1/HIVE`],
  ['deactivateGadgetKeychain', (u) => `/deactivateGadgetKeychain/${u}/${GID}/t1/HIVE`],
];

describe.each(ROUTES)('%s', (_name, url) => {
  test.each(['held', 'HELD', '@held'])('a security hold is refused before the transaction is looked at (%s)', async (name) => {
    hold('held');
    const res = await get(url(name));
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'account_suspended' });
    expect(ctx.utils.findVerifyTrx).not.toHaveBeenCalled();
  });

  test('the ban list cannot be read: 503', async () => {
    mockFake.failNext('banned_accounts', 'find');
    expect((await get(url('dave'))).status).toBe(503);
    expect(ctx.utils.findVerifyTrx).not.toHaveBeenCalled();
  });

  test('a plain ban and an account with no ban go on', async () => {
    ban('spammer');
    for (const user of ['spammer', 'carol']) {
      const res = await get(url(user));
      expect([403, 503]).not.toContain(res.status);
    }
  });
});

test.each(ROUTES.slice(0, 3))('%s: the account must be one plain name', async (_name, url) => {
  hold('held');
  for (const q of ['user[]=held', 'user=held&user=held', 'user[a]=held']) {
    const res = await get(url('X').replace('user=X', q));
    expect(res.body).toEqual({ status: 'error' });
  }
  expect(ctx.utils.findVerifyTrx).not.toHaveBeenCalled();
});

test('settings signed by an account with no hold are saved', async () => {
  ctx.utils.findVerifyTrx.mockResolvedValueOnce({ operations: [['custom_json',
    { required_posting_auths: ['gina'], id: 'actifit-settings', json: JSON.stringify({ post: true }) }]] });
  expect((await get('/updateSettingsKeychain/k1?user=gina&operation=1')).body).toEqual({ success: true });
  expect(mockFake.rows('user_settings')).toHaveLength(1);
});

describe('wallets', () => {
  const PRIV = Buffer.alloc(32, 7);
  const ADDRESS = ethutil.bufferToHex(ethutil.privateToAddress(PRIV));
  const NOT_AN_ADDRESS = 'some other text';

  const signedStore = (query = '') => {
    const nonce = 'n1';
    const { v, r, s } = ethutil.ecsign(ethutil.keccak(Buffer.from('\x19Ethereum Signed Message:\n' + nonce.length + nonce, 'utf-8')), PRIV);
    ctx.utils.findVerifyTrx.mockResolvedValueOnce({ operations: [['custom_json',
      { required_posting_auths: ['gina'], id: 'actifit-bsc-wallet', json: JSON.stringify({ wallet: ADDRESS }) }]] });
    return get(`/verifySignBSCAddKeychain/w1?user=gina&operation=1&wallet=${ADDRESS}&nonce=${nonce}&sign=${ethutil.toRpcSig(v, r, s)}${query}`);
  };
  afterEach(() => ctx.utils.findVerifyTrx.mockReset().mockResolvedValue(false));

  test.each(['', '&chain=BSC', '&chain=bsc'])('a signed BSC wallet is stored under BSC (%s)', async (query) => {
    await signedStore(query);
    expect(mockFake.rows('user_wallet_address')).toEqual([expect.objectContaining({ user: 'gina', chain: 'BSC', wallet: ADDRESS })]);
  });

  test('a signed wallet for another chain is not stored', async () => {
    expect((await signedStore('&chain=OTHER')).body).toEqual({ error: 'incorrect address' });
    expect(mockFake.rows('user_wallet_address')).toHaveLength(0);
  });

  test.each(['', '&chain=BSC', '&chain=OTHER', '&chain[]=OTHER'])('with a session, only a BSC address is stored (%s)', async (query) => {
    const token = jwt.sign({ username: 'hank' }, SECRET, { expiresIn: '1h' });
    mockFake.rows('user_login_token').push({ user: 'hank', token_hash: hashToken(token) });
    const res = await get(`/storeUserWalletAddress?user=hank&wallet=${encodeURIComponent(NOT_AN_ADDRESS)}${query}`, { 'x-acti-token': 'Bearer ' + token });
    expect(res.body).toEqual({ error: 'incorrect address' });
    expect(mockFake.rows('user_wallet_address')).toHaveLength(0);
  });

  test.each(['&chain[a]=BSC', '&chain[]=OTHER'])('a chain that is not text is refused, not left hanging (%s)', async (query) => {
    expect((await signedStore(query)).body).toEqual({ error: 'incorrect address' });
  });

  test('bridge rows show an address and transaction ids only', async () => {
    const trx = 'ab'.repeat(20);
    mockFake.rows('bsc_bridge_queue').push(
      { user: 'ivy', status: 'pending', wallet: ADDRESS, afitTrx: trx, hbdTrx: trx },
      { user: 'jack', status: 'complete', wallet: NOT_AN_ADDRESS, afitTrx: 'x y', hbdTrx: 'ab'.repeat(32) });
    expect((await get('/pendingBridgeTransactions')).body).toEqual([expect.objectContaining({ user: 'ivy', wallet: ADDRESS, afitTrx: trx, hbdTrx: trx })]);
    const blank = [expect.objectContaining({ user: 'jack', wallet: '', afitTrx: '', hbdTrx: '' })];
    expect((await get('/completedBridgeTransactions')).body).toEqual(blank);
    expect((await get('/userBridgeTransactions?user=jack')).body).toEqual(blank);
  });

  test('only rows holding an address are shown', async () => {
    mockFake.rows('user_wallet_address').push(
      { user: 'ivy', chain: 'BSC', wallet: ADDRESS },
      { user: 'kim', chain: 'BSC', wallet: '0X' + ADDRESS.slice(2) },
      { user: 'jack', chain: 'BSC', wallet: NOT_AN_ADDRESS },
      { user: 'jack', chain: 'OTHER', wallet: NOT_AN_ADDRESS },
      { user: 'jack', chain: 'BSC' });
    expect((await get('/getUserWalletAddress?user=ivy')).body).toEqual([expect.objectContaining({ user: 'ivy', wallet: ADDRESS })]);
    expect((await get('/getUserWalletAddress?user=kim')).body).toHaveLength(1);
    expect((await get('/getUserWalletAddress?user=jack')).body).toEqual([]);
    expect((await get('/getUserWalletAddress?user=jack&chain=OTHER')).body).toEqual([]);
    expect((await get('/getUserWalletAddress?user[]=jack')).body).toEqual({ error: 'error' });
  });
});

test.each(['/productBought', '/productBought?user=a', '/productBought?user=a&product_id[x]=1',
  '/productBoughtToken?user=a&product_id=1', '/gadgetBoughtName?user=a'])('%s: missing or malformed parameters are answered once', async (url) => {
  const reads = jest.spyOn(mockFake.db, 'collection');
  try {
    expect((await get(url)).body).toEqual({ error: 'generic error' });
    expect(reads).not.toHaveBeenCalled();
  } finally { reads.mockRestore(); }
});
