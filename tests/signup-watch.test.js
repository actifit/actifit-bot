/**
 * signup_watch.js: the digest that tells a person about refunds owed, rewards not
 * recorded, unmatched payments, low claimed tokens and new signups.
 *
 * What these tests pin:
 * - each item is mailed once, and only marked after the mail went out;
 * - a payment counts as matched only when its claim names that transfer;
 * - the watcher never changes a claim's status or payment fields;
 * - one failing check doesn't hide the others.
 */

const { createSignupWatch, UNMATCHED_AFTER_MS } = require('../signup_watch');

// ---- tiny Mongo stand-in -------------------------------------------------------------------

function matches(doc, q) {
	for (const [k, v] of Object.entries(q || {})) {
		const val = doc[k];
		if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
			for (const [op, arg] of Object.entries(v)) {
				if (op === '$exists' && (val !== undefined) !== arg) return false;
				if (op === '$in' && !arg.includes(val)) return false;
				if (op === '$lt' && !(val < arg)) return false;
			}
		} else if (val !== v) return false;
	}
	return true;
}

function dupError() { const e = new Error('E11000 duplicate key'); e.code = 11000; return e; }

function makeCollection() {
	const docs = [];
	const find = (q) => {
		let rows = docs.filter((d) => matches(d, q));
		const cursor = {
			sort(spec) { const [k, dir] = Object.entries(spec)[0]; rows = rows.slice().sort((a, b) => (a[k] > b[k] ? dir : a[k] < b[k] ? -dir : 0)); return cursor; },
			limit(n) { rows = rows.slice(0, n); return cursor; },
			async toArray() { return rows.map((d) => ({ ...d })); },
		};
		return cursor;
	};
	return {
		docs,
		find,
		async findOne(q) { const d = docs.find((x) => matches(x, q)); return d ? { ...d } : null; },
		async insertMany(list) {
			let dup = false;
			for (const d of list) { if (docs.some((x) => x._id === d._id)) dup = true; else docs.push({ ...d }); }
			if (dup) throw dupError();
		},
		async updateMany(q, u) {
			let n = 0;
			for (let i = 0; i < docs.length; i++) if (matches(docs[i], q)) { docs[i] = { ...docs[i], ...u.$set }; n++; }
			return { matchedCount: n };
		},
		async updateOne(q, u, opts = {}) {
			const i = docs.findIndex((x) => matches(x, q));
			if (i === -1) { if (opts.upsert) docs.push({ ...q, ...u.$set }); return { matchedCount: 0 }; }
			docs[i] = { ...docs[i], ...u.$set };
			for (const [k, v] of Object.entries(u.$addToSet || {})) {
				const add = v && v.$each ? v.$each : [v];
				docs[i][k] = [...new Set((docs[i][k] || []).concat(add))];
			}
			return { matchedCount: 1 };
		},
	};
}

function makeDb() {
	const cols = {};
	return { cols, collection: (n) => (cols[n] = cols[n] || makeCollection()) };
}

// ---- fake chain ----------------------------------------------------------------------------

const NOW = Date.parse('2026-11-01T12:00:00Z');
const chainTs = (ms) => new Date(ms).toISOString().slice(0, 19);
const MEMO_A = 'signup:' + 'a'.repeat(24);
const MEMO_B = 'signup:' + 'b'.repeat(24);

function makeChain() {
	const history = [];
	const chain = {
		history,
		tokens: 20,
		failTokens: false,
		pay({ from = 'payer', amount = '3.000 HIVE', memo, ageMs = 2 * UNMATCHED_AFTER_MS, trx_id }) {
			const idx = history.length;
			history.push([idx, { trx_id: trx_id || 'trx' + idx, timestamp: chainTs(NOW - ageMs),
				op: ['transfer', { from, to: 'actifit.signup', amount, memo }] }]);
			return 'trx' + idx;
		},
		async call(method, params) {
			if (method === 'get_accounts') {
				if (chain.failTokens) throw new Error('node down');
				return [{ name: params[0][0], pending_claimed_accounts: chain.tokens }];
			}
			if (method === 'get_account_history') {
				let [, start, limit] = params;
				if (start !== -1 && start < limit - 1) throw new Error('start must be >= limit - 1');
				if (start === -1) start = history.length - 1;
				return history.filter((e) => e[0] <= start).slice(-limit);
			}
			throw new Error('unexpected ' + method);
		},
	};
	return chain;
}

function setup(cfgOver = {}) {
	const db = makeDb();
	const chain = makeChain();
	const mails = [];
	const logs = [];
	const config = { account: 'actifit', signup_account: 'actifit.signup', report_emails: ['ops@example.com'], ...cfgOver };
	const deps = {
		getDb: () => db,
		getConfig: () => config,
		hiveCall: (m, p) => chain.call(m, p),
		log: (m) => logs.push(m),
		clock: NOW,
		now: () => deps.clock,
		mailFails: false,
		async sendMail(subject, body, to) {
			if (deps.mailFails) throw new Error('smtp down');
			mails.push({ subject, body, to });
		},
	};
	const watch = createSignupWatch(new Proxy(deps, {}));
	const claims = db.collection('signup_claims');
	const addClaim = (c) => { claims.docs.push({ status: 'pending', updated_at: new Date(NOW), ...c }); return c._id; };
	return { db, chain, mails, logs, config, deps, watch, claims, addClaim };
}

