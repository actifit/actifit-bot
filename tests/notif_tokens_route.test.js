/** POST /registerUserNotification: only a session replaces a stored push token (notif_tokens.js). */
const jwt = require('jsonwebtoken');
const { bootHiveBuyApp } = require('./helpers/app_on_fake_db');
const { hashToken } = require('../session_token');
const { pushTokens, MAX_UNPROVEN, MAX_PUSH } = require('../notif_tokens');

const ctx = bootHiveBuyApp();
const mockFake = ctx.fake;
const request = require('supertest');
const SECRET = JSON.parse(jest.requireActual('fs').readFileSync(require('path').join(__dirname, 'test-config.json'), 'utf8')).secret;

const rows = () => mockFake.rows('user_app_notif_token');
const tokens = () => rows().map((r) => r.token).sort();
const register = (body, headers = {}) => request(ctx.app).post('/registerUserNotification').set(headers).send(body);
function session(user) {
  const token = jwt.sign({ username: user }, SECRET, { expiresIn: '1h' });
  mockFake.rows('user_login_token').push({ user, token_hash: hashToken(token) });
  return { 'x-acti-token': 'Bearer ' + token };
}
const phone = (token, extra = {}) => ({ token, user: 'alice', app: 'Android', ...extra });

beforeEach(() => mockFake.reset());

test('without a session a token is added; the ones already there stay', async () => {
  rows().push({ _id: 'old', ...phone('old'), date: new Date(0) });
  expect((await register(phone('new'))).body).toEqual({ status: 'success' });
  expect(tokens()).toEqual(['new', 'old']);
  await register(phone('new'));
  expect(rows()).toHaveLength(2); // the same phone again adds nothing
});

test('with a session the token replaces this app\'s earlier one', async () => {
  const s = session('alice');
  await register(phone('t1'), s);
  await register(phone('t2'), s);
  await register(phone('i1', { app: 'iOS' }), s);
  expect(tokens()).toEqual(['i1', 't2']);
});

test('without a session nothing a session stored is changed or removed', async () => {
  await register(phone('mine'), session('alice'));
  for (let i = 0; i < MAX_UNPROVEN + 5; i++) await register(phone('x' + i));
  expect(rows().filter((r) => r.proven === true).map((r) => r.token)).toEqual(['mine']);
  expect(rows()).toHaveLength(1 + MAX_UNPROVEN);
  await register(phone('mine'));
  expect(rows().filter((r) => r.token === 'mine')).toHaveLength(1);
});

test('a phone that starts sending its session is not listed twice', async () => {
  await register(phone('t1'));
  await register(phone('t1'), session('alice'));
  expect(rows()).toEqual([expect.objectContaining({ token: 't1', proven: true })]);
});

test('web registrations are kept per webid', async () => {
  const s = session('alice');
  await register(phone('w1', { app: 'web', webid: 'a' }), s);
  await register(phone('w2', { app: 'web', webid: 'b' }), s);
  await register(phone('w3', { app: 'web', webid: 'a' }), s);
  expect(tokens()).toEqual(['w2', 'w3']);
});

test('a session of another account, or a bad one, stores nothing', async () => {
  expect((await register(phone('t'), session('mallory'))).body).toEqual({ error: 'error' });
  await register(phone('t'), { 'x-acti-token': 'Bearer nonsense' });
  expect(rows()).toEqual([]);
});

test('the account name is stored in lowercase', async () => {
  await register(phone('t', { user: 'Alice ' }));
  expect(rows()[0].user).toBe('alice');
});

test.each([
  ['no token', { token: '' }], ['token not text', { token: { a: 1 } }], ['token too long', { token: 'x'.repeat(5000) }],
  ['user not a name', { user: 'a b' }], ['user not text', { user: ['alice'] }], ['no app', { app: undefined }],
  ['app not text', { app: { a: 1 } }], ['webid not text', { webid: { a: 1 } }],
])('%s: refused', async (_name, extra) => {
  expect((await register(phone('t', extra))).body).toEqual({ error: 'error' });
  expect(rows()).toEqual([]);
});

test('the limit counts every app name together, and the oldest rows go first', async () => {
  await register(phone('mine'), session('alice'));
  await register(phone('bob', { user: 'bob' }));
  rows().push({ _id: 'first', ...phone('first'), date: new Date(1) }, { _id: 'second', ...phone('second'), date: new Date(2) });
  for (let i = 0; i < MAX_UNPROVEN - 1; i++) await register(phone('x' + i, { app: 'made-up ' + i }));
  expect(tokens()).toEqual(expect.arrayContaining(['mine', 'bob', 'second', 'x0']));
  expect(tokens()).not.toContain('first');
  expect(rows()).toHaveLength(MAX_UNPROVEN + 2);
});

test('a session registration removes only this token\'s earlier row', async () => {
  await register(phone('t1'));
  await register(phone('t2'));
  await register(phone('t1', { user: 'bob' }));
  await register(phone('t1'), session('alice'));
  expect(rows().map((r) => [r.user, r.token, !!r.proven]).sort()).toEqual([['alice', 't1', true], ['alice', 't2', false], ['bob', 't1', false]]);
});

test('a push goes to each token once, session rows first, then the newest, and never to more than Firebase takes', () => {
  const row = (token, date, proven) => ({ token, date: date && new Date(date), ...(proven && { proven: true }) });
  expect(pushTokens([row('old', 1), row('new', 5), row('mine', 2, true), row('new', 3), row('mine', 9), row('undated'), {}, { token: 5 }]))
    .toEqual(['mine', 'new', 'old', 'undated']);
  const many = Array.from({ length: 600 }, (_, i) => row('x' + i, i + 10));
  const out = pushTokens([...many, row('mine', 1, true)]);
  expect(out).toHaveLength(MAX_PUSH);
  expect(out.slice(0, 2)).toEqual(['mine', 'x599']);
  expect(pushTokens([])).toEqual([]);
});

test('sendFirebaseNotification sends one message per phone', async () => {
  const sendEach = jest.fn(async () => ({ successCount: 2, failureCount: 0, responses: [{}, { error: { message: 'gone' } }] }));
  jest.spyOn(require('firebase-admin'), 'messaging').mockReturnValue({ sendEach });
  const log = jest.spyOn(console, 'log');
  rows().push({ ...phone('PHONE2') }, { ...phone('PHONE2') }, { ...phone('PHONE1'), proven: true });
  await ctx.utils.sendFirebaseNotification(mockFake.db, 'alice', 'hello', 'https://actifit.io');
  await ctx.utils.sendFirebaseNotification(mockFake.db, 'nobody', 'hello', 'https://actifit.io');
  await new Promise((r) => setImmediate(r));
  expect(sendEach).toHaveBeenCalledTimes(1);
  expect(sendEach.mock.calls[0][0]).toEqual(['PHONE1', 'PHONE2'].map((token) => expect.objectContaining({ token, data: { url: 'https://actifit.io' }, notification: { title: 'Actifit Notification', body: 'hello' } })));
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/PHONE[12]/); // tokens stay out of the log
  log.mockRestore();
});
