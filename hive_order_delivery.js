'use strict';
// Delivery of a gadget order paid in HIVE (/buyGadgetHive*, /buyMultiGadgetHive*).
//
// The HIVE is already sent when those routes are called, and the order record in
// gadget_transactions_hive is what stops a trx being used twice. Delivery (draw tickets, the
// user_gadgets rows, purchase badges, stock) takes several writes after that record, so the record
// is written first as status 'pending' and each step leaves its own mark:
// - the ticket and gadget rows get _ids picked when the order is recorded (`ticket_row_ids`,
//   `gadget_row_ids`), so writing one again is a duplicate key, never a second copy;
// - `tickets_done` and `delivered_idx` (badge and stock taken for that item) are set on the order.
// A retry of the same trx while the order is pending resumes delivery where it stopped, instead of
// answering "already verified" with nothing delivered. A lease (`lease_until`) keeps two requests
// from delivering the same order at once. The order's own user and gadgets are used, never the
// request's. Orders recorded before this (no status) and refused ones are never resumed.
//
// Load-time-safe: everything is injected.

const LEASE_MS = 2 * 60 * 1000;

const DELIVERY_FAILED = {
	'error': 'Error performing buy action. DB storing issue. Your payment is recorded: please try again shortly to complete the order.',
	'retryable': true,
};
const IN_PROGRESS = {
	'error': 'Your order is being completed. Please check again shortly.',
	'retryable': true,
};

// The gadgets an order buys: a multi order keeps product_ids, a single one product_id.
function orderProductIds(order) {
	return Array.isArray(order.product_ids) ? order.product_ids : [order.product_id];
}

// The order record found for a trx that may be resumed, or null.
function pendingOrder(entries) {
	return (Array.isArray(entries) && entries.find((e) => e && e.status === 'pending')) || null;
}

function createHiveOrderDelivery(deps) {
	const {
		getDb, ObjectId, grabProductInfo, grabUserTokens, minTicketTokens, afitHivePrice,
		grantBadge, takeStock, notifyTicket, isAgeFlagged, log = console.log,
		now = () => Date.now(), leaseMs = LEASE_MS,
	} = deps;
	const orders = () => getDb().collection('gadget_transactions_hive');

	// The fields that make a new order record resumable; it is written already leased to the
	// request that records it.
	function newOrderFields(productIds) {
		return {
			status: 'pending',
			lease_until: new Date(now() + leaseMs),
			ticket_row_ids: productIds.map(() => new ObjectId()),
			gadget_row_ids: productIds.map(() => new ObjectId()),
			delivered_idx: [],
		};
	}

	// insertOne that treats a row already written by an earlier attempt as done.
	async function insertOnce(collection, doc) {
		try {
			await getDb().collection(collection).insertOne(doc);
			return true;
		} catch (err) {
			if (err && err.code === 11000) return false;
			throw err;
		}
	}

	async function product(id) {
		const p = await grabProductInfo(id);
		if (!p) throw new Error('product ' + id + ' not found');
		return p;
	}

	// Deliver what is still missing of an order the caller holds the lease on.
	async function deliver(order) {
		const user = order.user;
		const ids = orderProductIds(order);
		const multi = Array.isArray(order.product_ids);
		try {
			if (!order.tickets_done) {
				const info = await grabUserTokens(user);
				const tokens = info ? parseFloat(info.tokens) : 0;
				if (tokens >= minTicketTokens()) {
					for (let i = 0; i < ids.length; i++) {
						const p = await product(ids[i]);
						const prices = Array.isArray(p.price) ? p.price : [];
						const entry = prices[prices.length - 1] || {};
						const added = await insertOnce('gadget_buy_tickets', Object.assign({
							_id: order.ticket_row_ids[i],
							user,
							product_id: ids[i],
							product_name: p.name,
							product_level: p.level,
							product_price_afit: entry.price,
							product_price_hive: entry.price * afitHivePrice(),
							hive_paid: order.hive_paid,
						}, multi ? { multi_transaction: true } : {}, {
							currency: order.bchain,
							count: 1,
							purchase_trx: order.trxID,
							date: new Date(now()),
						}));
						if (added && multi) notifyTicket(user, p);
					}
				}
				await orders().updateOne({ _id: order._id }, { $set: { tickets_done: true } });
			}
			const done = new Set(order.delivered_idx || []);
			for (let i = 0; i < ids.length; i++) {
				if (done.has(i)) continue;
				const p = await product(ids[i]);
				await insertOnce('user_gadgets', {
					_id: order.gadget_row_ids[i],
					user,
					gadget: new ObjectId(ids[i]),
					product_type: p.type,
					gadget_name: p.name,
					gadget_level: p.level,
					status: 'bought',
					span: parseInt(p.benefits.time_span),
					span_unit: p.benefits.time_unit,
					consumed: 0,
					posts_consumed: [],
					date_bought: new Date(now()),
					last_updated: new Date(now()),
					note: 'Bought Product ' + p.name + ' Level ' + p.level,
					purchase_trx: order.trxID,
				});
				// a limited badge that comes with the gadget (never throws), then stock (atomic)
				await grantBadge(user, p);
				await takeStock(p, order);
				await orders().updateOne({ _id: order._id }, { $addToSet: { delivered_idx: i } });
			}
			await orders().updateOne({ _id: order._id },
				{ $set: { status: 'delivered', delivered_at: new Date(now()) }, $unset: { lease_until: '' } });
			return ({ 'status': 'Success' });
		} catch (err) {
			log('!!! gadget HIVE buy: delivery stopped for ' + user + ' trx ' + order.trxID + ' (a retry of the same trx resumes it) - ' + (err && err.message));
			await release(order);
			return DELIVERY_FAILED;
		}
	}

	async function release(order) {
		try {
			await orders().updateOne({ _id: order._id, status: 'pending' }, { $unset: { lease_until: '' } });
		} catch (_) { /* the lease runs out by itself */ }
	}

	// A retry of a trx whose order is still pending: take the lease, check the age flag again (a
	// reward path reads it fresh), then deliver the rest.
	async function resume(order) {
		const t = new Date(now());
		const claimed = await orders().findOneAndUpdate(
			{ _id: order._id, status: 'pending', $or: [{ lease_until: { $exists: false } }, { lease_until: { $lt: t } }] },
			{ $set: { lease_until: new Date(t.getTime() + leaseMs) } },
			{ returnDocument: 'after', includeResultMetadata: false });
		if (!claimed) return IN_PROGRESS;
		const flagged = await isAgeFlagged(claimed.user);
		if (flagged !== false) {
			await release(claimed);
			if (flagged === null) return { refusal: 'age_lookup_failed' };
			log('!!! gadget HIVE buy: pending order of an age-flagged account NOT delivered (support: refund) - ' + claimed.user + ' trx ' + claimed.trxID);
			return { refusal: 'age_flagged' };
		}
		log('gadget HIVE buy: resuming the delivery of ' + claimed.user + ' trx ' + claimed.trxID);
		return deliver(claimed);
	}

	return { newOrderFields, deliver, resume };
}

module.exports = { createHiveOrderDelivery, orderProductIds, pendingOrder, DELIVERY_FAILED, IN_PROGRESS, LEASE_MS };
