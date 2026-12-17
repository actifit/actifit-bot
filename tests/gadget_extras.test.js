// gadget_extras.js: market listing, purchase badges, gift copies (holiday 2026 set).
const gx = require('../gadget_extras');
const badges = require('../badges');

describe('gadget_extras', () => {
	const NOW = Date.parse('2026-12-20T12:00:00Z');

	test('listedProducts leaves out a product whose sale has not started, keeps the rest', () => {
		const list = [{ name: 'a' }, { name: 'b', sale_start: '2026-12-21T00:00:00Z' }, { name: 'c', sale_start: '2026-12-20T00:00:00Z' },
			{ name: 'd', sale_end: '2026-12-01T00:00:00Z' }, { name: 'e', sale_start: new Date('2026-12-25T00:00:00Z') }, { name: 'f', sale_start: 'soon' }];
		expect(gx.listedProducts(list, NOW).map((p) => p.name)).toEqual(['a', 'c', 'd', 'f']);
	});

	test('giftFriend accepts a Hive account name (with @, any case), nothing else', () => {
		expect(gx.giftFriend('@Bob')).toBe('bob');
		expect(gx.giftFriend(' alice.fit ')).toBe('alice.fit');
		for (const bad of ['', null, 'ab', 'no way!', '1abc', 'a'.repeat(17)]) expect(gx.giftFriend(bad)).toBeNull();
	});

	test('giftNotice describes the self boosts', () => {
		const p = { name: 'Frosty Friend', benefits: { boosts: [{ boost_unit: 'AFIT', boost_type: 'percent_reward', boost_amount: 25, boost_beneficiary: 'self' },
			{ boost_unit: 'User Rank', boost_type: 'unit', boost_amount: 3, boost_beneficiary: 'friend' }] } };
		expect(gx.giftNotice('alice', p, 3)).toBe('@alice sent you a Frosty Friend! It is active now: +25% AFIT on your next 3 reports.');
		expect(gx.giftNotice('alice', { name: 'Plain' }, 3)).toBe('@alice sent you a Plain! It is active now.');
	});

	test('grantPurchaseBadge gives only purchase badges, and never throws', async () => {
		const calls = [];
		const db = (impl) => ({ collection: () => ({ updateOne: async (...a) => { calls.push(a); return impl(); } }) });
		expect(await gx.grantPurchaseBadge(db(() => ({})), 'alice', { grants_badge: 'yule_log_2026' }, badges)).toBe(true);
		expect(calls[0][0]).toEqual({ user: 'alice', badge: 'yule_log_2026' });
		const log = jest.spyOn(console, 'log').mockImplementation(() => {});
		expect(await gx.grantPurchaseBadge(db(() => ({})), 'alice', { name: 'X', grants_badge: 'endorphin_rush' }, badges)).toBe(false);
		expect(await gx.grantPurchaseBadge(db(() => ({})), 'alice', { name: 'X' }, badges)).toBe(false);
		expect(await gx.grantPurchaseBadge(db(() => { throw Object.assign(new Error('dup'), { code: 11000 }); }), 'alice', { grants_badge: 'yule_log_2026' }, badges)).toBe(true);
		expect(await gx.grantPurchaseBadge(db(() => { throw new Error('down'); }), 'alice', { grants_badge: 'yule_log_2026' }, badges)).toBe(false);
		log.mockRestore();
		expect(calls).toHaveLength(3);
	});
});