const paidClaim = (over = {}) => ({
	_id: MEMO_A, new_account: 'newguy', status: 'created', payment_trx_id: 'trx0', payment_from: 'payer',
	verified_amount: 3, verified_currency: 'HIVE', referrer: 'friend', reward_amount: 50, reward_pending: false, ...over,
});

// ---- tests ---------------------------------------------------------------------------------

describe('signup watch: claims', () => {
	test('mails a new signup once', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A });
		t.addClaim(paidClaim());
		const r = await t.watch.run();
		expect(r.mailed).toBe(true);
		expect(t.mails).toHaveLength(1);
		expect(t.mails[0].subject).toMatch(/new signups: 1/);
		expect(t.mails[0].body).toMatch(/@newguy paid 3\.000 HIVE from @payer in trx0, referrer @friend, reward 50 AFIT/);
		expect(t.mails[0].to).toEqual(['ops@example.com']);
		await t.watch.run();
		expect(t.mails).toHaveLength(1);
	});

	test('reports a refund owed with its reason, and does not touch the claim status', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A });
		t.addClaim(paidClaim({ status: 'failed', failure_reason: 'username_taken', needs_refund: true }));
		await t.watch.run();
		expect(t.mails[0].subject).toMatch(/refunds owed: 1/);
		expect(t.mails[0].body).toMatch(/@newguy \(failed, username_taken\), paid 3\.000 HIVE from @payer in trx0, memo signup:a+/);
		const c = t.claims.docs[0];
		expect(c.status).toBe('failed');
		expect(c.needs_refund).toBe(true);
		expect(c.watch_refund_at).toBeInstanceOf(Date);
		expect(Object.keys(c).filter((k) => !Object.keys(paidClaim()).includes(k)).sort())
			.toEqual(['failure_reason', 'needs_refund', 'updated_at', 'watch_refund_at', 'watch_refund_trx']);
		expect(c.watch_refund_trx).toEqual(['trx0']); // the payment is owed back on a failed signup
	});

	test('names underpaid and extra transfers as the refund reason', async () => {
		const t = setup();
		t.addClaim({ _id: MEMO_A, new_account: 'under', status: 'pending', needs_refund: true, insufficient_trx_id: 'trxU' });
		t.addClaim(paidClaim({ _id: MEMO_B, new_account: 'extra', needs_refund: true, extra_transfers: ['trxE'] }));
		await t.watch.run();
		expect(t.mails[0].body).toMatch(/@under \(pending, underpaid in trxU\)/);
		expect(t.mails[0].body).toMatch(/@extra \(created, extra transfers trxE\)/);
	});

	test('names a topped-up underpayment once, as an extra transfer', async () => {
		const t = setup();
		t.addClaim(paidClaim({ new_account: 'topped', needs_refund: true, insufficient_trx_id: 'trxU', extra_transfers: ['trxU'] }));
		await t.watch.run();
		expect(t.mails[0].body).toMatch(/@topped \(created, extra transfers trxU\)/);
		expect(t.mails[0].body).not.toMatch(/underpaid in/);
	});

	test('reports a reward that was not recorded', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A });
		t.addClaim(paidClaim({ reward_pending: true, reward_amount: 0 }));
		await t.watch.run();
		expect(t.mails[0].subject).toMatch(/rewards not recorded: 1/);
		expect(t.mails[0].body).toMatch(/Rewards not recorded \(1\)\n- @newguy \(referrer @friend\)/);
		expect(t.mails[0].body).toMatch(/reward 0 AFIT \(pending\)/);
	});

	test('a promo signup reads as promo', async () => {
		const t = setup();
		t.addClaim({ _id: MEMO_B, new_account: 'promoguy', status: 'created', reward_amount: 100 });
		await t.watch.run();
		expect(t.mails[0].body).toMatch(/@promoguy promo, reward 100 AFIT/);
	});

	test('caps each section per digest and sends the rest next time', async () => {
		const t = setup();
		for (let i = 0; i < 60; i++) {
			t.addClaim({ _id: 'signup:' + String(i).padStart(24, '0'), new_account: 'u' + i, status: 'created',
				reward_amount: 1, updated_at: new Date(NOW - (60 - i) * 1000) });
		}
		await t.watch.run();
		expect(t.mails[0].subject).toMatch(/new signups: 50/);
		expect(t.mails[0].body).toMatch(/@u0 /);
		await t.watch.run();
		expect(t.mails[1].subject).toMatch(/new signups: 10/);
		expect(t.mails[1].body).toMatch(/@u59 /);
		await t.watch.run();
		expect(t.mails).toHaveLength(2);
	});
});

