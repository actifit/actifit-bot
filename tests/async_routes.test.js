/** Every route answers: a rejected handler gives a 500, and malformed parameters never leave a request open. */
const express = require('express');
const request = require('supertest');
const { answerFailedRoutes } = require('../async_routes');
const jwt = require('jsonwebtoken');
const { hashToken } = require('../session_token');
const { bootHiveBuyApp } = require('./helpers/app_on_fake_db');

describe('answerFailedRoutes', () => {
  const app = express();
  app.set('kept', 'value');
  answerFailedRoutes(app);
  const fail = async () => { throw new Error('secret detail'); };
  const pass = async (req, res, next) => next();
  app.get('/reject', fail);
  app.post('/reject', pass, [pass, fail]);
  app.get('/cached', async (req, res) => { res.set('Cache-Control', 'public, max-age=300'); throw new Error('db'); });
  app.get('/after-answer', async (req, res) => { res.send({ ok: 1 }); throw new Error('late'); });
  app.get('/ok', pass, (req, res) => res.send({ ok: 2 }));
  app.get('/sync', () => { throw new Error('sync'); });
  app.use((err, req, res, next) => res.status(418).send({ error: 'handler' })); // eslint-disable-line no-unused-vars
  let unhandled;
  const count = () => { unhandled++; };
  beforeAll(() => { unhandled = 0; process.on('unhandledRejection', count); jest.spyOn(console, 'error').mockImplementation(() => {}); });
  afterAll(async () => {
    await new Promise((r) => setTimeout(r, 20));
    process.removeListener('unhandledRejection', count);
    console.error.mockRestore();
    expect(unhandled).toBe(0);
  });

  test.each(['get', 'post'])('%s: a rejected handler answers 500 without the details', async (method) => {
    const res = await request(app)[method]('/reject');
    expect([res.status, res.body]).toEqual([500, { error: 'error' }]);
  });
  test('the 500 is never cached, whatever the route set before', async () => {
    const res = await request(app).get('/cached');
    expect([res.status, res.headers['cache-control']]).toEqual([500, 'no-store']);
  });
  test('an answer already given stands', async () => {
    const res = await request(app).get('/after-answer');
    expect([res.status, res.body]).toEqual([200, { ok: 1 }]);
  });
  test('middleware, plain handlers, their errors and settings work as before', async () => {
    expect((await request(app).get('/ok')).body).toEqual({ ok: 2 });
    expect((await request(app).get('/sync')).status).toBe(418);
    expect(app.get('kept')).toBe('value');
  });
});

