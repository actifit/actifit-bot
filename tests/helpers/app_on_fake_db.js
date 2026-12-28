// Boots app.js on an in-memory database (fake_mongo.js) with the chain libraries stubbed, for route
// tests of the HIVE gadget buys. Call bootHiveBuyApp() at the top level of a test file, before anything
// requires app.js; the returned object gets `app` and `utils` once its beforeAll has run.
// The chain is not called: findVerifyTrx is stubbed (a trx is "found" the first time, then "already
// stored") and verified_tx is seeded by the tests; the payment check itself
// (utils.verifyGadgetPayTransaction, with its consumed_tx claim) is the real one, with fixed prices
// because the AFIT price is not loaded in tests. The purchase rules are stubbed to allow the order.
const path = require('path');
const { createFakeDb } = require('./fake_mongo');

function bootHiveBuyApp(configExtra = {}) {
	const fake = createFakeDb();
	const ctx = { fake, app: null, utils: null };
	const configJson = () => JSON.stringify({
		...JSON.parse(jest.requireActual('fs').readFileSync(path.join(__dirname, '..', 'test-config.json'), 'utf8')),
		...configExtra,
	});
	const readConfig = () => {
		const actual = jest.requireActual('fs');
		return {
			...actual,
			readFileSync: jest.fn((filePath, options) => (path.basename(filePath) === 'config.json' ? configJson() : actual.readFileSync(filePath, options))),
		};
	};
	const chain = () => ({
		api: { setOptions: jest.fn(), getAccountsAsync: jest.fn(() => Promise.resolve([{}])), getDynamicGlobalPropertiesAsync: jest.fn(() => Promise.resolve({})) },
		broadcast: {},
		database: { getDynamicGlobalProperties: jest.fn(() => Promise.resolve({})) },
	});
	jest.doMock('node:fs', readConfig);
	jest.doMock('fs', readConfig);
	jest.doMock('firebase-admin', () => ({
		initializeApp: jest.fn(),
		credential: { cert: jest.fn(() => 'mock-cert') },
		messaging: jest.fn(() => ({ sendEach: jest.fn(() => Promise.resolve({ successCount: 1, failureCount: 0 })) })),
	}));
	jest.doMock('dsteem', () => ({ Client: jest.fn(chain) }));
	jest.doMock('@hiveio/dhive', () => ({ Client: jest.fn(chain) }));
	jest.doMock('dblurt', () => ({ Client: jest.fn(() => ({})) }));
	jest.doMock('@hiveio/hive-js', () => ({ config: { set: jest.fn() }, ...chain() }));
	jest.doMock('@blurtfoundation/blurtjs', () => chain());
	jest.doMock('web3', () => {
		const Web3 = jest.fn(() => ({
			eth: { Contract: jest.fn(() => ({ methods: {} })), accounts: { wallet: { add: jest.fn(), create: jest.fn() } } },
			// the real address check: app.js validates BSC wallets with it
			utils: { fromWei: jest.fn((v) => v), toWei: jest.fn((v) => v), isAddress: jest.requireActual('web3').Web3.utils.isAddress },
		}));
		Web3.Web3 = Web3;
		return Web3;
	});
	jest.doMock('sscjs', () => jest.fn(() => ({ find: jest.fn(() => Promise.resolve([])) })));
	jest.doMock('mongodb', () => {
		const actual = jest.requireActual('mongodb');
		const { EventEmitter } = require('events');
		const MongoClient = jest.fn(() => {
			const client = new EventEmitter();
			client.db = () => fake.db;
			client.connect = jest.fn(() => {
				client.emit('topologyDescriptionChanged', { newDescription: { hasDataBearingServers: true } });
				return Promise.resolve(client);
			});
			return client;
		});
		return { ...actual, MongoClient };
	});
	process.on('unhandledRejection', () => {});

	beforeAll((done) => {
		const origSetTimeout = global.setTimeout;
		jest.spyOn(global, 'setTimeout').mockImplementation((fn, delay) => (typeof delay === 'number' && delay > 5000 ? null : origSetTimeout(fn, delay)));
		jest.spyOn(global, 'setInterval').mockImplementation(() => null);
		const express = require('express');
		const origListen = express.application.listen;
		express.application.listen = jest.fn(() => ({ setTimeout: jest.fn(), close: jest.fn() }));
		global.client = chain();

		ctx.app = require('../../app');
		const utils = require('../../utils');
		ctx.utils = utils;
		utils.getAccountData = jest.fn(() => Promise.resolve({}));
		utils.getChainInfo = jest.fn(() => Promise.resolve({}));
		utils.sendNotification = jest.fn();
		const realVerify = utils.verifyGadgetPayTransaction;
		jest.spyOn(utils, 'verifyGadgetPayTransaction').mockImplementation((u, g, _p, _alt, ...rest) => realVerify(u, g, 1, 1, ...rest));
		jest.spyOn(utils, 'findVerifyTrx').mockImplementation(async (req) => (
			fake.rows('keychain_seen').some((r) => r._id === req.params.trxID)
				? { error: 'trx already exists' }
				: (fake.rows('keychain_seen').push({ _id: req.params.trxID }), { success: true })));
		jest.spyOn(require('../../gadget_rules'), 'purchaseCheck').mockResolvedValue({ ok: true });

		express.application.listen = origListen;
		origSetTimeout(done, 300);
	}, 30000);

	return ctx;
}

// A HIVE transfer as findVerifyTrx stores it once found on chain.
function seedPayment(fake, trx, from, memoIds, to) {
	const exp = new Date(Date.now() + 30 * 60 * 1000).toISOString().slice(0, 19);
	fake.rows('verified_tx').push({ tx_id: trx, chain: 'HIVE', date: new Date(),
		tx: { expiration: exp, operations: [['transfer', { from, to, amount: '5.000 HIVE', memo: 'buy-gadget:' + memoIds }]] } });
}

// A signed AFIT gadget buy (custom_json) as findVerifyTrx stores it once found on chain.
function seedAfitBuy(fake, trx, signer, gadgets) {
	const exp = new Date(Date.now() + 30 * 60 * 1000).toISOString().slice(0, 19);
	fake.rows('verified_tx').push({ tx_id: trx, chain: 'HIVE', date: new Date(),
		tx: { expiration: exp, operations: [['custom_json', { id: 'actifit', required_auths: [], required_posting_auths: [signer],
			json: JSON.stringify({ transaction: 'buy-gadget', gadget: gadgets }) }]] } });
}

module.exports = { bootHiveBuyApp, seedPayment, seedAfitBuy };