describe('signup watch: age refusals (18+)', () => {
	const NOTE = 'Check the chain: if the account exists, make sure it is flagged and do not refund the signup payment;'
		+ ' if it does not exist, refund the transfers not already refunded.';
	const TITLE = /age refusals: review by hand: (\d+)/;
	const refused = (over = {}) => paidClaim({ status: 'pending', age_refused_at: new Date(NOW), watch_created_at: new Date(NOW), ...over });
	const next = async (t) => { t.deps.clock += 10 * 60 * 1000; return t.watch.run(); };

	test('a refused claim is listed once for review, with its payment, broadcast and flag state and the fixed instructions', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A }); // trx0, its payment
		t.addClaim(refused({ broadcast_attempted: true, paid_at: new Date(0) })); // long paid: not "stuck" either
		t.addClaim(refused({ _id: MEMO_B, new_account: 'nobroadcast', payment_trx_id: 'trxB' }));
		await t.watch.run();
		expect(t.mails[0].subject).toMatch(TITLE);
		expect(t.mails[0].subject.match(TITLE)[1]).toBe('2');
		expect(t.mails[0].body).toContain('claim ' + MEMO_A + ', @newguy, pending, broadcast attempted yes, account flagged no;'
			+ ' transfers: paid 3.000 HIVE from @payer in trx0. ' + NOTE);
		expect(t.mails[0].body).toContain('claim ' + MEMO_B + ', @nobroadcast, pending, broadcast attempted no, account flagged no;'
			+ ' transfers: paid 3.000 HIVE from @payer in trxB. ' + NOTE);
		expect(t.mails[0].subject).not.toMatch(/unmatched|refunds owed|paid, account not created/);
		await next(t);
		expect(t.mails).toHaveLength(1); // listed once while nothing changes
	});

	test('index-only transfers are listed and not reported unmatched; a later one lists the claim again', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A, amount: '40.000 HIVE', from: 'kidpayer' }); // trx0
		t.addClaim({ _id: MEMO_A, new_account: 'indexkid', status: 'pending', age_refused_at: new Date(NOW) });
		await t.watch.run();
		expect(t.mails[0].body).toContain('@indexkid, pending, broadcast attempted no, account flagged no; transfers: 40.000 HIVE from @kidpayer in trx0. ');
		expect(t.mails[0].subject).not.toMatch(/unmatched/);
		expect(t.claims.docs[0].watch_age_sig).toEqual(expect.any(String));
		t.chain.pay({ memo: MEMO_A, from: 'again' }); // trx1
		await next(t);
		expect(t.mails[1].subject).toMatch(TITLE);
		expect(t.mails[1].subject).not.toMatch(/unmatched/);
		expect(t.mails[1].body).toContain('transfers: 40.000 HIVE from @kidpayer in trx0, 3.000 HIVE from @again in trx1. ');
		await next(t);
		expect(t.mails).toHaveLength(2);
	});

	test('a refused claim with no payment is not listed; a payment arriving later is listed once', async () => {
		const t = setup();
		t.addClaim({ _id: MEMO_A, new_account: 'unpaidkid', status: 'pending', age_refused_at: new Date(NOW), broadcast_attempted: true });
		t.addClaim({ _id: MEMO_B, new_account: 'quietkid', status: 'pending', age_refused_at: new Date(NOW) });
		const r = await t.watch.run();
		expect(r.mailed).toBe(false);
		expect(t.claims.docs.every((c) => c.watch_age_sig === undefined)).toBe(true);
		t.chain.pay({ memo: MEMO_A, from: 'latepayer' }); // trx0
		t.chain.pay({ memo: MEMO_B, from: 'quietpayer' }); // trx1
		await next(t);
		expect(t.mails).toHaveLength(1);
		expect(t.mails[0].subject.match(TITLE)[1]).toBe('2');
		expect(t.mails[0].subject).not.toMatch(/unmatched/);
		expect(t.mails[0].body).toContain('@unpaidkid, pending, broadcast attempted yes, account flagged no; transfers: 3.000 HIVE from @latepayer in trx0. ' + NOTE);
		expect(t.mails[0].body).toContain('@quietkid, pending, broadcast attempted no, account flagged no; transfers: 3.000 HIVE from @quietpayer in trx1. ' + NOTE);
		await next(t);
		expect(t.mails).toHaveLength(1);
	});

	test('the flag state is read from age_restrictions, and a change lists the claim again', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A });
		t.addClaim(paidClaim({ age_refused_at: new Date(NOW), reward_amount: 0, watch_created_at: new Date(NOW) }));
		await t.watch.run();
		expect(t.mails[0].body).toContain('claim ' + MEMO_A + ', @newguy, created, broadcast attempted no, account flagged no;');
		t.db.collection('age_restrictions').docs.push({ _id: 'newguy', under18: true, source: 'app_signal' });
		await next(t);
		expect(t.mails[1].body).toContain('@newguy, created, broadcast attempted no, account flagged yes;');
		expect(t.mails[1].subject).not.toMatch(/unmatched|refunds owed/);
		await next(t);
		expect(t.mails).toHaveLength(2);
	});

	test('transfers already in the refund section are named as such', async () => {
		const t = setup();
		// the underpayment trxU has left the index; its id on the claim is still listed
		t.chain.pay({ memo: MEMO_A, trx_id: 'trxV' }); // a full payment, not yet matched
		t.addClaim({ _id: MEMO_A, new_account: 'under', status: 'pending', age_refused_at: new Date(NOW), needs_refund: true, insufficient_trx_id: 'trxU' });
		await t.watch.run();
		expect(t.mails[0].body).toContain('transfers: transfer trxU (in Refunds owed), 3.000 HIVE from @payer in trxV. ');
		expect(t.mails[0].body).toMatch(/Refunds owed \(1\)\n- @under \(pending, underpaid in trxU\)/);
	});

	test('the recorded payment is listed even when the transfer index cannot be read', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_B }); // would list the index-only claim, but the index is down
		t.addClaim(refused({ paid_at: new Date(NOW) }));
		t.addClaim({ _id: MEMO_B, new_account: 'indexonly', status: 'pending', age_refused_at: new Date(NOW) });
		t.deps.hiveCall = async (m) => { if (m === 'get_account_history') throw new Error('node down'); return t.chain.call(m, [['actifit']]); };
		const r = await t.watch.run();
		expect(r.errors).toContain('unmatched');
		expect(r.errors).not.toContain('age refusals');
		expect(t.mails[0].subject.match(TITLE)[1]).toBe('1');
		expect(t.mails[0].body).toContain('@newguy, pending, broadcast attempted no, account flagged no;'
			+ ' transfers (transfer index unreadable this run: recorded transfers only): paid 3.000 HIVE from @payer in trx0. ');
		// once the index is back, the claim it hid is listed (the other has not changed)
		t.deps.hiveCall = (m, p) => t.chain.call(m, p);
		await next(t);
		expect(t.mails[1].subject.match(TITLE)[1]).toBe('1');
		expect(t.mails[1].body).toContain('@indexonly, pending');
		expect(t.mails[1].subject).not.toMatch(/unmatched/);
	});

	test('a flag that cannot be read shows as unknown, keeps the transfer out of unmatched, and is retried', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A, from: 'kidpayer' }); // trx0, two hours old
		t.addClaim({ _id: MEMO_A, new_account: 'indexkid', status: 'pending', age_refused_at: new Date(NOW) });
		const flags = t.db.collection('age_restrictions');
		const read = flags.findOne;
		flags.findOne = async () => { throw new Error('db hiccup'); };
		const r = await t.watch.run();
		expect(r.errors).toEqual([]);
		expect(t.mails[0].body).toContain('@indexkid, pending, broadcast attempted no, account flagged unknown (not read); transfers: 3.000 HIVE from @kidpayer in trx0. ');
		expect(t.mails[0].subject).not.toMatch(/unmatched/);
		expect(t.claims.docs[0].watch_age_sig).toBeUndefined();
		flags.findOne = read;
		await next(t);
		expect(t.mails[1].body).toContain('@indexkid, pending, broadcast attempted no, account flagged no;');
		expect(t.mails[1].subject).not.toMatch(/unmatched/);
		await next(t);
		expect(t.mails).toHaveLength(2);
	});

	test('while the flag cannot be read, an unknown listing waits an hour before it is mailed again', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A });
		t.addClaim(refused({ paid_at: new Date(NOW) }));
		const flags = t.db.collection('age_restrictions');
		const read = flags.findOne;
		flags.findOne = async () => { throw new Error('db hiccup'); };
		await t.watch.run();
		expect(t.mails[0].body).toContain('account flagged unknown (not read)');
		await next(t);
		await next(t);
		expect(t.mails).toHaveLength(1);
		t.deps.clock += 60 * 60 * 1000;
		await t.watch.run();
		expect(t.mails).toHaveLength(2);
		expect(t.mails[1].body).toContain('account flagged unknown (not read)');
		flags.findOne = read; // works again: listed at once with the real state
		await next(t);
		expect(t.mails).toHaveLength(3);
		expect(t.mails[2].body).toContain('account flagged no;');
	});

	test('a claim listed with an unknown flag is not mailed again with a partial list while the index is unreadable', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A }); // trx0, the recorded payment
		t.chain.pay({ memo: MEMO_A, from: 'again' }); // trx1, only in the index
		t.addClaim(refused({ paid_at: new Date(NOW) }));
		const flags = t.db.collection('age_restrictions');
		flags.findOne = async () => { throw new Error('db hiccup'); };
		await t.watch.run();
		expect(t.mails[0].body).toContain('in trx0, 3.000 HIVE from @again in trx1. ');
		t.deps.hiveCall = async (m) => { if (m === 'get_account_history') throw new Error('node down'); return t.chain.call(m, [['actifit']]); };
		t.deps.clock += 2 * 60 * 60 * 1000; // past the unknown back-off
		await t.watch.run();
		expect(t.mails.filter((m) => TITLE.test(m.subject))).toHaveLength(1);
	});

	test('a signup reward credited before the refusal is named, with the referral', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A });
		t.addClaim(paidClaim({ age_refused_at: new Date(NOW), reward_amount: 50, reward_recorded_before_refusal: true,
			referral_credited_to: 'friend', watch_created_at: new Date(NOW) }));
		t.addClaim(paidClaim({ _id: MEMO_B, new_account: 'solo', payment_trx_id: 'trxB', age_refused_at: new Date(NOW), reward_amount: 50,
			reward_recorded_before_refusal: true, referral_credited_to: null, watch_created_at: new Date(NOW) }));
		await t.watch.run();
		expect(t.mails[0].body).toContain('in trx0; signup reward 50 AFIT credited to @newguy; referral credited to @friend. ' + NOTE);
		expect(t.mails[0].body).toContain('in trxB; signup reward 50 AFIT credited to @solo; no referrer. ' + NOTE);
	});

	test('more marked claims than fit in one digest: the rest come next time, never as unmatched', async () => {
		const t = setup();
		for (let i = 0; i < 55; i++) {
			const memo = 'signup:' + String(i).padStart(24, '0');
			t.chain.pay({ memo });
			t.addClaim({ _id: memo, new_account: 'kid' + i, status: 'pending', age_refused_at: new Date(NOW), updated_at: new Date(NOW + i) });
		}
		await t.watch.run();
		expect(t.mails[0].subject.match(TITLE)[1]).toBe('50');
		expect(t.mails[0].subject).not.toMatch(/unmatched/);
		await next(t);
		expect(t.mails[1].subject.match(TITLE)[1]).toBe('5');
		expect(t.mails[1].subject).not.toMatch(/unmatched/);
		await next(t);
		expect(t.mails).toHaveLength(2);
	});

	test('one digest never names a transfer both here and under unmatched', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A });
		t.chain.pay({ memo: MEMO_A, from: 'late' }); // trx1, two hours old
		t.addClaim(paidClaim({ age_refused_at: new Date(NOW), reward_amount: 0, watch_created_at: new Date(NOW) }));
		await t.watch.run();
		expect(t.mails[0].body).toContain('in trx1. ');
		expect(t.mails[0].subject).not.toMatch(/unmatched/);
		await next(t);
		expect(t.mails[1].subject).toMatch(/unmatched payments: 1/);
		expect(t.mails[1].subject).not.toMatch(TITLE);
	});

	test('a claim already reported is not mailed again while the index is unreadable', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A }); // trx0, the recorded payment
		t.chain.pay({ memo: MEMO_A, from: 'again' }); // trx1, only in the index
		t.addClaim(refused({ paid_at: new Date(NOW) }));
		await t.watch.run();
		expect(t.mails).toHaveLength(1);
		expect(t.mails[0].body).toContain('in trx0, 3.000 HIVE from @again in trx1. ');
		t.deps.hiveCall = async (m) => { if (m === 'get_account_history') throw new Error('node down'); return t.chain.call(m, [['actifit']]); };
		t.deps.clock += 10 * 60 * 1000;
		await t.watch.run();
		t.deps.hiveCall = (m, p) => t.chain.call(m, p);
		await next(t);
		expect(t.mails.filter((m) => TITLE.test(m.subject))).toHaveLength(1);
	});

	test('another transfer to a created refused claim is still reported as unmatched', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A });
		t.chain.pay({ memo: MEMO_A, from: 'late', ageMs: UNMATCHED_AFTER_MS / 2 }); // trx1, listed by the age section first
		t.addClaim(paidClaim({ age_refused_at: new Date(NOW), reward_amount: 0, watch_created_at: new Date(NOW) }));
		await t.watch.run();
		expect(t.mails[0].body).toContain('@newguy, created, broadcast attempted no, account flagged no; transfers: paid 3.000 HIVE from @payer in trx0, 3.000 HIVE from @late in trx1. ');
		expect(t.mails[0].subject).not.toMatch(/unmatched/);
		t.deps.clock += UNMATCHED_AFTER_MS;
		await t.watch.run();
		expect(t.mails[1].subject).toMatch(/unmatched payments: 1/);
		expect(t.mails[1].body).toMatch(/from @late in trx1/);
	});
});

