const { createBanCheck, accountKey } = require('../ban_check');

function setup(rowsRef, clock) {
  let finds = 0;
  const db = { collection: (name) => {
    expect(name).toBe('banned_accounts');
    return { find: (filter) => {
      finds++;
      if (rowsRef.fail) throw new Error('db down');
      return { toArray: async () => rowsRef.rows.filter((r) => r.ban_status === filter.ban_status) };
    } };
  } };
  const check = createBanCheck({ getDb: () => db, now: () => clock.t });
  return { check, finds: () => finds };
}

test('banned, security hold, and not banned; case and @ ignored', async () => {
  const data = { rows: [
    { user: 'spam', ban_status: 'active', ban_reason: 'Spam' },
    { user: 'Held', ban_status: 'active', ban_type: 'security_hold' },
    { user: 'old', ban_status: 'inactive', ban_type: 'security_hold' },
  ] };
  const { check } = setup(data, { t: 0 });
  expect(await check.status('spam')).toEqual({ banned: true, hold: false });
  expect(await check.status('@held ')).toEqual({ banned: true, hold: true });
  expect(await check.status('old')).toEqual({ banned: false, hold: false });
  expect(await check.status('nobody')).toEqual({ banned: false, hold: false });
  expect(await check.status(undefined)).toEqual({ banned: false, hold: false });
});

test('a hold row wins over a plain ban row of the same account', async () => {
  const data = { rows: [{ user: 'x', ban_status: 'active', ban_type: 'security_hold' }, { user: 'x', ban_status: 'active' }] };
  expect(await setup(data, { t: 0 }).check.status('x')).toEqual({ banned: true, hold: true });
});

test('read once a minute, not per lookup; a new ban is seen once the due refresh has run', async () => {
  const data = { rows: [] };
  const clock = { t: 0 };
  const { check, finds } = setup(data, clock);
  await Promise.all([check.status('a'), check.status('b'), check.status('c')]);
  expect(finds()).toBe(1);
  data.rows.push({ user: 'a', ban_status: 'active' });
  clock.t = 59 * 1000;
  expect((await check.status('a')).banned).toBe(false);
  expect(finds()).toBe(1);
  clock.t = 60 * 1000;
  // the lookup that finds the list due answers from it at once and refreshes in the background
  expect((await check.status('a')).banned).toBe(false);
  await new Promise((r) => setImmediate(r));
  expect((await check.status('a')).banned).toBe(true);
  expect(finds()).toBe(2);
});

test('a slow refresh does not hold up lookups while the list is under 10 minutes old', async () => {
  const rows = [{ user: 'a', ban_status: 'active' }];
  const clock = { t: 0 };
  let calls = 0;
  // the first read answers, every later one never does
  const db = { collection: () => ({ find: () => ({ toArray: () => (++calls === 1 ? Promise.resolve(rows) : new Promise(() => {})) }) }) };
  const check = createBanCheck({ getDb: () => db, now: () => clock.t });
  expect((await check.status('a')).banned).toBe(true);
  clock.t = 2 * 60 * 1000;
  expect(await check.status('a')).toEqual({ banned: true, hold: false });
  expect(await check.status('b')).toEqual({ banned: false, hold: false });
  expect(calls).toBe(2);
});

test('no list yet and the read fails: null (refuse, retry)', async () => {
  const data = { rows: [], fail: true };
  const clock = { t: 0 };
  const { check } = setup(data, clock);
  expect(await check.status('a')).toBeNull();
  data.fail = false;
  expect(await check.status('a')).toEqual({ banned: false, hold: false });
});

test('a failing refresh keeps the last list for up to 10 minutes, then null', async () => {
  const data = { rows: [{ user: 'a', ban_status: 'active' }] };
  const clock = { t: 0 };
  const { check } = setup(data, clock);
  expect((await check.status('a')).banned).toBe(true);
  data.fail = true;
  clock.t = 5 * 60 * 1000;
  expect((await check.status('a')).banned).toBe(true);
  clock.t = 10 * 60 * 1000;
  expect(await check.status('a')).toBeNull();
});

test('accountKey', () => {
  expect(accountKey(' @Alice ')).toBe('alice');
  expect(accountKey(5)).toBe('');
});
