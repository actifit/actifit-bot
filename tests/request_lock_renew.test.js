// afit_balance.acquireLock: renew() keeps a long-running holder from being taken over as stale,
// and only the holder can renew.
const afit = require('../afit_balance');
const { createFakeDb } = require('./helpers/fake_mongo');

test('a renewed lock is not replaced as stale; a lock nobody renews is', async () => {
  const f = createFakeDb();
  const lock = await afit.acquireLock(f.db, 'gadget-buy:kim');
  const row = () => f.rows('request_locks')[0];
  row().at = new Date(Date.now() - afit.LOCK_STALE_MS - 1000);
  await lock.renew();
  expect(await afit.acquireLock(f.db, 'gadget-buy:kim')).toBeNull();
  // the same age without a renew: taken over by the next caller
  row().at = new Date(Date.now() - afit.LOCK_STALE_MS - 1000);
  const next = await afit.acquireLock(f.db, 'gadget-buy:kim');
  expect(next).toBeTruthy();
  // the old holder can neither renew nor release the new holder's lock
  const owner = row().owner;
  const at = row().at.getTime();
  await lock.renew();
  await lock.release();
  expect(row()).toMatchObject({ owner });
  expect(row().at.getTime()).toBe(at);
  await next.release();
  expect(f.rows('request_locks')).toHaveLength(0);
});