describe('signup watch: unmatched payments', () => {
	test('reports a signup payment with no claim once it is an hour old, once', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A, amount: '3.100 HIVE', from: 'stranger' });
		await t.watch.run();
		expect(t.mails[0].subject).toMatch(/unmatched payments: 1/);
		expect(t.mails[0].body).toMatch(/3\.100 HIVE from @stranger in trx0 \(.*\), memo signup:a+, no claim/);
		await t.watch.run();
		expect(t.mails).toHaveLength(1);
	});

	test('waits an hour before calling a payment unmatched', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A, ageMs: UNMATCHED_AFTER_MS - 60 * 1000 });
		const r = await t.watch.run();
		expect(r.mailed).toBe(false);
		expect(t.mails).toHaveLength(0);
	});

	test('the claim\'s own payment and its flagged transfers are not unmatched', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A }); // trx0, the payment
		t.chain.pay({ memo: MEMO_A }); // trx1, flagged extra
		t.chain.pay({ memo: MEMO_B, trx_id: 'trxU' }); // underpaid, flagged
		t.addClaim(paidClaim({ extra_transfers: ['trx1'], watch_created_at: new Date(NOW), needs_refund: true, watch_refund_at: new Date(NOW) }));
		t.addClaim({ _id: MEMO_B, new_account: 'under', needs_refund: true, insufficient_trx_id: 'trxU', watch_refund_at: new Date(NOW) });
		const r = await t.watch.run();
		expect(r).toEqual({ sections: [], errors: [], mailed: false });
	});

	test('a paid claim never submitted, and a late second transfer, are unmatched', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_B, from: 'paidnever' });
		t.chain.pay({ memo: MEMO_A }); // trx1 = the payment
		t.chain.pay({ memo: MEMO_A, from: 'again' }); // trx2, after the claim was created
		t.addClaim({ _id: MEMO_B, new_account: 'waiting', status: 'pending' });
		t.addClaim(paidClaim({ payment_trx_id: 'trx1', watch_created_at: new Date(NOW) }));
		await t.watch.run();
		expect(t.mails[0].subject).toMatch(/unmatched payments: 2/);
		expect(t.mails[0].body).toMatch(/from @paidnever in trx0 .*claim pending for @waiting/);
		expect(t.mails[0].body).toMatch(/from @again in trx2 .*claim created for @newguy/);
		expect(t.mails[0].body).not.toMatch(/in trx1/);
	});

	test('a new transfer on a memo already reported is reported too', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A });
		await t.watch.run();
		t.chain.pay({ memo: MEMO_A, from: 'second' });
		t.deps.clock += 10 * 60 * 1000; // the next scheduled run
		await t.watch.run();
		expect(t.mails).toHaveLength(2);
		expect(t.mails[1].body).toMatch(/from @second in trx1/);
		expect(t.mails[1].body).not.toMatch(/in trx0/);
	});

	test('ignores transfers without a signup memo', async () => {
		const t = setup();
		t.chain.pay({ memo: 'hello' });
		t.chain.pay({ memo: 'signup:nothex' });
		expect((await t.watch.run()).mailed).toBe(false);
	});

	test('skips the check when no signup_account is configured', async () => {
		const t = setup({ signup_account: undefined });
		t.chain.pay({ memo: MEMO_A });
		const r = await t.watch.run();
		expect(r).toEqual({ sections: [], errors: [], mailed: false });
	});
});

