/**
 * Crawlers rendering the site's post pages fired its background lookups at this API
 * (about 530k a week from Applebot and Googlebot). robots.txt keeps them off those lookups,
 * and the post-reward lookups may be cached for five minutes. Real app.js, in-memory DB.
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

describe('crawler controls', () => {
	test('robots.txt disallows the background lookups, and nothing else, for each crawler group', async () => {
		const res = await request(app).get('/robots.txt');
		expect(res.status).toBe(200);
		expect(res.headers['content-type']).toMatch(/text\/plain/);
		const groups = res.text.trim().split('\n\n').map((g) => g.split('\n'));
		expect(groups.map((g) => g[0])).toEqual(['User-agent: Googlebot', 'User-agent: Applebot', 'User-agent: bingbot', 'User-agent: *']);
		for (const g of groups) {
			expect(g.slice(1).sort()).toEqual([
				'Disallow: /availableTipBalance',
				'Disallow: /getPostFullAFITPayReward',
				'Disallow: /getPostReward',
				'Disallow: /getRank/',
				'Disallow: /getUserWalletAddress',
				'Disallow: /pendingRewards',
				'Disallow: /user/',
			]);
		}
		expect(res.text).not.toMatch(/Disallow: \/\s*$/m); // never the whole API
	});
	test.each(['/getPostReward', '/getPostFullAFITPayReward'])('%s may be cached for five minutes', async (path) => {
		const res = await request(app).get(path);
		expect(res.status).toBe(200);
		expect(res.headers['cache-control']).toBe('public, max-age=300');
		expect(res.body).toEqual({ token_count: 0 });
	});
	test('/phishingAccounts is served, cacheable, and left open to crawlers that render posts', async () => {
		const phishing = require('../../phishing_accounts')._test;
		phishing.reset();
		phishing.setPost(async () => ({ data: { result: [{ name: 'hive.airdrop' }] } }));
		const res = await request(app).get('/phishingAccounts');
		phishing.reset();
		phishing.setPost(async () => { throw new Error('no Hive in tests'); }); // never reach the network
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ accounts: ['hive.airdrop'] });
		expect(res.headers['cache-control']).toBe('public, max-age=300');
		// a crawler rendering a post page must see the warning too, so robots.txt keeps it open
		const robots = await request(app).get('/robots.txt');
		expect(robots.text).not.toMatch(/phishingAccounts/);
	});
	test('per-user balances are not marked cacheable', async () => {
		const res = await request(app).get('/availableTipBalance?user=alice');
		expect(res.headers['cache-control'] || '').not.toMatch(/max-age=300/);
	});
});
