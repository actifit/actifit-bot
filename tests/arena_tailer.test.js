/**
 * Challenge Engine F1 live tailer (Trello #175) — unit tests for arena_tailer.js.
 *
 * The tailer's core (extract → process → resumable catch-up) is pure and
 * dependency-injected, so it is tested against the shared mock DB plus a fake
 * hive client — no network, no real blocks.
 */

const { createMockDb } = require('./helpers/mock-db');
const tailer = require('../arena_tailer');
const arena = require('../arena');

const createBody = (id = 'ch_1') => ({
  op: 'challenge_create',
  v: 1,
  id,
  type: 'duel',
  origin_tier: 'friendly',
  window: { start: '2026-08-25T00:00:00Z', end: '2026-08-26T00:00:00Z' },
  entry: { mode: 'free' },
  scoring: { metric: 'activity_count', rule: 'head_to_head' },
});

const arenaOp = (body, signer = 'alice') => ['custom_json', {
  id: arena.ARENA_JSON_ID,
  json: JSON.stringify(body),
  required_posting_auths: [signer],
  required_auths: [],
}];

// A raw block carrying one operation per transaction.
const block = (ops, trxIds, timestamp = '2026-08-25T00:00:00') => ({
  timestamp,
  transactions: ops.map((o) => ({ operations: [o] })),
  transaction_ids: trxIds,
});

const fakeHive = (head, blocks) => ({
  blockchain: { getCurrentBlockNum: async () => head },
  database: { getBlock: async (n) => (blocks ? blocks[n] : block([], [])) },
});

describe('arena_tailer.extractArenaOps', () => {
  test('extracts only actifit_arena ops, with chain-derived fields', () => {
    const b = {
      timestamp: '2026-08-25T00:00:00',
      transactions: [
        { operations: [arenaOp(createBody())] },
        { operations: [['custom_json', { id: 'actifit_vote', json: '{}', required_posting_auths: ['bob'] }]] },
        { operations: [['vote', { voter: 'x' }]] },
      ],
      transaction_ids: ['trxA', 'trxB', 'trxC'],
    };
    const ops = tailer.extractArenaOps(b, 42);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ id: arena.ARENA_JSON_ID, trx_id: 'trxA', block_num: 42, timestamp: '2026-08-25T00:00:00' });
    expect(ops[0].required_posting_auths).toEqual(['alice']);
  });

  test('returns [] for a malformed / empty block', () => {
    expect(tailer.extractArenaOps(null, 1)).toEqual([]);
    expect(tailer.extractArenaOps({}, 1)).toEqual([]);
    expect(tailer.extractArenaOps(block([], []), 1)).toEqual([]);
  });
});

describe('arena_tailer.processArenaBlock', () => {
  test('applies each arena op in the block to the index', async () => {
    const db = createMockDb();
    const res = await tailer.processArenaBlock(db, block([arenaOp(createBody())], ['trx1']), 100);
    expect(res[0]).toMatchObject({ ok: true, action: 'challenge_created', trx_id: 'trx1' });
    expect(await db.collection('challenges').findOne({ id: 'ch_1' })).not.toBeNull();
  });
});

