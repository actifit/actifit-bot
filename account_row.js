'use strict';

/**
 * The row of account `name` in a get_accounts answer: the row, or null when the node answered
 * that there is no such account (an empty list). Any other answer (no list, an empty row,
 * another account) is a failed read and throws.
 */
function accountRow(rows, name) {
	if (!Array.isArray(rows)) throw new Error('get_accounts gave no list');
	if (!rows.length) return null;
	if (!rows[0] || rows[0].name !== name) throw new Error('get_accounts gave another account');
	return rows[0];
}

module.exports = { accountRow };
