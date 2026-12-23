'use strict';
/*
 * Cosmetics (holiday 2026 part 2: the Snow Globe frame). A product with
 * `cosmetic: { kind: 'frame', id: 'snow_globe' }` and `cosmetic_until` shows its cosmetic
 * from the moment the user owns a copy (own row: bought, active, or used up by the voter) until
 * cosmetic_until, so switching the gadget on never ends the frame early (owner, 2026-12-23). Cosmetics
 * never change rewards.
 *
 * GET /activeCosmetics/:user answers a bare array, the shape Android v0.18.1 already reads:
 *   [{ id: 'snow_globe', kind: 'frame', until: '<ISO>' }]
 * An unknown or malformed user, or one with no cosmetics, gets [] (never a 404).
 * Load-time safe: no config or DB access at require.
 */

const { parseDate } = require('./gadget_rules');
const { giftFriend: hiveAccount } = require('./gadget_extras');

const COSMETIC_ID = /^[a-z0-9_]{1,40}$/;
const HELD = ['bought', 'active', 'consumed'];

// The cosmetic a product carries, while it still shows at nowMs; else null.
function productCosmetic(product, nowMs) {
	const c = product && product.cosmetic;
	if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !COSMETIC_ID.test(c.id)) return null;
	const until = parseDate(product.cosmetic_until);
	if (!Number.isFinite(until) || until <= nowMs) return null;
	return { id: c.id, kind: typeof c.kind === 'string' && COSMETIC_ID.test(c.kind) ? c.kind : 'frame', until };
}

async function activeCosmetics(db, rawUser, nowMs = Date.now()) {
	const user = hiveAccount(rawUser);
	if (!user) return [];
	// Few products carry a cosmetic, so read those first and skip the user lookup when none show.
	const products = await db.collection('products')
		.find({ cosmetic: { $exists: true } }, { projection: { cosmetic: 1, cosmetic_until: 1 } }).toArray();
	const showing = new Map();
	for (const p of products) {
		const c = productCosmetic(p, nowMs);
		if (c) showing.set(String(p._id), { c, _id: p._id });
	}
	if (!showing.size) return [];
	const rows = await db.collection('user_gadgets')
		// only rows of the showing products: a user's used-up history can be long
		.find({ user: { $in: [user, '@' + user] }, status: { $in: HELD }, gadget: { $in: [...showing.values()].map((s) => s._id) } },
			{ projection: { gadget: 1 } }).toArray();
	const byId = new Map();
	for (const r of rows) {
		const s = showing.get(String(r.gadget));
		if (!s) continue;
		const c = s.c;
		const prev = byId.get(c.id);
		if (!prev || c.until > prev.until) byId.set(c.id, c);
	}
	return [...byId.values()].map((c) => ({ id: c.id, kind: c.kind, until: new Date(c.until).toISOString() }));
}

module.exports = { activeCosmetics };
