/**
 * /appendVerifiedPost stores a post's json_metadata, which arrives as a JSON string: the
 * global '$'-key check only sees the query/body objects, not inside that string. A post
 * whose metadata carries an operator object (the 12-11 probe put {"$regex": ...} in
 * video.info.permlink) must not be stored. Runs the real app.js on the in-memory mock DB.
 */

const path = require('path');
const { createMockDb } = require('../helpers/mock-db');

const mockDb = createMockDb();

for (const m of ['node:fs', 'fs']) {
	jest.doMock(m, () => {
		const actual = jest.requireActual('fs');
		return {
			...actual,
			readFileSync: jest.fn((p, o) => {
				if (path.basename(p) !== 'config.json') return actual.readFileSync(p, o);
				const cfg = JSON.parse(actual.readFileSync(path.join(__dirname, '../test-config.json'), 'utf8'));
				cfg.hive_engine_trans_acct_his = 'https://history.example.invalid/accountHistory';
				return JSON.stringify(cfg);
			}),
		};
	});
}
jest.doMock('firebase-admin', () => ({ initializeApp: jest.fn(), credential: { cert: jest.fn(() => 'mock-cert') }, messaging: jest.fn(() => ({})) }));
jest.doMock('mongodb', () => {
	const actual = jest.requireActual('mongodb');
	const MockMongoClient = jest.fn(() => ({ connect: jest.fn(() => Promise.resolve({ db: () => mockDb })) }));
	return { ...actual, MongoClient: MockMongoClient };
});
jest.doMock('dsteem', () => ({ Client: jest.fn(() => ({ api: { setOptions: jest.fn() }, broadcast: {}, database: {} })) }));
jest.doMock('@hiveio/dhive', () => ({ Client: jest.fn(() => ({})) }));
jest.doMock('dblurt', () => ({ Client: jest.fn(() => ({})) }));
jest.doMock('@hiveio/hive-js', () => ({ config: { set: jest.fn() }, api: { setOptions: jest.fn() }, broadcast: {} }));
jest.doMock('@blurtfoundation/blurtjs', () => ({ api: { setOptions: jest.fn() } }));
jest.doMock('web3', () => { const W = jest.fn(() => ({ eth: { Contract: jest.fn(() => ({ methods: {} })), accounts: { wallet: { add: jest.fn(), create: jest.fn() } } }, utils: {} })); W.Web3 = W; return W; });
jest.doMock('sscjs', () => jest.fn(() => ({ find: jest.fn(() => Promise.resolve([])) })));

const request = require('supertest');
let app;
const realFetch = global.fetch;

beforeAll((done) => {
	const origSetTimeout = global.setTimeout;
	jest.spyOn(global, 'setTimeout').mockImplementation((fn, d) => ((typeof d === 'number' && d > 5000) ? null : origSetTimeout(fn, d)));
	jest.spyOn(global, 'setInterval').mockImplementation(() => null);
	const express = require('express');
	const listen = express.application.listen;
	express.application.listen = jest.fn(() => ({ setTimeout: jest.fn(), close: jest.fn() }));
	app = require('../../app');
	express.application.listen = listen;
	origSetTimeout(done, 300);
});
beforeEach(() => { global.fetch = jest.fn(async () => ({ json: async () => [] })); });
afterAll(() => { global.fetch = realFetch; });

let token;
beforeAll(() => {
	const cfg = JSON.parse(jest.requireActual('fs').readFileSync(path.join(__dirname, '../test-config.json'), 'utf8'));
	token = cfg.verifyPostToken;
});
const url = (md) => '/appendVerifiedPost?author=guest123&permlink=p1&verifyParam=' + encodeURIComponent(token)
	+ '&json_metadata=' + encodeURIComponent(JSON.stringify(md));

test('ordinary metadata is stored', async () => {
	const posts = mockDb.collection('verified_posts');
	posts.insertOne.mockClear();
	const r = await request(app).get(url({ step_count: ['8123'], video: { info: { author: 'guest123', permlink: 'p1' } } }));
	expect(r.text).toBe('{success}');
	expect(posts.insertOne).toHaveBeenCalledTimes(1);
});

test.each([
	['an operator inside video', { step_count: ['1'], video: { info: { author: 'guest123', permlink: { $regex: '^actifit' } } } }],
	['an operator at the top', { $where: '1', step_count: ['1'] }],
	['an operator inside a list', { image: [{ $gt: '' }] }],
])('metadata with %s is refused and not stored', async (_, md) => {
	const posts = mockDb.collection('verified_posts');
	posts.insertOne.mockClear();
	const r = await request(app).get(url(md));
	expect(r.text).toBe('{}');
	expect(posts.insertOne).not.toHaveBeenCalled();
});

test('metadata that is not an object is refused', async () => {
	const posts = mockDb.collection('verified_posts');
	posts.insertOne.mockClear();
	const r = await request(app).get('/appendVerifiedPost?author=a&permlink=p&verifyParam=' + encodeURIComponent(token) + '&json_metadata=7');
	expect(r.text).toBe('{}');
	expect(posts.insertOne).not.toHaveBeenCalled();
});
