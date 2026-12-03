/**
 * Crash hardening in utils.js:
 *  - sendNotification must never reject (most callers fire it without awaiting it, and an
 *    unhandled rejection used to end the process);
 *  - confirmSEAFITReceived must stop its polling timer once it gives up (it used to keep
 *    firing every 5s forever after resolving null).
 * Config, Firebase and chain clients are mocked; no database or network is used.
 */

const path = require('path');

for (const m of ['node:fs', 'fs']) {
	jest.doMock(m, () => {
		const actual = jest.requireActual('fs');
		return {
			...actual,
			readFileSync: jest.fn((p, o) => {
				if (path.basename(p) !== 'config.json') return actual.readFileSync(p, o);
				const cfg = JSON.parse(actual.readFileSync(path.join(__dirname, 'test-config.json'), 'utf8'));
				cfg.hive_engine_trans_acct_his = 'https://history.example.invalid/accountHistory';
				return JSON.stringify(cfg);
			}),
		};
	});
}
jest.doMock('firebase-admin', () => ({ initializeApp: jest.fn(), credential: { cert: jest.fn() }, messaging: jest.fn(() => ({ sendEach: jest.fn(() => Promise.resolve({ successCount: 1, failureCount: 0 })) })) }));
jest.doMock('@hiveio/dhive', () => ({ Client: jest.fn(() => ({ database: {} })) }));
jest.doMock('dblurt', () => ({ Client: jest.fn(() => ({})) }));
jest.doMock('@hiveio/hive-js', () => ({ config: { set: jest.fn() }, api: { setOptions: jest.fn() }, broadcast: {} }));
jest.doMock('@blurtfoundation/blurtjs', () => ({ api: { setOptions: jest.fn() } }));
jest.doMock('sscjs', () => jest.fn(() => ({ find: jest.fn(() => Promise.resolve([])) })));

const utils = require('../utils');
// sendNotification consults the phishing list, which would otherwise be loaded from Hive
require('../phishing_accounts')._test.setPost(async () => { throw new Error('no Hive in tests'); });

describe('utils.sendNotification never rejects', () => {
	let logSpy;
	beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
	afterEach(() => logSpy.mockRestore());

	test('settings lookup failure resolves false', async () => {
		const db = { collection: () => ({ findOne: () => Promise.reject(new Error('db down')) }) };
		await expect(utils.sendNotification(db, 'alice', 'actifit', 't', 'payment', 'd', 'u')).resolves.toBe(false);
	});

	test('a db.collection that throws synchronously resolves false', async () => {
		const db = { collection: () => { throw new Error('no connection'); } };
		await expect(utils.sendNotification(db, 'alice', 'actifit', 't', 'payment', 'd', 'u')).resolves.toBe(false);
	});

	test('an insert failure resolves false', async () => {
		const db = { collection: (n) => (n === 'user_settings'
			? { findOne: () => Promise.resolve(null) }
			: { insertOne: () => Promise.reject(new Error('write failed')) }) };
		await expect(utils.sendNotification(db, 'alice', 'actifit', 't', 'payment', 'd', 'u')).resolves.toBe(false);
	});
});

describe('utils.sendNotification skips accounts on the phishing list', () => {
	const phishing = require('../phishing_accounts')._test;
	let logSpy;
	beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); phishing.reset(); });
	afterEach(() => {
		logSpy.mockRestore();
		phishing.reset();
		phishing.setPost(async () => { throw new Error('no Hive in tests'); });
	});

	function recordingDb() {
		const inserted = [];
		const db = { collection: (n) => ({
			findOne: () => Promise.resolve(null), // settings: notifications on
			insertOne: (doc) => { if (n === 'notifications') inserted.push(doc); return Promise.resolve({}); },
			find: () => ({ toArray: () => Promise.resolve([]) }), // no device tokens: no FCM call
		}) };
		return { db, inserted };
	}

	test('a listed action taker gets no inbox entry (and so no push)', async () => {
		phishing.setPost(async () => ({ data: { result: [{ name: 'hive.airdrop' }] } }));
		await phishing.currentAccounts(1000);
		const { db, inserted } = recordingDb();
		await expect(utils.sendNotification(db, 'alice', 'hive.airdrop', 'transfer', 'transfer', 'AIRDROP ALERT', 'u')).resolves.toBe(false);
		expect(inserted).toEqual([]);
	});

	test('anyone else is notified as before', async () => {
		phishing.setPost(async () => ({ data: { result: [{ name: 'hive.airdrop' }] } }));
		await phishing.currentAccounts(1000);
		const { db, inserted } = recordingDb();
		await expect(utils.sendNotification(db, 'alice', 'bob', 'new_comment', 'comment', 'd', 'u')).resolves.toBe(true);
		expect(inserted.map((d) => d.action_taker)).toEqual(['bob']);
	});

	test('fails open: with the list not loaded (Hive down), a listed name is still notified', async () => {
		phishing.setPost(async () => { throw new Error('down'); });
		const { db, inserted } = recordingDb();
		await expect(utils.sendNotification(db, 'alice', 'hive.airdrop', 't', 'payment', 'd', 'u')).resolves.toBe(true);
		expect(inserted.length).toBe(1);
	});
});

describe('utils.confirmSEAFITReceived stops polling when it gives up', () => {
	const realFetch = global.fetch;
	afterEach(() => { global.fetch = realFetch; jest.useRealTimers(); });

	test('resolves null after its attempts and leaves no timer behind', async () => {
		jest.useFakeTimers();
		const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
		global.fetch = jest.fn(() => Promise.resolve({ json: () => Promise.resolve([]) }));
		const p = utils.confirmSEAFITReceived('alice', 'HIVE');
		await jest.advanceTimersByTimeAsync(5000 * 16);
		await expect(p).resolves.toBeNull();
		expect(global.fetch).toHaveBeenCalledTimes(14);
		expect(jest.getTimerCount()).toBe(0);
		await jest.advanceTimersByTimeAsync(5000 * 10);
		expect(global.fetch).toHaveBeenCalledTimes(14); // nothing keeps polling
		logSpy.mockRestore();
	});

	test('a match resolves it and clears the timer', async () => {
		jest.useFakeTimers();
		const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
		global.fetch = jest.fn(() => Promise.resolve({ json: () => Promise.resolve([{ operation: 'tokens_transfer', from: 'alice', to: 'wallet.test', symbol: 'AFIT', transactionId: 't1', quantity: '5' }]) }));
		const p = utils.confirmSEAFITReceived('alice', 'HIVE');
		await jest.advanceTimersByTimeAsync(5000);
		await expect(p).resolves.toMatchObject({ transactionId: 't1' });
		expect(jest.getTimerCount()).toBe(0);
		logSpy.mockRestore();
	});
});
