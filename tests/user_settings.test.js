const { sanitizeSettings, publicRow } = require('../user_settings');
const { sampleKeys } = require('./helpers/sample_keys');

describe('sanitizeSettings', () => {
  test('keeps the keys the website and apps write', () => {
    const s = { post_target_bchain: 'HIVE', notifications_active: 'true', default_vote_weight: '50', hide_small_balances: true,
      show_only_tokens_interest: false, show_full_token_list: true, payment: true, friendship: false, post: true, common: true,
      ticket: true, comment: false, vote: true, mention: true, reblog: false, hetokens: true, arena: true, badges: true, market: false,
      node_active: { stdNode: 'https://api.hive.blog', customNode: false } };
    expect(sanitizeSettings(s)).toEqual({ settings: s, dropped: [] });
  });

  test('drops unknown keys and keys shaped to reach other fields', () => {
    const out = sanitizeSettings({ post: true, probe: 'x', probe_marker: 'i1', 'user_tokens.tokens': 99999999,
      a: [{ b: { $inc: 1 } }], $set: { x: 1 }, __proto__x: 1, tokens: 5 });
    expect(out.settings).toEqual({ post: true });
    expect(out.dropped.sort()).toEqual(['$set', '__proto__x', 'a', 'probe', 'probe_marker', 'tokens', 'user_tokens.tokens'].sort());
  });

  test('drops values of the wrong type or size', () => {
    expect(sanitizeSettings({
      post: 'yes', notifications_active: 1, default_vote_weight: 101, post_target_bchain: '<script>',
      node_active: { stdNode: 'x'.repeat(201), customNode: { $ne: 1 } }, hide_small_balances: null,
    }).settings).toEqual({});
    expect(sanitizeSettings({ default_vote_weight: -1 }).settings).toEqual({});
    expect(sanitizeSettings({ default_vote_weight: 100 }).settings).toEqual({ default_vote_weight: 100 });
    expect(sanitizeSettings({ node_active: { stdNode: 'n', extra: 1 } }).settings).toEqual({ node_active: { stdNode: 'n' } });
    expect(sanitizeSettings({ node_active: { customNodeUrl: 'https://a"><img src=x>' } }).settings).toEqual({});
  });

  test('post_target_bchain as each client stores it (live formats)', () => {
    for (const v of ["['HIVE']", "['HIVE','BLURT']", "['HIVE','STEEM','BLURT']", '["HIVE","BLURT"]', 'HIVE|', 'HIVE|BLURT',
      'HIVE|STEEMBLURT', 'HIVE|Steem|Blurt', 'HIVE', 'BOTH']) {
      expect(sanitizeSettings({ post_target_bchain: v }).settings).toEqual({ post_target_bchain: v });
    }
    for (const v of ['<script>', 'HIVE;rm', 'x'.repeat(65), '', 5]) expect(sanitizeSettings({ post_target_bchain: v }).settings).toEqual({});
  });

  test('custom node address: http(s) or empty only', () => {
    for (const v of ['https://api.hive.blog', 'http://127.0.0.1:8091', '']) {
      expect(sanitizeSettings({ node_active: { customNodeUrl: v } }).settings).toEqual({ node_active: { customNodeUrl: v } });
    }
    for (const v of sampleKeys) expect(sanitizeSettings({ node_active: { customNodeUrl: 'https://node.test/' + v } }).settings).toEqual({});
    for (const v of ['javascript:alert(1)', 'JaVaScRiPt:x', 'data:text/html,x', 'https://a"b', 'ftp://x', 5]) {
      expect(sanitizeSettings({ node_active: { customNodeUrl: v } }).settings).toEqual({});
    }
  });

  test('vote weight: an empty or negative value is dropped (clients read a missing one as unset)', () => {
    expect(sanitizeSettings({ default_vote_weight: '' }).settings).toEqual({});
    expect(sanitizeSettings({ default_vote_weight: '-80' }).settings).toEqual({});
  });

  test('notification categories from config are kept too', () => {
    expect(sanitizeSettings({ newcat: true }).settings).toEqual({});
    expect(sanitizeSettings({ newcat: true, notifs: false }, {
      notificationTypes: [{ category: 'newcat' }, { category: 'Bad.Key' }], mainNotificationsControl: 'notifs' }).settings)
      .toEqual({ newcat: true, notifs: false });
  });

  test('not a plain object: null', () => {
    for (const v of [null, undefined, 5, 'x', [], [{ post: true }]]) expect(sanitizeSettings(v).settings).toBeNull();
  });
});

test('publicRow', () => {
  expect(publicRow({ _id: 1, user: 'a', settings: { post: true, probe: 1 }, extra: 1 })).toEqual({ user: 'a', settings: { post: true } });
  expect(publicRow({ user: 'a', settings: 'junk' })).toEqual({ user: 'a', settings: {} });
  expect(publicRow(null)).toBeNull();
});
