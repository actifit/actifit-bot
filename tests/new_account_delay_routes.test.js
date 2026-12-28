/**
 * The new-account delay on the web reward routes and the AFIT move order (app.js wiring).
 */
const jwt = require('jsonwebtoken');
const { bootHiveBuyApp } = require('./helpers/app_on_fake_db');
const { hashToken } = require('../session_token');

const ctx = bootHiveBuyApp({ actifitWebVoteToken: 'vote-secret', new_account_delay_days: 7,
  max_afit_to_se_day: 5000, free_movable_afit_day: 300, afitx_afit_move_ratio: 100 });
const mockFake = ctx.fake;
const request = require('supertest');
const SECRET = JSON.parse(jest.requireActual('fs').readFileSync(require('path').join(__dirname, 'test-config.json'), 'utf8')).secret;

const DAY = 24 * 60 * 60 * 1000;
const chainAge = {}; // user -> days old
const sessionFor = (user) => {
  const token = jwt.sign({ username: user }, SECRET, { expiresIn: '1h' });
  mockFake.rows('user_login_token').push({ user, token_hash: hashToken(token) });
  return { 'x-acti-token': 'Bearer ' + token };
};

beforeEach(() => {
  mockFake.reset();
  // the ban list is cached: the banned creator is there from the first read on
  mockFake.rows('banned_accounts').push({ user: 'banned.maker', ban_status: 'active', ban_type: 'security_hold' });
  jest.spyOn(ctx.utils, 'hiveDatabaseCall').mockImplementation(async (method, params) => {
    if (method === 'get_accounts') {
      if (params[0][0] === 'mixed1') return [{ name: 'other', created: '2020-01-01T00:00:00' }];
      const days = chainAge[params[0][0]];
      return days === undefined ? [] : [{ name: params[0][0], created: new Date(Date.now() - days * DAY).toISOString().slice(0, 19) }];
    }
    if (method === 'get_account_history') {
      const creator = params[0] === 'fresh2' ? 'banned.maker' : 'maker';
      return [[0, { op: ['account_create', { creator, new_account_name: params[0] }] }]];
    }
    return null;
  });
  jest.spyOn(ctx.utils, 'hiveAccountExists').mockResolvedValue(true);
});
afterEach(() => jest.restoreAllMocks());

describe('web rewards', () => {
  test('an account under 7 days old earns nothing; an older one goes on to the checks', async () => {
    chainAge.fresh1 = 2;
    chainAge.older1 = 8;
    const votes = jest.spyOn(ctx.utils, 'countActifitVotesToday').mockResolvedValue(0);
    const fresh = await request(ctx.app).get('/rewardActifitWebVote/fresh1?url=x&web_vote_token=vote-secret').set(sessionFor('fresh1'));
    expect(fresh.body).toMatchObject({ rewarded: false });
    expect(votes).not.toHaveBeenCalled();
    await request(ctx.app).get('/rewardActifitWebVote/older1?url=x&web_vote_token=vote-secret').set(sessionFor('older1'));
    expect(votes).toHaveBeenCalledWith('older1');
    expect(mockFake.rows('token_transactions')).toHaveLength(0);
  });

  test('a creation time that cannot be read earns nothing', async () => {
    const votes = jest.spyOn(ctx.utils, 'countActifitVotesToday').mockResolvedValue(5);
    const res = await request(ctx.app).get('/rewardActifitWebVote/nochain1?url=x&web_vote_token=vote-secret').set(sessionFor('nochain1'));
    expect(res.body).toMatchObject({ rewarded: false });
    expect(votes).not.toHaveBeenCalled();
  });

  test('a young account created by a banned account is listed for review', async () => {
    chainAge.fresh2 = 1;
    await request(ctx.app).get('/rewardActifitWebVote/fresh2?url=x&web_vote_token=vote-secret').set(sessionFor('fresh2'));
    await new Promise((r) => setTimeout(r, 20));
    expect(mockFake.rows('new_account_reviews')).toEqual([expect.objectContaining({ _id: 'fresh2', creator: 'banned.maker', status: 'open' })]);
  });
});

describe('AFIT move to Hive-Engine', () => {
  const order = (user) => request(ctx.app).post('/initiateAFITMoveSE').set(sessionFor(user)).send({ amount: 10 });

  test('an account under 7 days old cannot place an order; nothing is stored', async () => {
    chainAge.fresh3 = 3;
    mockFake.rows('user_tokens').push({ _id: 'fresh3', user: 'fresh3', tokens: 100 });
    const res = await order('fresh3');
    expect(res.body.error).toMatch(/^New accounts can move AFIT to Hive-Engine from \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/);
    expect(mockFake.rows('powering_down_he')).toHaveLength(0);
  });

  test("another account's row is not taken for the user's: no order", async () => {
    mockFake.rows('user_tokens').push({ _id: 'mixed1', user: 'mixed1', tokens: 100 });
    const res = await order('mixed1');
    expect(res.body.error).toMatch(/try again later/);
    expect(mockFake.rows('powering_down_he')).toHaveLength(0);
  });

  test('an older account places its order', async () => {
    chainAge.older2 = 30;
    mockFake.rows('user_tokens').push({ _id: 'older2', user: 'older2', tokens: 100 });
    const res = await order('older2');
    expect(res.body).toMatchObject({ status: 'Success' });
    expect(mockFake.rows('powering_down_he')).toEqual([expect.objectContaining({ user: 'older2', daily_afit_transfer: 10 })]);
  });
});
