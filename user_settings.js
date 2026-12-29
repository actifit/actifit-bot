// User settings (`user_settings`, written by /updateSettings and /updateSettingsKeychain).
// Clients store a small flat object of known keys. Anything else is dropped on write and on
// read, so a client never receives a key or value it did not write itself through the app.
// Load-time safe: no config or DB access at require.

const { looksLikeKey } = require('./key_shape');

const BOOL_KEYS = ['hide_small_balances', 'show_only_tokens_interest', 'show_full_token_list'];
// notification categories (config.notificationTypes adds any newer ones)
const CATEGORY_KEYS = ['payment', 'friendship', 'post', 'common', 'ticket', 'comment', 'vote',
	'mention', 'reblog', 'hetokens', 'arena', 'badges', 'market'];
const NODE_KEYS = ['stdNode', 'customNode', 'customNodeUrl', 'isTestnet', 'chainId'];
const KEY_SHAPE = /^[a-z][a-z0-9_]{0,39}$/;
// the chains a post goes to, as each client writes it: "['HIVE','BLURT']" (Android),
// 'HIVE|BLURT' (web), 'HIVE|Steem|Blurt' (older iOS)
const CHAIN_LIST = /^[A-Za-z|,'"\[\] ]{1,64}$/;
// a custom node is a web address: http(s) only, or empty when cleared
const NODE_URL = /^(https?:\/\/[^\s"'<>]*)?$/i;
const MAX_STRING = 200;

function plainObject(v) {
	return !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

function shortString(v) {
	return typeof v === 'string' && v.length <= MAX_STRING && !/[\u0000-\u001f<>]/.test(v);
}

function boolLike(v) {
	return typeof v === 'boolean' || v === 'true' || v === 'false';
}

function nodeActive(v) {
	if (!plainObject(v)) return undefined;
	const out = {};
	for (const k of NODE_KEYS) {
		if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
		const x = v[k];
		if (k === 'customNodeUrl' && !(typeof x === 'string' && NODE_URL.test(x) && !looksLikeKey(x))) continue;
		if (typeof x === 'boolean' || (typeof x === 'number' && Number.isFinite(x)) || shortString(x)) out[k] = x;
	}
	return Object.keys(out).length ? out : undefined;
}

function voteWeight(v) {
	const n = typeof v === 'string' && /^\d{1,3}$/.test(v) ? Number(v) : v;
	return Number.isInteger(n) && n >= 0 && n <= 100 ? v : undefined;
}

function categoryKeys(notificationTypes, mainControl) {
	const keys = new Set(CATEGORY_KEYS);
	if (Array.isArray(notificationTypes)) {
		for (const t of notificationTypes) if (t && typeof t.category === 'string' && KEY_SHAPE.test(t.category)) keys.add(t.category);
	}
	if (typeof mainControl === 'string' && KEY_SHAPE.test(mainControl)) keys.add(mainControl);
	return keys;
}

/**
 * The known keys of a settings object, with valid values only.
 * @param {*} settings  what the client sent (or what is stored)
 * @param {object} [opts] { notificationTypes, mainNotificationsControl } from config
 * @returns {{settings: object|null, dropped: string[]}}  settings null when not an object
 */
function sanitizeSettings(settings, opts = {}) {
	if (!plainObject(settings)) return { settings: null, dropped: [] };
	const categories = categoryKeys(opts.notificationTypes, opts.mainNotificationsControl);
	const out = {};
	const dropped = [];
	for (const key of Object.keys(settings)) {
		const v = settings[key];
		let keep;
		if (key === 'post_target_bchain') keep = typeof v === 'string' && CHAIN_LIST.test(v) ? v : undefined;
		else if (key === 'notifications_active') keep = boolLike(v) ? v : undefined;
		else if (key === 'default_vote_weight') keep = voteWeight(v);
		else if (key === 'node_active') keep = nodeActive(v);
		else if (BOOL_KEYS.includes(key) || categories.has(key)) keep = typeof v === 'boolean' ? v : undefined;
		if (keep === undefined) dropped.push(key);
		else out[key] = keep;
	}
	return { settings: out, dropped };
}

/** A stored settings row as clients may see it: {user, settings} with known keys only. */
function publicRow(row, opts) {
	if (!row || typeof row !== 'object') return null;
	const clean = sanitizeSettings(row.settings, opts).settings;
	return { user: row.user, settings: clean || {} };
}

module.exports = { sanitizeSettings, publicRow };
