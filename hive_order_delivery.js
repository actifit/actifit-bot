'use strict';
// Delivery of a gadget order paid in HIVE (/buyGadgetHive*, /buyMultiGadgetHive*).
//
// The HIVE is already sent when those routes are called. Delivery (draw tickets, the user_gadgets
// rows, purchase badges, stock) takes several writes, so the order row in gadget_transactions_hive
// is written first, as status 'pending', and each step leaves its own mark:
// - the order's _id comes from its trx (`orderId`), so a trx is recorded once however many
//   requests race to record it;
// - the ticket and gadget rows get _ids picked when the order is recorded (`ticket_row_ids`,
//   `gadget_row_ids`), so writing one again is a duplicate key, never a second copy;
// - `tickets_done`, `stock_idx` (stock taken for that item) and `delivered_idx` are set on the order.
// A retry of the same trx while the order is pending, or the sweep, resumes delivery where it
// stopped, instead of answering "already verified" with nothing delivered. A lease (`lease_until`
// with its `lease_token`) keeps two requests from delivering the same order at once. The order's
// own user and gadgets are used, never the request's. Orders recorded before this (no status) and
// refused ones are never resumed.
//
// Load-time-safe: everything is injected.

const crypto = require('crypto');

const LEASE_MS = 2 * 60 * 1000;
const SWEEP_AFTER_MS = 10 * 60 * 1000;
const SWEEP_BATCH = 20;

const DELIVERY_FAILED = {
	'error': 'Error performing buy action. DB storing issue. Your payment is recorded: please try again shortly to complete the order.',
	'retryable': true,
};
const IN_PROGRESS = {
	'error': 'Your order is being completed. Please check again shortly.',
	'retryable': true,
};
const ALREADY_VERIFIED = { 'error': 'Transaction already verified' };
// the order row could not be written: retryable only while a claimed trx may go on to its order
const NOT_RECORDED = { 'error': 'Error performing buy action. DB storing issue' };

// Internal fields left out of the public purchase list (/gadgetPurchaseTrx).
const PUBLIC_PROJECTION = {
	lease_until: 0, lease_token: 0, ticket_row_ids: 0, gadget_row_ids: 0, ticket_prices: 0,
	tickets_done: 0, stock_idx: 0, delivered_idx: 0, refuse_reason_internal: 0, sweep_attempts: 0, sweep_next_at: 0,
};

function orderId(trxID) {
	return 'hive_order:' + String(trxID);
}

// The gadgets an order buys: a multi order keeps product_ids, a single one product_id.
function orderProductIds(order) {
	return Array.isArray(order.product_ids) ? order.product_ids : [order.product_id];
}

// The order record found for a trx that may be resumed, or null.
function pendingOrder(entries) {
	return (Array.isArray(entries) && entries.find((e) => e && e.status === 'pending')) || null;
}

// A gadget payment this trx claimed (consumed_tx) whose order row was never written: the order
// insert failed, or the claim's reply was lost. The payer may then go on to the order, which is
// recorded once per trx (orderId). Only a claim of this purpose made within `maxAgeMs` (the age
// a trx may be claimed at all), and only while `enabled`: with servers on older code the order
// is not recorded once per trx, so switch it on once every server runs this version.
function claimRecoveryEnabled(config) {
	return !!config && (config.hive_order_claim_recovery === true || config.hive_order_claim_recovery === 'true');
}

async function claimWithoutOrder(db, tx_id, purpose, { enabled, maxAgeMs, now = Date.now }) {
	if (!enabled) return false;
	const id = String(tx_id);
	const claim = await db.collection('consumed_tx').findOne({ _id: id });
	if (!claim || claim.purpose !== purpose || !(claim.at instanceof Date) || now() - claim.at.getTime() > maxAgeMs) return false;
	return !(await db.collection('gadget_transactions_hive').findOne({ trxID: id }));
}