describe('arena_tailer: posting-key rotation (same rule as the HTTP routes)', () => {
  const keyRotation = require('../key_rotation');
  // a real tracker over the mock DB: flags live in key_rotation_required
  const setup = (flags) => {
    const db = createMockDb({ key_rotation_required: flags });
    const tracker = keyRotation.createTracker({
      getCollection: () => db.collection('key_rotation_required'),
      getAccount: async () => null,
      checkRotation: async () => ({ allowed: false, reason: 'not_rotated' }),
      endSessions: async () => {},
    });
    return { db, opts: { keyRotationCheck: tracker.checkChainOp } };
  };

  test('an op from a flagged account is held, not indexed, and recorded once', async () => {
    const { db, opts } = setup([{ user: 'alice', since: new Date('2026-08-01T00:00:00Z') }]);
    const b = block([arenaOp(createBody('ch_held'))], ['trxH']);
    const res = await tailer.processArenaBlock(db, b, 100, opts);
    expect(res[0]).toEqual({ trx_id: 'trxH', ok: false, held: true, reason: 'KEY_ROTATION_REQUIRED' });
    expect(await db.collection('challenges').findOne({ id: 'ch_held' })).toBeNull();
    // re-tailing the block does not record it twice
    await tailer.processArenaBlock(db, b, 100, opts);
    const held = await db.collection(tailer.HELD_OPS).find({}).toArray();
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ trx_id: 'trxH', block_num: 100, account: 'alice', reason: 'KEY_ROTATION_REQUIRED' });
  });

  test('other accounts are unaffected', async () => {
    const { db, opts } = setup([{ user: 'alice', since: new Date('2026-08-01T00:00:00Z') }]);
    const res = await tailer.processArenaBlock(db, block([arenaOp(createBody('ch_bob'), 'bob')], ['trxB']), 100, opts);
    expect(res[0]).toMatchObject({ ok: true, action: 'challenge_created' });
  });

  test('a co-signer under a flag holds the op too (active auths count)', async () => {
    const { db, opts } = setup([{ user: 'carol', since: new Date('2026-08-01T00:00:00Z') }]);
    const op = ['custom_json', { id: arena.ARENA_JSON_ID, json: JSON.stringify(createBody('ch_co')), required_posting_auths: ['bob'], required_auths: ['carol'] }];
    const res = await tailer.processArenaBlock(db, block([op], ['trxC']), 100, opts);
    expect(res[0]).toMatchObject({ ok: false, held: true });
  });

  test('cleared flag: ops after the key-change block are indexed, ops at or before it are held', async () => {
    const flag = { user: 'alice', since: new Date('2026-08-01T00:00:00Z'), cleared_at: new Date('2026-08-24T00:00:00Z'), rotated_block: 150 };
    const { db, opts } = setup([flag]);
    const before = await tailer.processArenaBlock(db, block([arenaOp(createBody('ch_old'))], ['trxO'], '2026-08-25T00:00:00'), 150, opts);
    expect(before[0]).toMatchObject({ ok: false, held: true, reason: 'KEY_ROTATION_HOLD' });
    const after = await tailer.processArenaBlock(db, block([arenaOp(createBody('ch_new'))], ['trxN'], '2026-08-25T00:00:03'), 151, opts);
    expect(after[0]).toMatchObject({ ok: true, action: 'challenge_created' });
  });

  test('cleared flag without a recorded block: the op time against the clear decides', async () => {
    const flag = { user: 'alice', since: new Date('2026-08-01T00:00:00Z'), cleared_at: new Date('2026-08-25T00:00:00Z') };
    const { db, opts } = setup([flag]);
    const early = await tailer.processArenaBlock(db, block([arenaOp(createBody('ch_e'))], ['trxE'], '2026-08-24T23:59:57'), 10, opts);
    expect(early[0]).toMatchObject({ ok: false, held: true, reason: 'KEY_ROTATION_HOLD' });
    const late = await tailer.processArenaBlock(db, block([arenaOp(createBody('ch_l'))], ['trxL'], '2026-08-25T00:00:00'), 11, opts);
    expect(late[0]).toMatchObject({ ok: true });
  });

  test('a failing flag lookup throws, so catchUpOnce does not advance past the block', async () => {
    const db = createMockDb();
    await tailer.saveCursor(db, 0);
    const blocks = { 1: block([arenaOp(createBody('ch_x'))], ['trxX']) };
    const opts = { keyRotationCheck: async () => { throw new Error('db down'); } };
    await expect(tailer.catchUpOnce(db, fakeHive(1, blocks), opts)).rejects.toThrow('db down');
    expect(await tailer.loadCursor(db)).toBe(0);
    expect(await db.collection('challenges').findOne({ id: 'ch_x' })).toBeNull();
  });

  test('replayHeldOps: once the flag is cleared past the op, a dry run lists it, --apply indexes it once', async () => {
    const { db, opts } = setup([{ user: 'alice', since: new Date('2026-08-01T00:00:00Z') }]);
    Object.assign(opts, { signedWithOwnKeys: async () => true, getAccounts: async () => [] });
    // two ops held while the flag is active: one before the key change, one signed after it
    await tailer.processArenaBlock(db, block([arenaOp(createBody('ch_before'))], ['trxBefore']), 140, opts);
    await tailer.processArenaBlock(db, block([arenaOp(createBody('ch_after'))], ['trxAfter']), 160, opts);
    expect(await tailer.replayHeldOps(db, opts)).toEqual([
      { trx_id: 'trxBefore', block_num: 140, status: 'still_held', reason: 'KEY_ROTATION_REQUIRED' },
      { trx_id: 'trxAfter', block_num: 160, status: 'still_held', reason: 'KEY_ROTATION_REQUIRED' },
    ]);
    // the user logs in with the new key: the flag is cleared and records the key-change block
    await db.collection('key_rotation_required').updateMany({ user: 'alice' }, { $set: { cleared_at: new Date('2026-08-26T00:00:00Z'), rotated_block: 150 } });
    const dry = await tailer.replayHeldOps(db, opts);
    expect(dry.map((r) => [r.trx_id, r.status])).toEqual([['trxBefore', 'still_held'], ['trxAfter', 'would_replay']]);
    expect(await db.collection('challenges').findOne({ id: 'ch_after' })).toBeNull();
    const applied = await tailer.replayHeldOps(db, Object.assign({ apply: true }, opts));
    expect(applied.map((r) => [r.trx_id, r.status])).toEqual([['trxBefore', 'still_held'], ['trxAfter', 'replayed']]);
    expect(await db.collection('challenges').findOne({ id: 'ch_after' })).not.toBeNull();
    expect(await db.collection('challenges').findOne({ id: 'ch_before' })).toBeNull();
    const row = await db.collection(tailer.HELD_OPS).findOne({ trx_id: 'trxAfter' });
    expect(row.replay_result).toMatchObject({ ok: true, action: 'challenge_created' });
    expect(row.replayed_at).toBeInstanceOf(Date);
    // never replayed twice
    expect((await tailer.replayHeldOps(db, Object.assign({ apply: true }, opts))).map((r) => r.trx_id)).toEqual(['trxBefore']);
  });

  test('replayHeldOps: a row held without the own-key check stays held', async () => {
    const { db, opts } = setup([{ user: 'alice', since: new Date('2026-08-01T00:00:00Z') }]);
    await tailer.processArenaBlock(db, block([arenaOp(createBody('ch_unchecked'))], ['trxU']), 160, opts);
    await db.collection('key_rotation_required').updateMany({ user: 'alice' }, { $set: { cleared_at: new Date('2026-08-26T00:00:00Z'), rotated_block: 150 } });
    const still = [{ trx_id: 'trxU', block_num: 160, status: 'still_held', reason: 'OWN_KEY_UNCHECKED' }];
    expect(await tailer.replayHeldOps(db, { ...opts, apply: true })).toEqual(still);
    // rows from before the field existed
    await db.collection(tailer.HELD_OPS).updateOne({ trx_id: 'trxU' }, { $unset: { own_key_checked: '' } });
    expect(await tailer.replayHeldOps(db, { ...opts, apply: true })).toEqual(still);
    expect(await db.collection('challenges').findOne({ id: 'ch_unchecked' })).toBeNull();
  });

  test('replayHeldOps refuses to run without the rotation check', async () => {
    await expect(tailer.replayHeldOps(createMockDb(), { apply: true })).rejects.toThrow(/keyRotationCheck/);
  });

  test('without keyRotationCheck the tailer behaves as before', async () => {
    const db = createMockDb({ key_rotation_required: [{ user: 'alice', since: new Date() }] });
    const res = await tailer.processArenaBlock(db, block([arenaOp(createBody('ch_plain'))], ['trxP']), 100);
    expect(res[0]).toMatchObject({ ok: true });
  });
});

