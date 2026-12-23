/**
 * Challenge Engine F6 read API + notifications + default seeding (Trello #180).
 */

const { createMockDb } = require('./helpers/mock-db');
const api = require('../arena_api');
const arena = require('../arena');

const NOW = 1756000000000; // fixed epoch ms (deterministic windows)
const AT = '2026-08-26T10:00:00Z';

describe('arena_api read models', () => {
  const seed = (db) => {
    db.collection('challenges').__seed([
      { id: 'ch1', type: 'duel', state: 'open', community: 'hive-1', visibility: 'public' },
      { id: 'ch2', type: 'liveops', state: 'settled', community: null, visibility: 'public' },
      { id: 'ch3', type: 'duel', state: 'open', visibility: 'private' },
    ]);
    db.collection('challenge_participants').__seed([
      { challenge_id: 'ch1', entity: 'alice', flags: ['anticheat_review'], source: { trx_id: 't' } },
      { challenge_id: 'ch2', entity: 'bob', flags: [] },
    ]);
  };

  test('listChallenges filters by type/state and by entity; excludes non-public by default', async () => {
    const db = createMockDb();
    seed(db);
    expect((await api.listChallenges(db, { type: 'duel' })).map((c) => c.id)).toEqual(['ch1']); // ch3 private, excluded
    expect((await api.listChallenges(db, { state: 'settled' })).map((c) => c.id)).toEqual(['ch2']);
    expect((await api.listChallenges(db, { entity: 'alice' })).map((c) => c.id)).toEqual(['ch1']);
    expect((await api.listChallenges(db)).length).toBe(2); // only public
    expect((await api.listChallenges(db, { includeNonPublic: true })).length).toBe(3);
  });

  test('listChallenges ignores a Mongo-operator injection in a filter value', async () => {
    const db = createMockDb();
    seed(db);
    // {$ne:'duel'} would EXCLUDE the duel if it reached the query; sanitized, it's dropped.
    const rows = await api.listChallenges(db, { type: { $ne: 'duel' } });
    expect(rows.map((c) => c.id).sort()).toEqual(['ch1', 'ch2']);
  });

  test('getChallenge returns the challenge + participants with internal flags/source projected out', async () => {
    const db = createMockDb();
    seed(db);
    const got = await api.getChallenge(db, 'ch1');
    expect(got.challenge.id).toBe('ch1');
    expect(got.participants.map((p) => p.entity)).toEqual(['alice']);
    expect(got.participants[0].flags).toBeUndefined(); // anti-cheat state not leaked
    expect(got.participants[0].source).toBeUndefined();
    expect(await api.getChallenge(db, 'nope')).toBeNull();
  });

  test('getStandings resolves by id and by scope', async () => {
    const db = createMockDb();
    db.collection('standings').__seed([
      { id: 'std_a', scope: 'season', cohort: 'gold', rows: [] },
      { id: 'std_b', scope: 'league', cohort: 'silver', rows: [] },
    ]);
    expect((await api.getStandings(db, { id: 'std_a' })).cohort).toBe('gold');
    expect((await api.getStandings(db, { scope: 'league' })).map((s) => s.id)).toEqual(['std_b']);
  });

  test('getMerits returns balance + a ledger page', async () => {
    const db = createMockDb();
    db.collection('merits_ledger').__seed([
      { user: 'alice', delta: 100, at: '2026-08-26T01:00:00Z' },
      { user: 'alice', delta: -30, at: '2026-08-26T02:00:00Z' },
      { user: 'bob', delta: 5, at: '2026-08-26T01:00:00Z' },
    ]);
    const m = await api.getMerits(db, 'alice');
    expect(m.balance).toBe(70);
    expect(m.ledger).toHaveLength(2);
    expect(m.ledger[0].delta).toBe(-30); // newest first
  });

  test('getBadges lists a user\'s earned badges across challenges, newest first, enriched', async () => {
    const db = createMockDb();
    db.collection('challenges').__seed([
      { id: 'cA', title: 'Step League', type: 'league_fixture', art: 'step-league', window: { end: '2026-08-20T00:00:00Z' } },
      { id: 'cB', title: 'Weekend Warrior', type: 'liveops', art: 'weekend-warrior', origin_tier: 'friendly', window: { end: '2026-08-25T00:00:00Z' } },
      { id: 'cC', type: 'duel', window: { end: '2026-08-10T00:00:00Z' } },
    ]);
    db.collection('challenge_participants').__seed([
      { challenge_id: 'cA', entity: 'alice', result: { rank: 1, reward: { afit: 100, badges: ['Champion'] } } },
      { challenge_id: 'cB', entity: 'alice', result: { rank: 2, reward: { afit: 40, badges: ['Weekend Hero', 'Streak'] } } },
      { challenge_id: 'cC', entity: 'alice', result: { rank: 5, reward: { afit: 0, badges: [] } } }, // no badge → excluded
      { challenge_id: 'cA', entity: 'bob', result: { rank: 2, reward: { badges: ['Runner-up'] } } }, // other user
    ]);
    db.collection('challenge_resolutions').__seed([
      { challenge_id: 'cA', at: '2026-08-20T01:00:00Z' },
      { challenge_id: 'cB', at: '2026-08-25T01:00:00Z' },
    ]);

    const r = await api.getBadges(db, 'alice');
    expect(r.user).toBe('alice');
    expect(r.count).toBe(3); // Champion + Weekend Hero + Streak (cC awards none)
    // newest first: cB (08-25) before cA (08-20); a multi-badge challenge expands
    expect(r.badges.map((b) => b.badge)).toEqual(['Weekend Hero', 'Streak', 'Champion']);
    expect(r.badges[0]).toMatchObject({ badge: 'Weekend Hero', challenge_id: 'cB', title: 'Weekend Warrior', art: 'weekend-warrior', type: 'liveops', origin_tier: 'friendly', rank: 2 });
    // never leaks another user's badge
    expect(r.badges.some((b) => b.badge === 'Runner-up')).toBe(false);
  });

  test('getBadges returns an empty list (not an error) for a user with no settled badges', async () => {
    const db = createMockDb();
    db.collection('challenge_participants').__seed([
      { challenge_id: 'cX', entity: 'carol', result: { rank: 3, reward: { afit: 10, badges: [] } } },
    ]);
    expect(await api.getBadges(db, 'carol')).toEqual({ user: 'carol', count: 0, badges: [] });
  });

  test('getBadges EXCLUDES badges from non-public (private/community) challenges', async () => {
    const db = createMockDb();
    db.collection('challenges').__seed([
      { id: 'pub', title: 'Public Cup', type: 'liveops', visibility: 'public', window: { end: '2026-08-20T00:00:00Z' } },
      { id: 'prv', title: 'Secret League', type: 'duel', visibility: 'private', window: { end: '2026-08-21T00:00:00Z' } },
      { id: 'com', title: 'Community Brawl', type: 'brawl', visibility: 'community', window: { end: '2026-08-22T00:00:00Z' } },
    ]);
    db.collection('challenge_participants').__seed([
      { challenge_id: 'pub', entity: 'alice', result: { rank: 1, reward: { badges: ['Public Winner'] } } },
      { challenge_id: 'prv', entity: 'alice', result: { rank: 1, reward: { badges: ['Secret Winner'] } } },
      { challenge_id: 'com', entity: 'alice', result: { rank: 1, reward: { badges: ['Community Winner'] } } },
    ]);
    const r = await api.getBadges(db, 'alice');
    expect(r.count).toBe(1);
    expect(r.badges.map((b) => b.badge)).toEqual(['Public Winner']);
    // no private/community title, id, or badge name leaks in the response
    expect(JSON.stringify(r.badges)).not.toMatch(/Secret|Community|prv|com/);
  });

  test('getBadges: count is the TOTAL earned; badges is a newest-first page (limit)', async () => {
    const db = createMockDb();
    const challenges = [];
    const parts = [];
    for (let i = 0; i < 4; i++) {
      challenges.push({ id: 'c' + i, title: 'C' + i, type: 'liveops', visibility: 'public', window: { end: `2026-08-0${i + 1}T00:00:00Z` } });
      parts.push({ challenge_id: 'c' + i, entity: 'alice', result: { rank: 1, reward: { badges: ['B' + i] } } });
    }
    db.collection('challenges').__seed(challenges);
    db.collection('challenge_participants').__seed(parts);
    const r = await api.getBadges(db, 'alice', { limit: 2 });
    expect(r.count).toBe(4);          // total earned, not the page length
    expect(r.badges).toHaveLength(2); // capped page
    expect(r.badges.map((b) => b.badge)).toEqual(['B3', 'B2']); // newest first
  });

  test('getBadges enrichment fallbacks + badge sanitization', async () => {
    const db = createMockDb();
    db.collection('challenges').__seed([
      { id: 'wf', title: 'Window Fallback', type: 'liveops', visibility: 'public', window: { end: '2026-08-15T00:00:00Z' } }, // no resolution → at = window.end
      { id: 'nd', title: 'No Date', type: 'duel', visibility: 'public' }, // no window, no resolution → at = null
    ]);
    db.collection('challenge_participants').__seed([
      { challenge_id: 'wf', entity: 'alice', result: { rank: 1, reward: { badges: ['Dated', 42, '  ', null] } } }, // non-string/blank dropped
      { challenge_id: 'nd', entity: 'alice', result: { rank: 2, reward: { badges: ['Undated'] } } },
      { challenge_id: 'gone', entity: 'alice', result: { rank: 3, reward: { badges: ['Orphan'] } } }, // challenge doc missing
    ]);
    const r = await api.getBadges(db, 'alice');
    expect(r.count).toBe(3); // Dated + Undated + Orphan; 42/'  '/null dropped
    expect(r.badges.find((b) => b.badge === 'Dated').at).toBe('2026-08-15T00:00:00Z'); // window.end fallback
    expect(r.badges.find((b) => b.badge === 'Orphan')).toMatchObject({ title: 'gone', art: null, type: null }); // missing challenge
    expect(r.badges[0].badge).toBe('Dated'); // only dated row sorts first (newest)
    expect(r.badges.findIndex((b) => b.badge === 'Undated')).toBeGreaterThan(0); // undated rows sink
    expect(r.badges.findIndex((b) => b.badge === 'Orphan')).toBeGreaterThan(0);
  });

  test('getShop lists items and can filter to in-stock', async () => {
    const db = createMockDb();
    db.collection('rewards_shop').__seed([
      { id: 's1', stock: 'unlimited' },
      { id: 's2', stock: 0 },
      { id: 's3', stock: 3 },
    ]);
    expect((await api.getShop(db)).length).toBe(3);
    expect((await api.getShop(db, { inStockOnly: true })).map((i) => i.id).sort()).toEqual(['s1', 's3']);
  });

  test('getPool returns a pool status', async () => {
    const db = createMockDb();
    db.collection('pools').__seed([{ id: 'p1', budget: 1000, paid: 100 }]);
    expect((await api.getPool(db, 'p1')).paid).toBe(100);
  });
});

