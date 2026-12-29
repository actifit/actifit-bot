const { accountRow } = require('../account_row');

describe('accountRow', () => {
	test('the row of the account asked for', () => {
		const row = { name: 'alice', posting: {} };
		expect(accountRow([row], 'alice')).toBe(row);
	});

	test('an empty list means there is no such account', () => {
		expect(accountRow([], 'alice')).toBeNull();
	});

	test.each([['null', null], ['undefined', undefined], ['an object', {}], ['a null row', [null]], ['an empty row', [{}]],
		['another account', [{ name: 'bob' }]], ['another case', [{ name: 'Alice' }]]])('%s is a failed read', (_, rows) => {
		expect(() => accountRow(rows, 'alice')).toThrow(/^get_accounts gave/);
	});
});
