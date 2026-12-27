/**
 * The API while MongoDB is down: the first connection is retried, routes answer 503 with
 * Retry-After instead of hanging, /health reports the state, and a database that drops
 * after the start answers 503 until the driver sees it again.
 */

const path = require('path');
const { EventEmitter } = require('events');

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

jest.doMock('dsteem', () => ({
  Client: jest.fn(() => ({
    api: { setOptions: jest.fn(), getAccountsAsync: jest.fn(() => Promise.resolve([{}])), getDynamicGlobalPropertiesAsync: jest.fn(() => Promise.resolve({})) },
    broadcast: {},
    database: { getDynamicGlobalProperties: jest.fn(() => Promise.resolve({})) },
  })),
}));

jest.doMock('@hiveio/dhive', () => ({
  Client: jest.fn(() => ({
    database: { getDynamicGlobalProperties: jest.fn(() => Promise.resolve({})) },
  })),
}));

jest.doMock('dblurt', () => ({
  Client: jest.fn(() => ({})),
}));

jest.doMock('@hiveio/hive-js', () => ({
  config: { set: jest.fn() },
  api: { setOptions: jest.fn(), getAccountsAsync: jest.fn(() => Promise.resolve([{}])), getDynamicGlobalPropertiesAsync: jest.fn(() => Promise.resolve({})) },
  broadcast: {},
}));

jest.doMock('@blurtfoundation/blurtjs', () => ({
  api: { setOptions: jest.fn(), getAccountsAsync: jest.fn(() => Promise.resolve([{}])), getDynamicGlobalPropertiesAsync: jest.fn(() => Promise.resolve({})) },
}));

jest.doMock('web3', () => {
  const MockWeb3 = jest.fn(() => ({
    eth: {
      Contract: jest.fn(() => ({ methods: {} })),
      accounts: { wallet: { add: jest.fn(), create: jest.fn() } },
    },
    utils: {
      fromWei: jest.fn((v) => v),
      toWei: jest.fn((v) => v),
    },
  }));
  MockWeb3.Web3 = MockWeb3;
  return MockWeb3;
});

jest.doMock('sscjs', () => jest.fn(() => ({
  find: jest.fn(() => Promise.resolve([])),
})));

// MongoDB is down until mockDbState.down is set to false.
const mockDbState = { down: true, attempts: 0, clients: [] };
jest.doMock('mongodb', () => {
  const actual = jest.requireActual('mongodb');
  const { EventEmitter: MockEmitter } = require('events');
  const mockDb = {
    collection: jest.fn(() => ({
      find: jest.fn(() => ({
        toArray: jest.fn(() => Promise.resolve([])),
        sort: jest.fn(() => ({
          toArray: jest.fn(() => Promise.resolve([])),
          limit: jest.fn(() => ({ toArray: jest.fn(() => Promise.resolve([])) })),
        })),
        limit: jest.fn(() => ({ toArray: jest.fn(() => Promise.resolve([])) })),
      })),
      findOne: jest.fn(() => Promise.resolve(null)),
      insertOne: jest.fn(() => Promise.resolve({ insertedId: 'test' })),
      updateOne: jest.fn(() => Promise.resolve({ modifiedCount: 1 })),
      replaceOne: jest.fn(() => Promise.resolve({ modifiedCount: 1 })),
      deleteMany: jest.fn(() => Promise.resolve({ deletedCount: 1 })),
      createIndex: jest.fn(() => Promise.resolve('ok')),
      createIndexes: jest.fn(() => Promise.resolve(['ok'])),
      aggregate: jest.fn(() => ({ toArray: jest.fn(() => Promise.resolve([])) })),
      distinct: jest.fn(() => Promise.resolve([])),
    })),
    command: jest.fn(() => Promise.resolve({ ok: 1 })),
  };
  mockDbState.mockDb = mockDb;
  const MockMongoClient = jest.fn(() => {
    const client = new MockEmitter();
    client.db = () => mockDb;
    client.connect = jest.fn(() => {
      mockDbState.attempts++;
      if (mockDbState.down) {
        const e = new Error('connect ECONNREFUSED');
        e.name = 'MongoServerSelectionError';
        return Promise.reject(e);
      }
      // like the driver: the server is reported before connect() resolves
      client.emit('topologyDescriptionChanged', { newDescription: { hasDataBearingServers: true } });
      return Promise.resolve(client);
    });
    mockDbState.clients.push(client);
    return client;
  });
  return { ...actual, MongoClient: MockMongoClient };
});