describe('arena_api notifications', () => {
  test('emitEvent records a known type and rejects an unknown one', async () => {
    const db = createMockDb();
    expect((await api.emitEvent(db, { type: 'results_settled', user: 'a', challenge_id: 'ch1', at: AT })).ok).toBe(true);
    expect((await api.emitEvent(db, { type: 'bogus', user: 'a' })).ok).toBe(false);
    expect(await db.collection('arena_events').find({ user: 'a' }).toArray()).toHaveLength(1);
  });

  test('listEvents returns a user feed newest-first', async () => {
    const db = createMockDb();
    await api.emitEvent(db, { type: 'challenge_opening', user: 'a', at: '2026-08-26T01:00:00Z' });
    await api.emitEvent(db, { type: 'chest_awarded', user: 'a', at: '2026-08-26T03:00:00Z' });
    await api.emitEvent(db, { type: 'fixture_today', user: 'b', at: '2026-08-26T02:00:00Z' });
    const feed = await api.listEvents(db, 'a');
    expect(feed.map((e) => e.type)).toEqual(['chest_awarded', 'challenge_opening']);
  });

  test('emitEvent rejects a null event and oversized data; defaults at + null fields', async () => {
    const db = createMockDb();
    expect((await api.emitEvent(db, null)).ok).toBe(false);
    expect((await api.emitEvent(db, { type: 'chest_awarded', data: { blob: 'x'.repeat(5000) } })).ok).toBe(false);
    const res = await api.emitEvent(db, { type: 'promoted', user: 'a' });
    expect(res.ok).toBe(true);
    expect(res.event.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(res.event.challenge_id).toBeNull();
  });

  test('ensureEventsIndexes declares the user+at index', async () => {
    const calls = [];
    const db = { collection: () => ({ createIndex: (spec) => { calls.push(spec); return Promise.resolve(); } }) };
    await api.ensureEventsIndexes(db);
    expect(calls).toEqual(expect.arrayContaining([{ user: 1, at: -1 }]));
  });
});

describe('arena_api default contests (§7.5)', () => {
  test('defaultContests are 6, include Weekend Warrior, and all validate (I1/I6 clean)', () => {
    const set = api.defaultContests(NOW);
    expect(set).toHaveLength(6);
    expect(set.map((c) => c.title)).toContain('Weekend Warrior');
    for (const body of set) {
      expect(body.origin_tier).toBe('official');
      expect(body.entry).toEqual({ mode: 'free' });
      expect(arena.validateArenaOp(body).valid).toBe(true);
    }
  });

  test('defaultContests map to the §7.5 engine types', () => {
    const byId = Object.fromEntries(api.defaultContests(NOW).map((c) => [c.id, c.type]));
    expect(byId).toMatchObject({
      def_weekly_step_league: 'league_fixture',
      def_daily_focus: 'daily_focus',
      def_season_ladder: 'league_fixture', // `season` is a wrapper, not a challenge type
      def_weekly_top_n: 'liveops',
      def_weekend_warrior: 'liveops',
      def_monthly_liveops: 'liveops',
    });
  });

  test('defaultContests windows are well-formed (start < end; daily=1d, weekend=2d)', () => {
    const day = 24 * 60 * 60 * 1000;
    const by = Object.fromEntries(api.defaultContests(NOW).map((c) => [c.id, c.window]));
    for (const w of Object.values(by)) expect(Date.parse(w.start)).toBeLessThan(Date.parse(w.end));
    expect(Date.parse(by.def_daily_focus.end) - Date.parse(by.def_daily_focus.start)).toBe(day);
    expect(Date.parse(by.def_weekend_warrior.end) - Date.parse(by.def_weekend_warrior.start)).toBe(2 * day);
  });

  test('seedDefaultContests creates the 6 challenges and is idempotent', async () => {
    const db = createMockDb();
    const res = await api.seedDefaultContests(db, { officialAccount: 'actifit', nowMs: NOW, at: AT });
    expect(res.seeded).toBe(6);
    expect(await db.collection('challenges').find({}).toArray()).toHaveLength(6);
    const ww = await db.collection('challenges').findOne({ id: 'def_weekend_warrior' });
    expect(ww).toMatchObject({ state: 'open', origin_tier: 'official', title: 'Weekend Warrior' });

    // Re-seed: idempotent (same trx_ids) → no new challenges.
    const again = await api.seedDefaultContests(db, { officialAccount: 'actifit', nowMs: NOW, at: AT });
    expect(again.seeded).toBe(0);
    expect(await db.collection('challenges').find({}).toArray()).toHaveLength(6);
  });

  test('seedDefaultContests requires nowMs', async () => {
    expect((await api.seedDefaultContests(createMockDb(), {})).ok).toBe(false);
  });
});

// Trello #185: the official 14-Day Mobility Challenge (routine, badge-only).
describe('arena_api routine contests (#185)', () => {
  const jobs = require('../arena_jobs');
  const DAY = 24 * 60 * 60 * 1000;
  const op = (body, signer = 'actifit') => ({
    id: arena.ARENA_JSON_ID, json: JSON.stringify(body),
    required_posting_auths: [signer], required_auths: [],
    trx_id: `t_${signer}_${body.id}`, block_num: 100, timestamp: AT,
  });

  test('def_mobility_14d validates and is badge-only, free, official, threshold 10 of 14', () => {
    const [m] = api.routineContests(NOW);
    expect(arena.validateArenaOp(m).valid).toBe(true);
    expect(m).toMatchObject({
      id: 'def_mobility_14d', type: 'daily_focus', origin_tier: 'official', visibility: 'public',
      entry: { mode: 'free' }, recurrence: 'Seasonal', badge_rule: 'all',
      scoring: { metric: 'routine_completion', rule: 'threshold', threshold: 10 },
      rewards: { afit: 0, badges: ['mobility_14d'] },
    });
    for (const k of ['tagline', 'how_it_works', 'prize_summary']) expect(m[k]).not.toMatch(/AFIT|merit/i);
  });

  test('window starts on the next UTC midnight and runs exactly 14 days', () => {
    const [m] = api.routineContests(Date.parse('2026-12-01T13:45:00Z'));
    expect(m.window).toEqual({ start: '2026-12-02T00:00:00.000Z', end: '2026-12-16T00:00:00.000Z', tz: 'UTC' });
    const [atMidnight] = api.routineContests(Date.parse('2026-12-01T00:00:00Z'));
    expect(atMidnight.window.start).toBe('2026-12-02T00:00:00.000Z');
  });

  test('officialContests = the six defaults + the routine ones; defaults are unchanged', () => {
    const ids = api.officialContests(NOW).map((c) => c.id);
    expect(ids).toHaveLength(9);
    expect(ids.slice(0, 6)).toEqual(api.defaultContests(NOW).map((c) => c.id));
    expect(ids).toContain('def_mobility_14d');
    expect(ids).toContain('def_hold_strong');
    expect(ids).toContain('def_hops_28d');
  });

  test('indexes as @actifit with rewards + badge_rule stored; any other signer is refused the def_ id', async () => {
    const db = createMockDb();
    const [m] = api.routineContests(NOW);
    const res = await arena.indexArenaOp(db, op(m), { officialAccount: 'actifit' });
    expect(res.ok).toBe(true);
    const ch = await db.collection('challenges').findOne({ id: 'def_mobility_14d' });
    expect(ch).toMatchObject({ origin_tier: 'official', badge_rule: 'all', state: 'open' });
    expect(ch.rewards).toEqual({ afit: 0, badges: ['mobility_14d'] });
    expect(ch.scoring.metric).toBe('routine_completion');

    const db2 = createMockDb();
    expect((await arena.indexArenaOp(db2, op(m, 'mallory'), { officialAccount: 'actifit' })).ok).toBe(false);
  });

  test('an AFIT prize on the routine def would be rejected', () => {
    const [m] = api.routineContests(NOW);
    expect(arena.validateArenaOp({ ...m, rewards: { afit: 5, badges: ['mobility_14d'] } }).valid).toBe(false);
  });

  test('the recurrence roll keeps scoring, badge-only rewards, badge_rule and presentation; next window +14d', () => {
    const [m] = api.routineContests(NOW);
    const ch = { ...m, state: 'settled', created_by: 'actifit' }; // as indexed: signed by @actifit
    const next = jobs.nextOccurrence(ch, Date.parse(m.window.end) + 1000);
    expect(next).toMatchObject({
      parent_id: 'def_mobility_14d', origin_tier: 'official', badge_rule: 'all', art: 'mobility-14d',
      scoring: m.scoring, rewards: m.rewards, recurrence: 'Seasonal',
    });
    expect(Date.parse(next.window.start) - Date.parse(m.window.start)).toBe(14 * DAY);
    expect(Date.parse(next.window.end) - Date.parse(next.window.start)).toBe(14 * DAY);
    expect(next.window.start.endsWith('T00:00:00.000Z')).toBe(true);
    expect(arena.validateArenaOp(next).valid).toBe(true);
  });
});

// PR #194 review: the broadcast script's arg rules (irreversible on-chain ops).
describe('arena_api.selectBroadcastContests (#185)', () => {
  const sel = (args) => api.selectBroadcastContests(args, NOW);
  const ids = (r) => r.contests.map((c) => c.id);

  test('--only picks just the routine contest, in both spellings', () => {
    expect(ids(sel(['--only', 'def_mobility_14d']))).toEqual(['def_mobility_14d']);
    expect(ids(sel(['--only=def_mobility_14d']))).toEqual(['def_mobility_14d']);
    expect(sel(['--only', 'def_mobility_14d']).mode).toBe('only');
  });

  test('--only refuses a live default id unless --force', () => {
    const r = sel(['--only', 'def_daily_focus']);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/already live/);
    expect(sel(['--only', 'def_mobility_14d,def_weekly_step_league']).ok).toBe(false);
    expect(ids(sel(['--only', 'def_daily_focus', '--force']))).toEqual(['def_daily_focus']);
  });

  test('bad --only values are errors, never a silent fallback', () => {
    for (const args of [['--only'], ['--only', '--dry'], ['--only', ',,'], ['--only='], ['--only', 'nope']]) {
      expect(sel(args).ok).toBe(false);
    }
    expect(sel(['--only', '--dry']).error).toMatch(/needs a contest id/);
    expect(sel(['--only', 'def_mobility_14d', '--only=def_mobility_14d']).error).toMatch(/--only once/);
    expect(sel(['--only', 'def_mobility_14d', '--all']).ok).toBe(false);
  });

  test('an unknown or mistyped flag is refused (never a silent live broadcast)', () => {
    for (const args of [['--only', 'def_mobility_14d', '--drry'], ['--dryrun'], ['--all', '--confirm-live', '-f'], ['def_mobility_14d']]) {
      const r = sel(args);
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/unknown argument/);
    }
    expect(sel(['--all', '--only', 'def_mobility_14d']).ok).toBe(false);
  });

  test('--all = exactly the six defaults, and needs --confirm-live unless --dry', () => {
    expect(sel(['--all']).ok).toBe(false);
    expect(ids(sel(['--all', '--confirm-live']))).toEqual(api.defaultContests(NOW).map((c) => c.id));
    expect(sel(['--all', '--dry']).contests).toHaveLength(6);
  });

  test('no flags refuses; --dry alone lists every official contest', () => {
    expect(sel([]).ok).toBe(false);
    expect(ids(sel(['--dry']))).toEqual(api.officialContests(NOW).map((c) => c.id));
  });
});