describe('arena_tailer.catchUpOnce', () => {
  test('processes cursor→head, persists the cursor, and is idempotent on re-run', async () => {
    const db = createMockDb();
    await tailer.saveCursor(db, 0); // explicit prior state, so it backfills 1..5
    const blocks = {
      1: block([], []),
      2: block([], []),
      3: block([arenaOp(createBody())], ['trx3']),
      4: block([], []),
      5: block([], []),
    };
    const hive = fakeHive(5, blocks);

    const r = await tailer.catchUpOnce(db, hive);
    expect(r).toMatchObject({ from: 1, to: 5, processed: 5 });
    expect(await tailer.loadCursor(db)).toBe(5);
    expect(await db.collection('challenges').findOne({ id: 'ch_1' })).not.toBeNull();

    // head unchanged → nothing new
    const r2 = await tailer.catchUpOnce(db, hive);
    expect(r2.processed).toBe(0);
    // and only one challenge exists (the replay was an idempotent no-op)
    expect(await db.collection('challenges').find({}).toArray()).toHaveLength(1);
  });

  test('resumes from the saved cursor, not from zero', async () => {
    const db = createMockDb();
    await tailer.saveCursor(db, 3);
    const seen = [];
    const hive = { blockchain: { getCurrentBlockNum: async () => 5 }, database: { getBlock: async (n) => { seen.push(n); return block([], []); } } };
    const r = await tailer.catchUpOnce(db, hive);
    expect(seen).toEqual([4, 5]);
    expect(r).toMatchObject({ from: 4, to: 5, processed: 2 });
  });

  test('caps a batch at maxBlocksPerTick', async () => {
    const db = createMockDb();
    await tailer.saveCursor(db, 0);
    const r = await tailer.catchUpOnce(db, fakeHive(1000), { maxBlocksPerTick: 10 });
    expect(r.processed).toBe(10);
    expect(await tailer.loadCursor(db)).toBe(10);
  });

  test('stops the batch when a block is not yet available', async () => {
    const db = createMockDb();
    await tailer.saveCursor(db, 0);
    const hive = { blockchain: { getCurrentBlockNum: async () => 5 }, database: { getBlock: async (n) => (n <= 3 ? block([], []) : null) } };
    const r = await tailer.catchUpOnce(db, hive);
    expect(r.processed).toBe(3);
    expect(await tailer.loadCursor(db)).toBe(3);
  });

  test('does nothing when head is at or behind the cursor', async () => {
    const db = createMockDb();
    await tailer.saveCursor(db, 5);
    const r = await tailer.catchUpOnce(db, fakeHive(5));
    expect(r.processed).toBe(0);
  });
});

