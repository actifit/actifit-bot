// The counter of calls with and without a login (session_count.js), alone and on app.js.
const jwt = require('jsonwebtoken');
const { createSessionCounter, ROUTES } = require('../session_count');
const { hashToken } = require('../session_token');
const { bootHiveBuyApp } = require('./helpers/app_on_fake_db');

const settle = () => new Promise((r) => setImmediate(r));

describe('createSessionCounter', () => {
  const make = (over = {}) => {
    const logs = [];
    const c = createSessionCounter({
      userOf: (t) => (t.startsWith('tok-') ? t.slice(4) : null),
      hasSession: async (u) => u !== 'loggedout',
      log: (m) => logs.push(m),
      ...over,
    });
    const call = async (path, headers = {}, method = 'GET') => {
      const next = jest.fn();
      c.middleware({ path, headers, method }, {}, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledWith();
      await settle(); await settle();
    };
    const totals = () => { c.flush(); return logs.length ? JSON.parse(logs.pop().replace('login counts: ', '')) : {}; };
    return { call, totals, logs };
  };
  const P = '/addFriend/alice/bob/1/t/HIVE';

  test('tells the states apart, by route and client', async () => {
    const { call, totals } = make();
    await call(P);
    await call(P, { 'x-acti-token': 'Bearer tok-alice' });
    await call(P, { authorization: 'Bearer tok-alice' });
    await call(P, { 'x-acti-token': 'tok-carol' });
    await call(P, { 'x-acti-token': 'junk' });
    await call('/addFriend/loggedout/bob/1/t/HIVE', { 'x-acti-token': 'tok-loggedout' });
    expect(totals()).toEqual({ 'addFriend | other | none': 1, 'addFriend | other | ok': 2, 'addFriend | other | other': 1, 'addFriend | other | invalid': 2 });
    expect(totals()).toEqual({}); // a flush starts from zero, and nothing to say logs nothing
  });

  test.each([
    [{ 'user-agent': 'Mozilla/5.0 (Linux; Android 14)' }, 'web'],
    [{ 'user-agent': 'Dalvik/2.1.0 (Linux; U; Android 14)' }, 'android'],
    [{ 'user-agent': 'Dalvik/2.1.0 (Linux)', 'x-app-version': '1.0.2' }, 'android 1.0.2'],
    [{ 'user-agent': 'Actifit/31 CFNetwork/1568.200.51 Darwin/24.1.0' }, 'ios 31'],
    [{ 'user-agent': 'Actifit/31 CFNetwork/1 Darwin/24', 'x-app-version': '<alice>' }, 'ios 31'],
    [{}, 'other'],
  ])('client %j is %s', async (headers, name) => {
    const { call, totals } = make();
    await call(P, headers);
    expect(totals()).toEqual({ ['addFriend | ' + name + ' | none']: 1 });
  });

  test('a failed lookup is counted as unknown; other paths and methods are not counted', async () => {
    const { call, totals } = make({ hasSession: async () => { throw new Error('db down'); } });
    await call(P, { 'x-acti-token': 'tok-alice' });
    await call('/userFriends/alice');
    await call('/addFriend/alice/bob');
    await call(P, {}, 'OPTIONS');
    await call('/ADDFRIEND/alice/bob/1/t/HIVE');
    expect(totals()).toEqual({ 'addFriend | other | unknown': 1, 'addFriend | other | none': 1 });
  });

  test('made-up versions cannot grow the list without end', async () => {
    const { call, totals } = make();
    for (let i = 0; i < 600; i++) await call(P, { 'x-app-version': '1.' + i });
    const t = totals();
    expect(Object.keys(t)).toHaveLength(501);
    expect(t['addFriend | rest | none']).toBe(100);
  });
});

describe('on app.js', () => {
  const ctx = bootHiveBuyApp();
  const request = require('supertest');
  const SECRET = JSON.parse(jest.requireActual('fs').readFileSync(require('path').join(__dirname, 'test-config.json'), 'utf8')).secret;

  test('ROUTES are exactly the gadget and friend confirm routes', () => {
    const paths = ctx.app._router ? ctx.app._router.stack : ctx.app.router.stack;
    const found = paths.filter((l) => l.route && typeof l.route.path === 'string')
      .map((l) => /^\/(\w+)\/:(?:user|userA)\/.*:trxID\/:bchain/.exec(l.route.path)).filter(Boolean).map((m) => m[1])
      .filter((n) => /gadget|friend/i.test(n));
    expect([...new Set(found)].sort()).toEqual([...ROUTES].sort());
  });

  test('a call answers the same with no login, a wrong one and a valid one', async () => {
    const token = jwt.sign({ username: 'alice' }, SECRET, { expiresIn: '1h' });
    ctx.fake.rows('user_login_token').push({ user: 'alice', token_hash: hashToken(token) });
    const answers = [];
    for (const h of [{}, { 'x-acti-token': 'Bearer junk' }, { 'x-acti-token': 'Bearer ' + token }]) {
      const r = await request(ctx.app).get('/deactivateGadget/alice/abc/1/nope/HIVE').set(h);
      answers.push([r.status, r.body]);
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });
});
