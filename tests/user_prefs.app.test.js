/**
 * Spirit animal ("companion") routes on the real app.js: the save goes through the real
 * checkHdrs (JWT + stored session row) and the account comes from that session.
 * Route logic is covered in depth by tests/user_prefs.test.js.
 */

const path = require('path');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.doMock('node:fs', () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    readFileSync: jest.fn((filePath, options) => {
      if (path.basename(filePath) === 'config.json') {
        return actual.readFileSync(path.join(__dirname, 'test-config.json'), options);
      }
      return actual.readFileSync(filePath, options);
    }),
  };
});

jest.doMock('fs', () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    readFileSync: jest.fn((filePath, options) => {
      if (path.basename(filePath) === 'config.json') {
        return actual.readFileSync(path.join(__dirname, 'test-config.json'), options);
      }
      return actual.readFileSync(filePath, options);
    }),
  };
});

jest.doMock('firebase-admin', () => ({
  initializeApp: jest.fn(),
  credential: { cert: jest.fn(() => 'mock-cert') },
  messaging: jest.fn(() => ({
    sendAll: jest.fn(() => Promise.resolve({ successCount: 1, failureCount: 0 })),
    sendEach: jest.fn(() => Promise.resolve({ successCount: 1, failureCount: 0 })),
  })),
}));

jest.doMock('mongodb', () => {
  const actual = jest.requireActual('mongodb');
  const { hashToken } = require('../session_token');
  // (tests/helpers/mock-db requires 'mongodb' itself, so it cannot be used in this factory)
  const createCursor = (rows) => ({ toArray: () => Promise.resolve(rows) });

  // Session rows checkHdrs looks up; tests push { user, token_hash } here.
  const mockSessions = [];
  const prefRows = [];
  const mockPrefs = {
    findOne: jest.fn((q) => Promise.resolve(prefRows.find((d) => d.user === q.user) || null)),
    find: jest.fn((q = {}) => createCursor(prefRows.filter((d) => !q.user || d.user === q.user))),
    updateOne: jest.fn((q, u, o = {}) => {
      let doc = prefRows.find((d) => d.user === q.user);
      if (!doc && o.upsert) { doc = { user: q.user }; prefRows.push(doc); }
      if (doc) Object.assign(doc, u.$set);
      return Promise.resolve({ matchedCount: doc ? 1 : 0 });
    }),
  };
  const mockGeneric = () => ({
    findOne: jest.fn(() => Promise.resolve(null)),
    find: jest.fn(() => createCursor([])),
    insertOne: jest.fn(() => Promise.resolve({ insertedId: 'test' })),
    updateOne: jest.fn(() => Promise.resolve({ modifiedCount: 1 })),
    replaceOne: jest.fn(() => Promise.resolve({ modifiedCount: 1 })),
    deleteMany: jest.fn(() => Promise.resolve({ deletedCount: 1 })),
    createIndex: jest.fn(() => Promise.resolve('ok')),
    aggregate: jest.fn(() => ({ toArray: jest.fn(() => Promise.resolve([])) })),
    distinct: jest.fn(() => Promise.resolve([])),
  });
  const mockLoginTokens = Object.assign(mockGeneric(), {
    // sessionFilter: { user, $or: [{ token_hash }, { token }] }
    find: jest.fn((q) => createCursor(mockSessions.filter((s) => s.user === q.user
      && q.$or.some((c) => (c.token_hash && c.token_hash === s.token_hash))))),
  });
  mockPrefs.createIndex = jest.fn(() => Promise.resolve('user_1'));

  const mockDb = {
    collection: jest.fn((name) => {
      if (name === 'user_prefs') return mockPrefs;
      if (name === 'user_login_token') return mockLoginTokens;
      return mockGeneric();
    }),
  };
  global.__mockDb = mockDb;
  global.__mockPrefs = mockPrefs;
  global.__addSession = (user, token) => mockSessions.push({ user, token_hash: hashToken(token) });

  const MockMongoClient = jest.fn(() => ({
    connect: jest.fn(() => Promise.resolve({ db: () => mockDb })),
  }));
  MockMongoClient.connect = jest.fn((url, opts, cb) => {
    setTimeout(() => cb(null, { db: () => mockDb }), 10);
  });

  return { ...actual, MongoClient: MockMongoClient };
});

jest.doMock('dsteem', () => ({
  Client: jest.fn(() => ({
    api: { setOptions: jest.fn(), getAccountsAsync: jest.fn(() => Promise.resolve([{}])), getDynamicGlobalPropertiesAsync: jest.fn(() => Promise.resolve({})) },
    broadcast: {},
    database: {},
  })),
}));

jest.doMock('@hiveio/dhive', () => ({
  Client: jest.fn(() => ({})),
}));

jest.doMock('dblurt', () => ({
  Client: jest.fn(() => ({})),
}));