describe('arena_tailer.getTargetBlock + cursor', () => {
  test('prefers last-irreversible over head', async () => {
    const hive = { blockchain: { getCurrentBlockNum: async () => 100 }, database: { getDynamicGlobalProperties: async () => ({ head_block_number: 100, last_irreversible_block_num: 85 }) } };
    expect(await tailer.getTargetBlock(hive)).toBe(85);
  });

  test('falls back to head when LIB is unavailable', async () => {
    const hive = { blockchain: { getCurrentBlockNum: async () => 100 }, database: {} };
    expect(await tailer.getTargetBlock(hive)).toBe(100);
  });

  test('loadCursor returns null when no cursor doc exists; saveCursor round-trips', async () => {
    const db = createMockDb();
    expect(await tailer.loadCursor(db)).toBeNull();
    await tailer.saveCursor(db, 42);
    expect(await tailer.loadCursor(db)).toBe(42);
  });

  test('cold start with no cursor snaps to the current target (no genesis crawl)', async () => {
    const db = createMockDb();
    let getBlockCalls = 0;
    const hive = {
      blockchain: { getCurrentBlockNum: async () => 90000000 },
      database: { getDynamicGlobalProperties: async () => ({ last_irreversible_block_num: 90000000 }), getBlock: async () => { getBlockCalls++; return block([], []); } },
    };
    const r = await tailer.catchUpOnce(db, hive);
    expect(r.processed).toBe(0);
    expect(getBlockCalls).toBe(0);
    expect(await tailer.loadCursor(db)).toBe(90000000);
  });

  test('cold start honors an explicit start_block (backfill)', async () => {
    const db = createMockDb();
    const seen = [];
    const hive = {
      blockchain: { getCurrentBlockNum: async () => 5 },
      database: { getDynamicGlobalProperties: async () => ({ last_irreversible_block_num: 5 }), getBlock: async (n) => { seen.push(n); return block([], []); } },
    };
    const r = await tailer.catchUpOnce(db, hive, { startBlock: 2 });
    expect(seen).toEqual([3, 4, 5]);
    expect(r.processed).toBe(3);
  });
});

