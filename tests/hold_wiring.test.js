/** What app.js hands to the arena tailer and the ad callback for a banned or held account. */
const mockTailer = jest.fn(() => ({ stop() {} }));
jest.mock('../arena_tailer', () => ({ ...jest.requireActual('../arena_tailer'), startArenaTailer: mockTailer }));
const mockCallback = jest.fn(async () => ({ status: 200, body: 'ok' }));
jest.mock('../ad_reward', () => ({ ...jest.requireActual('../ad_reward'), handleCallback: mockCallback }));
const { bootHiveBuyApp } = require('./helpers/app_on_fake_db');

// the arena tailer runs on this process only
process.env.BOT_THREAD = 'SECOND_API';
afterAll(() => { delete process.env.BOT_THREAD; });
const ctx = bootHiveBuyApp({ arena_tailer_enabled: true });
const mockFake = ctx.fake;
const request = require('supertest');

// each test reads its own bans: past 10 minutes the cached list is not used
const realNow = Date.now;
let offset = 0;
beforeAll(() => jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offset));
beforeEach(() => { offset += 11 * 60 * 1000; mockFake.reset(); });
const ban = (user, extra = {}) => mockFake.rows('banned_accounts').push({ user, ban_status: 'active', ...extra });

test('arena: a held or age-flagged signer is refused, a plain ban is not, an unreadable list throws', async () => {
  const { isAgeRestricted } = mockTailer.mock.calls[0][1];
  ban('held', { ban_type: 'security_hold' });
  ban('spammer');
  mockFake.rows('age_restrictions').push({ _id: 'kid', under18: true });
  expect(await Promise.all(['held', 'kid', 'spammer', 'carol'].map((u) => isAgeRestricted(u)))).toEqual([true, true, false, false]);
  offset += 11 * 60 * 1000;
  mockFake.failNext('banned_accounts', 'find');
  await expect(isAgeRestricted('carol')).rejects.toThrow('ban list unavailable');
});

test('ad rewards: every active ban counts, an unreadable list throws', async () => {
  await request(ctx.app).get('/ssv-verify?x=1');
  const { banned } = mockCallback.mock.calls[0][2];
  ban('spammer');
  expect(await Promise.all(['spammer', 'gelvirglenn12', 'carol'].map((u) => banned(u)))).toEqual([true, true, false]);
  offset += 11 * 60 * 1000;
  mockFake.failNext('banned_accounts', 'find');
  await expect(banned('carol')).rejects.toThrow('ban list unavailable');
});
