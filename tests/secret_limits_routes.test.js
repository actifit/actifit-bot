/**
 * Routes guarded by a shared secret (wrongSecretLimit in app.js): wrong secrets are limited per IP,
 * 20 per 15 minutes; the right secret is never counted or blocked.
 */
const path = require('path');
const { bootHiveBuyApp } = require('./helpers/app_on_fake_db');

const ctx = bootHiveBuyApp({ prodMintSecret: 'mint-secret', admin_ops_token: 'ops-secret',
  actifitWebVoteToken: 'vote-secret', actifitWebEditToken: 'edit-secret', actifitWebCommentToken: 'comment-secret' });
const request = require('supertest');
const C = JSON.parse(jest.requireActual('fs').readFileSync(path.join(__dirname, 'test-config.json'), 'utf8'));

const q = (name, value) => '?' + encodeURIComponent(name) + '=' + encodeURIComponent(value);
const ROUTES = [
  ['/updateProposalNotified', (s) => ({ url: '/updateProposalNotified?author=a&permlink=p&secr=' + encodeURIComponent(s) }), () => C.prop_key],
  ['/mintProducts', (s) => ({ url: '/mintProducts' + q('secret', s) }), () => 'mint-secret'],
  ['/sendNotification', (s) => ({ url: '/sendNotification' + q(C.verifyNotifParam, s) }), () => C.verifyNotifToken],
  ['/appendVerifiedPost', (s) => ({ url: '/appendVerifiedPost' + q(C.verifyParam, s) }), () => C.verifyPostToken],
  ['/admin/promoReport', (s) => ({ url: '/admin/promoReport', headers: { 'x-admin-token': s } }), () => 'ops-secret'],
  ['/userSettings/', (s) => ({ url: '/userSettings/', headers: { 'x-admin-token': s } }), () => 'ops-secret'],
  ['/cancelOutdatedAfitSteemExchange', (s) => ({ url: '/cancelOutdatedAfitSteemExchange' + q('token', s) }), () => 'ops-secret'],
  ['/rewardActifitWebVote/:user', (s) => ({ url: '/rewardActifitWebVote/alice' + q('web_vote_token', s) }), () => 'vote-secret'],
  ['/rewardActifitWebEdit/:user', (s) => ({ url: '/rewardActifitWebEdit/alice' + q('web_edit_token', s) }), () => 'edit-secret'],
  ['/rewardActifitWebComment/:user', (s) => ({ url: '/rewardActifitWebComment/alice' + q('web_comment_token', s) }), () => 'comment-secret'],
];

describe.each(ROUTES.map((r, i) => [...r, i]))('%s', (_name, build, right, i) => {
  const from = { 'X-Forwarded-For': '10.3.' + i + '.1' };
  const call = (secret) => { const b = build(secret); return request(ctx.app).get(b.url).set({ ...from, ...(b.headers || {}) }); };

  test('the 21st wrong secret from one IP is refused with 429; another IP is not', async () => {
    for (let n = 0; n < 20; n++) expect((await call('wrong' + n)).status).not.toBe(429);
    const refused = await call('wrong-last');
    expect(refused.status).toBe(429);
    expect(refused.body).toEqual({ error: expect.any(String) });
    const b = build('wrong');
    expect((await request(ctx.app).get(b.url).set({ 'X-Forwarded-For': '10.4.' + i + '.1', ...(b.headers || {}) })).status).not.toBe(429);
  });

  test('the right secret is not blocked, even after the wrong ones', async () => {
    expect((await call(right())).status).not.toBe(429);
  });
});

// /confirmAFITSEBulk and /sendAirdropResultsNotif are only called with wrong tokens here: with the
// right one the first fetches from Hive-Engine and the second never answers (it only schedules notices)
test('the admin_ops_token routes share one count per IP', async () => {
  const from = { 'X-Forwarded-For': '10.5.0.1' };
  for (let n = 0; n < 7; n++) expect((await request(ctx.app).get('/userSettings/').set({ ...from, 'x-admin-token': 'w' + n })).status).not.toBe(429);
  for (let n = 0; n < 7; n++) expect((await request(ctx.app).get('/confirmAFITSEBulk?token=w' + n).set(from)).status).not.toBe(429);
  for (let n = 0; n < 6; n++) expect((await request(ctx.app).get('/sendAirdropResultsNotif?token=w' + n).set(from)).status).not.toBe(429);
  expect((await request(ctx.app).get('/admin/promoReport').set({ ...from, 'x-admin-token': 'w-last' })).status).toBe(429);
});