function createHiveOrderDelivery(deps) {
	const {
		getDb, ObjectId, grabProductInfo, grabUserTokens, minTicketTokens, afitHivePrice,
		grantBadge, takeStock, notifyTicket, isAgeFlagged, isBanned = async () => false, claimRecoveryOn = () => false, log = console.log,
		now = () => Date.now(), leaseMs = LEASE_MS, token = () => crypto.randomBytes(12).toString('hex'),
	} = deps;
	const orders = () => getDb().collection('gadget_transactions_hive');

	// Each index on its own: one that exists under another name must not stop the other.
	async function ensureIndexes() {
		const results = await Promise.allSettled([
			orders().createIndex({ trxID: 1 }, { name: 'trxID' }),
			orders().createIndex({ status: 1, date: 1 }, { name: 'pending_orders', partialFilterExpression: { status: 'pending' } }),
		]);
		for (const r of results) if (r.status === 'rejected') log('gadget HIVE order index: ' + (r.reason && r.reason.message));
	}

	// The fields that make a new order record resumable; it is written already leased to the
	// request that records it. `ticketPrices` [{afit, hive}] per item, as the route priced them.
	function newOrderFields(trxID, productIds, ticketPrices) {
		return {
			_id: orderId(trxID),
			status: 'pending',
			lease_until: new Date(now() + leaseMs),
			lease_token: token(),
			ticket_row_ids: productIds.map(() => new ObjectId()),
			gadget_row_ids: productIds.map(() => new ObjectId()),
			ticket_prices: ticketPrices,
			stock_idx: [],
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

	function ticketPrice(order, i, p) {
		const known = Array.isArray(order.ticket_prices) && order.ticket_prices[i];
		if (known) return known;
		const prices = Array.isArray(p.price) ? p.price : [];
		const entry = prices[prices.length - 1] || {};
		return { afit: entry.price, hive: entry.price * afitHivePrice() };
	}

	// Record a new order (built with newOrderFields) and deliver it. A trx already recorded by a
	// parallel request is resumed if still pending, otherwise answered as already verified.
	async function recordAndDeliver(order) {
		try {
			await orders().insertOne(order);
		} catch (err) {
			if (!(err && err.code === 11000)) {
				log('!!! gadget HIVE buy: order NOT recorded for ' + order.user + ' trx ' + order.trxID + ' (paid, nothing delivered) - ' + (err && err.message));
				return claimRecoveryOn() ? { ...NOT_RECORDED, 'retryable': true } : NOT_RECORDED;
			}
			let existing = null;
			try { existing = await orders().findOne({ _id: order._id }); } catch (_) { return DELIVERY_FAILED; }
			return existing && existing.status === 'pending' ? resume(existing) : ALREADY_VERIFIED;
		}
		return deliver(order);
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
						const price = ticketPrice(order, i, p);
						const added = await insertOnce('gadget_buy_tickets', Object.assign({
							_id: order.ticket_row_ids[i],
							user,
							product_id: ids[i],
							product_name: p.name,
							product_level: p.level,
							product_price_afit: price.afit,
							product_price_hive: price.hive,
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
				// a limited badge that comes with the gadget (never throws; an upsert, so once)
				await grantBadge(user, p);
				// stock once per item: only the request whose mark lands takes it
				const mark = await orders().updateOne({ _id: order._id, stock_idx: { $ne: i } }, { $addToSet: { stock_idx: i } });
				if (mark.modifiedCount === 1) await takeStock(p, order);
				else log('gadget HIVE buy: stock for ' + p.name + ' trx ' + order.trxID + ' was marked by an earlier attempt (if that attempt failed right after, check stock by hand)');
				await orders().updateOne({ _id: order._id }, { $addToSet: { delivered_idx: i } });
			}
			const fin = await orders().updateOne({ _id: order._id, status: 'pending', lease_token: order.lease_token },
				{ $set: { status: 'delivered', delivered_at: new Date(now()) }, $unset: { lease_until: '', lease_token: '' } });
			if (fin.matchedCount !== 1) log('!!! gadget HIVE buy: trx ' + order.trxID + ' FULLY DELIVERED, but its order was changed meanwhile (lease lost, or refused): do NOT refund it; correct the row by hand');
			return ({ 'status': 'Success' });
		} catch (err) {
			log('!!! gadget HIVE buy: delivery stopped for ' + user + ' trx ' + order.trxID + ' (a retry of the same trx resumes it) - ' + (err && err.message));
			await release(order);
			return DELIVERY_FAILED;
		}
	}

	async function release(order) {
		try {
			await orders().updateOne({ _id: order._id, status: 'pending', lease_token: order.lease_token },
				{ $unset: { lease_until: '', lease_token: '' } });
		} catch (_) { /* the lease runs out by itself */ }
	}

	// A pending order of an account flagged under 18, or banned, since it was paid: not delivered
	// further, recorded as refused for a refund by hand (what was already delivered is on the row).
	// `why` 'ineligible' (age) or 'banned'.
	async function refuseFlagged(order, why = 'ineligible') {
		const ids = orderProductIds(order);
		const rowIds = Array.isArray(order.gadget_row_ids) ? order.gadget_row_ids : [];
		const delivered = await getDb().collection('user_gadgets').countDocuments({ _id: { $in: rowIds } });
		log('!!! gadget HIVE buy REFUSED AFTER PAYMENT (refund needed) for ' + order.user + ': ' + why + ', trx ' + order.trxID + ', ' + delivered + ' of ' + ids.length + ' items delivered');
		await orders().updateOne({ _id: order._id, lease_token: order.lease_token }, {
			$set: {
				status: 'refused', reason: why === 'banned' ? 'banned' : 'inactive', refuse_reason_internal: why, refund_pending: true,
				note: 'Refused after payment (' + why + ') with ' + delivered + ' of ' + ids.length + ' items delivered: refund the rest by hand',
			},
			$unset: { lease_until: '', lease_token: '' },
		});
	}

	// A retry of a trx whose order is still pending: take the lease, check the ban list and the age
	// flag again (either may have changed since it was paid), then deliver the rest.
	async function resume(order) {
		const t = new Date(now());
		const lease = token();
		let claimed;
		try {
			claimed = await orders().findOneAndUpdate(
				{ _id: order._id, status: 'pending', $or: [{ lease_until: { $exists: false } }, { lease_until: { $lt: t } }] },
				{ $set: { lease_until: new Date(t.getTime() + leaseMs), lease_token: lease } },
				{ returnDocument: 'after', includeResultMetadata: false });
		} catch (err) {
			log('gadget HIVE buy: could not resume trx ' + order.trxID + ' - ' + (err && err.message));
			return DELIVERY_FAILED;
		}
		if (!claimed) return IN_PROGRESS;
		const banned = await isBanned(claimed.user);
		if (banned === null) {
			await release(claimed);
			return { refusal: 'ban_lookup_failed' };
		}
		if (banned) {
			try { await refuseFlagged(claimed, 'banned'); } catch (err) {
				log('!!! gadget HIVE buy: refusal NOT recorded for trx ' + claimed.trxID + ' - ' + (err && err.message));
				await release(claimed);
			}
			return { refusal: 'banned' };
		}
		const flagged = await isAgeFlagged(claimed.user);
		if (flagged === null) {
			await release(claimed);
			return { refusal: 'age_lookup_failed' };
		}
		if (flagged) {
			try { await refuseFlagged(claimed); } catch (err) {
				log('!!! gadget HIVE buy: refusal NOT recorded for trx ' + claimed.trxID + ' - ' + (err && err.message));
				await release(claimed);
			}
			return { refusal: 'age_flagged' };
		}
		log('gadget HIVE buy: resuming the delivery of ' + claimed.user + ' trx ' + claimed.trxID);
		return deliver(claimed);
	}

	// Completes orders left pending that nobody retried (the website retries once). Takes orders
	// older than SWEEP_AFTER_MS whose lease is free; returns how many it delivered.
	async function sweep() {
		const t = new Date(now());
		const due = await orders().find({
			status: 'pending',
			date: { $lt: new Date(t.getTime() - SWEEP_AFTER_MS) },
			$and: [
				{ $or: [{ lease_until: { $exists: false } }, { lease_until: { $lt: t } }] },
				{ $or: [{ sweep_next_at: { $exists: false } }, { sweep_next_at: { $lt: t } }] },
			],
		}).limit(SWEEP_BATCH).toArray();
		let delivered = 0;
		for (const o of due) {
			const out = await resume(o);
			if (out && out.status === 'Success') { delivered++; continue; }
			if (out === IN_PROGRESS) continue;
			// an order that keeps failing (a deleted product) waits longer each time, so it cannot
			// fill every batch: 5 min, 10, 20, ... up to 6 h
			const attempts = (o.sweep_attempts || 0) + 1;
			const wait = Math.min(6 * 60 * 60 * 1000, 5 * 60 * 1000 * 2 ** (attempts - 1));
			try {
				await orders().updateOne({ _id: o._id, status: 'pending' }, { $set: { sweep_attempts: attempts, sweep_next_at: new Date(now() + wait) } });
			} catch (_) { /* tried again on the next sweep */ }
		}
		if (due.length) log('gadget HIVE buy sweep: ' + delivered + ' of ' + due.length + ' pending orders completed');
		return delivered;
	}

	return { ensureIndexes, newOrderFields, recordAndDeliver, deliver, resume, sweep };
}

module.exports = {
	createHiveOrderDelivery, claimWithoutOrder, claimRecoveryEnabled, orderId, orderProductIds, pendingOrder, PUBLIC_PROJECTION,
	DELIVERY_FAILED, IN_PROGRESS, ALREADY_VERIFIED, NOT_RECORDED, LEASE_MS, SWEEP_AFTER_MS,
};