// Trello #187: check-in status read for a routine challenge.
describe('arena_api.checkinStatus (#187)', () => {
  const NOWMS = Date.parse('2026-08-05T15:00:00Z');
  const comp = (entity, d) => ({ challenge_id: 'mob', entity, day: d, at: new Date(`${d}T08:00:00Z`) });
  function seedDb() {
    const db = createMockDb();
    db.collection('challenges').__seed([
      { id: 'mob', state: 'active', scoring: { metric: 'routine_completion', rule: 'max' },
        window: { start: '2026-08-01T00:00:00Z', end: '2026-08-15T00:00:00Z' } },
      { id: 'steps', state: 'active', scoring: { metric: 'activity_count', rule: 'max' },
        window: { start: '2026-08-01T00:00:00Z', end: '2026-08-15T00:00:00Z' } },
    ]);
    db.collection('challenge_participants').__seed([
      { challenge_id: 'mob', entity: 'bob', state: 'enrolled' },
      { challenge_id: 'mob', entity: 'quitter', state: 'left' },
    ]);
    db.collection('routine_completions').__seed([
      comp('bob', '2026-08-01'), comp('bob', '2026-08-02'), comp('bob', '2026-08-03'), comp('bob', '2026-08-05'),
    ]);
    return db;
  }

  test('days completed, streak, today, days remaining (incl. today)', async () => {
    const st = await api.checkinStatus(seedDb(), 'mob', 'bob', { now: NOWMS });
    expect(st).toMatchObject({
      challenge_id: 'mob', user: 'bob', participant: true, state: 'active',
      days_completed: 4, streak: 3, checked_in_today: true,
      days_remaining: 10, // Aug 5..14 inclusive (end is Aug 15 00:00, exclusive)
      completed_days: ['2026-08-01', '2026-08-02', '2026-08-03', '2026-08-05'],
    });
    expect((await api.checkinStatus(seedDb(), 'mob', 'stranger', { now: NOWMS })).completed_days).toEqual([]);
  });

  test('not checked in today; non-participant / left; window closed', async () => {
    const db = seedDb();
    expect(await api.checkinStatus(db, 'mob', 'bob', { now: Date.parse('2026-08-06T09:00:00Z') }))
      .toMatchObject({ checked_in_today: false, days_remaining: 9 });
    expect(await api.checkinStatus(db, 'mob', 'stranger', { now: NOWMS })).toMatchObject({ participant: false, days_completed: 0, streak: 0 });
    expect(await api.checkinStatus(db, 'mob', 'quitter', { now: NOWMS })).toMatchObject({ participant: false });
    expect(await api.checkinStatus(db, 'mob', 'bob', { now: Date.parse('2026-08-15T00:00:00Z') })).toMatchObject({ days_remaining: 0 });
    expect(await api.checkinStatus(db, 'mob', 'bob', { now: Date.parse('2026-07-20T00:00:00Z') })).toMatchObject({ days_remaining: 14 });
  });

  test('unknown → null; step challenge → error; non-string params (NoSQL operators) → null', async () => {
    const db = seedDb();
    expect(await api.checkinStatus(db, 'nope', 'bob')).toBeNull();
    expect(await api.checkinStatus(db, 'steps', 'bob')).toEqual({ error: 'challenge does not take check-ins' });
    expect(await api.checkinStatus(db, { $ne: null }, 'bob')).toBeNull();
    expect(await api.checkinStatus(db, 'mob', { $ne: null })).toBeNull();
  });

  test('review: a challenge with a bad window → error (route 400), never NaN / 500', async () => {
    const db = seedDb();
    db.collection('challenges').__seed([{ id: 'bad', state: 'active', scoring: { metric: 'routine_completion', rule: 'max' }, window: { start: 'x' } }]);
    expect(await api.checkinStatus(db, 'bad', 'bob')).toEqual({ error: 'challenge has no valid window' });
  });
});