describe('the app', () => {
  const ctx = bootHiveBuyApp();
  const get = (url) => request(ctx.app).get(url).timeout(4000);
  beforeEach(() => ctx.fake.reset());

  test.each([
    ['/gadgetBought', { error: 'generic error' }], ['/gadgetBought?user[]=a&gadget_id=1', { error: 'generic error' }],
    ['/downEbook', { error: 'generic error' }], ['/downEbook?user=a&access_token[x]=1&product_id=1', { error: 'generic error' }],
    ['/findUniqueUsers?days=x', {}], ['/findUniqueUsers?days[]=1&days[]=2', {}],
    ['/getEstimatedReward?user[]=a', { error: 'user param required' }],
    ['/getPostFullAFITPayReward?user=a&url[]=b', { token_count: 0 }],
  ])('%s is answered once, without a database read', async (url, body) => {
    const reads = jest.spyOn(ctx.fake.db, 'collection');
    const res = await get(url);
    expect([res.status, res.body]).toEqual([200, body]);
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
  });

  test('swap list: a limit that is not a number, or too large, is 300; a number is used', async () => {
    for (let i = 0; i < 310; i++) ctx.fake.rows('exchange_afit_steem').push({ upvote_processed: true, date: new Date(i), paid_afit: 1 });
    for (const [limit, count] of [['x', 300], ['-5', 300], ['999', 300], ['2', 2]]) {
      expect((await get('/getProcessedTokenSwapTrans/?limit=' + limit)).body.count).toBe(count);
    }
  });

  test('top token holders: the highest first, at most 1000 whatever is asked', async () => {
    for (let i = 0; i < 1010; i++) ctx.fake.rows('user_tokens').push({ _id: 'u' + i, user: 'u' + i, tokens: i });
    ctx.fake.rows('banned_accounts').push({ user: 'u1009', ban_status: 'active' });
    for (const [query, count] of [['', 1000], ['?count=x', 1000], ['?count=', 1000], ['?count=0', 1000], ['?count=-5', 1000], ['?count=99999', 1000], ['?count=2', 2]]) {
      const { body } = await get('/topTokenHolders' + query);
      expect([query, body.length, body[0].user]).toEqual([query, count, 'u1008']);
      const all = (await get('/topAFITHolders' + query)).body;
      expect([query, all.length, all[0].user]).toEqual([query, count, 'u1009']);
    }
  });

  test('transactions: at most 1000 rows a page, in general and per user', async () => {
    for (let i = 0; i < 1010; i++) ctx.fake.rows('token_transactions').push({ user: 'ivy', date: new Date(i), token_count: i });
    for (const path of ['/transactions', '/transactions/ivy']) {
      for (const [query, count] of [['', 1000], ['?itemCount=0', 1000], ['?itemCount=', 1000], ['?itemCount[]=', 1000], ['?itemCount=0x0', 1000], ['?itemCount=0x10', 1000],
        ['?itemCount=0.5', 1000], ['?itemCount=-3', 1000], ['?itemCount=5000', 1000], ['?itemCount=50', 50], ['?itemCount=1000&page=2', 10]]) {
        const { body } = await get(path + query);
        expect([path, query, body.length]).toEqual([path, query, count]);
      }
    }
  });

  test('posts by tag: the latest 1000', async () => {
    const find = jest.spyOn(ctx.fake.db, 'collection');
    const limit = jest.fn(() => ({ toArray: async () => [{ permlink: 'p' }] }));
    find.mockImplementationOnce(() => ({ find: () => ({ sort: () => ({ limit }) }) }));
    expect((await get('/postsbytag/actifit')).body).toEqual([{ permlink: 'p' }]);
    expect(limit).toHaveBeenCalledWith(1000);
    find.mockRestore();
  });

  test.each([['', 1], ['?days=7', 7], ['?days=36500', 31], ['?days=x', 1],
    ['?days=0', 0], ['?days=-1e9', 0], ['?days=-Infinity', 0], ['?days=-1&targetDate=%2B275760-09-13', 0]])('moderator activity covers at most 31 days (%s)', async (query, days) => {
    const pipelines = [];
    const spy = jest.spyOn(ctx.fake.db, 'collection').mockImplementation(() => ({
      find: () => ({ sort: () => ({ toArray: async () => [] }), toArray: async () => [] }),
      aggregate: (p) => { pipelines.push(p); return { toArray: async () => [] }; },
    }));
    await get('/moderatorActivity' + query);
    const conds = pipelines.pop()[2].$project.items.$filter.cond.$and;
    spy.mockRestore();
    expect((conds[0].$lte[1] - conds[1].$gt[1]) / 864e5).toBe(days);
  });

  test('the list of every gadget record is gone', async () => {
    expect((await get('/gadgetsBought')).status).toBe(404);
  });

  test.each(['datesort=x', 'datesort=0', 'sortByToken=7', 'datesort=-1'])('/transactionsByType sorts by 1 or -1 only (%s)', async (query) => {
    const res = await get('/transactionsByType/?type=Post&' + query);
    expect(res.status).toBe(200);
  });

  test('a failed database read is answered', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    ctx.fake.failNext('user_gadgets', 'find');
    const res = await get('/gadgetsBoughtByDate');
    expect([res.status, res.body]).toEqual([500, { error: 'error' }]);
    console.error.mockRestore();
  });

  test('a failed post reward is not cached', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    ctx.fake.failNext('token_transactions', 'find');
    ctx.fake.failNext('token_transactions', 'findOne');
    const res = await get('/getPostReward?user=ivy&url=a-post');
    expect([res.status, res.headers['cache-control']]).toEqual([500, 'no-store']);
    console.error.mockRestore();
  });

  test('a session that cannot be read is answered with 503, and works once it can', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const token = jwt.sign({ username: 'ivy' }, require('./test-config.json').secret, { expiresIn: '1h' });
    ctx.fake.rows('user_login_token').push({ user: 'ivy', token_hash: hashToken(token), token: hashToken(token), ppkey: 'x' });
    ctx.fake.failNext('user_login_token', 'find');
    const call = () => get('/reissueDownloadToken?product_id=1').set('x-acti-token', 'Bearer ' + token);
    const failed = await call();
    expect([failed.status, failed.body]).toEqual([503, { error: 'Please try again shortly' }]);
    expect((await call()).body).toEqual({ error: 'Access token record not found' });
    console.error.mockRestore();
  });

  test('ebook download: one answer when the token cannot be used up, no file, and no token in the log', async () => {
    const log = jest.spyOn(console, 'log');
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const access = jest.spyOn(require('fs'), 'access');
    ctx.fake.rows('user_product_key').push({ _id: 'k', user: 'ivy', product_id: '1', access_token: 'SECRETDOWNLOAD', enabled: true });
    ctx.fake.failNext('user_product_key', 'replaceOne');
    const res = await get('/downEbook?user=ivy&product_id=1&access_token=SECRETDOWNLOAD');
    await new Promise((r) => setTimeout(r, 50));
    expect([res.status, res.body]).toEqual([500, { error: 'System error processing access' }]);
    expect(access).not.toHaveBeenCalled();
    expect(JSON.stringify([log.mock.calls, err.mock.calls])).not.toContain('SECRETDOWNLOAD');
    for (const spy of [log, err, access]) spy.mockRestore();
  });

  test('the BSC wallet page row is used before an older one', async () => {
    const wallet = (c) => '0x' + c.repeat(40);
    ctx.fake.rows('user_wallet_address').push({ user: 'ivy', wallet: wallet('1') }, { user: 'ivy', chain: 'BSC', wallet: 'text' }, { user: 'kim', chain: 'bsc', wallet: wallet('2') }, { user: 'kim', chain: 'BSC', wallet: wallet('3') });
    const utilsWeb3 = require('web3').mock.results.map((r) => r.value).find((v) => v.eth);
    const balanceOf = jest.fn(() => ({ call: async () => '0' }));
    for (const r of utilsWeb3.eth.Contract.mock.results) r.value.methods.balanceOf = balanceOf;
    await get('/userFullBal/ivy');
    await get('/userFullBal/kim');
    expect(new Set(balanceOf.mock.calls.map(([a]) => a))).toEqual(new Set([wallet('1'), wallet('3')]));
  });
});