describe('arena_tailer.extractArenaOps — edge cases', () => {
  test('pairs the transaction trx_id across a multi-op transaction', () => {
    const b = {
      timestamp: 't',
      transactions: [
        { operations: [['vote', { voter: 'x' }], arenaOp(createBody('ch_a'))] },
        { operations: [arenaOp(createBody('ch_b'), 'bob')] },
      ],
      transaction_ids: ['trx1', 'trx2'],
    };
    expect(tailer.extractArenaOps(b, 7).map((o) => o.trx_id)).toEqual(['trx1', 'trx2']);
  });

  test('passes an object json payload through unchanged', () => {
    const body = createBody();
    const b = {
      timestamp: 't',
      transactions: [{ operations: [['custom_json', { id: arena.ARENA_JSON_ID, json: body, required_posting_auths: ['alice'], required_auths: [] }]] }],
      transaction_ids: ['trxO'],
    };
    expect(tailer.extractArenaOps(b, 1)[0].json).toBe(body);
  });

  test('an arena op with no matching transaction_id is rejected (indexArenaOp needs trx_id)', async () => {
    const db = createMockDb();
    const b = { timestamp: 't', transactions: [{ operations: [arenaOp(createBody())] }], transaction_ids: [] };
    const res = await tailer.processArenaBlock(db, b, 1);
    expect(res[0].ok).toBe(false);
    expect(await db.collection('challenges').findOne({ id: 'ch_1' })).toBeNull();
  });
});

describe('arena_tailer.startArenaTailer (loop)', () => {
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));

  test('polls, advances the cursor, and stop() halts further ticks', async () => {
    const db = createMockDb();
    await tailer.saveCursor(db, 0);
    let gdgp = 0;
    let getBlockCalls = 0;
    const hive = {
      blockchain: { getCurrentBlockNum: async () => 3 },
      database: { getDynamicGlobalProperties: async () => { gdgp++; return { last_irreversible_block_num: 3 }; }, getBlock: async () => { getBlockCalls++; return block([], []); } },
    };
    const handle = tailer.startArenaTailer(db, { hiveClient: hive, pollMs: 10 });
    await delay(80);
    expect(await tailer.loadCursor(db)).toBe(3);
    expect(getBlockCalls).toBe(3); // blocks 1,2,3 each processed once, then caught up
    handle.stop();
    await delay(20);
    const snapshot = gdgp;
    await delay(40);
    expect(gdgp).toBe(snapshot); // no ticks after stop()
  });

  test('an error in a tick is caught and the loop keeps running', async () => {
    const db = createMockDb();
    await tailer.saveCursor(db, 0);
    let calls = 0;
    const hive = {
      blockchain: { getCurrentBlockNum: async () => 2 },
      database: {
        getDynamicGlobalProperties: async () => { calls++; if (calls === 1) throw new Error('node down'); return { last_irreversible_block_num: 2 }; },
        getBlock: async () => block([], []),
      },
    };
    const handle = tailer.startArenaTailer(db, { hiveClient: hive, pollMs: 10 });
    await delay(80);
    handle.stop();
    expect(calls).toBeGreaterThan(1); // survived the throwing first tick
    expect(await tailer.loadCursor(db)).toBe(2); // and recovered
  });

  test('calls ensureArenaIndexes on start', async () => {
    const spy = jest.spyOn(arena, 'ensureArenaIndexes').mockResolvedValue();
    const db = createMockDb();
    const hive = { blockchain: { getCurrentBlockNum: async () => 0 }, database: { getDynamicGlobalProperties: async () => ({ last_irreversible_block_num: 0 }), getBlock: async () => block([], []) } };
    const handle = tailer.startArenaTailer(db, { hiveClient: hive, pollMs: 1000 });
    expect(spy).toHaveBeenCalledWith(db);
    handle.stop();
    spy.mockRestore();
  });
});