process.on('unhandledRejection', () => {});
process.on('uncaughtException', () => {});

const request = require('supertest');
let app;

beforeAll((done) => {
  const origSetTimeout = global.setTimeout;
  jest.spyOn(global, 'setTimeout').mockImplementation((fn, delay) => {
    if (typeof delay === 'number' && delay > 5000) return null;
    return origSetTimeout(fn, delay);
  });
  jest.spyOn(global, 'setInterval').mockImplementation(() => null);

  // Prevent app from binding to port 3120 in tests
  const express = require('express');
  const origListen = express.application.listen;
  express.application.listen = jest.fn(function() {
    return { setTimeout: jest.fn(), close: jest.fn() };
  });

  // utils.js references `client` (dsteem) which is commented out; provide a global mock so app.js can boot
  global.client = {
    api: {
      getAccountsAsync: jest.fn(() => Promise.resolve([{}])),
      getDynamicGlobalPropertiesAsync: jest.fn(() => Promise.resolve({})),
    },
    broadcast: {},
    database: {},
  };

  app = require('../app');

  // Replace background blockchain calls to prevent teardown errors
  const utils = require('../utils');
  utils.getAccountData = jest.fn(() => Promise.resolve({}));
  utils.getChainInfo = jest.fn(() => Promise.resolve({}));

  // Restore original listen for other tests
  express.application.listen = origListen;

  origSetTimeout(done, 300);
}, 30000); // a cold first compile of app.js can take longer than the default

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const topology = (dataBearing) => mockDbState.clients[0].emit('topologyDescriptionChanged', { newDescription: { hasDataBearingServers: dataBearing } });

describe('API while MongoDB is down', () => {
  test('routes answer 503 with Retry-After at once, and /health says connecting', async () => {
    const started = Date.now();
    const res = await request(app).get('/workouts');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.body.error).toMatch(/temporarily unavailable/);
    // the signup page keeps polling on a retryable answer instead of showing a final failure
    expect(res.body.retryable).toBe(true);
    expect(res.body.retry_after).toBe(30);
    expect(Date.now() - started).toBeLessThan(2000);

    const health = await request(app).get('/health');
    expect(health.status).toBe(503);
    expect(health.body).toEqual({ status: 'degraded', db: 'connecting' });
  });

  test('the first connection is retried and the API serves once MongoDB is back', async () => {
    expect(mockDbState.attempts).toBeGreaterThanOrEqual(1);
    const before = mockDbState.attempts;
    mockDbState.down = false;
    // retries are 1 s, 2 s, 4 s apart: within 7 s the next attempt has run
    for (let i = 0; i < 70 && mockDbState.attempts === before; i++) await wait(100);
    await wait(50);
    expect(mockDbState.attempts).toBeGreaterThan(before);

    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: 'ok', db: 'connected' });

    const res = await request(app).get('/workouts');
    expect(res.status).not.toBe(503);
    expect(res.body.message).toBe('Auth token is not provided');
  }, 15000);

  test('a database that drops while running answers 503 until the driver sees it again', async () => {
    topology(false);
    const down = await request(app).get('/workouts');
    expect(down.status).toBe(503);
    expect((await request(app).get('/health')).body).toEqual({ status: 'degraded', db: 'unavailable' });

    topology(true);
    const back = await request(app).get('/workouts');
    expect(back.status).not.toBe(503);
    expect((await request(app).get('/health')).status).toBe(200);
  });

  test('with no request in flight, a down server is pinged so the driver notices it is back', async () => {
    mockDbState.mockDb.command.mockClear();
    topology(false);
    await wait(1300);
    const pings = mockDbState.mockDb.command.mock.calls.filter((c) => c[0] && c[0].ping === 1).length;
    expect(pings).toBeGreaterThanOrEqual(2);
    topology(true);
    mockDbState.mockDb.command.mockClear();
    await wait(1200);
    expect(mockDbState.mockDb.command).not.toHaveBeenCalled();
  });

  test('CORS preflights pass the gate while the database is down', async () => {
    topology(false);
    const res = await request(app).options('/workouts');
    expect(res.status).not.toBe(503);
    topology(true);
  });

  test('/ still answers while the database is down', async () => {
    topology(false);
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    topology(true);
  });
});
