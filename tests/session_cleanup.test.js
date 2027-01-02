// The clean-up of old sessions, and notifications changed only by their owner.
const { ObjectId } = require('mongodb');
const jwt = require('jsonwebtoken');
const { hashToken, cleanOldSessions } = require('../session_token');
const { createFakeDb } = require('./helpers/fake_mongo');
const { bootHiveBuyApp } = require('./helpers/app_on_fake_db');

const ctx = bootHiveBuyApp();
const request = require('supertest');
const SECRET = JSON.parse(jest.requireActual('fs').readFileSync(require('path').join(__dirname, 'test-config.json'), 'utf8')).secret;
const token = jwt.sign({ username: 'alice' }, SECRET, { expiresIn: '1h' });
ctx.fake.rows('user_login_token').push({ user: 'alice', lastlogin: new Date(), token_hash: hashToken(token) });

describe('cleanOldSessions', () => {
  const now = Date.now();
  const at = (hours) => new Date(now - hours * 3600 * 1000);

  test('only old sessions without "keep me logged in" are removed, and go to the history', async () => {
    const fake = createFakeDb();
    fake.rows('user_login_token').push(
      { _id: 1, user: 'gone', lastlogin: at(20), token_hash: 'x', ppkey: 'p', token: 't' },
      { _id: 2, user: 'kept', lastlogin: at(20), keeploggedin: true, token_hash: 'y' },
      { _id: 4, user: 'keptios', lastlogin: at(20), keeploggedin: 'true', token_hash: 'w' },
      { _id: 3, user: 'recent', lastlogin: at(11), token_hash: 'z' },
    );
    expect(await cleanOldSessions(fake.db, now)).toBe(1);
    expect(fake.rows('user_login_token').map((r) => r.user)).toEqual(['kept', 'keptios', 'recent']);
    expect(fake.rows('user_login_history')).toEqual([{ _id: expect.anything(), user: 'gone', lastlogin: at(20) }]);
    expect(await cleanOldSessions(fake.db, now)).toBe(0);
  });

  test('an account that logs in again during the clean-up keeps its new session', async () => {
    const fake = createFakeDb();
    fake.rows('user_login_token').push({ _id: 1, user: 'back', lastlogin: at(20), token_hash: 'x' });
    const history = fake.db.collection('user_login_history');
    const insertMany = history.insertMany;
    history.insertMany = async (rows) => { fake.rows('user_login_token')[0].lastlogin = new Date(now); return insertMany(rows); };
    expect(await cleanOldSessions(fake.db, now)).toBe(0);
    expect(fake.rows('user_login_token')).toHaveLength(1);
    // and that session is cleaned up as usual once it is old
    history.insertMany = insertMany;
    expect(await cleanOldSessions(fake.db, now + 13 * 3600 * 1000)).toBe(1);
    expect(fake.rows('user_login_history')).toHaveLength(2);
  });
});

test.each([['markRead', 'unread', 'read'], ['markUnread', 'read', 'unread']])('/%s changes only the caller\'s own notification', async (route, before, after) => {
  const mine = new ObjectId(); const other = new ObjectId();
  ctx.fake.rows('notifications').push({ _id: mine, user: 'alice', status: before }, { _id: other, user: 'bob', status: before });
  const call = async (id) => (await request(ctx.app).get('/' + route + '/' + id + '?user=alice').set('x-acti-token', 'Bearer ' + token)).body;
  expect(await call(mine)).toEqual({ status: 'success' });
  expect(await call(other)).toEqual({ status: 'error' });
  const status = (id) => ctx.fake.rows('notifications').find((n) => String(n._id) === String(id)).status;
  expect([status(mine), status(other)]).toEqual([after, before]);
});

test.each([[{ result: false, node_error: true }, 503], [{ result: false }, 403]])('/loginAuth answers %j with %i', async (verdict, status) => {
  jest.spyOn(ctx.utils, 'validateAccountLogin').mockResolvedValueOnce(verdict);
  expect((await request(ctx.app).post('/loginAuth').send({ username: 'alice', ppkey: 'k' })).status).toBe(status);
});

test('"keep me logged in" is stored as yes or no, and a login without it ends it', async () => {
  const row = () => ctx.fake.rows('user_login_token').find((r) => r.user === 'keeper').keeploggedin;
  const login = async (body) => {
    jest.spyOn(ctx.utils, 'validateAccountLogin').mockResolvedValueOnce({ result: true, account: { name: 'keeper' } });
    expect((await request(ctx.app).post('/loginAuth').send({ username: 'keeper', ppkey: 'k', ...body })).status).toBe(200);
    return row();
  };
  expect(await login({ keeploggedin: 'true' })).toBe(true);
  expect(await login({ keeploggedin: false })).toBe(false);
  expect(await login({ keeploggedin: true })).toBe(true);
  expect(await login({})).toBe(false);
});