// PR #190 review: the cursor records the chain time it is indexed through.
describe('arena_tailer.indexedThrough (#187)', () => {
  test('catchUpOnce stores the last block time (zone-less, read as UTC)', async () => {
    const db = createMockDb();
    await tailer.saveCursor(db, 0);
    expect(await tailer.indexedThrough(db)).toBeNull(); // initial cursor carries no time
    await tailer.catchUpOnce(db, fakeHive(2, { 1: block([], [], '2026-08-25T10:00:00'), 2: block([], [], '2026-08-25T10:00:03') }));
    expect((await tailer.indexedThrough(db)).toISOString()).toBe('2026-08-25T10:00:03.000Z');
    expect(await tailer.loadCursor(db)).toBe(2);
  });
  test('a legacy cursor without block_time, or a garbage time → null (unknown)', async () => {
    const db = createMockDb();
    db.collection('arena_tailer_state').__seed([{ _id: 'cursor', block_num: 5 }]);
    expect(await tailer.indexedThrough(db)).toBeNull();
    await tailer.saveCursor(db, 6, 'not-a-time');
    expect(await tailer.indexedThrough(db)).toBeNull();
    expect(await tailer.loadCursor(db)).toBe(6);
  });
});


describe('processArenaBlock: ops must be signed with the own keys of the account', () => {
  const opts = { signedWithOwnKeys: async (tx) => !tx.otherKey, getAccounts: async () => [] };
  const mixed = () => {
    const b = block([arenaOp(createBody('ch_own')), arenaOp(createBody('ch_other'), 'bob')], ['t1', 't2']);
    b.transactions[1].otherKey = true;
    return b;
  };

  test('own-key ops are indexed, any other is refused and not held', async () => {
    const db = createMockDb();
    const res = await tailer.processArenaBlock(db, mixed(), 10, { ...opts, keyRotationCheck: async () => ({ allowed: false }) });
    expect(res[1]).toEqual({ trx_id: 't2', ok: false, reason: "not signed with the account's own key" });
    const held = await db.collection(tailer.HELD_OPS).find({}).toArray();
    expect(held.map((h) => h.trx_id)).toEqual(['t1']);

    const db2 = createMockDb();
    const res2 = await tailer.processArenaBlock(db2, mixed(), 10, opts);
    expect(res2.map((r) => r.ok)).toEqual([true, false]);
    expect((await db2.collection('challenges').find({}).toArray()).map((c) => c.id)).toEqual(['ch_own']);
  });

  test('a failing account lookup stops the block before anything is indexed', async () => {
    const db = createMockDb();
    await expect(tailer.processArenaBlock(db, mixed(), 10, { ...opts, getAccounts: async () => { throw new Error('node down'); } })).rejects.toThrow('node down');
    expect(await db.collection('challenges').find({}).toArray()).toEqual([]);
  });

  test('the accounts of a block are read together, at most 1000 per call', async () => {
    const names = Array.from({ length: 1500 }, (_, i) => 'u' + i);
    const ops = names.map((n, i) => arenaOp({ v: 1, action: 'nothing', i }, n));
    const b = block(ops, names.map((n) => 't-' + n));
    // another custom_json in an arena transaction is checked too; other transactions are not read
    b.transactions[0].operations.push(['custom_json', { id: 'other', json: '{}', required_posting_auths: ['extra'], required_auths: ['extra2'] }]);
    b.transactions.push({ operations: [['custom_json', { id: 'other', json: '{}', required_posting_auths: ['unrelated'], required_auths: [] }]] });
    b.transaction_ids.push('t-unrelated');
    const getAccounts = jest.fn(async (wanted) => wanted.map((name) => ({ name })));
    const seen = [];
    const signedWithOwnKeys = async (tx, get) => {
      const wanted = tx.operations.flatMap(([, op]) => [...op.required_posting_auths, ...op.required_auths]);
      seen.push((await get(wanted)).map((a) => a.name));
      return true;
    };
    await tailer.processArenaBlock(createMockDb(), b, 10, { signedWithOwnKeys, getAccounts });
    expect(getAccounts.mock.calls.map(([w]) => w.length)).toEqual([1000, 502]);
    expect(seen).toHaveLength(1500);
    expect(seen[0]).toEqual(['u0', 'extra', 'extra2']);
    expect(seen[1499]).toEqual(['u1499']);
  });
});