describe('signup watch: claimed account tokens', () => {
	test('alerts when tokens drop below the minimum, once, and sends an all-clear', async () => {
		const t = setup();
		t.chain.tokens = 3;
		await t.watch.run();
		expect(t.mails[0].subject).toMatch(/claimed tokens low \(3\)/);
		expect(t.mails[0].body).toMatch(/@actifit has 3 claimed account token\(s\), below 5/);
		t.chain.tokens = 2;
		await t.watch.run();
		expect(t.mails).toHaveLength(1);
		t.chain.tokens = 12;
		await t.watch.run();
		expect(t.mails[1].body).toMatch(/@actifit is back to 12 claimed account tokens/);
		await t.watch.run();
		expect(t.mails).toHaveLength(2);
	});

	test('the minimum comes from config', async () => {
		const t = setup({ signup_watch_min_tokens: 50 });
		t.chain.tokens = 20;
		await t.watch.run();
		expect(t.mails[0].body).toMatch(/below 50/);
	});

	test("another account's row is a failed token check, not a low count", async () => {
		const t = setup();
		t.deps.hiveCall = async (m, p) => (m === 'get_accounts' ? [{ name: 'other', pending_claimed_accounts: 0 }] : t.chain.call(m, p));
		const r = await t.watch.run();
		expect(r.errors).toEqual(['tokens']);
		expect(t.mails).toHaveLength(0);
	});

	test('a failing token check still lets the other sections through', async () => {
		const t = setup();
		t.chain.failTokens = true;
		t.addClaim(paidClaim({ payment_trx_id: undefined }));
		const r = await t.watch.run();
		expect(r.errors).toEqual(['tokens']);
		expect(r.mailed).toBe(true);
		expect(t.mails[0].subject).toMatch(/new signups: 1/);
		expect(t.logs.some((l) => /tokens check failed: node down/.test(l))).toBe(true);
	});
});

