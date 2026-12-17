'use strict';
/*
 * Gadget features beyond the purchase rules (gadget_rules.js), added for the holiday 2026 set:
 *  - the market list leaves out a product whose sale has not started (nobody can own one yet,
 *    and the released apps would show it as buyable weeks early). A product past its sale_end
 *    stays listed: owners activate their copies from the market.
 *  - a product with `grants_badge` gives that limited badge (badges.js, granted: 'purchase')
 *    once delivered;
 *  - a `gift_pair` product, switched on with a friend, gives the friend their own active copy
 *    (source 'gift'), once per activated row, and a notice.
 * Load-time safe: no config or DB access at require.
 */

const { parseDate } = require('./gadget_rules');

const HIVE_NAME = /^[a-z][a-z0-9-.]{2,15}$/;

function listedProducts(products, nowMs = Date.now()) {
	return products.filter((p) => {
		const start = parseDate(p && p.sale_start);
		return !(Number.isFinite(start) && nowMs < start);
	});
}

// Give the limited badge a delivered product grants, inside the badge's window (plus the
// claim grace: a limited badge is not handed out after it). Never throws; false when not given.
async function grantPurchaseBadge(db, user, product, badges, nowMs = Date.now()) {
	const id = product && product.grants_badge;
	if (typeof id !== 'string' || !id) return false;
	const b = badges.parseBadge(id);
	if (!b || !b.limited || b.limited.granted !== 'purchase') {
		console.log('gadget buy: ' + product.name + ' names badge ' + id + ', which is not a purchase badge - not given');
		return false;
	}
	if (nowMs < Date.parse(b.limited.from) || nowMs > Date.parse(b.limited.until) + badges.CLAIM_GRACE_MS) return false;
	try {
		await badges.ensureIndexes(db);
		await db.collection('user_badges').updateOne({ user, badge: id },
			{ $setOnInsert: { date_claimed: new Date(), source: 'purchase' } }, { upsert: true });
		return true;
	} catch (err) {
		if (err && err.code === 11000) return true; // a parallel grant won: held once
		console.log('gadget buy: badge ' + id + ' NOT given to ' + user + ' (manual fix needed) - ' + (err && err.message));
		return false;
	}
}

// Whether user bought (not was gifted) a product that grants `badge`: lets a purchase badge
// that was missed (a failed write, a copy bought before the grant existed) be claimed.
async function ownsBadgeProduct(db, user, badge) {
	const products = await db.collection('products').find({ grants_badge: badge }, { projection: { _id: 1 } }).toArray();
	if (!products.length) return false;
	return !!(await db.collection('user_gadgets').findOne({ user: { $in: [user, '@' + user] },
		gadget: { $in: products.map((p) => p._id) }, source: { $ne: 'gift' } }));
}

const isGiftPair = (product) => !!product && product.gift_pair === true;

const accountKey = (v) => String(v || '').trim().replace(/^@/, '').trim().toLowerCase();

// The friend's account from an activation's benefic, or null when it cannot be a Hive account.
function giftFriend(benefic) {
	const name = accountKey(benefic);
	return HIVE_NAME.test(name) ? name : null;
}

// Whether a benefic names the user themselves, however it is written ('@Alice ', 'ALICE').
const isSelf = (user, benefic) => accountKey(user) === accountKey(benefic);

function boostText(b) {
	const pct = /percent/.test(String(b.boost_type));
	return '+' + b.boost_amount + (pct ? '% ' : ' ') + b.boost_unit;
}

// active: the copy was switched on; otherwise it waits in the friend's gadgets (they were at
// their active cap).
function giftNotice(buyer, product, span, active = true) {
	const boosts = ((product.benefits && product.benefits.boosts) || []).filter((b) => b && b.boost_beneficiary === 'self');
	const effect = boosts.map(boostText).join(', ') + ' on your next ' + span + ' reports.';
	const head = '@' + buyer + ' sent you a ' + product.name + '! ';
	if (active) return head + 'It is active now' + (boosts.length ? ': ' + effect : '.');
	return head + 'It is waiting in your gadgets' + (boosts.length ? ': switch it on for ' + effect : '.');
}

let giftIndex = null;
// One gift copy per buyer row, also against a lost lock: unique gift_of (partial, so only
// gift rows are indexed). Logged, not thrown, if it cannot be built.
function ensureGiftIndex(db) {
	if (!giftIndex) {
		giftIndex = db.collection('user_gadgets').createIndex({ gift_of: 1 },
			{ unique: true, partialFilterExpression: { gift_of: { $exists: true } }, name: 'gift_of_unique' })
			.catch((err) => console.log('user_gadgets gift_of index not created: ' + (err && err.message)));
	}
	return giftIndex;
}

// The friend's copy of the buyer's just-activated row, `status` 'active' or 'bought'. Keyed on
// that row, so a repeat never makes a second one. true when this call made it.
async function giveGiftCopy(db, buyer, row, friend, status = 'active') {
	await ensureGiftIndex(db);
	const now = new Date();
	try {
		const r = await db.collection('user_gadgets').updateOne({ gift_of: row._id }, {
			$setOnInsert: {
				user: friend, gadget: row.gadget, product_type: row.product_type,
				gadget_name: row.gadget_name, gadget_level: row.gadget_level,
				status, span: row.span, span_unit: row.span_unit, consumed: 0, posts_consumed: [],
				date_bought: now, last_updated: now, source: 'gift', gifted_by: buyer,
				note: 'Gift from ' + buyer + ': ' + row.gadget_name + ' Level ' + row.gadget_level,
			},
		}, { upsert: true });
		return r.upsertedCount === 1;
	} catch (err) {
		if (err && err.code === 11000) return false; // a parallel call made it
		throw err;
	}
}

function resetForTests() { giftIndex = null; }

module.exports = { listedProducts, grantPurchaseBadge, ownsBadgeProduct, isGiftPair, giftFriend, isSelf, giftNotice, giveGiftCopy, resetForTests };
