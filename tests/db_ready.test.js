'use strict';
/**
 * db_ready.js: first-connect retry, reachability tracking, and outage error detection.
 */
const { EventEmitter } = require('events');
const dbReady = require('../db_ready');

const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeClient(results) {
	const client = new EventEmitter();
	client.connect = jest.fn(() => {
		const next = results.shift();
		return next instanceof Error ? Promise.reject(next) : Promise.resolve(next || client);
	});
	return client;
}

function selectionError() {
	const e = new Error('connect ECONNREFUSED');
	e.name = 'MongoServerSelectionError';
	return e;
}

function topology(client, dataBearing) {
	client.emit('topologyDescriptionChanged', { newDescription: { hasDataBearingServers: dataBearing } });
}

describe('createDbConnection', () => {
	test('retries the first connection with backoff, then runs the setup once', async () => {
		const client = fakeClient([selectionError(), selectionError(), selectionError(), null]);
		const delays = [];
		const pending = [];
		const schedule = (fn, ms) => { delays.push(ms); pending.push(fn); };
		const onFirstConnect = jest.fn();
		const conn = dbReady.createDbConnection({ client, onFirstConnect, schedule });

		for (let i = 0; i < 3; i++) {
			await flush();
			expect(conn.isReady()).toBe(false);
			expect(conn.state()).toBe('connecting');
			pending.shift()();
		}
		await flush();

		expect(delays).toEqual([1000, 2000, 4000]);
		expect(client.connect).toHaveBeenCalledTimes(4);
		expect(onFirstConnect).toHaveBeenCalledTimes(1);
		expect(onFirstConnect).toHaveBeenCalledWith(client);
		expect(conn.isReady()).toBe(true);
		expect(conn.state()).toBe('connected');
	});

	test('the backoff is capped at maxDelayMs', async () => {
		const client = fakeClient(Array.from({ length: 8 }, selectionError));
		const delays = [];
		const pending = [];
		dbReady.createDbConnection({ client, onFirstConnect: jest.fn(), schedule: (fn, ms) => { delays.push(ms); pending.push(fn); } });
		for (let i = 0; i < 7; i++) { await flush(); pending.shift()(); }
		await flush();
		expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
	});

	test('follows the driver: unreachable after connect answers not ready, and recovers', async () => {
		const client = fakeClient([null]);
		const log = jest.fn();
		const conn = dbReady.createDbConnection({ client, onFirstConnect: jest.fn(), log });
		await flush();
		expect(conn.isReady()).toBe(true);

		topology(client, false);
		expect(conn.isReady()).toBe(false);
		expect(conn.state()).toBe('unavailable');
		expect(log).toHaveBeenCalledWith(expect.stringContaining('unreachable'));

		topology(client, true);
		expect(conn.isReady()).toBe(true);
		expect(log).toHaveBeenCalledWith('MongoDB reachable again');
	});

	test('a topology event during a failed attempt does not make it ready', async () => {
		const client = fakeClient([selectionError()]);
		const conn = dbReady.createDbConnection({ client, onFirstConnect: jest.fn(), schedule: () => {} });
		topology(client, true);
		await flush();
		expect(conn.isReady()).toBe(false);
		expect(conn.state()).toBe('connecting');
	});

	test('a client without events (test mocks) counts as reachable once connected', async () => {
		const client = { connect: jest.fn(() => Promise.resolve({ db: () => ({}) })) };
		const conn = dbReady.createDbConnection({ client, onFirstConnect: jest.fn() });
		await flush();
		expect(conn.isReady()).toBe(true);
	});

	test('a failing setup is logged and the connection stays ready', async () => {
		const client = fakeClient([null]);
		const log = jest.fn();
		const conn = dbReady.createDbConnection({ client, onFirstConnect: () => { throw new Error('index build'); }, log });
		await flush();
		expect(conn.isReady()).toBe(true);
		expect(log).toHaveBeenCalledWith('setup after MongoDB connect failed: index build');
	});

	test('isDbReady follows the latest connection', async () => {
		const client = fakeClient([selectionError()]);
		dbReady.createDbConnection({ client, onFirstConnect: jest.fn(), schedule: () => {} });
		await flush();
		expect(dbReady.isDbReady()).toBe(false);
		const ok = fakeClient([null]);
		dbReady.createDbConnection({ client: ok, onFirstConnect: jest.fn() });
		await flush();
		expect(dbReady.isDbReady()).toBe(true);
	});
});

describe('isMongoUnavailableError', () => {
	test.each([
		'MongoServerSelectionError', 'MongoNetworkError', 'MongoNetworkTimeoutError',
		'MongoNotConnectedError', 'MongoTopologyClosedError', 'MongoPoolClearedError',
	])('%s counts as an outage', (name) => {
		const e = new Error('x');
		e.name = name;
		expect(dbReady.isMongoUnavailableError(e)).toBe(true);
	});

	test('a wrapped outage error counts (cause chain)', () => {
		const inner = selectionError();
		expect(dbReady.isMongoUnavailableError(new Error('lookup failed', { cause: inner }))).toBe(true);
	});

	test('other errors do not count', () => {
		const dup = new Error('E11000 duplicate key');
		dup.name = 'MongoServerError';
		expect(dbReady.isMongoUnavailableError(dup)).toBe(false);
		expect(dbReady.isMongoUnavailableError(new TypeError('x is undefined'))).toBe(false);
		expect(dbReady.isMongoUnavailableError(undefined)).toBe(false);
		expect(dbReady.isMongoUnavailableError('string reason')).toBe(false);
	});
});