describe('signup watch: delivery', () => {
	test('a failed mail marks nothing, so the next run sends it again', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A });
		t.chain.tokens = 1;
		t.deps.mailFails = true;
		const r = await t.watch.run();
		expect(r.mailed).toBe(false);
		expect(t.claims.docs).toHaveLength(0);
		expect(t.db.collection('signup_watch_seen').docs).toHaveLength(0);
		expect(t.db.collection('signup_watch_state').docs).toHaveLength(0);
		t.deps.mailFails = false;
		await t.watch.run();
		expect(t.mails).toHaveLength(1);
		expect(t.mails[0].subject).toMatch(/unmatched payments: 1, claimed tokens low \(1\)/);
	});

	test('with no report_emails it logs and keeps the items for later', async () => {
		const t = setup({ report_emails: [] });
		t.addClaim(paidClaim());
		const r = await t.watch.run();
		expect(r.mailed).toBe(false);
		expect(t.logs.some((l) => /no report_emails configured/.test(l))).toBe(true);
		expect(t.claims.docs[0].watch_created_at).toBeUndefined();
		t.config.report_emails = ['ops@example.com'];
		await t.watch.run();
		expect(t.mails).toHaveLength(1);
	});

	test('overlapping runs share one pass', async () => {
		const t = setup();
		t.addClaim(paidClaim());
		const [a, b] = await Promise.all([t.watch.run(), t.watch.run()]);
		expect(a).toBe(b);
		expect(t.mails).toHaveLength(1);
	});

	test('a broken database never throws out of run()', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A });
		t.deps.getDb = () => { throw new Error('not connected'); };
		const r = await t.watch.run();
		expect(r.mailed).toBe(false);
		expect(r.errors.sort()).toEqual(['age refusals', 'created', 'refunds', 'rewards', 'stuck', 'tokens', 'unmatched']);
	});

	test('mail text never carries the signup email address', async () => {
		const t = setup();
		t.addClaim(paidClaim({ email: 'private@example.org', needs_refund: true }));
		await t.watch.run();
		expect(t.mails[0].body).not.toMatch(/private@example\.org/);
	});
});