jest.doMock('@hiveio/hive-js', () => ({
  config: { set: jest.fn() },
  api: {
    setOptions: jest.fn(),
    getAccountsAsync: jest.fn(() => Promise.resolve([{}])),
    getDynamicGlobalPropertiesAsync: jest.fn(() => Promise.resolve({})),
    // Needed by /getEstimatedReward; its shape guards are what the tests below pin.
    getContentAsync: jest.fn(() => Promise.resolve({})),
    getContentRepliesAsync: jest.fn(() => Promise.resolve([])),
  },
  broadcast: {},
}));

jest.doMock('@blurtfoundation/blurtjs', () => ({
  api: { setOptions: jest.fn(), getAccountsAsync: jest.fn(() => Promise.resolve([{}])), getDynamicGlobalPropertiesAsync: jest.fn(() => Promise.resolve({})) },
}));

jest.doMock('web3', () => {
  const MockWeb3 = jest.fn(() => ({
    eth: { Contract: jest.fn(() => ({ methods: {} })), accounts: { wallet: { add: jest.fn(), create: jest.fn() } } },
    utils: { fromWei: jest.fn((v) => v), toWei: jest.fn((v) => v) },
  }));
  MockWeb3.Web3 = MockWeb3;
  return MockWeb3;
});

jest.doMock('sscjs', () => jest.fn(() => ({
  find: jest.fn(() => Promise.resolve([])),
})));

let app;

beforeAll((done) => {
  const origSetTimeout = global.setTimeout;
  jest.spyOn(global, 'setTimeout').mockImplementation((fn, delay) => {
    if (typeof delay === 'number' && delay > 5000) return null;
    return origSetTimeout(fn, delay);
  });
  jest.spyOn(global, 'setInterval').mockImplementation(() => null);

  const express = require('express');
  const origListen = express.application.listen;
  express.application.listen = jest.fn(function () {
    return { setTimeout: jest.fn(), close: jest.fn() };
  });

  global.client = {
    api: { getAccountsAsync: jest.fn(() => Promise.resolve([{}])), getDynamicGlobalPropertiesAsync: jest.fn(() => Promise.resolve({})) },
    broadcast: {},
    database: {},
  };

  app = require('../app');
  express.application.listen = origListen;
  origSetTimeout(done, 300);
});

const SECRET = require('./test-config.json').secret;
const tokenFor = (username) => jwt.sign({ username }, SECRET);

describe('companion routes on app.js', () => {
  it('creates the unique user index at startup', () => {
    expect(global.__mockPrefs.createIndex).toHaveBeenCalledWith({ user: 1 }, { unique: true });
  });

  it('refuses a save without a token and writes nothing', async () => {
    const r = await request(app).post('/userCompanion').send({ companion: 2 });
    expect(r.body).toEqual({ success: false, message: 'Auth token is not provided' });
    expect(await global.__mockPrefs.find({}).toArray()).toHaveLength(0);
  });

  it('refuses a save with a forged token', async () => {
    const forged = jwt.sign({ username: 'alice' }, 'not-the-secret');
    const r = await request(app).post('/userCompanion').set('x-acti-token', forged).send({ companion: 2 });
    expect(r.body.success).toBe(false);
    expect(await global.__mockPrefs.find({}).toArray()).toHaveLength(0);
  });

  it('refuses a validly signed token with no session row', async () => {
    const r = await request(app).post('/userCompanion').set('x-acti-token', tokenFor('carol')).send({ companion: 2 });
    expect(r.body).toEqual({ error: 'Authentication failed. Key not found' });
    expect(await global.__mockPrefs.find({}).toArray()).toHaveLength(0);
  });

  it('saves for the session account (x-acti-token, Bearer form) ignoring a body user, then reads it back publicly', async () => {
    const tok = tokenFor('alice');
    global.__addSession('alice', tok);
    let r = await request(app).post('/userCompanion').set('x-acti-token', 'Bearer ' + tok)
      .send({ companion: 7, user: 'bob' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ user: 'alice', companion: 7 });

    r = await request(app).get('/userCompanion/@Alice');
    expect(r.body).toEqual({ user: 'alice', companion: 7 });
    r = await request(app).get('/userCompanion/bob');
    expect(r.body).toEqual({ user: 'bob', companion: null });
  });

  it('also accepts the token in the Authorization header', async () => {
    const tok = tokenFor('dave');
    global.__addSession('dave', tok);
    const r = await request(app).post('/userCompanion').set('Authorization', 'Bearer ' + tok).send({ companion: 0 });
    expect(r.body).toEqual({ user: 'dave', companion: 0 });
  });

  it('answers 400 invalid for an out-of-range value from a valid session', async () => {
    const tok = tokenFor('erin');
    global.__addSession('erin', tok);
    const r = await request(app).post('/userCompanion').set('x-acti-token', tok).send({ companion: 20 });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'invalid' });
  });
});
