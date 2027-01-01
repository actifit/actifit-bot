/**
 * signedWithOwnKeys: custom_json operations must be signed with the account's own keys.
 * A real Hive transaction, plus ones signed here.
 */

const dhive = require('@hiveio/dhive');
const { signedWithOwnKeys } = require('../signed_tx');
const real = require('./fixtures/own-key-txs.json');

const key = (seed) => dhive.PrivateKey.fromSeed(seed);
const pub = (k) => k.createPublic().toString();
const auth = (keys, threshold = 1, accounts = []) => ({ weight_threshold: threshold, account_auths: accounts, key_auths: keys.map(([k, w]) => [pub(k), w]) });
const POSTING = key('posting'), ACTIVE = key('active'), OWNER = key('owner'), OTHER = key('other');
const alice = { name: 'alice', posting: auth([[POSTING, 1]], 1, [['bob', 1]]), active: auth([[ACTIVE, 1]]), owner: auth([[OWNER, 1]]) };
const lookup = (...accounts) => jest.fn(async (names) => accounts.filter((a) => names.includes(a.name)));
const op = (posting, active = []) => ['custom_json', { required_auths: active, required_posting_auths: posting, id: 'actifit', json: '{"transaction":"buy-gadget"}' }];
const sign = (operations, ...keys) => dhive.cryptoUtils.signTransaction(
	{ ref_block_num: 7, ref_block_prefix: 99, expiration: '2027-01-01T12:00:00', operations, extensions: [] }, keys);

describe('real Hive transaction', () => {
	test('signed with the own posting key: accepted', async () => {
		expect(await signedWithOwnKeys(real.own.tx, lookup(real.own.account))).toBe(true);
	});
	test('content changed after signing: refused', async () => {
		const tx = JSON.parse(JSON.stringify(real.own.tx));
		tx.operations[0][1].json += ' ';
		expect(await signedWithOwnKeys(tx, lookup(real.own.account))).toBe(false);
	});
});

describe('who signed', () => {
	test.each([['posting', POSTING], ['active', ACTIVE], ['owner', OWNER]])('own %s key: accepted', async (_, k) => {
		expect(await signedWithOwnKeys(sign([op(['alice'])], k), lookup(alice))).toBe(true);
	});
	test('any other key: refused', async () => {
		expect(await signedWithOwnKeys(sign([op(['alice'])], OTHER), lookup(alice))).toBe(false);
	});
	test('active authority needs the active or owner key', async () => {
		expect(await signedWithOwnKeys(sign([op([], ['alice'])], POSTING), lookup(alice))).toBe(false);
		expect(await signedWithOwnKeys(sign([op([], ['alice'])], ACTIVE), lookup(alice))).toBe(true);
	});
	test('another chain id: refused', async () => {
		const tx = { ref_block_num: 7, ref_block_prefix: 99, expiration: '2027-01-01T12:00:00', operations: [op(['alice'])], extensions: [] };
		expect(await signedWithOwnKeys(dhive.cryptoUtils.signTransaction(tx, [POSTING], Buffer.alloc(32, 0)), lookup(alice))).toBe(false);
	});
	test('a key the account has since replaced: refused', async () => {
		expect(await signedWithOwnKeys(sign([op(['alice'])], POSTING), lookup({ ...alice, posting: auth([[key('new'), 1]]) }))).toBe(false);
	});
	test('multi-signature: enough own weight is needed, and one key signing twice counts once', async () => {
		const K2 = key('second');
		const multi = { ...alice, posting: auth([[POSTING, 1], [K2, 1]], 2) };
		expect(await signedWithOwnKeys(sign([op(['alice'])], POSTING, K2), lookup(multi))).toBe(true);
		expect(await signedWithOwnKeys(sign([op(['alice'])], POSTING), lookup(multi))).toBe(false);
		expect(await signedWithOwnKeys(sign([op(['alice'])], POSTING, POSTING), lookup(multi))).toBe(false);
		expect(await signedWithOwnKeys(sign([op(['alice'])], POSTING, OTHER), lookup(multi))).toBe(false);
	});
	test('a zero threshold still needs an own key', async () => {
		expect(await signedWithOwnKeys(sign([op(['alice'])], OTHER), lookup({ ...alice, posting: auth([], 0) }))).toBe(false);
	});
	test('every named account must have signed, in any operation', async () => {
		const bob = { name: 'bob', posting: auth([[key('bob'), 1]]), active: auth([[key('bob-a'), 1]]), owner: auth([[key('bob-o'), 1]]) };
		expect(await signedWithOwnKeys(sign([op(['alice', 'bob'])], POSTING), lookup(alice, bob))).toBe(false);
		expect(await signedWithOwnKeys(sign([op(['alice']), op(['bob'])], POSTING), lookup(alice, bob))).toBe(false);
		expect(await signedWithOwnKeys(sign([op(['alice', 'bob'])], POSTING, key('bob')), lookup(alice, bob))).toBe(true);
	});
});

test('missing or malformed signatures: refused', async () => {
	const tx = sign([op(['alice'])], POSTING);
	for (const signatures of [undefined, [], ['zz'], ['00'.repeat(65)]]) {
		expect(await signedWithOwnKeys({ ...tx, signatures }, lookup(alice))).toBe(false);
	}
});

test('a payment is not checked and needs no lookup', async () => {
	const get = lookup(alice);
	expect(await signedWithOwnKeys(sign([['transfer', { from: 'alice', to: 'shop', amount: '1.000 HIVE', memo: '' }]], OTHER), get)).toBe(true);
	expect(get).not.toHaveBeenCalled();
});

test('an unreadable account decides nothing: it rejects', async () => {
	const tx = sign([op(['alice'])], POSTING);
	await expect(signedWithOwnKeys(tx, async () => { throw new Error('node down'); })).rejects.toThrow('node down');
	await expect(signedWithOwnKeys(tx, async () => [])).rejects.toThrow('incomplete');
	await expect(signedWithOwnKeys(tx, async () => null)).rejects.toThrow();
});
