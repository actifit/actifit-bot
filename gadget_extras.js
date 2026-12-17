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

// Give the limited badge a delivered product grants. Never throws; false when not given.
async function grantPurchaseBadge(db, user, product, badges) {
	const id = product && product.grants_badge;
	if (typeof id !== 'string' || !id) return false;
	const b = badges.parseBadge(id);
	if (!b || !b.limited || b.limited.granted !== 'purchase') {
		console.log('gadget buy: ' + product.name + ' names badge ' + id + ', which is not a purchase badge - not given');
		return false;
	}
	try {
		await db.collection('user_badges').updateOne({ user, badge: id },
			{ $setOnInsert: { date_claimed: new Date(), source: 'purchase' } }, { upsert: true });
		return true;
	} catch (err) {
		if (err && err.code === 11000) return true; // a parallel grant won: held once
		console.log('gadget buy: badge ' + id + ' NOT given to ' + user + ' (manual fix needed) - ' + (err && err.message));
		return false;
	}
}

const isGiftPair = (product) => !!product && product.gift_pair === true;

// The friend's account from an activation's benefic, or null when it cannot be a Hive account.
function giftFriend(benefic) {
	const name = String(benefic || '').replace(/^@/, '').trim().toLowerCase();
	return HIVE_NAME.test(name) ? name : null;
}

function boostText(b) {
	const pct = /percent/.test(String(b.boost_type));
	return '+' + b.boost_amount + (pct ? '% ' : ' ') + b.boost_unit;
}

function giftNotice(buyer, product, span) {
	const boosts = ((product.benefits && product.benefits.boosts) || []).filter((b) => b && b.boost_beneficiary === 'self');
	const effect = boosts.length ? ': ' + boosts.map(boostText).join(', ') + ' on your next ' + span + ' reports.' : '.';
	return '@' + buyer + ' sent you a ' + product.name + '! It is active now' + effect;
}

// The friend's active copy of the buyer's just-activated row. Keyed on that row, so a repeat
// never makes a second one. true when this call made it.
async function giveGiftCopy(db, buyer, row, friend) {
	const now = new Date();
	const r = await db.collection('user_gadgets').updateOne({ gift_of: row._id }, {
		$setOnInsert: {
			user: friend, gadget: row.gadget, product_type: row.product_type,
			gadget_name: row.gadget_name, gadget_level: row.gadget_level,
			status: 'active', span: row.span, span_unit: row.span_unit, consumed: 0, posts_consumed: [],
			date_bought: now, last_updated: now, source: 'gift', gifted_by: buyer,
			note: 'Gift from ' + buyer + ': ' + row.gadget_name + ' Level ' + row.gadget_level,
		},
	}, { upsert: true });
	return r.upsertedCount === 1;
}

module.exports = { listedProducts, grantPurchaseBadge, isGiftPair, giftFriend, giftNotice, giveGiftCopy };