describe('signup watch: review round 1', () => {
	const flagAgain = (t, id, set) => {
		const c = t.claims.docs.find((d) => d._id === id);
		Object.assign(c, set, { refund_flagged_at: new Date(t.deps.clock + 1) });
		delete c.watch_refund_at; // what signup_with_keys does on every new refund flag
	};

	test('a claim flagged for a refund again is reported again', async () => {
		const t = setup();
		t.addClaim({ _id: MEMO_A, new_account: 'under', needs_refund: true, insufficient_trx_id: 'trxU', refund_flagged_at: new Date(NOW - 1000) });
		await t.watch.run();
		flagAgain(t, MEMO_A, { status: 'failed', failure_reason: 'username_taken', payment_trx_id: 'trxP', payment_from: 'p',
			verified_amount: 3, verified_currency: 'HIVE' });
		t.deps.clock += 10 * 60 * 1000;
		await t.watch.run();
		expect(t.mails).toHaveLength(2);
		expect(t.mails[1].body).toMatch(/@under \(failed, username_taken; underpaid in trxU\), paid 3\.000 HIVE from @p in trxP/);
	});

	test('a refund flagged again while the mail is going out is not lost', async () => {
		const t = setup();
		t.addClaim({ _id: MEMO_A, new_account: 'under', needs_refund: true, insufficient_trx_id: 'trxU', refund_flagged_at: new Date(NOW - 1000) });
		const send = t.deps.sendMail;
		t.deps.sendMail = async (...a) => { flagAgain(t, MEMO_A, { status: 'failed', failure_reason: 'username_taken' }); return send(...a); };
		await t.watch.run();
		expect(t.claims.docs[0].watch_refund_at).toBeUndefined();
		t.deps.sendMail = send;
		await t.watch.run();
		expect(t.mails).toHaveLength(2);
		expect(t.mails[1].body).toMatch(/failed, username_taken/);
		// the first mail named trxU, so the re-report labels it even though its mark missed
		expect(t.mails[1].body).toMatch(/Already reported, check before refunding again: trxU\n/);
		await t.watch.run();
		expect(t.mails).toHaveLength(2);
	});

	test('a refund on a claim from before refund_flagged_at existed is marked too', async () => {
		const t = setup();
		t.addClaim({ _id: MEMO_A, new_account: 'old', needs_refund: true, status: 'failed', failure_reason: 'username_taken' });
		await t.watch.run();
		await t.watch.run();
		expect(t.mails).toHaveLength(1);
	});

	test('lists every refund reason on a claim', async () => {
		const t = setup();
		t.addClaim(paidClaim({ status: 'failed', failure_reason: 'username_taken', needs_refund: true,
			insufficient_trx_id: 'trxU', extra_transfers: ['trxE1', 'trxE2'], watch_created_at: new Date(NOW) }));
		await t.watch.run();
		expect(t.mails[0].body).toMatch(/\(failed, username_taken; underpaid in trxU; extra transfers trxE1, trxE2\)/);
	});

	test('reports a paid claim whose account is still not created an hour later, once', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A });
		t.chain.pay({ memo: MEMO_B });
		// paid two hours ago; the app re-checked a minute ago, which must not hide it
		t.addClaim(paidClaim({ status: 'pending', paid_at: new Date(NOW - 2 * 60 * 60 * 1000), updated_at: new Date(NOW - 60 * 1000) }));
		t.addClaim(paidClaim({ _id: MEMO_B, new_account: 'recent', payment_trx_id: 'trx1', status: 'pending', paid_at: new Date(NOW - 30 * 60 * 1000), updated_at: new Date(NOW - 5 * 60 * 60 * 1000) }));
		t.addClaim(paidClaim({ _id: 'signup:' + 'c'.repeat(24), new_account: 'done', payment_trx_id: 'trx9', paid_at: new Date(NOW - 5 * 60 * 60 * 1000), watch_created_at: new Date(NOW) }));
		t.addClaim(paidClaim({ _id: 'signup:' + 'd'.repeat(24), new_account: 'refused', payment_trx_id: 'trx8', status: 'failed', paid_at: new Date(NOW - 5 * 60 * 60 * 1000) }));
		await t.watch.run();
		expect(t.mails[0].subject).toBe('[Actifit signup watch] paid, account not created: 1');
		expect(t.mails[0].body).toMatch(/@newguy paid 3\.000 HIVE from @payer in trx0, memo signup:a+\. The app retries/);
		expect(t.mails[0].body).not.toMatch(/@recent|@done|@refused/);
		await t.watch.run();
		expect(t.mails).toHaveLength(1);
	});

	test('says a pending claim can still be submitted before calling its payment unmatched', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A });
		t.addClaim({ _id: MEMO_A, new_account: 'waiting', status: 'pending' });
		await t.watch.run();
		expect(t.mails[0].body).toMatch(/claim pending for @waiting: the app can still submit it, check before refunding/);
	});

	test('lists the oldest unmatched payments first when there are more than fit', async () => {
		const t = setup();
		for (let i = 0; i < 55; i++) t.chain.pay({ memo: 'signup:' + String(i).padStart(24, '0'), ageMs: (2 + (i % 2 ? 100 - i : i)) * 60 * 60 * 1000 });
		await t.watch.run();
		expect(t.mails[0].subject).toMatch(/unmatched payments: 50/);
		const times = [...t.mails[0].body.matchAll(/\((2026-[^)]+)\)/g)].map((m) => Date.parse(m[1]));
		expect(times).toHaveLength(50);
		expect(times).toEqual(times.slice().sort((a, b) => a - b));
		t.deps.clock += 10 * 60 * 1000;
		await t.watch.run();
		expect(t.mails[1].subject).toMatch(/unmatched payments: 5/);
		const later = [...t.mails[1].body.matchAll(/\((2026-[^)]+)\)/g)].map((m) => Date.parse(m[1]));
		expect(Math.min(...later)).toBeGreaterThanOrEqual(Math.max(...times));
	});

	test('caps refunds per digest too', async () => {
		const t = setup();
		for (let i = 0; i < 52; i++) t.addClaim({ _id: 'signup:' + String(i).padStart(24, '0'), new_account: 'r' + i, needs_refund: true, status: 'failed' });
		await t.watch.run();
		await t.watch.run();
		expect(t.mails.map((m) => m.subject)).toEqual(['[Actifit signup watch] refunds owed: 50', '[Actifit signup watch] refunds owed: 2']);
	});

	test('labels the token alert and the all-clear by what happened', async () => {
		const t = setup();
		t.chain.tokens = 3;
		await t.watch.run();
		t.chain.tokens = 9;
		await t.watch.run();
		expect(t.mails.map((m) => m.subject)).toEqual(['[Actifit signup watch] claimed tokens low (3)', '[Actifit signup watch] claimed tokens recovered (9)']);
	});

	test('mails once when checks keep failing for an hour, and again only after they recovered', async () => {
		const t = setup();
		t.chain.failTokens = true;
		for (let i = 0; i < 5; i++) await t.watch.run();
		expect(t.mails).toHaveLength(0);
		await t.watch.run();
		expect(t.mails[0].subject).toBe('[Actifit signup watch] watcher checks failing');
		expect(t.mails[0].body).toMatch(/failed 6 runs in a row: tokens/);
		for (let i = 0; i < 10; i++) await t.watch.run();
		expect(t.mails).toHaveLength(1);
		t.chain.failTokens = false;
		await t.watch.run();
		t.chain.failTokens = true;
		for (let i = 0; i < 5; i++) await t.watch.run();
		expect(t.mails).toHaveLength(1);
		await t.watch.run();
		expect(t.mails).toHaveLength(2);
	});

	test('names failed checks in a digest that goes out anyway', async () => {
		const t = setup();
		t.chain.failTokens = true;
		t.addClaim(paidClaim());
		await t.watch.run();
		expect(t.mails[0].body).toMatch(/Checks that failed this run: tokens\./);
	});

	test('logs a missing report_emails once, not every run', async () => {
		const t = setup({ report_emails: [] });
		t.addClaim(paidClaim());
		await t.watch.run();
		await t.watch.run();
		expect(t.logs.filter((l) => /no report_emails/.test(l))).toHaveLength(1);
	});

	test('a duplicate when marking a payment is fine; any other write error is logged', async () => {
		const t = setup();
		t.chain.pay({ memo: MEMO_A });
		const seen = t.db.collection('signup_watch_seen');
		const bulk = (codes) => { const e = new Error('bulk'); e.code = codes[0]; e.writeErrors = codes.map((code) => ({ code })); return e; };
		seen.insertMany = async () => { throw bulk([11000]); };
		await t.watch.run();
		expect(t.logs.some((l) => /may repeat/.test(l))).toBe(false);
		t.chain.pay({ memo: MEMO_B });
		t.deps.clock += 10 * 60 * 1000;
		seen.insertMany = async () => { throw bulk([11000, 121]); };
		await t.watch.run();
		expect(t.logs.some((l) => /marking Unmatched payments failed \(may repeat\)/.test(l))).toBe(true);
	});
});

