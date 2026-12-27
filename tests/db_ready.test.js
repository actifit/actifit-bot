'use strict';
/**
 * db_ready.js: first-connect retry, attempt timeout, reachability tracking with the
 * wake-up ping, and outage error detection.
 */
const { EventEmitter } = require('events');
const dbReady = require('../db_ready');

const flush = () => new Promise((resolve) => setImmediate(resolve));
const TIMEOUT = 45000;

// Records scheduled callbacks: attempt timeouts apart from retries and pings.
function scheduler() {
	const s = { retries: [], timeouts: [], pings: [] };
	s.schedule = (fn, ms) => {
		if (ms === TIMEOUT) s.timeouts.push(fn);
		else if (ms === 1000 && s.pingMode) s.pings.push(fn);
		else s.retries.push({ fn, ms });
		return { unref() {} };
	};
	return s;
}

// A client that emits a reachable topology before connect() resolves, like the driver.
function fakeClient(results) {
	const client = new EventEmitter();
	client.connect = jest.fn(() => {
		const next = results.shift();
		if (next === 'hang') return new Promise(() => {});
		if (next instanceof Error) return Promise.reject(next);
		topology(client, true);
		return Promise.resolve(client);
	});
	client.close = jest.fn(() => Promise.resolve());
	client.ping = jest.fn(() => Promise.resolve({ ok: 1 }));
	client.db = jest.fn(() => ({ command: client.ping }));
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

function connect(clients, opts = {}) {
	const queue = Array.isArray(clients) ? clients.slice() : [clients];
	const createClient = jest.fn(() => queue.shift());
	const conn = dbReady.createDbConnection({ createClient, onFirstConnect: jest.fn(), attemptTimeoutMs: TIMEOUT, ...opts });
	return { conn, createClient };
}

describe('createDbConnection', () => {
	test('retries the first connection with backoff, then runs the setup once', async () => {
		const client = fakeClient([selectionError(), selectionError(), selectionError(), null]);
		const s = scheduler();
		const onFirstConnect = jest.fn();
		const { conn, createClient } = connect(client, { onFirstConnect, schedule: s.schedule });

		for (let i = 0; i < 3; i++) {
			await flush();
			expect(conn.isReady()).toBe(false);
			expect(conn.state()).toBe('connecting');
			s.retries.shift().fn();
		}
		await flush();

		expect(client.connect).toHaveBeenCalledTimes(4);
		expect(createClient).toHaveBeenCalledTimes(1); // a failed connect() is retried on the same client
		expect(onFirstConnect).toHaveBeenCalledTimes(1);
		expect(onFirstConnect).toHaveBeenCalledWith(client);
		expect(conn.isReady()).toBe(true);
		expect(conn.state()).toBe('connected');
	});

	test('the backoff doubles from 1 s and is capped at 30 s', async () => {
		const client = fakeClient(Array.from({ length: 8 }, selectionError));
		const s = scheduler();
		const delays = [];
		connect(client, { schedule: s.schedule });
		for (let i = 0; i < 8; i++) { await flush(); const r = s.retries.shift(); delays.push(r.ms); if (i < 7) r.fn(); }
		expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
	});

	test('a connect() that never settles is abandoned: client closed, next attempt on a new client', async () => {
		const frozen = fakeClient(['hang']);
		const fresh = fakeClient([null]);
		const s = scheduler();
		const log = jest.fn();
		const { conn, createClient } = connect([frozen, fresh], { schedule: s.schedule, log });
		await flush();
		expect(conn.state()).toBe('connecting');

		s.timeouts.shift()(); // 45 s without an answer
		await flush();
		expect(frozen.close).toHaveBeenCalledWith(true);
		expect(frozen.listenerCount('topologyDescriptionChanged')).toBe(0);
		expect(log).toHaveBeenCalledWith(expect.stringContaining('no answer within 45 s'));

		s.retries.shift().fn();
		await flush();
		expect(createClient).toHaveBeenCalledTimes(2);
		expect(conn.isReady()).toBe(true);
	});

	test('a late success of an abandoned attempt is ignored', async () => {
		let resolveLate;
		const slow = fakeClient([]);
		slow.connect = jest.fn(() => new Promise((resolve) => { resolveLate = resolve; }));
		const s = scheduler();
		const onFirstConnect = jest.fn();
		const { conn } = connect([slow, fakeClient([selectionError()])], { schedule: s.schedule, onFirstConnect });
		await flush();
		s.timeouts.shift()();
		resolveLate(slow);
		await flush();
		expect(onFirstConnect).not.toHaveBeenCalled();
		expect(conn.state()).toBe('connecting');
	});

	test('follows the driver: unreachable after connect answers not ready, and recovers', async () => {
		const client = fakeClient([null]);
		const log = jest.fn();
		const s = scheduler();
		const { conn } = connect(client, { log, schedule: s.schedule });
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

	test('while down it keeps one ping pending to wake the driver, and stops once back', async () => {
		const client = fakeClient([null]);
		const s = scheduler();
		connect(client, { schedule: s.schedule });
		await flush();
		s.pingMode = true;

		topology(client, false);
		topology(client, false); // a second down event does not start a second ping
		await flush();
		expect(client.ping).toHaveBeenCalledTimes(1);
		expect(client.ping).toHaveBeenCalledWith({ ping: 1 });
		expect(s.pings).toHaveLength(1); // the next ping is scheduled after this one settled

		s.pings.shift()();
		await flush();
		expect(client.ping).toHaveBeenCalledTimes(2);
		expect(s.pings).toHaveLength(1);

		topology(client, true);
		s.pings.shift()(); // the ping scheduled before recovery does nothing
		await flush();
		expect(client.ping).toHaveBeenCalledTimes(2);
		expect(s.pings).toHaveLength(0);
	});

	test('a failing ping does not stop the pinging', async () => {
		const client = fakeClient([null]);
		const s = scheduler();
		connect(client, { schedule: s.schedule });
		await flush();
		s.pingMode = true;
		client.ping.mockImplementation(() => Promise.reject(selectionError()));
		topology(client, false);
		await flush();
		expect(s.pings).toHaveLength(1);
	});

	test('a down event that arrives before connect() resolves is kept', async () => {
		const client = fakeClient([]);
		client.connect = jest.fn(() => { topology(client, true); topology(client, false); return Promise.resolve(client); });
		const { conn } = connect(client, { schedule: scheduler().schedule });
		await flush();
		expect(conn.state()).toBe('unavailable');
	});

	test('a topology event during a failed attempt does not make it ready', async () => {
		const client = fakeClient([selectionError()]);
		const { conn } = connect(client, { schedule: scheduler().schedule });
		topology(client, true);
		await flush();
		expect(conn.isReady()).toBe(false);
		expect(conn.state()).toBe('connecting');
	});

	test('a client without events (test mocks) counts as reachable once connected', async () => {
		const client = { connect: jest.fn(() => Promise.resolve({ db: () => ({}) })) };
		const { conn } = connect(client, { schedule: scheduler().schedule });
		await flush();
		expect(conn.isReady()).toBe(true);
	});

	test('a failing setup is logged and the connection stays ready', async () => {
		const client = fakeClient([null]);
		const log = jest.fn();
		const { conn } = connect(client, { onFirstConnect: () => { throw new Error('index build'); }, log, schedule: scheduler().schedule });
		await flush();
		expect(conn.isReady()).toBe(true);
		expect(log).toHaveBeenCalledWith('setup after MongoDB connect failed: index build');
	});

	test('isDbReady follows the latest connection', async () => {
		connect(fakeClient([selectionError()]), { schedule: scheduler().schedule });
		await flush();
		expect(dbReady.isDbReady()).toBe(false);
		connect(fakeClient([null]), { schedule: scheduler().schedule });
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
		expect(dbReady.isMongoUnavailableError(new Error('lookup failed', { cause: selectionError() }))).toBe(true);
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
