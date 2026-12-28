'use strict';
/*
 * Server-side rules for buying and activating gadgets (market `products`, type 'ingame').
 * Until now these were checked only in the website/app, so a direct API call could buy an
 * inactive or sold-out gadget, skip its requirements, or activate any number at once.
 *
 * Product fields read here (all optional except `active`):
 *   active        must be true to sell
 *   sale_start    ISO date: not sold before it
 *   sale_end      ISO date: not sold from it on. Seasonal products (specialevent) MUST
 *                 have one, so a holiday set goes off sale by itself. Copies already
 *                 owned keep working: only buying is affected.
 *   count         stock (a number, or a numeric string); <= 0, or fewer than the quantity
 *                 asked, is sold out. No count = no stock limit; any other value = sold out.
 *   max_per_user  lifetime copies one user may buy
 *   requirements  [{item, level, count}] - 'User Rank' (rank >= level), 'AFIT'
 *                 (balance >= count) or a gadget name (>= count consumed copies of it
 *                 at that level). Same meaning as the website's check.
 *
 * Load-time safe: no config or DB access at require.
 */
const { ObjectId } = require('mongodb');

const DEFAULT_MAX_ACTIVE = 6;

const ERRORS = {
	inactive: 'Product is no longer available',
	not_started: 'This item is not on sale yet',
	ended: 'Product is no longer available',
	no_sale_window: 'Product is no longer available',
	sold_out: 'This item is sold out',
	max_per_user: 'You already own the maximum of this item',
	requirements: 'Requirements for this item are not met',
	requirements_unavailable: 'Could not check the requirements for this item, please try again',
};

function fail(reason) {
	return { ok: false, reason, error: ERRORS[reason] };
}

// null when absent, NaN when present but unreadable (refused: fail closed)
function parseDate(v) {
	if (v === undefined || v === null || v === '') return null;
	const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
	return Number.isFinite(t) ? t : NaN;
}

// Whether the product is on sale at nowMs. Never touches the DB.
function saleCheck(product, nowMs) {
	if (!product || product.active !== true) return fail('inactive');
	// a reward-only gadget (Sleigh Bell, Spotlight Star) is given, never sold, whatever its dates
	if (product.reward_only === true) return fail('no_sale_window');
	const start = parseDate(product.sale_start);
	const end = parseDate(product.sale_end);
	if (Number.isNaN(start) || Number.isNaN(end)) {
		console.log('gadget rules: product ' + product._id + ' has an unreadable sale_start/sale_end - not sold');
		return fail('inactive');
	}
	if (product.specialevent && end === null) return fail('no_sale_window');
	if (start !== null && nowMs < start) return fail('not_started');
	if (end !== null && nowMs >= end) return fail('ended');
	return { ok: true };
}

// The product's stock as a number, null when it has no limit, NaN when unreadable.
function stockOf(product) {
	const c = product.count;
	if (c === undefined || c === null || c === '') return null;
	// text: plain digits only (no hex, exponents or signs)
	const n = typeof c === 'number' ? c : (typeof c === 'string' && /^\d+$/.test(c.trim()) ? Number(c.trim()) : NaN);
	return Number.isFinite(n) ? n : NaN;
}

function stockCheck(product, qty) {
	const stock = stockOf(product);
	if (stock !== null && !(stock >= qty)) return fail('sold_out');
	return { ok: true };
}

// Both spellings of an account in user_gadgets (old rows carry '@user')
function userIn(user) {
	return { $in: [user, '@' + user] };
}

// calcRank answers a JSON string (the /getRank body); read user_rank from either shape
function rankFrom(r) {
	const o = typeof r === 'string' ? JSON.parse(r) : r;
	return parseFloat(o && o.user_rank);
}

// Copies of a product in the user's HIVE orders that are paid but not yet delivered (status
// 'pending', resumed by a retry or the sweep): they count toward max_per_user like owned ones.
// An item already delivered (delivered_idx) is a user_gadgets row, counted there instead.
async function pendingHiveCopies(db, user, product) {
	const id = String(product._id);
	const orders = await db.collection('gadget_transactions_hive').find({ user: userIn(user), status: 'pending' }).toArray();
	let n = 0;
	for (const o of orders) {
		const ids = Array.isArray(o.product_ids) ? o.product_ids : [o.product_id];
		const done = new Set(Array.isArray(o.delivered_idx) ? o.delivered_idx : []);
		ids.forEach((pid, i) => { if (String(pid) === id && !done.has(i)) n++; });
	}
	return n;
}

async function maxPerUserCheck(db, user, product, qty) {
	const max = parseInt(product.max_per_user);
	if (!Number.isInteger(max) || max <= 0) return { ok: true };
	// a gift copy from a friend (gadget_extras) does not use up the user's own limit
	const owned = await db.collection('user_gadgets').countDocuments({ user: userIn(user), gadget: new ObjectId(String(product._id)), source: { $ne: 'gift' } });
	return owned + (await pendingHiveCopies(db, user, product)) + qty > max ? fail('max_per_user') : { ok: true };
}