describe('signup watch: review round 3', () => {
	const flagAgain = (t, id, set) => {
		const c = t.claims.docs.find((d) => d._id === id);
		Object.assign(c, set, { refund_flagged_at: new Date(t.deps.clock + 1) });
		delete c.watch_refund_at; // what signup_with_keys does on every new refund flag
	};

	test('a refund flagged again names the transfers an earlier mail already had', async () => {
		const t = setup();
		t.addClaim({ _id: MEMO_A, new_account: 'under', status: 'pending', needs_refund: true, insufficient_trx_id: 'trxA', refund_flagged_at: new Date(NOW - 1000) });
		await t.watch.run();
		expect(t.mails[0].body).not.toMatch(/Already reported/);
		// a full payment arrives with a second transfer: both transfers are listed as owed
		flagAgain(t, MEMO_A, { status: 'created', payment_trx_id: 'trxC', payment_from: 'p', verified_amount: 3, verified_currency: 'HIVE',
			extra_transfers: ['trxA', 'trxB'] });
		t.deps.clock += 10 * 60 * 1000;
		await t.watch.run();
		expect(t.mails).toHaveLength(2);
		expect(t.mails[1].body).toMatch(/extra transfers trxA, trxB\), paid 3\.000 HIVE from @p in trxC, memo signup:a+\. Already reported, check before refunding again: trxA\n/);
		expect(t.claims.docs[0].watch_refund_trx).toEqual(['trxA', 'trxB']);
	});

	test('a paid claim that fails later names its earlier extra as already reported, not the payment', async () => {
		const t = setup();
		t.addClaim(paidClaim({ status: 'processing', needs_refund: true, extra_transfers: ['trxE'], refund_flagged_at: new Date(NOW - 1000) }));
		await t.watch.run();
		flagAgain(t, MEMO_A, { status: 'failed', failure_reason: 'username_taken' });
		t.deps.clock += 10 * 60 * 1000;
		await t.watch.run();
		expect(t.mails[1].body).toMatch(/Already reported, check before refunding again: trxE\n/);
		expect(t.claims.docs[0].watch_refund_trx).toEqual(['trxE', 'trx0']);
	});

	test('the footer says a refund flagged again lists all it owes', async () => {
		const t = setup();
		t.addClaim(paidClaim({ needs_refund: true }));
		await t.watch.run();
		expect(t.mails[0].body).toMatch(/A refund flagged again lists all it owes and names the transfers already reported\./);
	});
});
