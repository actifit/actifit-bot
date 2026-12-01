/**
 * Spirit animal ("companion") preference: user_prefs.js on a bare Express app with the
 * in-memory mock DB. The auth stub mirrors checkHdrs' contract (sets req.user._id from the
 * session, refuses without one); tests/user_prefs.app.test.js covers the real checkHdrs.
 */

const express = require('express');
const request = require('supertest');
const { createMockDb } = require('./helpers/mock-db');
const userPrefs = require('../user_prefs');

function fakeAuth(req, res, next) {
  const tok = req.headers['x-acti-token'];
  if (!tok) return res.json({ success: false, message: 'Auth token is not provided' });
  req.user = { _id: tok.replace(/^Bearer /, '') }; // the token here simply names the account
  next();
}

function makeApp(db) {
  const app = express();
  app.use(express.json());
  userPrefs.registerUserPrefsRoutes(app, () => db, { auth: fakeAuth });
  return app;
}

describe('user_prefs helpers', () => {
  it('COMPANION_COUNT matches the 20 animals the Android app offers', () => {
    expect(userPrefs.COMPANION_COUNT).toBe(20);
  });

  it('isValidCompanion accepts only integers in range', () => {
    for (const v of [0, 1, 7, 19]) expect(userPrefs.isValidCompanion(v)).toBe(true);
    for (const v of [-1, 20, 100, 1.5, '3', null, undefined, NaN, Infinity, true, [1], { a: 1 }]) {
      expect(userPrefs.isValidCompanion(v)).toBe(false);
    }
  });

  it('normalizeUser lowercases, trims and strips a leading @', () => {
    expect(userPrefs.normalizeUser('@Alice')).toBe('alice');
    expect(userPrefs.normalizeUser('  BOB ')).toBe('bob');
    expect(userPrefs.normalizeUser(42)).toBe('');
  });

  it('ensureIndexes creates a unique index on user', async () => {
    const createIndex = jest.fn(() => Promise.resolve('user_1'));
    const db = { collection: jest.fn(() => ({ createIndex })) };
    await userPrefs.ensureIndexes(db);
    expect(db.collection).toHaveBeenCalledWith('user_prefs');
    expect(createIndex).toHaveBeenCalledWith({ user: 1 }, { unique: true });
  });

  it('requires an auth middleware', () => {
    expect(() => userPrefs.registerUserPrefsRoutes(express(), () => null, {})).toThrow();
  });
});

describe('POST /userCompanion and GET /userCompanion/:user', () => {
  let db, app;
  beforeEach(() => { db = createMockDb(); app = makeApp(db); });

  it('saves and reads back, and a second save overwrites the same document', async () => {
    let r = await request(app).post('/userCompanion').set('x-acti-token', 'alice').send({ companion: 3 });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ user: 'alice', companion: 3 });

    r = await request(app).get('/userCompanion/alice');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ user: 'alice', companion: 3 });

    await request(app).post('/userCompanion').set('x-acti-token', 'alice').send({ companion: 19 });
    r = await request(app).get('/userCompanion/alice');
    expect(r.body).toEqual({ user: 'alice', companion: 19 });

    const docs = await db.collection('user_prefs').find({ user: 'alice' }).toArray();
    expect(docs).toHaveLength(1);
    expect(docs[0].updated_at).toBeInstanceOf(Date);
  });

  it('accepts the bounds 0 and COMPANION_COUNT-1', async () => {
    for (const c of [0, userPrefs.COMPANION_COUNT - 1]) {
      const r = await request(app).post('/userCompanion').set('x-acti-token', 'alice').send({ companion: c });
      expect(r.body).toEqual({ user: 'alice', companion: c });
    }
  });

  it.each([
    ['negative', { companion: -1 }],
    ['too large', { companion: 20 }],
    ['non-integer', { companion: 2.5 }],
    ['string', { companion: '3' }],
    ['null', { companion: null }],
    ['boolean', { companion: true }],
    ['missing', {}],
  ])('rejects a %s companion with 400 invalid and writes nothing', async (_name, body) => {
    const r = await request(app).post('/userCompanion').set('x-acti-token', 'alice').send(body);
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'invalid' });
    expect(await db.collection('user_prefs').find({}).toArray()).toHaveLength(0);
  });

  it('rejects an unauthenticated save and writes nothing', async () => {
    const r = await request(app).post('/userCompanion').send({ companion: 2 });
    expect(r.body.success).toBe(false);
    expect(await db.collection('user_prefs').find({}).toArray()).toHaveLength(0);
  });

  it('takes the account from the session, never from the body', async () => {
    const r = await request(app).post('/userCompanion').set('x-acti-token', 'alice')
      .send({ companion: 5, user: 'bob', username: 'bob' });
    expect(r.body).toEqual({ user: 'alice', companion: 5 });
    expect((await request(app).get('/userCompanion/bob')).body).toEqual({ user: 'bob', companion: null });
    expect((await request(app).get('/userCompanion/alice')).body).toEqual({ user: 'alice', companion: 5 });
  });

  it('answers companion null for a user with nothing saved', async () => {
    const r = await request(app).get('/userCompanion/nobody');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ user: 'nobody', companion: null });
  });

  it('normalizes the username on read and on save', async () => {
    await request(app).post('/userCompanion').set('x-acti-token', 'Alice').send({ companion: 6 });
    for (const name of ['alice', 'ALICE', '@alice', '%40Alice']) {
      const r = await request(app).get('/userCompanion/' + name);
      expect(r.body).toEqual({ user: 'alice', companion: 6 });
    }
  });

  it('rejects a name that cannot be a Hive account with 400', async () => {
    for (const name of ['ab', 'x'.repeat(17), '1abc', 'a_b_c']) {
      const r = await request(app).get('/userCompanion/' + name);
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: 'invalid' });
    }
  });

  it('answers 500 (never 502/504) when the database fails', async () => {
    const broken = { collection: () => ({
      findOne: () => Promise.reject(new Error('down')),
      updateOne: () => Promise.reject(new Error('down')),
    }) };
    const a = makeApp(broken);
    expect((await request(a).get('/userCompanion/alice')).status).toBe(500);
    const r = await request(a).post('/userCompanion').set('x-acti-token', 'alice').send({ companion: 1 });
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ error: 'failed' });
  });

  it('retries a first save that lost the upsert race on the unique index', async () => {
    let calls = 0;
    const updateOne = jest.fn(() => (++calls === 1
      ? Promise.reject(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }))
      : Promise.resolve({ matchedCount: 1 })));
    const a = makeApp({ collection: () => ({ updateOne }) });
    const r = await request(a).post('/userCompanion').set('x-acti-token', 'alice').send({ companion: 4 });
    expect(r.body).toEqual({ user: 'alice', companion: 4 });
    expect(updateOne).toHaveBeenCalledTimes(2);
  });
});