// deps: { getRank(user) -> number | {rank, partial: true}, getBalance(user) -> number, arenaFinished(user, id) -> bool }.
// A partial rank (read without part of its sources) that does not meet a requirement is retryable.
// A lookup that fails or answers something else refuses the buy (requirements_unavailable),
// never lets it through.
async function requirementsCheck(db, user, product, deps) {
	const reqs = Array.isArray(product.requirements) ? product.requirements : [];
	for (const req of reqs) {
		if (!req || typeof req.item !== 'string' || !req.item.trim()) continue;
		const item = req.item.trim().toLowerCase();
		try {
			if (item === 'user rank') {
				const got = await deps.getRank(user);
				const partial = !!(got && typeof got === 'object' && got.partial);
				const rank = got && typeof got === 'object' ? got.rank : got;
				if (!Number.isFinite(rank)) return fail('requirements_unavailable');
				if (!(rank >= parseFloat(req.level))) return fail(partial ? 'requirements_unavailable' : 'requirements');
			} else if (item === 'afit') {
				const bal = await deps.getBalance(user);
				if (!Number.isFinite(bal)) return fail('requirements_unavailable');
				if (!(bal >= parseFloat(req.count))) return fail('requirements');
			} else if (item === 'arena challenge') {
				// a finish of the round named in product.arena_requirement (the entry's `level` is
				// only there for Android v0.18.0, which reads it on any item it does not know)
				const id = product.arena_requirement && product.arena_requirement.challenge_id;
				if (typeof id !== 'string' || !id) {
					// a product set-up error, not a lookup failure: it never clears, so it is a refusal
					console.log('gadget rules: ' + product.name + ' has an Arena Challenge requirement but no arena_requirement.challenge_id');
					return fail('requirements');
				}
				const done = await deps.arenaFinished(user, id);
				if (typeof done !== 'boolean') return fail('requirements_unavailable');
				if (!done) return fail('requirements');
			} else {
				// level stored as a number or a string; no level is refused, as on the website
				const level = parseInt(req.level);
				if (!Number.isInteger(level)) return fail('requirements');
				const q = { user: userIn(user), gadget_name: req.item, status: 'consumed', gadget_level: { $in: [level, String(level)] } };
				const consumed = await db.collection('user_gadgets').countDocuments(q);
				if (!(consumed >= parseFloat(req.count))) return fail('requirements');
			}
		} catch (err) {
			console.log('gadget rules: requirement check failed for ' + user + ' - ' + (err && err.message ? err.message : err));
			return fail('requirements_unavailable');
		}
	}
	return { ok: true };
}

// Every rule for buying qty copies of product, cheapest first. Non-binding for stock: the
// reservation below is the real stock check.
async function purchaseCheck(db, user, product, qty, deps, nowMs) {
	const steps = [
		() => saleCheck(product, nowMs),
		() => stockCheck(product, qty),
		() => maxPerUserCheck(db, user, product, qty),
		() => requirementsCheck(db, user, product, deps),
	];
	for (const step of steps) {
		const r = await step();
		if (!r.ok) return r;
	}
	return { ok: true };
}

// Take qty from stock atomically, only while that much is left. A product with no count is
// not limited: { ok: true, reserved: 0 }. A numeric-string count is first stored as a
// number (only if it is still that string), so $gte/$inc can work on it.
async function reserveStock(db, product, qty) {
	const stock = stockOf(product);
	if (stock === null) return { ok: true, reserved: 0 };
	if (Number.isNaN(stock)) return { ok: false, reserved: 0 };
	if (typeof product.count === 'string') {
		await db.collection('products').updateOne({ _id: product._id, count: product.count }, { $set: { count: stock } });
	}
	const r = await db.collection('products').updateOne({ _id: product._id, count: { $gte: qty } }, { $inc: { count: -qty } });
	return r && r.matchedCount === 1 ? { ok: true, reserved: qty } : { ok: false, reserved: 0 };
}

// Give reserved stock back. Never throws; a failure is logged (stock shows lower than it is).
async function releaseStock(db, productId, qty) {
	if (!(qty > 0)) return;
	try {
		await db.collection('products').updateOne({ _id: productId }, { $inc: { count: qty } });
	} catch (err) {
		console.log('gadget rules: STOCK NOT RELEASED for product ' + productId + ' (' + qty + ') - ' + (err && err.message ? err.message : err));
	}
}

// Whether user may switch on `adding` more gadgets. Gadgets set active for someone else
// still count for their owner (they were bought and switched on by that owner).
async function activeCapCheck(db, user, adding, max) {
	const limit = Number.isInteger(max) && max > 0 ? max : DEFAULT_MAX_ACTIVE;
	const active = await db.collection('user_gadgets').countDocuments({ user: userIn(user), status: 'active' });
	if (active + adding > limit) return { ok: false, reason: 'max_active', error: 'Too many active gadgets (max ' + limit + ')' };
	return { ok: true };
}

module.exports = {
	DEFAULT_MAX_ACTIVE, ERRORS,
	saleCheck, stockCheck, maxPerUserCheck, requirementsCheck, purchaseCheck, rankFrom, parseDate,
	reserveStock, releaseStock, activeCapCheck,
};
