/**
 * /app/signupQuote and /app/signupWithKeys (signup_with_keys.js).
 *
 * What these tests pin:
 * - everything is off until the settings doc enables it (and promo codes separately);
 * - the request never carries a password or private key, and every field is a checked string;
 * - a payment is bound to the exact signup details (promo code included) through the memo;
 * - one claim per memo, leased to one request at a time; a stale request can't overwrite it;
 * - an account that already exists with the submitted (public) keys only counts as ours when,
 *   for this claim, we saw the name free and broadcast;
 * - payments are found through a shared transfer index that survives dust floods and needs
 *   no chain call per submit;
 * - failures that might still land stay retryable; definitive ones are final; a wrong promo
 *   code never locks the signup details; rewards that can't be recorded are flagged.
 */

const express = require('express');
const request = require('supertest');
const dhive = require('@hiveio/dhive');
const swk = require('../signup_with_keys');

// ---- a tiny Mongo stand-in with the semantics the module relies on -----------------------

function getPath(doc, key) { return key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc); }

function matches(doc, q) {
	for (const [k, v] of Object.entries(q || {})) {
		if (k === '$or') { if (!v.some((sub) => matches(doc, sub))) return false; continue; }
		if (k === '$and') { if (!v.every((sub) => matches(doc, sub))) return false; continue; }
		const val = getPath(doc, k);
		if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
			for (const [op, arg] of Object.entries(v)) {
				if (op === '$gt' && !(val > arg)) return false;
				if (op === '$gte' && !(val >= arg)) return false;
				if (op === '$lt' && !(val < arg)) return false;
				if (op === '$type' && typeof val !== arg) return false;
				if (op === '$exists' && (val !== undefined) !== arg) return false;
				if (op === '$ne' && val === arg) return false;
				if (op === '$in' && !arg.includes(val)) return false;
				if (op === '$nin' && arg.includes(val)) return false;
			}
		} else if (val !== v) return false;
	}
	return true;
}

function dupError() { const e = new Error('E11000 duplicate key'); e.code = 11000; return e; }

function makeCollection(name, uniqueFields = []) {
	const docs = [];
	let nextId = 1;
	const checkUnique = (doc, self) => {
		for (const f of ['_id', ...uniqueFields]) {
			if (doc[f] === undefined || (f !== '_id' && typeof doc[f] !== 'string')) continue;
			if (docs.some((d) => d !== self && d[f] === doc[f])) throw dupError();
		}
	};
	// an update pipeline ($set with field refs, $cond/$eq and $$REMOVE; $unset), as age_gate.flag uses
	const evalExpr = (doc, e) => {
		if (e === '$$REMOVE') return undefined;
		if (typeof e === 'string' && e.startsWith('$')) return doc[e.slice(1)];
		if (e && typeof e === 'object' && e.$cond) return evalExpr(doc, e.$cond[0]) ? evalExpr(doc, e.$cond[1]) : evalExpr(doc, e.$cond[2]);
		if (e && typeof e === 'object' && e.$eq) return evalExpr(doc, e.$eq[0]) === evalExpr(doc, e.$eq[1]);
		return e;
	};
	const applyPipeline = (doc, stages) => stages.reduce((d, st) => {
		const next = { ...d };
		if (st.$set) for (const [k, e] of Object.entries(st.$set)) { const v = evalExpr(d, e); if (v === undefined) delete next[k]; else next[k] = v; }
		if (st.$unset) for (const k of [].concat(st.$unset)) delete next[k];
		return next;
	}, doc);
	const apply = (doc, u) => {
		if (Array.isArray(u)) return applyPipeline(doc, u);
		const next = { ...doc };
		if (u.$set) Object.assign(next, u.$set);
		if (u.$unset) for (const k of Object.keys(u.$unset)) delete next[k];
		if (u.$inc) for (const [k, n] of Object.entries(u.$inc)) next[k] = (next[k] || 0) + n;
		return next;
	};
	const upsertDoc = (q, u) => {
		const base = Object.fromEntries(Object.entries(q).filter(([, v]) => typeof v !== 'object'));
		const d = apply({ ...base, ...((!Array.isArray(u) && u.$setOnInsert) || {}) }, u); checkUnique(d, null); docs.push(d); return d;
	};
	return {
		name, docs,
		async insertOne(doc) { const d = { _id: nextId++, ...doc }; checkUnique(d, null); docs.push(d); return { insertedId: d._id }; },
		async findOne(q) { const d = docs.find((x) => matches(x, q)); return d ? { ...d } : null; },
		async updateOne(q, u, opts = {}) {
			const i = docs.findIndex((x) => matches(x, q));
			if (i === -1) {
				if (!opts.upsert) return { matchedCount: 0, modifiedCount: 0 };
				upsertDoc(q, u); return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
			}
			const next = apply(docs[i], u); checkUnique(next, docs[i]);
			const changed = JSON.stringify(next) !== JSON.stringify(docs[i]);
			docs[i] = next;
			return { matchedCount: 1, modifiedCount: changed ? 1 : 0 };
		},
		async deleteOne(q) {
			const i = docs.findIndex((x) => matches(x, q));
			if (i !== -1) docs.splice(i, 1);
			return { deletedCount: i === -1 ? 0 : 1 };
		},
		async findOneAndUpdate(q, u, opts = {}) {
			const i = docs.findIndex((x) => matches(x, q));
			if (i === -1) {
				if (!opts.upsert) return null;
				const d = upsertDoc(q, u);
				return opts.returnDocument === 'after' ? { ...d } : null;
			}
			const before = docs[i];
			const next = apply(before, u); checkUnique(next, before); docs[i] = next;
			return opts.returnDocument === 'after' ? { ...next } : { ...before };
		},
		async deleteMany(q) {
			const before = docs.length;
			for (let i = docs.length - 1; i >= 0; i--) if (matches(docs[i], q)) docs.splice(i, 1);
			return { deletedCount: before - docs.length };
		},
		async countDocuments(q) { return docs.filter((x) => matches(x, q)).length; },
		find(q) { return { toArray: async () => docs.filter((x) => matches(x, q)).map((d) => ({ ...d })) }; },
	};
}

function makeDb() {
	const cols = {
		settings: makeCollection('settings'),
		signup_claims: makeCollection('signup_claims', ['payment_ref']),
		signup_promo_codes: makeCollection('signup_promo_codes'),
		signup_rate_limits: makeCollection('signup_rate_limits'),
		signup_names: makeCollection('signup_names'),
		signup_watch_state: makeCollection('signup_watch_state'),
		age_restrictions: makeCollection('age_restrictions'),
		user_login_token: makeCollection('user_login_token'),
	};
	return { cols, collection: (n) => cols[n] };
}

// ---- fixtures ------------------------------------------------------------------------------

const keysFor = (user, pass) => {
	const out = {};
	for (const role of ['owner', 'active', 'posting', 'memo']) out[role] = dhive.PrivateKey.fromLogin(user, pass, role).createPublic().toString();
	return out;
};
const KEYS = keysFor('newguy', 'P5Ksignuptestpassword');
const NOW = Date.parse('2026-11-01T12:00:00Z');
const DAY_MS_T = 24 * 60 * 60 * 1000;
const chainTs = (ms) => new Date(ms).toISOString().slice(0, 19); // Hive style, no Z

function isValidName(name) {
	if (typeof name !== 'string' || name.length < 3 || name.length > 16) return false;
	return name.split('.').every((seg) => /^[a-z][a-z0-9-]+[a-z0-9]$/.test(seg));
}
// Format-level stand-in for utils.parseSignupPublicKeys (its checksum and curve checks are
// covered in signup-create-with-keys.test.js); keeps this suite fast.
function parseKeys(keys) {
	if (!keys || typeof keys !== 'object') return null;
	const out = {};
	for (const role of ['owner', 'active', 'posting', 'memo']) {
		const k = Object.prototype.hasOwnProperty.call(keys, role) ? keys[role] : undefined;
		if (typeof k !== 'string' || !/^STM[1-9A-HJ-NP-Za-km-z]{50}$/.test(k)) return null;
		out[role] = k;
	}
	return new Set(Object.values(out)).size === 4 ? out : null;
}
// distinct, well-formed public key sets without deriving keys
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const fakeKeys = (n) => Object.fromEntries(Object.entries(KEYS).map(([role, k]) =>
	[role, k.slice(0, -2) + B58[Math.floor(n / B58.length) % B58.length] + B58[n % B58.length]]));

let db, chain, created, recorded, delegated, createOutcomes, app, svcNow, deps, historyCalls, nextIdx, svc;
let captchaCalls, captchaResult, conversions, clientIp, delegateOk, config;

/** Append a transfer to the signup account's history (indices only grow, like on chain). */
function pay({ memo, amount = '40.000 HIVE', to = 'actifit.signup', ageMs = 60 * 1000, from = 'payer' }) {
	const idx = nextIdx++;
	chain.history.push([idx, { trx_id: 'trx' + idx, timestamp: chainTs(svcNow - ageMs), op: ['transfer', { from, to, amount, memo }] }]);
	return 'trx' + idx;
}
function dust(n, { memo = 'spam', amount = '0.001 HBD', ageMs = 1000, distinct = false } = {}) {
	for (let i = 0; i < n; i++) {
		const idx = nextIdx++;
		const m = distinct ? 'signup:' + String(i).padStart(24, '0') : memo;
		chain.history.push([idx, { trx_id: 'd' + idx, timestamp: chainTs(svcNow - ageMs), op: ['transfer', { from: 'x', to: 'actifit.signup', amount, memo: m }] }]);
	}
}
const VALID_FLOOD_MEMO = 'signup:' + 'f'.repeat(24);

function build({ enabled = true, promo = false, cap, promoCap, extra = {} } = {}) {
	db = makeDb();
	// the campaign watcher (promo_watch.js) has just run, however far a test moves the clock
	db.cols.signup_watch_state.docs.push({ _id: 'promo_watch', at: new Date(NOW + 1000 * DAY_MS_T) });
	if (enabled !== null) {
		db.cols.settings.docs.push({ _id: 'signup_with_keys', enabled, promo_enabled: promo, ...extra,
			...(cap !== undefined ? { daily_cap: cap } : {}), ...(promoCap !== undefined ? { promo_daily_cap: promoCap } : {}) });
	}
	chain = { accounts: new Set(['referrer1', 'promoowner']), history: [] };
	created = []; recorded = []; delegated = []; createOutcomes = []; historyCalls = [];
	captchaCalls = []; conversions = []; clientIp = '1.2.3.4'; delegateOk = true;
	config = { signup_account: 'actifit.signup', account: 'actifit' };
	captchaResult = { ok: true, data: { success: true, score: 0.9, action: 'signup', hostname: 'actifit.io' }, codes: [] };
	svcNow = NOW; nextIdx = 0;
	deps = {
		getDb: () => db,
		getConfig: () => config,
		now: () => svcNow,
		hiveCall: async (method, params) => {
			if (method === 'get_accounts') return params[0].filter((n) => chain.accounts.has(n)).map((name) => ({ name }));
			if (method === 'get_account_history') {
				const [account, start, limit, filterLow] = params;
				historyCalls.push({ account, start, limit, filterLow });
				if (start !== -1 && start < limit - 1) throw new Error('hived: start must be >= limit - 1');
				const upto = start === -1 ? chain.history : chain.history.filter((e) => e[0] <= start);
				return upto.slice(-limit);
			}
			throw new Error('unexpected ' + method);
		},
		isValidName, parseKeys,
		createAccount: async (name, keys) => {
			created.push({ name, keys });
			const out = createOutcomes.length ? createOutcomes.shift() : 'created';
			if (typeof out === 'function') return out(name);
			if (out === 'created') chain.accounts.add(name);
			return { created: out === 'created', reason: out };
		},
		quoteAmount: async (cur) => (cur === 'HIVE' ? { amount: 40, live: true } : { amount: 2, live: true }),
		requiredAmount: async (cur) => (cur === 'HIVE' ? { amount: 36, live: true } : { amount: 1.8, live: true }),
		paidAfitReward: () => 50,
		promoAfitReward: (p) => p.reward || 0,
		delegate: async (name) => { delegated.push(name); return delegateOk; },
		recordSignup: async (s) => { recorded.push(s); return true; },
		verifyCaptcha: async (token) => { captchaCalls.push(token); return captchaResult; },
		onPromoCreated: async (ev) => { conversions.push(ev); },
	};
	app = express();
	app.use(express.json());
	// the routes read deps through this object, so tests can swap a dependency after build
	svc = swk.registerSignupWithKeysRoutes(app, new Proxy({}, { get: (_t, k) => deps[k] }), { ipOf: () => clientIp });
}

const base = (over = {}) => ({ new_account: 'newguy', keys: KEYS, referrer: 'referrer1', email: 'New@Example.com', sent_cur: 'HIVE', ...over });
const memoOf = (body) => swk.signupMemo({ ...body, email: (body.email || '').toLowerCase() });
const quote = (body) => request(app).post('/app/signupQuote').send(body);
const submit = (body) => request(app).post('/app/signupWithKeys').send({ memo: memoOf(body), ...body });
const claimOf = (body) => db.cols.signup_claims.docs.find((d) => d._id === memoOf(body));
const later = (ms = 11 * 1000) => { svcNow += ms; };

beforeEach(() => build());

// ---- memo ----------------------------------------------------------------------------------

describe('signupMemo', () => {
	it('is stable and changes with every field the signup depends on, promo code included', () => {
		const f = { new_account: 'newguy', keys: KEYS, referrer: 'a', email: 'b@c.de', sent_cur: 'HIVE', promo_code: '' };
		const m = swk.signupMemo(f);
		expect(m).toMatch(/^signup:[0-9a-f]{24}$/);
		expect(swk.signupMemo({ ...f })).toBe(m);
		for (const change of [{ new_account: 'newguy2' }, { keys: { ...KEYS, memo: fakeKeys(2).memo } }, { referrer: '' },
			{ email: '' }, { sent_cur: 'HBD' }, { promo_code: 'CODE1' }]) {
			expect(swk.signupMemo({ ...f, ...change })).not.toBe(m);
		}
	});
});

// ---- quote ---------------------------------------------------------------------------------

describe('POST /app/signupQuote', () => {
	it('is off without the settings doc, when disabled, and when the settings read fails', async () => {
		build({ enabled: null });
		expect((await quote(base())).status).toBe(503);
		build({ enabled: false });
		expect((await quote(base())).body).toEqual({ enabled: false, reason: 'signup_disabled' });
		build();
		db.cols.settings.findOne = async () => { throw new Error('db down'); };
		expect((await quote(base())).status).toBe(503);
	});

	it('quotes the memo, the amount in the chosen currency rounded up, the pay-to account and the reward', async () => {
		const res = await quote(base({ sent_cur: 'HBD' }));
		expect(res.status).toBe(200);
		expect(res.body).toEqual({
			enabled: true, reason: 'quoted', memo: memoOf(base({ sent_cur: 'HBD' })),
			amounts: { HBD: '2.000' }, signup_account: 'actifit.signup', afit_reward: 50,
		});
	});

	it.each(['new_pass', 'password', 'owner_key', 'wif'])('rejects a request carrying %s', async (field) => {
		const res = await quote({ ...base(), [field]: 'x' });
		expect(res.status).toBe(400);
		expect(res.body.reason).toBe('invalid_request');
	});

	it.each([
		['a bad username', { new_account: 'Bad_Name' }, 'invalid_username'],
		['an object username', { new_account: { $ne: null } }, 'invalid_username'],
		['a missing key', { keys: { owner: KEYS.owner } }, 'invalid_keys'],
		['a broken key', { keys: { ...KEYS, memo: 'STM123' } }, 'invalid_keys'],
		['a duplicate key', { keys: { ...KEYS, active: KEYS.owner } }, 'invalid_keys'],
		['the new account as referrer', { referrer: 'newguy' }, 'invalid_referrer'],
		['a bad email', { email: 'not-an-email' }, 'invalid_email'],
		['STEEM', { sent_cur: 'STEEM' }, 'invalid_currency'],
		['a promo code with symbols', { promo_code: 'a b$' }, 'promo_invalid'],
	])('rejects %s with 400', async (_l, over, reason) => {
		const res = await quote(base(over));
		expect(res.status).toBe(400);
		expect(res.body.reason).toBe(reason);
	});

	it('refuses a name that already exists, and a referrer that does not', async () => {
		chain.accounts.add('newguy');
		expect((await quote(base())).body.reason).toBe('username_taken');
		chain.accounts.delete('newguy');
		const res = await quote(base({ referrer: 'ghost' }));
		expect(res.status).toBe(400);
		expect(res.body.reason).toBe('invalid_referrer');
	});

	it('refuses to quote on a guessed price', async () => {
		deps.quoteAmount = async () => ({ amount: 40, live: false });
		const res = await quote(base());
		expect(res.status).toBe(503);
		expect(res.body.reason).toBe('price_unavailable');
	});

	it('reports a retryable server_error when the chain lookup fails', async () => {
		deps.hiveCall = async () => { throw new Error('node down'); };
		const res = await quote(base());
		expect(res.status).toBe(503);
		expect(res.body).toMatchObject({ reason: 'server_error', retryable: true });
	});

	it('stops quoting paid signups once the paid daily cap is used; promo signups do not count', async () => {
		build({ cap: 1 });
		db.cols.signup_claims.docs.push({ _id: 'p', path: 'promo', status: 'created', finalized_at: new Date(NOW - 1000) });
		expect((await quote(base())).status).toBe(200);
		db.cols.signup_claims.docs.push({ _id: 'x', path: 'paid', status: 'created', finalized_at: new Date(NOW - 1000) });
		expect((await quote(base())).status).toBe(503);
	});

	it('says promo_invalid while promo signups are off; otherwise quotes only the memo', async () => {
		expect((await quote(base({ promo_code: 'CODE1' }))).body).toEqual({ enabled: true, reason: 'promo_invalid' });
		build({ promo: true });
		const res = await quote(base({ promo_code: 'CODE1' }));
		expect(res.body).toEqual({ enabled: true, reason: 'quoted', memo: memoOf(base({ promo_code: 'CODE1' })) });
	});

	it('rate limits quotes per IP through a counter kept in the DB', async () => {
		let last;
		for (let i = 0; i < 31; i++) last = await quote(base());
		expect(last.status).toBe(429);
		expect(db.cols.signup_rate_limits.docs.some((d) => d._id.startsWith('quote:1.2.3.4:'))).toBe(true);
	}, 60000);
});

// ---- paid submit ---------------------------------------------------------------------------

describe('POST /app/signupWithKeys (paid)', () => {
	it('is off when disabled', async () => {
		build({ enabled: false });
		const res = await submit(base());
		expect(res.status).toBe(503);
		expect(res.body.reason).toBe('signup_disabled');
	});

	it('rejects a memo that does not match the details, writing nothing', async () => {
		const res = await request(app).post('/app/signupWithKeys').send({ ...base(), memo: 'signup:000000000000000000000000' });
		expect(res.status).toBe(400);
		expect(res.body.reason).toBe('memo_mismatch');
		expect(db.cols.signup_claims.docs).toHaveLength(0);
	});

	it('writes no claim for a name that is taken or a referrer that does not exist', async () => {
		chain.accounts.add('newguy');
		expect((await submit(base())).body.reason).toBe('username_taken');
		chain.accounts.delete('newguy');
		expect((await submit(base({ referrer: 'ghost' }))).body.reason).toBe('invalid_referrer');
		expect(db.cols.signup_claims.docs).toHaveLength(0);
	});

	it('returns payment_pending with retry_after until the payment is on chain, and leaves the claim open', async () => {
		const res = await submit(base());
		expect(res.body).toEqual({ accountCreated: false, paymentReceivedTx: '', reason: 'payment_pending', retryable: true, retry_after: 10 });
		expect(claimOf(base())).toMatchObject({ status: 'pending' });
		expect(claimOf(base()).expires_at).toBeInstanceOf(Date);
		expect(created).toHaveLength(0);
	});

	it('creates the account with exactly the submitted keys once the payment is found', async () => {
		const trx = pay({ memo: memoOf(base()) });
		const res = await submit(base());
		expect(res.body).toEqual({ accountCreated: true, paymentReceivedTx: trx, reason: 'created', retryable: false, event_id: memoOf(base()) });
		expect(created).toEqual([{ name: 'newguy', keys: KEYS }]);
		expect(recorded).toHaveLength(1);
		expect(recorded[0]).toMatchObject({
			new_account: 'newguy', referrer: 'referrer1', email: 'new@example.com', afit_reward: 50,
			confirming_tx: trx, verified_amount: 40, verified_currency: 'HIVE', promo: null,
		});
		expect(delegated).toEqual(['newguy']);
		const claim = claimOf(base());
		expect(claim).toMatchObject({ status: 'created', payment_trx_id: trx, payment_from: 'payer', verified_amount: 40,
			reward_amount: 50, reward_pending: false, delegated: true });
		expect(claim.lease_token).toBeUndefined();
		expect(claim.expires_at).toBeUndefined();
	});

	it('reads history with the transfer filter and pages that hived accepts', async () => {
		deps.historyPageSize = 50;
		pay({ memo: memoOf(base()), ageMs: 3600 * 1000 });
		dust(150);
		expect((await submit(base())).body.reason).toBe('created');
		expect(historyCalls.length).toBeGreaterThan(1);
		for (const c of historyCalls) {
			expect(c).toMatchObject({ account: 'actifit.signup', filterLow: 4 });
			if (c.start !== -1) expect(c.start).toBeGreaterThanOrEqual(c.limit - 1);
		}
	});

	it('does not re-read the chain for every submit (shared index, refreshed at most every 10 s)', async () => {
		await submit(base());
		const calls = historyCalls.length;
		await submit(base({ new_account: 'otherguy', keys: fakeKeys(1) }));
		expect(historyCalls.length).toBe(calls);
	});

	it('still finds a payment buried under a dust flood that arrived after the index was built', async () => {
		deps.historyPageSize = 10; // a refresh walks 20 pages = 200 entries, so 300 dust leaves a gap
		await submit(base()); // builds the index
		const trx = pay({ memo: memoOf(base()) });
		dust(300, { memo: VALID_FLOOD_MEMO, amount: '1.000 HIVE' });
		later();
		const res = await submit(base());
		expect(res.body).toMatchObject({ reason: 'created', paymentReceivedTx: trx });
	}, 60000);

	it('answers a repeat submit with already_created and creates or rewards nothing again', async () => {
		const trx = pay({ memo: memoOf(base()) });
		await submit(base());
		const res = await submit(base());
		expect(res.body).toMatchObject({ accountCreated: true, reason: 'already_created', paymentReceivedTx: trx });
		expect(created).toHaveLength(1);
		expect(recorded).toHaveLength(1);
	});

	it('checks one claim at most every 10 seconds', async () => {
		await submit(base());
		const checkedAt = claimOf(base()).last_checked_at;
		pay({ memo: memoOf(base()) });
		later(5000);
		expect((await submit(base())).body.reason).toBe('payment_pending');
		expect(created).toHaveLength(0);
		expect(claimOf(base()).last_checked_at).toEqual(checkedAt); // not even leased
		later(6000);
		later();
		expect((await submit(base())).body.reason).toBe('created');
	});

	it('returns payment_pending while another request holds the claim, and takes over an expired lease', async () => {
		pay({ memo: memoOf(base()) });
		await db.cols.signup_claims.insertOne({ _id: memoOf(base()), path: 'paid', status: 'processing', lease_token: 'other',
			lease_until: new Date(NOW + 60000), created_at: new Date(NOW) });
		expect((await submit(base())).body.reason).toBe('payment_pending');
		later(61000);
		expect((await submit(base())).body.reason).toBe('created');
	});

	it('does not let a stale request overwrite a claim another request finished', async () => {
		pay({ memo: memoOf(base()) });
		let releaseA;
		const gate = new Promise((r) => { releaseA = r; });
		// request A broadcasts (the account appears) but hangs past its lease
		createOutcomes.push(async (name) => { chain.accounts.add(name); await gate; return { reason: 'created' }; });
		const a = submit(base()).then((r) => r);
		for (let i = 0; i < 50 && created.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
		later(6 * 60 * 1000);
		// request B takes over, sees the account with our keys after our broadcast, finishes
		createOutcomes.push('exists_with_same_keys');
		const b = await submit(base());
		expect(b.body.reason).toBe('created');
		releaseA();
		await a;
		expect(claimOf(base()).status).toBe('created');
		expect(recorded).toHaveLength(1);
		expect(delegated).toHaveLength(1);
	});

	it.each([
		['too little', { amount: '10.000 HIVE' }],
		['the wrong currency', { amount: '40.000 HBD' }],
	])('reports payment_insufficient for %s and flags the claim for a refund', async (_l, over) => {
		const trx = pay({ memo: memoOf(base()), ...over });
		const res = await submit(base());
		expect(res.body).toMatchObject({ reason: 'payment_insufficient', retryable: false, accountCreated: false });
		expect(created).toHaveLength(0);
		expect(claimOf(base())).toMatchObject({ status: 'pending', insufficient_trx_id: trx, needs_refund: true });
		expect(claimOf(base()).expires_at).toBeUndefined();
	});

	it('does not re-flag the same underpayment when the app checks again, but flags a failure', async () => {
		pay({ memo: memoOf(base()), amount: '10.000 HIVE' });
		await submit(base());
		const first = claimOf(base()).refund_flagged_at;
		expect(first).toBeInstanceOf(Date);
		const mailed = new Date(svcNow);
		claimOf(base()).watch_refund_at = mailed; // the watcher mailed the underpayment
		later();
		expect((await submit(base())).body.reason).toBe('payment_insufficient'); // same transfer, checked again
		expect(claimOf(base()).watch_refund_at).toEqual(mailed);
		expect(claimOf(base()).refund_flagged_at).toEqual(first);
		pay({ memo: memoOf(base()) });
		createOutcomes.push('username_taken');
		later();
		expect((await submit(base())).body.reason).toBe('username_taken'); // now the full payment is owed back too
		expect(claimOf(base())).toMatchObject({ status: 'failed', needs_refund: true });
		expect(claimOf(base()).watch_refund_at).toBeUndefined();
		expect(claimOf(base()).refund_flagged_at.getTime()).toBeGreaterThan(first.getTime());
	});

	it('a top-up after an underpayment keeps the refund flag without a second alert', async () => {
		pay({ memo: memoOf(base()), amount: '10.000 HIVE' });
		await submit(base());
		const first = claimOf(base()).refund_flagged_at;
		const mailed = new Date(svcNow);
		claimOf(base()).watch_refund_at = mailed;
		pay({ memo: memoOf(base()) });
		later();
		expect((await submit(base())).body.reason).toBe('created');
		expect(claimOf(base())).toMatchObject({ needs_refund: true });
		expect(claimOf(base()).extra_transfers).toHaveLength(1);
		expect(claimOf(base()).paid_at).toBeInstanceOf(Date);
		// the underpayment was already reported: no new alert for it
		expect(claimOf(base()).watch_refund_at).toEqual(mailed);
		expect(claimOf(base()).refund_flagged_at).toEqual(first);
	});

	it('clears the watcher mark when the payment brings a transfer not yet flagged', async () => {
		pay({ memo: memoOf(base()), amount: '10.000 HIVE' });
		await submit(base());
		const first = claimOf(base()).refund_flagged_at;
		claimOf(base()).watch_refund_at = new Date(svcNow);
		pay({ memo: memoOf(base()) });
		pay({ memo: memoOf(base()) }); // a duplicate full payment, owed back too
		later();
		expect((await submit(base())).body.reason).toBe('created');
		expect(claimOf(base()).extra_transfers).toHaveLength(2);
		expect(claimOf(base()).watch_refund_at).toBeUndefined();
		expect(claimOf(base()).refund_flagged_at.getTime()).toBeGreaterThan(first.getTime());
	});

	it('keeps the refund flag when the underpayment aged out of the index before the full payment', async () => {
		pay({ memo: memoOf(base()), amount: '10.000 HIVE' });
		await submit(base());
		const first = claimOf(base()).refund_flagged_at;
		const mailed = new Date(svcNow);
		claimOf(base()).watch_refund_at = mailed;
		later(15 * 24 * 3600 * 1000);
		pay({ memo: memoOf(base()) });
		later();
		expect((await submit(base())).body.reason).toBe('created');
		expect(claimOf(base()).extra_transfers).toEqual([]);
		expect(claimOf(base())).toMatchObject({ needs_refund: true });
		// nothing new is owed: no repeat alert
		expect(claimOf(base()).refund_flagged_at).toEqual(first);
		expect(claimOf(base()).watch_refund_at).toEqual(mailed);
	});

	it('completes an underpaid claim when a full transfer follows', async () => {
		pay({ memo: memoOf(base()), amount: '10.000 HIVE' });
		await submit(base());
		pay({ memo: memoOf(base()) });
		later();
		expect((await submit(base())).body.reason).toBe('created');
		// the short transfer still has to go back
		expect(claimOf(base())).toMatchObject({ needs_refund: true });
		expect(claimOf(base()).extra_transfers).toHaveLength(1);
	});

	it('never judges a payment against a guessed price', async () => {
		pay({ memo: memoOf(base()) });
		deps.requiredAmount = async () => ({ amount: 360, live: false });
		const res = await submit(base());
		expect(res.body).toMatchObject({ reason: 'server_error', retryable: true });
		expect(claimOf(base()).status).toBe('pending');
	});

	it('ignores transfers outside the window, dust, or to another account', async () => {
		pay({ memo: memoOf(base()), ageMs: 8 * 24 * 3600 * 1000 });
		pay({ memo: memoOf(base()), amount: '0.050 HIVE' }); // below the dust floor
		pay({ memo: memoOf(base()), to: 'someone' });
		expect((await submit(base())).body.reason).toBe('payment_pending');
	});

	it('counts the 7 day window from when the claim was made, not from now', async () => {
		await submit(base()); // claim made now
		pay({ memo: memoOf(base()), ageMs: 60 * 1000 });
		later(8 * 24 * 3600 * 1000); // submitted again 8 days later
		expect((await submit(base())).body.reason).toBe('created');
	});

	it('does not treat an existing account with these keys as ours when we never saw the name free', async () => {
		// keys are public: an account with these keys appears after a refusal that broadcast nothing
		pay({ memo: memoOf(base()) });
		createOutcomes.push('node_down');
		expect((await submit(base())).body).toMatchObject({ reason: 'server_error', retryable: true });
		expect(claimOf(base()).broadcast_attempted).toBe(false);
		chain.accounts.add('newguy');
		later();
		const res = await submit(base());
		expect(res.body).toMatchObject({ reason: 'username_taken', accountCreated: false });
		expect(claimOf(base())).toMatchObject({ status: 'failed', needs_refund: true });
		expect(recorded).toHaveLength(0);
	});

	it("another account's row is a failed lookup, never a taken name: before payment it asks to retry, a paid claim stays open", async () => {
		const hive = deps.hiveCall;
		let wrongFrom = 1; // the account lookup from which the node answers another account
		let lookups = 0;
		deps.hiveCall = async (m, p) => (m === 'get_accounts' && ++lookups >= wrongFrom ? [{ name: 'other' }] : hive(m, p));
		expect((await quote(base())).body).toMatchObject({ reason: 'server_error', retryable: true });
		pay({ memo: memoOf(base()) });
		expect((await submit(base())).body).toMatchObject({ reason: 'server_error', retryable: true });
		expect(claimOf(base())).toBeUndefined();
		lookups = 0;
		wrongFrom = 3; // right for the name and the referrer before the claim, wrong once it is paid
		expect((await submit(base())).body).toMatchObject({ reason: 'server_error', retryable: true });
		expect(claimOf(base())).toMatchObject({ status: 'pending' });
		expect(claimOf(base()).needs_refund).not.toBe(true);
		expect(created).toHaveLength(0);
		deps.hiveCall = hive;
		later();
		expect((await submit(base())).body.reason).toBe('created');
	});

	it('finishes a signup whose broadcast result was unknown, on retry', async () => {
		pay({ memo: memoOf(base()) });
		createOutcomes.push(async (name) => { chain.accounts.add(name); return { reason: 'creation_failed' }; }, 'exists_with_same_keys');
		const first = await submit(base());
		expect(first.body).toMatchObject({ reason: 'creation_failed', retryable: true });
		expect(claimOf(base())).toMatchObject({ status: 'pending', broadcast_attempted: true });
		later();
		const second = await submit(base());
		expect(second.body).toMatchObject({ reason: 'created', accountCreated: true });
		expect(recorded).toHaveLength(1);
	});

	it('fails for good, flagged for a refund, when the name was taken by someone else', async () => {
		pay({ memo: memoOf(base()) });
		createOutcomes.push('username_taken');
		expect((await submit(base())).body).toMatchObject({ reason: 'username_taken', retryable: false });
		expect(claimOf(base())).toMatchObject({ status: 'failed', failure_reason: 'username_taken', needs_refund: true });
		later();
		expect((await submit(base())).body.reason).toBe('username_taken');
		expect(created).toHaveLength(1);
	});

	it.each([
		['no_account_token', 'creation_failed'],
		['node_down', 'server_error'],
	])('keeps the claim open and retryable on %s, then finishes', async (outcome, reason) => {
		pay({ memo: memoOf(base()) });
		createOutcomes.push(outcome);
		expect((await submit(base())).body).toMatchObject({ reason, retryable: true, retry_after: 10 });
		expect(claimOf(base())).toMatchObject({ status: 'pending', broadcast_attempted: false });
		expect(recorded).toHaveLength(0);
		later();
		expect((await submit(base())).body.reason).toBe('created');
	});

	it('returns a retryable server_error when createAccount throws', async () => {
		pay({ memo: memoOf(base()) });
		createOutcomes.push(async () => { throw new Error('boom'); });
		const res = await submit(base());
		expect(res.status).toBe(500);
		expect(res.body).toMatchObject({ reason: 'server_error', retryable: true });
		expect(claimOf(base()).status).toBe('pending');
	});

	it('records the signup with 0 and flags the reward when the reward amount is unavailable', async () => {
		pay({ memo: memoOf(base()) });
		deps.paidAfitReward = () => 0;
		expect((await submit(base())).body.reason).toBe('created');
		expect(recorded).toHaveLength(1);
		expect(recorded[0]).toMatchObject({ afit_reward: 0, referrer: 'referrer1' });
		expect(claimOf(base())).toMatchObject({ status: 'created', reward_pending: true, reward_amount: 0 });
	});

	it.each([
		['returns false', async () => false],
		['throws', async () => { throw new Error('calcRank failed'); }],
	])('finishes the account and flags the reward when recordSignup %s', async (_l, fn) => {
		pay({ memo: memoOf(base()) });
		deps.recordSignup = fn;
		expect((await submit(base())).body.reason).toBe('created');
		expect(claimOf(base())).toMatchObject({ status: 'created', reward_pending: true });
	});

	it('still finishes when the delegation fails', async () => {
		pay({ memo: memoOf(base()) });
		deps.delegate = async () => { throw new Error('rc'); };
		expect((await submit(base())).body.reason).toBe('created');
		expect(claimOf(base())).toMatchObject({ status: 'created' });
		expect(claimOf(base()).delegated).toBeUndefined();
	});

	it('lets only one claim per name broadcast; the other is refused and flagged for a refund', async () => {
		const other = base({ referrer: '' }); // same name and keys, different referrer: another memo
		pay({ memo: memoOf(base()) });
		pay({ memo: memoOf(other) });
		let releaseA;
		const gate = new Promise((r) => { releaseA = r; });
		createOutcomes.push(async (name) => { await gate; chain.accounts.add(name); return { reason: 'created' }; });
		const a = submit(base()).then((x) => x);
		for (let i = 0; i < 50 && created.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
		const b = await submit(other); // name still free on chain, but A holds the name
		expect(b.body).toMatchObject({ reason: 'username_taken', accountCreated: false });
		expect(claimOf(other)).toMatchObject({ status: 'failed', needs_refund: true });
		releaseA();
		expect((await a).body.reason).toBe('created');
		expect(created).toHaveLength(1);
		expect(recorded).toHaveLength(1);
	});

	it('frees the name when the broadcast was refused, so a retry can take it', async () => {
		pay({ memo: memoOf(base()) });
		createOutcomes.push('no_account_token');
		await submit(base());
		expect(db.cols.signup_names.docs).toHaveLength(0);
		later();
		expect((await submit(base())).body.reason).toBe('created');
		expect(db.cols.signup_names.docs).toEqual([expect.objectContaining({ _id: 'newguy', memo: memoOf(base()) })]);
	});

	it('keeps at most 10 transfers per memo', async () => {
		for (let i = 0; i < 12; i++) pay({ memo: memoOf(base()), amount: '2.000 HIVE' });
		pay({ memo: memoOf(base()) }); // the 13th, a full payment, is beyond the cap
		const res = await submit(base());
		expect(res.body.reason).toBe('payment_insufficient');
		expect(svc._transfers().transfersFor(memoOf(base()))).toHaveLength(10);
	});

	it('does not skip a payment when the index is full: it keeps a gap and reads it once there is room', async () => {
		deps.indexMaxEntries = 5;
		deps.historyPageSize = 3;
		const trx = pay({ memo: memoOf(base()) });
		// five newer flood transfers that will age out of the index first
		dust(5, { amount: '1.000 HIVE', distinct: true, ageMs: 14 * 24 * 3600 * 1000 - 60 * 1000 });
		expect((await submit(base())).body.reason).toBe('payment_pending');
		expect(svc._transfers()._state().gaps).toHaveLength(1);
		later(2 * 60 * 1000); // the flood is now past retention and gets pruned
		const res = await submit(base());
		expect(res.body).toMatchObject({ reason: 'created', paymentReceivedTx: trx });
		expect(svc._transfers()._state().gaps).toHaveLength(0);
	});

	it('treats a bad history reply as an error, not as the end of history', async () => {
		pay({ memo: memoOf(base()) });
		const real = deps.hiveCall;
		deps.hiveCall = async (m, p) => (m === 'get_account_history' ? null : real(m, p));
		const res = await submit(base());
		expect(res.status).toBe(500);
		expect(res.body).toMatchObject({ reason: 'server_error', retryable: true });
		expect(svc._transfers()._state().high).toBeNull();
		deps.hiveCall = real;
		later();
		expect((await submit(base())).body.reason).toBe('created');
	});

	it('runs a single first scan for concurrent cold submits', async () => {
		await Promise.all([submit(base()), submit(base({ new_account: 'otherguy', keys: fakeKeys(3) }))]);
		expect(historyCalls.filter((c) => c.start === -1)).toHaveLength(1);
	});

	it('works with an account that has no history yet', async () => {
		expect((await submit(base())).body.reason).toBe('payment_pending');
		expect(svc._transfers()._state().high).toBe(-1);
		pay({ memo: memoOf(base()) });
		later();
		expect((await submit(base())).body.reason).toBe('created');
	});

	it('drops transfers older than the index retention', async () => {
		pay({ memo: memoOf(base()), ageMs: 15 * 24 * 3600 * 1000 });
		expect((await submit(base())).body.reason).toBe('payment_pending');
		expect(svc._transfers()._state().size).toBe(0);
	});

	it('refuses to quote an amount below the dust floor', async () => {
		deps.quoteAmount = async () => ({ amount: 0.1, live: true }); // 0.09 after tolerance < 0.1 HIVE
		expect((await quote(base())).body.reason).toBe('price_unavailable');
	});

	it('keeps a gap when a later walk in the same refresh fails', async () => {
		deps.historyPageSize = 3;
		await submit(base({ new_account: 'warmup', keys: fakeKeys(5) })); // builds the (empty) index
		const trx = pay({ memo: memoOf(base()) });
		dust(100); // more than one refresh's head walk (20 pages x 3)
		const real = deps.hiveCall;
		let calls = 0;
		deps.hiveCall = async (m, p) => {
			if (m === 'get_account_history' && ++calls === 21) throw new Error('node blip'); // first gap walk
			return real(m, p);
		};
		later();
		expect((await submit(base())).status).toBe(500);
		expect(svc._transfers()._state().gaps).toHaveLength(1);
		deps.hiveCall = real;
		later();
		const res = await submit(base());
		expect(res.body).toMatchObject({ reason: 'created', paymentReceivedTx: trx });
	});

	it('takes over a stale name reservation whose claim is gone, but not a fresh one', async () => {
		pay({ memo: memoOf(base()) });
		db.cols.signup_names.docs.push({ _id: 'newguy', memo: 'signup:' + 'a'.repeat(24), at: new Date(NOW - 10 * 60 * 1000) });
		expect((await submit(base())).body.reason).toBe('username_taken');
		build();
		pay({ memo: memoOf(base()) });
		db.cols.signup_names.docs.push({ _id: 'newguy', memo: 'signup:' + 'a'.repeat(24), at: new Date(NOW - 2 * 3600 * 1000) });
		expect((await submit(base())).body.reason).toBe('created');
		expect(db.cols.signup_names.docs[0]).toMatchObject({ memo: memoOf(base()), took_over_from: 'signup:' + 'a'.repeat(24) });
	});

	it('counts staleness from the last broadcast by the holder, not its first reservation', async () => {
		const h = base({ referrer: '' }); // the holder: same name, another memo
		db.cols.signup_claims.docs.push({ _id: memoOf(h), path: 'paid', new_account: 'newguy', status: 'pending', broadcast_attempted: true,
			payment_trx_id: 'tH', verified_amount: 40, verified_currency: 'HIVE', created_at: new Date(NOW - 3 * 3600 * 1000) });
		db.cols.signup_names.docs.push({ _id: 'newguy', memo: memoOf(h), at: new Date(NOW - 2 * 3600 * 1000) });
		createOutcomes.push('creation_failed'); // the holder retries now and broadcasts again (outcome unknown)
		expect((await submit(h)).body.reason).toBe('creation_failed');
		pay({ memo: memoOf(base()) });
		later(1000);
		expect((await submit(base())).body.reason).toBe('username_taken'); // too soon after that broadcast
		expect(db.cols.signup_names.docs[0].memo).toBe(memoOf(h));
	});

	it('does not take over a reservation whose claim is still processing', async () => {
		pay({ memo: memoOf(base()) });
		const old = 'signup:' + 'b'.repeat(24);
		db.cols.signup_claims.docs.push({ _id: old, path: 'paid', status: 'processing', lease_until: new Date(NOW + 60000) });
		db.cols.signup_names.docs.push({ _id: 'newguy', memo: old, at: new Date(NOW - 2 * 3600 * 1000) });
		expect((await submit(base())).body.reason).toBe('username_taken');
	});

	it('does not let the old holder count the account after its reservation was taken over', async () => {
		const a = base({ referrer: '' }); // same name and keys, another memo
		db.cols.signup_claims.docs.push({ _id: memoOf(a), path: 'paid', new_account: 'newguy', status: 'pending', broadcast_attempted: true,
			payment_trx_id: 'tA', verified_amount: 40, verified_currency: 'HIVE', created_at: new Date(NOW - 3 * 3600 * 1000) });
		db.cols.signup_names.docs.push({ _id: 'newguy', memo: memoOf(a), at: new Date(NOW - 2 * 3600 * 1000) });
		pay({ memo: memoOf(base()) });
		expect((await submit(base())).body.reason).toBe('created'); // takes over the stale reservation
		createOutcomes.push('exists_with_same_keys');
		const res = await submit(a);
		expect(res.body).toMatchObject({ reason: 'username_taken', accountCreated: false });
		expect(recorded).toHaveLength(1);
	});

	it('honours a paid submit even when the daily cap is used', async () => {
		build({ cap: 0 });
		pay({ memo: memoOf(base()) });
		expect((await submit(base())).body.reason).toBe('created');
	});

	it('rate limits new claims per IP, but not checks on an existing claim', async () => {
		const users = Array.from({ length: 21 }, (_, i) => base({ new_account: 'user' + String.fromCharCode(97 + i) + 'x', keys: fakeKeys(10 + i) }));
		for (let i = 0; i < 20; i++) expect((await submit(users[i])).status).toBe(200);
		expect((await submit(users[20])).status).toBe(429);
		later();
		expect((await submit(users[0])).status).toBe(200);
	}, 60000);
});

// ---- promo submit --------------------------------------------------------------------------

describe('POST /app/signupWithKeys (promo)', () => {
	const promoBody = (over = {}) => base({ promo_code: 'CODE1', referrer: 'referrer1', captcha_token: 'tok', ...over });
	const addPromo = (over = {}) => db.cols.signup_promo_codes.docs.push({ _id: 'p1', code: 'CODE1', entries: 2,
		assigned_user: 'promoowner', source: 'partner', signup_reward: true, referrer_reward: true, delegation: false, reward: 25, ...over });
	const promo = () => db.cols.signup_promo_codes.docs[0];

	it('is refused while promo signups are off, without touching the code', async () => {
		addPromo();
		expect((await submit(promoBody())).body.reason).toBe('promo_invalid');
		expect(promo().entries).toBe(2);
	});

	it('creates the account, uses one entry, and credits the promo owner, not the client referrer', async () => {
		build({ promo: true }); addPromo();
		const res = await submit(promoBody());
		expect(res.body).toMatchObject({ accountCreated: true, reason: 'created' });
		expect(promo().entries).toBe(1);
		expect(recorded[0]).toMatchObject({ referrer: 'promoowner', afit_reward: 25, verified_amount: 0, signup_reward: true });
		expect(delegated).toEqual([]);
		expect((await submit(promoBody())).body.reason).toBe('already_created');
		expect(promo().entries).toBe(1);
	});

	it('does not lock the details after a wrong code: the right code still works', async () => {
		build({ promo: true }); addPromo();
		expect((await submit(promoBody({ promo_code: 'TYPO' }))).body.reason).toBe('promo_invalid');
		expect(db.cols.signup_claims.docs).toHaveLength(0);
		expect((await submit(promoBody())).body.reason).toBe('created');
	});

	it('lets the user pay instead after a wrong code', async () => {
		build({ promo: true }); addPromo();
		await submit(promoBody({ promo_code: 'TYPO' }));
		pay({ memo: memoOf(base()) });
		expect((await submit(base())).body.reason).toBe('created');
	});

	it('refuses an expired code without using it, and accepts one that has not expired', async () => {
		build({ promo: true }); addPromo({ expires_at: new Date(svcNow - 1000) });
		expect((await submit(promoBody())).body.reason).toBe('promo_invalid');
		expect(promo().entries).toBe(2);
		expect(created).toHaveLength(0);
		promo().expires_at = new Date(svcNow + 60 * 60 * 1000);
		expect((await submit(promoBody())).body.reason).toBe('created');
		expect(promo().entries).toBe(1);
	});

	it('reports promo_invalid for an unknown or used-up code', async () => {
		build({ promo: true }); addPromo({ entries: 0 });
		expect((await submit(promoBody())).body.reason).toBe('promo_invalid');
		expect((await submit(promoBody({ promo_code: 'NOPE' }))).body.reason).toBe('promo_invalid');
		expect(created).toHaveLength(0);
	});

	it.each([
		['this IP made 10 wrong guesses', 'promo_fail:1.2.3.4:', 10],
		['everyone made 300 wrong guesses', 'promo_fail_all:', 300],
	])('locks promo signups for the hour when %s', async (_l, prefix, n) => {
		build({ promo: true }); addPromo();
		db.cols.signup_rate_limits.docs.push({ _id: prefix + Math.floor(NOW / 3600000), n });
		expect((await submit(promoBody())).body.reason).toBe('promo_invalid');
		expect((await quote(promoBody())).body.reason).toBe('promo_invalid');
		expect(promo().entries).toBe(2);
	});

	it('does not lock other IPs below the global limit', async () => {
		build({ promo: true }); addPromo();
		db.cols.signup_rate_limits.docs.push({ _id: 'promo_fail:9.9.9.9:' + Math.floor(NOW / 3600000), n: 50 });
		db.cols.signup_rate_limits.docs.push({ _id: 'promo_fail_all:' + Math.floor(NOW / 3600000), n: 299 });
		expect((await submit(promoBody())).body.reason).toBe('created');
	});

	it('counts a wrong code against the IP and the global total', async () => {
		build({ promo: true }); addPromo();
		await submit(promoBody({ promo_code: 'TYPO' }));
		const byId = (p) => db.cols.signup_rate_limits.docs.find((d) => d._id.startsWith(p));
		expect(byId('promo_fail:1.2.3.4:').n).toBe(1);
		expect(byId('promo_fail_all:').n).toBe(1);
	});

	it('gives the entry back when nothing was broadcast', async () => {
		build({ promo: true }); addPromo();
		createOutcomes.push('username_taken');
		expect((await submit(promoBody())).body.reason).toBe('username_taken');
		expect(promo().entries).toBe(2);
	});

	it('never redeems a code from the retired earned-links route (assigned, no source), and does not count it as a guess', async () => {
		build({ promo: true }); addPromo({ source: undefined });
		delete promo().source;
		expect((await submit(promoBody())).body.reason).toBe('promo_invalid');
		expect(promo().entries).toBe(2);
		expect(created).toHaveLength(0);
		expect(db.cols.signup_rate_limits.docs.find((d) => d._id.startsWith('promo_fail'))).toBeUndefined();
	});

	it('still redeems moderator codes (no assigned_user)', async () => {
		build({ promo: true }); addPromo({ assigned_user: undefined, source: 'moderator', referrer_reward: false });
		delete promo().assigned_user;
		expect((await submit(promoBody())).body.reason).toBe('created');
		expect(recorded[0].referrer).toBe('');
	});

	describe('earned codes', () => {
		let guard;
		const addEarned = (over = {}) => addPromo({ source: 'earned', referrer_reward: false, ...over });
		const withGuard = (g = {}) => {
			guard = { checks: [], reserved: [], released: [],
				check: async (promoDoc) => { guard.checks.push(promoDoc.assigned_user); return g.why || null; },
				reserve: async (owner) => { guard.reserved.push(owner); return g.full ? { ok: false } : { ok: true, keys: ['day:x', 'owner:' + owner + ':x'] }; },
				release: async (keys) => { guard.released.push(...keys); } };
			deps.earned = guard;
		};

		it('are refused when the redemption guard is missing (fails closed)', async () => {
			build({ promo: true }); addEarned();
			expect((await submit(promoBody())).body.reason).toBe('promo_invalid');
			expect(promo().entries).toBe(2);
		});

		it.each(['earned_disabled', 'owner_banned', 'owner_blocked'])('are refused when the guard says %s, without using an entry', async (why) => {
			build({ promo: true }); addEarned(); withGuard({ why });
			expect((await submit(promoBody())).body.reason).toBe('promo_invalid');
			expect(promo().entries).toBe(2);
			expect(guard.reserved).toHaveLength(0);
		});

		it('wait for tomorrow when the earned caps are used', async () => {
			build({ promo: true }); addEarned(); withGuard({ full: true });
			expect((await submit(promoBody())).body).toMatchObject({ reason: 'signup_disabled', retryable: true });
			expect(promo().entries).toBe(2);
		});

		it('have their own caps: a full moderator promo cap does not stop them, and they do not count against it', async () => {
			build({ promo: true, promoCap: 1 }); addEarned(); withGuard();
			db.cols.signup_claims.docs.push({ _id: 'm', path: 'promo', status: 'created', finalized_at: new Date(NOW - 1000) });
			expect((await submit(promoBody())).body.reason).toBe('created');
			expect(claimOf(promoBody())).toMatchObject({ promo_source: 'earned', earned_slots: ['day:x', 'owner:promoowner:x'] });
			// the moderator cap (1) is reached by the moderator claim alone, not by the earned one
			db.cols.signup_claims.docs.splice(db.cols.signup_claims.docs.findIndex((d) => d._id === 'm'), 1);
			db.cols.signup_promo_codes.docs.push({ _id: 'p2', code: 'MOD1', entries: 1, source: 'moderator', signup_reward: true, reward: 5 });
			expect((await submit(promoBody({ promo_code: 'MOD1', new_account: 'newgal' }))).body.reason).toBe('created');
		});

		it('do not make their owner the referrer unless the code carries the referrer reward', async () => {
			build({ promo: true }); addEarned(); withGuard();
			await submit(promoBody());
			expect(recorded[0]).toMatchObject({ referrer: '', earned_code_owner: 'promoowner', referrer_reward: false });
			build({ promo: true }); addEarned({ referrer_reward: true }); withGuard();
			await submit(promoBody());
			expect(recorded[0]).toMatchObject({ referrer: 'promoowner', earned_code_owner: 'promoowner', referrer_reward: true });
		});

		it('give the cap slots back when nothing was broadcast, and take none for a used-up code', async () => {
			build({ promo: true }); addEarned(); withGuard();
			createOutcomes.push('username_taken');
			expect((await submit(promoBody())).body.reason).toBe('username_taken');
			expect(guard.released).toEqual(['day:x', 'owner:promoowner:x']);
			build({ promo: true }); addEarned({ entries: 0 }); withGuard();
			expect((await submit(promoBody())).body.reason).toBe('promo_invalid');
			expect(guard.reserved).toEqual([]);
		});
	});

	it('keeps the entry held when the broadcast result is unknown, and finishes on retry without a second entry', async () => {
		build({ promo: true }); addPromo();
		createOutcomes.push(async (name) => { chain.accounts.add(name); return { reason: 'creation_failed' }; }, 'exists_with_same_keys');
		expect((await submit(promoBody())).body).toMatchObject({ reason: 'creation_failed', retryable: true });
		expect(promo().entries).toBe(1);
		later();
		expect((await submit(promoBody())).body.reason).toBe('created');
		expect(promo().entries).toBe(1);
		expect(recorded).toHaveLength(1);
	});

	it('restores the entry exactly once and stays retryable when no account token is left', async () => {
		build({ promo: true }); addPromo();
		createOutcomes.push('no_account_token');
		expect((await submit(promoBody())).body).toMatchObject({ reason: 'creation_failed', retryable: true });
		expect(promo().entries).toBe(2);
		expect(claimOf(promoBody()).promo_id).toBeUndefined();
		expect(claimOf(promoBody()).expires_at).toBeInstanceOf(Date); // can expire again
		later();
		expect((await submit(promoBody())).body.reason).toBe('created');
		expect(promo().entries).toBe(1);
	});

	it.each([['no_account_token', 'creation_failed'], ['node_down', 'server_error']])(
		'keeps the entry when an earlier try did broadcast and this one says %s, then finishes with it', async (outcome, reason) => {
			build({ promo: true }); addPromo();
			createOutcomes.push('creation_failed', outcome);
			expect((await submit(promoBody())).body.reason).toBe('creation_failed');
			later();
			expect((await submit(promoBody())).body).toMatchObject({ reason, retryable: true });
			expect(promo().entries).toBe(1);
			expect(claimOf(promoBody())).toMatchObject({ status: 'pending', broadcast_attempted: true });
			expect(claimOf(promoBody()).promo_id).toBeDefined();
			later();
			expect((await submit(promoBody())).body.reason).toBe('created');
			expect(promo().entries).toBe(1);
			expect(recorded).toHaveLength(1);
		});

	it('does not let a stale request give back an entry another request used', async () => {
		build({ promo: true }); addPromo();
		let releaseA;
		const gate = new Promise((r) => { releaseA = r; });
		// A holds the entry, then hangs past its lease and finally reports a refusal
		createOutcomes.push(async () => { await gate; return { reason: 'node_down' }; });
		const a = submit(promoBody()).then((x) => x);
		for (let i = 0; i < 50 && created.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
		later(6 * 60 * 1000);
		expect((await submit(promoBody())).body.reason).toBe('created'); // B uses the held entry
		releaseA();
		await a;
		expect(promo().entries).toBe(1);
		expect(claimOf(promoBody()).status).toBe('created');
	});

	it('stops promo signups once the promo daily cap is used', async () => {
		build({ promo: true, promoCap: 1 }); addPromo();
		db.cols.signup_claims.docs.push({ _id: 'x', path: 'promo', status: 'created', finalized_at: new Date(NOW - 1000) });
		expect((await submit(promoBody())).body).toMatchObject({ reason: 'signup_disabled', retryable: true });
		expect(promo().entries).toBe(2);
	});

	// ---- campaign limits (captcha, per-IP cap, per-code daily cap) --------------------------

	const addCamp = (over = {}) => addPromo({ source: 'campaign', campaign: 'hs_meta_jan', ...over });
	const ipUsed = (ip = '1.2.3.4') => db.cols.signup_rate_limits.docs.filter((d) => d._id.startsWith('promo_ip:' + ip + ':')).reduce((n, d) => n + d.n, 0);
	const dayUsed = () => db.cols.signup_rate_limits.docs.filter((d) => d._id.startsWith('promo_code_day:')).reduce((n, d) => n + d.n, 0);

	describe('reCAPTCHA', () => {
		it('refuses a promo submit without a token before anything is used, and lets a fresh try through', async () => {
			build({ promo: true }); addCamp();
			expect((await submit(promoBody({ captcha_token: undefined }))).body).toMatchObject({ reason: 'captcha_required', accountCreated: false });
			expect(captchaCalls).toHaveLength(0);
			expect(promo().entries).toBe(2);
			expect(ipUsed()).toBe(0);
			expect(db.cols.signup_claims.docs).toHaveLength(0);
			expect((await submit(promoBody())).body.reason).toBe('created');
			expect(captchaCalls).toEqual(['tok']);
		});

		it.each([
			['a rejected token', { ok: false, data: { success: false, 'error-codes': ['timeout-or-duplicate'] }, codes: ['timeout-or-duplicate'] }],
			['a low score', { ok: true, data: { success: true, score: 0.3, action: 'signup' }, codes: [] }],
			['no score', { ok: true, data: { success: true, action: 'signup' }, codes: [] }],
			['another action', { ok: true, data: { success: true, score: 0.9, action: 'login', hostname: 'actifit.io' }, codes: [] }],
			['a token from another site', { ok: true, data: { success: true, score: 0.9, action: 'signup', hostname: 'evil.example' }, codes: [] }],
			['no hostname', { ok: true, data: { success: true, score: 0.9, action: 'signup' }, codes: [] }],
			['browser-error (captcha could not run)', { ok: false, data: { success: false, 'error-codes': ['browser-error'] }, codes: ['browser-error'] }],
		])('answers captcha_failed for %s, without using an entry or a slot', async (_l, result) => {
			build({ promo: true }); addCamp(); captchaResult = result;
			expect((await submit(promoBody())).body).toMatchObject({ reason: 'captcha_failed', retryable: false });
			expect(promo().entries).toBe(2);
			expect(ipUsed()).toBe(0);
			expect(created).toHaveLength(0);
		});

		it('fails closed (retryable) when Google is unreachable, the check throws, or no verifier is wired', async () => {
			build({ promo: true }); addCamp(); captchaResult = { ok: false, unreachable: true, codes: [] };
			expect((await submit(promoBody())).body).toMatchObject({ reason: 'captcha_unavailable', retryable: true });
			deps.verifyCaptcha = async () => { throw new Error('boom'); };
			expect((await submit(promoBody())).body.reason).toBe('captcha_unavailable');
			deps.verifyCaptcha = undefined;
			expect((await submit(promoBody())).body.reason).toBe('captcha_unavailable');
			expect(promo().entries).toBe(2);
		});

		it('uses promo_captcha_min_score from the settings doc', async () => {
			build({ promo: true, extra: { promo_captcha_min_score: 0.2 } }); addCamp();
			captchaResult = { ok: true, data: { success: true, score: 0.3, action: 'signup', hostname: 'actifit.io' }, codes: [] };
			expect((await submit(promoBody())).body.reason).toBe('created');
		});

		it('is not asked for when promo_captcha_required is false', async () => {
			build({ promo: true, extra: { promo_captcha_required: false } }); addCamp();
			expect((await submit(promoBody({ captcha_token: undefined }))).body.reason).toBe('created');
			expect(captchaCalls).toHaveLength(0);
		});

		it('is checked once: a retry that finishes a held entry needs no new token', async () => {
			build({ promo: true }); addCamp();
			createOutcomes.push(async (name) => { chain.accounts.add(name); return { reason: 'creation_failed' }; }, 'exists_with_same_keys');
			expect((await submit(promoBody())).body.reason).toBe('creation_failed');
			later();
			expect((await submit(promoBody({ captcha_token: undefined }))).body.reason).toBe('created');
			expect(captchaCalls).toHaveLength(1);
		});

		it.each(['partner', 'moderator', 'earned'])('is not asked for %s codes (the apps redeem those)', async (source) => {
			build({ promo: true }); addPromo({ source, referrer_reward: false });
			deps.earned = { check: async () => null, reserve: async () => ({ ok: true, keys: [] }), release: async () => {} };
			expect((await submit(promoBody({ captcha_token: undefined }))).body.reason).toBe('created');
			expect(captchaCalls).toHaveLength(0);
		});

		it('is asked for any code marked captcha_required', async () => {
			build({ promo: true }); addPromo({ captcha_required: true });
			expect((await submit(promoBody({ captcha_token: undefined }))).body.reason).toBe('captcha_required');
			expect((await submit(promoBody())).body.reason).toBe('created');
		});

		it('does not reveal whether an unknown code would need one: promo_invalid and a counted miss, as before', async () => {
			build({ promo: true }); addCamp();
			expect((await submit(promoBody({ promo_code: 'NOPE', captcha_token: undefined }))).body.reason).toBe('promo_invalid');
			expect(captchaCalls).toHaveLength(0);
			expect(db.cols.signup_rate_limits.docs.find((d) => d._id.startsWith('promo_fail:1.2.3.4:')).n).toBe(1);
		});

		it('takes captcha_hostnames from config', async () => {
			build({ promo: true }); addCamp();
			config.captcha_hostnames = ['staging.actifit.io'];
			expect((await submit(promoBody())).body.reason).toBe('captcha_failed');
			captchaResult.data.hostname = 'staging.actifit.io';
			expect((await submit(promoBody())).body.reason).toBe('created');
		});

		it('counts refusals in their own per-IP bucket: never the wrong-code locks, and other codes still work', async () => {
			build({ promo: true }); addCamp();
			db.cols.signup_promo_codes.docs.push({ _id: 'p2', code: 'MOD1', entries: 5, source: 'moderator', signup_reward: true, reward: 5 });
			captchaResult = { ok: false, codes: ['invalid-input-response'] };
			for (let i = 0; i < 20; i++) expect((await submit(promoBody())).body.reason).toBe('captcha_failed');
			expect(db.cols.signup_rate_limits.docs.find((d) => d._id.startsWith('promo_fail'))).toBeUndefined();
			expect(db.cols.signup_rate_limits.docs.find((d) => d._id.startsWith('promo_captcha_fail:1.2.3.4:')).n).toBe(20);
			// (new-claim limit is 20/h per IP too; reset it to look at the captcha bucket alone)
			const dropClaimCounts = () => { const d = db.cols.signup_rate_limits.docs; for (let i = d.length - 1; i >= 0; i--) if (d[i]._id.startsWith('claim:')) d.splice(i, 1); };
			dropClaimCounts();
			// the 21st campaign submit from this IP is refused without asking Google
			expect((await submit(promoBody())).body).toMatchObject({ reason: 'rate_limited', retryable: true });
			expect(captchaCalls).toHaveLength(20);
			// app codes from the same IP are untouched, and other IPs are not locked
			expect((await submit(promoBody({ promo_code: 'MOD1', new_account: 'newgal' }))).body.reason).toBe('created');
			clientIp = '5.6.7.8'; captchaResult = { ok: true, data: { success: true, score: 0.9, action: 'signup', hostname: 'actifit.io' }, codes: [] };
			expect((await submit(promoBody())).body.reason).toBe('created');
		});

		it('does not count an unreachable Google as a refusal', async () => {
			build({ promo: true }); addCamp(); captchaResult = { ok: false, unreachable: true, codes: [] };
			await submit(promoBody());
			expect(db.cols.signup_rate_limits.docs.filter((d) => d._id.startsWith('promo_'))).toHaveLength(0);
		});

		it('is never asked of paid signups', async () => {
			build({ promo: true });
			pay({ memo: memoOf(base()) });
			expect((await submit(base())).body.reason).toBe('created');
			expect(captchaCalls).toHaveLength(0);
		});
	});

	describe('per-IP cap', () => {
		const nth = (i) => promoBody({ new_account: 'newguy' + i });

		it('allows promo_per_ip_daily (3) signups per IP in a rolling 24h, then answers promo_ip_limit', async () => {
			build({ promo: true, extra: { promo_per_ip_total: 10 } }); addCamp({ entries: 10 });
			for (let i = 1; i <= 3; i++) {
				expect((await submit(nth(i))).body.reason).toBe('created');
				later(60 * 60 * 1000);
			}
			expect((await submit(nth(4))).body).toMatchObject({ reason: 'promo_ip_limit', retryable: true });
			expect(promo().entries).toBe(7);
			expect(ipUsed()).toBe(3);
			clientIp = '5.6.7.8';
			expect((await submit(nth(5))).body.reason).toBe('created');
			// the first signup leaves the window 24h after it was made
			clientIp = '1.2.3.4';
			later(21 * 60 * 60 * 1000);
			expect((await submit(nth(4))).body.reason).toBe('created');
		});

		it('records the IP on the claim, server-side only', async () => {
			build({ promo: true }); addCamp();
			const res = await submit(promoBody());
			expect(JSON.stringify(res.body)).not.toContain('1.2.3.4');
			expect(claimOf(promoBody())).toMatchObject({ promo_ip: '1.2.3.4', promo_code: 'CODE1' });
		});

		it('follows promo_per_ip_daily from the settings doc', async () => {
			build({ promo: true, extra: { promo_per_ip_daily: 1 } }); addCamp();
			expect((await submit(nth(1))).body.reason).toBe('created');
			expect((await submit(nth(2))).body.reason).toBe('promo_ip_limit');
			expect(promo().entries).toBe(1);
		});

		it('applies to campaign codes only (app users often share a carrier IP)', async () => {
			build({ promo: true, extra: { promo_per_ip_daily: 1 } }); addPromo({ entries: 10 });
			for (let i = 1; i <= 3; i++) expect((await submit(nth(i))).body.reason).toBe('created');
			expect(ipUsed()).toBe(0);
		});

		it('gives the slot back when nothing was broadcast or the code was wrong', async () => {
			build({ promo: true }); addCamp();
			createOutcomes.push('username_taken');
			expect((await submit(promoBody())).body.reason).toBe('username_taken');
			expect(ipUsed()).toBe(0);
			expect((await submit(nth(2))).body.reason).toBe('created');
			expect((await submit(promoBody({ new_account: 'newguy3', promo_code: 'TYPO' }))).body.reason).toBe('promo_invalid');
			expect(ipUsed()).toBe(1);
		});

		it('keeps the slot while an unknown broadcast is held, and does not take a second one on retry', async () => {
			build({ promo: true }); addCamp();
			createOutcomes.push(async (name) => { chain.accounts.add(name); return { reason: 'creation_failed' }; }, 'exists_with_same_keys');
			await submit(promoBody());
			expect(ipUsed()).toBe(1);
			later();
			expect((await submit(promoBody())).body.reason).toBe('created');
			expect(ipUsed()).toBe(1);
		});
	});

	describe('per-IP limit over a code\'s life', () => {
		const nth = (i) => promoBody({ new_account: 'newguy' + i });
		const totals = () => db.cols.signup_rate_limits.docs.filter((d) => d._id.startsWith('promo_code_ip:'));

		it('allows promo_per_ip_total (3) signups per IP however many days pass, per code', async () => {
			build({ promo: true }); addCamp({ entries: 10 });
			for (let i = 1; i <= 3; i++) {
				expect((await submit(nth(i))).body.reason).toBe('created');
				later(2 * DAY_MS_T);
			}
			expect((await submit(nth(4))).body).toMatchObject({ accountCreated: false, reason: 'promo_ip_total', retryable: false });
			expect(promo().entries).toBe(7);
			expect(totals().map((d) => d.n)).toEqual([3]);
			expect(ipUsed()).toBe(3); // the refused one gave its daily slot back
			clientIp = '5.6.7.8';
			expect((await submit(nth(5))).body.reason).toBe('created');
		});

		it('follows the settings doc, gives the slot back when nothing was created, and outlives the code', async () => {
			build({ promo: true, extra: { promo_per_ip_total: 1, promo_per_ip_daily: 5 } });
			const ends = new Date(NOW + 10 * DAY_MS_T);
			addCamp({ entries: 10, expires_at: ends });
			createOutcomes = ['no_tokens'];
			await submit(nth(1));
			expect(totals().map((d) => d.n)).toEqual([0]);
			expect((await submit(nth(2))).body.reason).toBe('created');
			expect((await submit(nth(3))).body.reason).toBe('promo_ip_total');
			expect(totals()[0].expires_at.getTime()).toBeGreaterThan(ends.getTime());
		});

		it('does not apply to other codes', async () => {
			build({ promo: true, extra: { promo_per_ip_total: 1 } }); addPromo({ entries: 10 });
			expect((await submit(nth(1))).body.reason).toBe('created');
			expect((await submit(nth(2))).body.reason).toBe('created');
			expect(totals()).toEqual([]);
		});
	});

	describe('paused codes and the campaign watcher', () => {
		const misses = () => db.cols.signup_rate_limits.docs.filter((d) => d._id.startsWith('promo_fail'));

		it('a paused code makes no account, takes nothing, is not a wrong guess, and works again once resumed', async () => {
			build({ promo: true }); addCamp({ entries: 5, daily_cap: 5, paused: true });
			expect((await submit(promoBody())).body).toMatchObject({ accountCreated: false, reason: 'promo_paused', retryable: false });
			expect(created).toEqual([]); expect(captchaCalls).toEqual([]); expect(misses()).toEqual([]);
			expect(promo().entries).toBe(5); expect(ipUsed()).toBe(0); expect(dayUsed()).toBe(0);
			expect(claimOf(promoBody())).toBeUndefined();
			delete promo().paused;
			expect((await submit(promoBody())).body.reason).toBe('created');
		});

		it('a pause that lands during the captcha check still stops the signup', async () => {
			build({ promo: true }); addCamp({ entries: 5, daily_cap: 5 });
			deps.verifyCaptcha = async () => { promo().paused = true; return captchaResult; };
			expect((await submit(promoBody())).body.accountCreated).toBe(false);
			expect(created).toEqual([]);
			expect(promo().entries).toBe(5); expect(ipUsed()).toBe(0); expect(dayUsed()).toBe(0);
		});

		it.each([['never ran', () => { db.cols.signup_watch_state.docs.length = 0; }],
			['last ran an hour ago', () => { db.cols.signup_watch_state.docs[0].at = new Date(NOW - 60 * 60 * 1000); }],
			['state cannot be read', () => { db.cols.signup_watch_state.findOne = async () => { throw new Error('down'); }; }],
		])('campaign codes stop when the watcher %s; other codes and the off switch are not affected', async (_n, stop) => {
			build({ promo: true }); addCamp(); stop();
			expect((await submit(promoBody())).body.reason).toBe('promo_paused');
			expect(created).toEqual([]);
			build({ promo: true }); addPromo(); stop();
			expect((await submit(promoBody())).body.reason).toBe('created');
			build({ promo: true, extra: { promo_watch_required: false } }); addCamp(); stop();
			expect((await submit(promoBody())).body.reason).toBe('created');
		});

		it('works while the last pass is under an hour old', async () => {
			build({ promo: true }); addCamp();
			db.cols.signup_watch_state.docs[0].at = new Date(NOW - 59 * 60 * 1000);
			expect((await submit(promoBody())).body.reason).toBe('created');
		});

		it('an ended or used-up campaign code is not counted as a wrong guess', async () => {
			for (const over of [{ entries: 0 }, { expires_at: new Date(NOW - 1000) }]) {
				build({ promo: true }); addCamp(over);
				expect((await submit(promoBody())).body.reason).toBe('promo_invalid');
				expect(misses()).toEqual([]);
			}
			build({ promo: true });
			expect((await submit(promoBody())).body.reason).toBe('promo_invalid');
			expect(misses().length).toBeGreaterThan(0);
		});
	});

	describe('GET /app/signupOffer', () => {
		const ask = (q) => request(app).get('/app/signupOffer').query(q);
		const byPage = { page: 'def_hold_strong' };
		const camp = (over = {}) => addCamp({ entries: 10, daily_cap: 2, offer_page: 'def_hold_strong', ...over });
		const nth = (i) => promoBody({ new_account: 'newguy' + i });

		it('names the page\'s open code, takes nothing and is never cached', async () => {
			build({ promo: true }); camp();
			const before = JSON.stringify(db.cols);
			const res = await ask(byPage);
			expect(res.body).toEqual({ open: true, reason: 'open', code: 'CODE1' });
			expect(res.headers['cache-control']).toBe('no-store');
			expect((await ask({ code: 'CODE1' })).body.open).toBe(true);
			expect(JSON.stringify(db.cols)).toBe(before);
		});

		it.each([
			['paused', { paused: true }, {}, 'paused'],
			['used up', { entries: 0 }, {}, 'closed'],
			['expired', { expires_at: new Date(NOW - 1000) }, {}, 'closed'],
			['promo codes switched off', {}, { promo_enabled: false }, 'closed'],
			['a daily cap of 0', { daily_cap: 0 }, {}, 'daily_limit'],
		])('%s: not open, and no code is named', async (_n, over, extra, reason) => {
			build({ promo: true, extra }); camp(over);
			expect((await ask(byPage)).body).toEqual({ open: false, reason });
			expect((await ask({ code: 'CODE1' })).body).toEqual({ open: false, reason });
		});

		it('is paused while the watcher is not running', async () => {
			build({ promo: true }); camp(); db.cols.signup_watch_state.docs.length = 0;
			expect((await ask(byPage)).body).toEqual({ open: false, reason: 'paused' });
		});

		it('closes for the network that used its place, and for everyone when the day\'s places are gone', async () => {
			build({ promo: true, extra: { promo_per_ip_daily: 1 } }); camp();
			await submit(nth(1));
			expect((await ask(byPage)).body.reason).toBe('network_limit');
			clientIp = '5.6.7.8';
			expect((await ask(byPage)).body.open).toBe(true);
			await submit(nth(2));
			clientIp = '9.9.9.9';
			expect((await ask(byPage)).body.reason).toBe('daily_limit');
			later(13 * 60 * 60 * 1000); // the next UTC day
			expect((await ask(byPage)).body.open).toBe(true);
			clientIp = '1.2.3.4';
			expect((await ask(byPage)).body.open).toBe(false); // the rolling 24 h, not the UTC day
		});

		it('closes for a network that used its places for the code\'s life', async () => {
			build({ promo: true, extra: { promo_per_ip_total: 1 } }); camp();
			await submit(nth(1)); later(5 * DAY_MS_T);
			expect((await ask(byPage)).body.reason).toBe('network_limit');
		});

		it('never describes a code that is not a campaign code, and refuses malformed questions', async () => {
			build({ promo: true }); addPromo({ offer_page: 'def_hold_strong' });
			expect((await ask({ code: 'CODE1' })).body).toEqual({ open: false, reason: 'unknown' });
			expect((await ask({ code: 'NOPE' })).body).toEqual({ open: false, reason: 'unknown' });
			expect((await ask(byPage)).body).toEqual({ open: false, reason: 'unknown' });
			for (const q of ['', '?page[$ne]=x', '?code[$gt]=', '?page=a%20b']) {
				expect((await request(app).get('/app/signupOffer' + q)).status).toBe(400);
			}
		});

		it('uses the next code of a page when the first is used up', async () => {
			build({ promo: true }); camp({ _id: 'a', entries: 0 }); camp({ _id: 'b', code: 'CODE2' });
			expect((await ask(byPage)).body.code).toBe('CODE2');
		});
	});

	describe('per-code daily_cap', () => {
		const nth = (i) => promoBody({ new_account: 'newguy' + i });

		it('allows daily_cap signups per UTC day for that code, gives the entry back, and opens again the next day', async () => {
			build({ promo: true }); addCamp({ entries: 10, daily_cap: 1 });
			expect((await submit(nth(1))).body.reason).toBe('created');
			const res = await submit(nth(2));
			expect(res.body).toMatchObject({ reason: 'promo_daily_limit', retryable: true });
			expect(res.body.retry_after).toBe(12 * 60 * 60); // NOW is 12:00 UTC
			expect(promo().entries).toBe(9);
			expect(ipUsed()).toBe(1);
			expect(dayUsed()).toBe(1);
			later(DAY_MS_T);
			expect((await submit(nth(2))).body.reason).toBe('created');
		});

		it('is reserved before the entry, and given back when the code has no entry left', async () => {
			build({ promo: true }); addCamp({ daily_cap: 1, entries: 0 });
			expect((await submit(promoBody())).body.reason).toBe('promo_invalid');
			expect(dayUsed()).toBe(0);
			expect(ipUsed()).toBe(0);
		});

		it('charges the day slot to the doc it claims: an expired or used-up twin is skipped, an expired code takes no slot', async () => {
			build({ promo: true }); addCamp({ _id: 'a', daily_cap: 1, entries: 0 });
			db.cols.signup_promo_codes.docs.push({ ...promo(), _id: 'b', entries: 3 });
			expect((await submit(promoBody())).body.reason).toBe('created');
			expect(db.cols.signup_rate_limits.docs.find((d) => d._id.startsWith('promo_code_day:'))._id).toMatch(/^promo_code_day:b:/);
			build({ promo: true }); addCamp({ daily_cap: 1, expires_at: new Date(NOW - 1000) });
			expect((await submit(promoBody())).body.reason).toBe('promo_invalid');
			expect(dayUsed()).toBe(0);
			expect(captchaCalls).toHaveLength(0);
			expect(db.cols.signup_rate_limits.docs.find((d) => d._id.startsWith('promo_fail:1.2.3.4:'))).toBeUndefined(); // public code, not a guess
		});

		it('keeps what it took when the held entry was saved before the error, and a retry finishes with it', async () => {
			build({ promo: true }); addCamp({ daily_cap: 3 });
			const real = db.cols.signup_claims.updateOne;
			db.cols.signup_claims.updateOne = async (q, u, o) => {
				const r = await real(q, u, o);
				if (u && u.$set && u.$set.promo_id !== undefined) throw new Error('lost reply');
				return r;
			};
			expect((await submit(promoBody())).status).toBe(500);
			db.cols.signup_claims.updateOne = real;
			expect(promo().entries).toBe(1);
			expect(dayUsed()).toBe(1);
			expect(ipUsed()).toBe(1);
			later();
			expect((await submit(promoBody())).body.reason).toBe('created');
			expect(promo().entries).toBe(1);
			expect(dayUsed()).toBe(1);
		});

		it('leaks nothing when saving the held entry on the claim throws', async () => {
			build({ promo: true }); addCamp({ daily_cap: 3 });
			const real = db.cols.signup_claims.updateOne;
			db.cols.signup_claims.updateOne = async (q, u, o) => {
				if (u && u.$set && u.$set.promo_id !== undefined) throw new Error('db hiccup');
				return real(q, u, o);
			};
			const res = await submit(promoBody());
			expect(res.status).toBe(500);
			expect(res.body).toMatchObject({ reason: 'server_error', retryable: true });
			expect(promo().entries).toBe(2);
			expect(dayUsed()).toBe(0);
			expect(ipUsed()).toBe(0);
			db.cols.signup_claims.updateOne = real;
			later();
			expect((await submit(promoBody())).body.reason).toBe('created');
		});

		it('gives the day slot back when nothing was broadcast', async () => {
			build({ promo: true }); addCamp({ daily_cap: 1 });
			createOutcomes.push('no_account_token');
			expect((await submit(promoBody())).body.reason).toBe('creation_failed');
			expect(dayUsed()).toBe(0);
			expect(ipUsed()).toBe(0);
			expect(claimOf(promoBody()).promo_slots).toBeUndefined();
			later();
			expect((await submit(promoBody())).body.reason).toBe('created');
			expect(dayUsed()).toBe(1);
		});

		it('does not apply to codes without daily_cap', async () => {
			build({ promo: true, extra: { promo_per_ip_daily: 10, promo_per_ip_total: 10 } }); addCamp({ entries: 10 });
			for (let i = 1; i <= 4; i++) expect((await submit(nth(i))).body.reason).toBe('created');
			expect(dayUsed()).toBe(0);
		});
	});

	describe('campaign codes', () => {
		const addCampaign = (over = {}) => addPromo({ assigned_user: undefined, source: 'campaign', campaign: 'hs_meta_jan',
			entries: 100, daily_cap: 30, expires_at: new Date(NOW + 30 * DAY_MS_T), signup_reward: false, referrer_reward: false,
			delegation: true, reward: undefined, ...over });

		it('give 0 AFIT, no referrer (not even the client one), the delegation, and record the campaign', async () => {
			build({ promo: true }); addCampaign(); delete promo().assigned_user;
			const res = await submit(promoBody({ referrer: 'referrer1', fbp: 'fb.1.1700000000000.123' }));
			expect(res.body).toMatchObject({ reason: 'created', accountCreated: true, event_id: memoOf(promoBody()) });
			expect(recorded[0]).toMatchObject({ afit_reward: 0, referrer: '', signup_reward: false, referrer_reward: false,
				promo_campaign: 'hs_meta_jan', earned_code_owner: undefined });
			expect(delegated).toEqual(['newguy']);
			expect(claimOf(promoBody())).toMatchObject({ status: 'created', reward_amount: 0, reward_pending: false, delegated: true,
				promo_source: 'campaign', promo_campaign: 'hs_meta_jan', promo_code: 'CODE1' });
			expect(promo().entries).toBe(99);
		});

		it('give 0 AFIT even though promoAfitReward would fall back to the maximum', async () => {
			build({ promo: true }); addCampaign(); delete promo().assigned_user;
			deps.promoAfitReward = () => 100;
			await submit(promoBody());
			expect(recorded[0].afit_reward).toBe(0);
			expect(claimOf(promoBody()).reward_amount).toBe(0);
		});

		it('are counted apart from the moderators\' promo_daily_cap, and are bounded by entries without a daily_cap', async () => {
			build({ promo: true, promoCap: 1, extra: { promo_per_ip_daily: 10 } }); addCampaign({ daily_cap: undefined, entries: 2 }); delete promo().assigned_user;
			db.cols.signup_claims.docs.push({ _id: 'x', path: 'promo', status: 'created', finalized_at: new Date(NOW - 1000) });
			expect((await submit(promoBody())).body.reason).toBe('created');
			expect((await submit(promoBody({ new_account: 'newguy2' }))).body.reason).toBe('created');
			expect((await submit(promoBody({ new_account: 'newguy3' }))).body.reason).toBe('promo_invalid');
			// and they do not use up the moderators' cap
			db.cols.signup_claims.docs.splice(db.cols.signup_claims.docs.findIndex((d) => d._id === 'x'), 1);
			db.cols.signup_promo_codes.docs.push({ _id: 'p2', code: 'MOD1', entries: 1, source: 'moderator', signup_reward: true, reward: 5 });
			expect((await submit(promoBody({ promo_code: 'MOD1', new_account: 'newgal' }))).body.reason).toBe('created');
		});

		it('record delegated only when the delegation reports success', async () => {
			build({ promo: true }); addCampaign(); delete promo().assigned_user;
			delegateOk = false;
			expect((await submit(promoBody())).body.reason).toBe('created');
			expect(delegated).toEqual(['newguy']);
			expect(claimOf(promoBody()).delegated).toBeUndefined();
		});
	});

	describe('conversion hook (Meta CAPI)', () => {
		it('gets the claim id as event_id, the code and campaign, and the browser ids, after the account exists', async () => {
			build({ promo: true }); addPromo({ source: 'campaign', campaign: 'hs_meta_jan' });
			await submit(promoBody({ fbp: 'fb.1.1700000000000.123', fbc: 'fb.1.1700000000000.abc', meta_consent: '1' }));
			await new Promise((r) => setImmediate(r));
			expect(conversions).toEqual([expect.objectContaining({ event_id: memoOf(promoBody()), promo_code: 'CODE1',
				campaign: 'hs_meta_jan', fbp: 'fb.1.1700000000000.123', fbc: 'fb.1.1700000000000.abc' })]);
		});

		it('is not called without the visitor\'s consent (meta_consent \'1\')', async () => {
			build({ promo: true }); addPromo({ source: 'campaign', campaign: 'hs_meta_jan', entries: 5 });
			expect((await submit(promoBody())).body.reason).toBe('created');
			expect((await submit(promoBody({ new_account: 'newguy2', meta_consent: 'yes' }))).body.reason).toBe('created');
			await new Promise((r) => setImmediate(r));
			expect(conversions).toHaveLength(0);
		});

		it('keeps the browser ids (no IP) on the claim for JoinChallenge only with consent on a campaign code', async () => {
			build({ promo: true }); addPromo({ source: 'campaign', campaign: 'hs_meta_jan', entries: 5 });
			await request(app).post('/app/signupWithKeys').set('User-Agent', 'UA-test')
				.send({ memo: memoOf(promoBody()), ...promoBody({ fbp: 'fb.1.1700000000000.123', fbc: 'bad', meta_consent: '1' }) });
			expect(claimOf(promoBody()).promo_capi).toEqual({ user_agent: 'UA-test', fbp: 'fb.1.1700000000000.123' });
			const other = promoBody({ new_account: 'newguy2' });
			await submit({ ...other, fbp: 'fb.1.1700000000000.123' });
			expect(claimOf(other).promo_capi).toBeUndefined();
			build({ promo: true }); addPromo();
			await submit(promoBody({ meta_consent: '1' }));
			expect(claimOf(promoBody()).promo_capi).toBeUndefined();
		});

		it('is only called for campaign codes', async () => {
			build({ promo: true }); addPromo();
			expect((await submit(promoBody({ meta_consent: '1' }))).body.reason).toBe('created');
			await new Promise((r) => setImmediate(r));
			expect(conversions).toHaveLength(0);
		});

		it('never fails or holds up the signup', async () => {
			build({ promo: true }); addPromo({ source: 'campaign', campaign: 'hs_meta_jan' });
			deps.onPromoCreated = () => { throw new Error('meta down'); };
			expect((await submit(promoBody({ meta_consent: '1' }))).body.reason).toBe('created');
			deps.onPromoCreated = () => new Promise(() => {}); // never settles
			expect((await submit(promoBody({ new_account: 'newguy2', meta_consent: '1' }))).body.reason).toBe('created');
		});

		it('is not called when the account was not created', async () => {
			build({ promo: true }); addPromo();
			createOutcomes.push('username_taken');
			await submit(promoBody());
			await new Promise((r) => setImmediate(r));
			expect(conversions).toHaveLength(0);
		});
	});
});

// ---- settings cache ------------------------------------------------------------------------

describe('age assurance (18+): a paid claim refused for age is never created', () => {
	const ag = require('../age_gate');
	const kid = (over = {}) => ({ ...base(over), age_bracket: '13_15' });
	const REFUSED = { accountCreated: false, reason: 'age_restricted', retryable: false };
	const withGate = () => { deps.ageGate = ag.createAgeGate({ getDb: () => db, getConfig: () => ({}), log: () => {} }); };
	beforeEach(withGate);
	const flagged = () => db.cols.age_restrictions.docs.filter((r) => r.under18 === true).map((r) => r._id);
	const mark = () => db.cols.signup_claims.updateOne({ _id: memoOf(base()) }, { $set: { age_refused_at: new Date(svcNow) } });
	// a claim whose payment is on chain, not yet created
	const paidClaim = async () => {
		await submit(base());
		const trx = pay({ memo: memoOf(base()) });
		later();
		return trx;
	};

	it('an under-18 submit marks a paid claim with age_refused_at, takes away its expiry, and answers 403', async () => {
		await paidClaim();
		const { expires_at: exp, ...before } = claimOf(base());
		expect(exp).toBeInstanceOf(Date);
		const res = await submit(kid());
		expect(res.status).toBe(403);
		expect(res.body).toEqual(REFUSED);
		const after = claimOf(base());
		expect(after.age_refused_at).toBeInstanceOf(Date);
		const rest = { ...after };
		delete rest.age_refused_at;
		expect(rest).toEqual(before); // nothing else changed, and no expires_at
		// the first time is kept
		later();
		await submit(kid());
		expect(claimOf(base()).age_refused_at).toEqual(after.age_refused_at);
		expect(JSON.stringify(claimOf(base()))).not.toMatch(/13_15|age_bracket/);
	});

	it('also marks a claim whose payment was already recorded', async () => {
		await paidClaim();
		createOutcomes.push('node_down');
		await submit(base()); // payment recorded, account not created yet
		expect(claimOf(base()).payment_trx_id).toBeTruthy();
		later();
		await submit(kid());
		expect(claimOf(base()).age_refused_at).toBeInstanceOf(Date);
	});

	it('an unpaid claim is marked too, without reading the chain, and is never created once paid', async () => {
		await submit(base());
		const before = claimOf(base());
		delete before.expires_at;
		later();
		const hive = deps.hiveCall;
		const calls = [];
		deps.hiveCall = async (m, p) => { calls.push(m); return hive(m, p); };
		expect((await submit(kid())).body).toEqual(REFUSED);
		expect(calls).toEqual([]);
		const { age_refused_at: at, ...rest } = claimOf(base());
		expect(at).toBeInstanceOf(Date);
		expect(rest).toEqual(before);
		pay({ memo: memoOf(base()) });
		later();
		expect((await submit(base())).body).toEqual(REFUSED);
		expect(created).toHaveLength(0);
	});

	// what the TTL index does: drop every claim whose expires_at has passed
	const sweep = () => db.cols.signup_claims.deleteMany({ expires_at: { $lt: new Date(svcNow) } });

	it('a marked claim paid only on chain never expires; a later submit is refused and the payment never used', async () => {
		await paidClaim(); // payment in the index only
		expect(claimOf(base()).payment_trx_id).toBeUndefined();
		await submit(kid());
		later(40 * DAY_MS_T);
		await sweep();
		expect(claimOf(base())).toMatchObject({ status: 'pending' });
		expect(claimOf(base()).age_refused_at).toBeInstanceOf(Date);
		// an unmarked open claim is swept as before
		await submit(base({ new_account: 'otherguy' }));
		later(40 * DAY_MS_T);
		await sweep();
		expect(claimOf(base({ new_account: 'otherguy' }))).toBeFalsy();
		expect((await submit(base())).body).toEqual(REFUSED);
		expect(claimOf(base()).payment_trx_id).toBeUndefined();
		expect(created).toHaveLength(0);
	});

	it('only an open claim is marked: never a created or failed one', async () => {
		await paidClaim();
		expect((await submit(base())).body.reason).toBe('created');
		later();
		await submit(kid());
		expect(claimOf(base()).age_refused_at).toBeUndefined();
		build(); withGate();
		await paidClaim();
		createOutcomes.push('invalid_keys');
		await submit(base());
		expect(claimOf(base()).status).toBe('failed');
		later();
		await submit(kid());
		expect(claimOf(base()).age_refused_at).toBeUndefined();
	});

	// a real under-18 submit with the same details, sent while the adult submit is finalizing
	const kidDuring = () => { const out = {}; out.run = async () => { out.res = await submit(kid()); }; return out; };
	const expectRefusedLate = (adult, kidSub, reward = 0) => {
		expect(kidSub.res.status).toBe(403);
		expect(kidSub.res.body).toEqual(REFUSED);
		expect(adult.status).toBe(403);
		expect(adult.body).toEqual(REFUSED);
		expect(claimOf(base())).toMatchObject({ status: 'created', reward_amount: reward, reward_pending: false });
		expect(claimOf(base()).lease_token).toBeUndefined();
		expect(delegated).toHaveLength(0);
		expect(flagged()).toEqual(['newguy']);
	};

	it('an under-18 submit right after the account is created: flagged, nothing recorded, no delegation', async () => {
		await paidClaim();
		const kidSub = kidDuring();
		const col = db.cols.signup_claims;
		const update = col.updateOne;
		col.updateOne = async (q, u, o) => {
			const r = await update(q, u, o);
			if (u.$set && u.$set.account_created_at) await kidSub.run();
			return r;
		};
		const adult = await submit(base());
		expectRefusedLate(adult, kidSub);
		expect(recorded).toHaveLength(0);
		expect(claimOf(base()).reward_recorded_before_refusal).toBeUndefined();
	});

	it('an under-18 submit while the signup is being recorded: flagged, no delegation, and what was credited is on the claim', async () => {
		await paidClaim();
		const kidSub = kidDuring();
		deps.recordSignup = async (s) => { await kidSub.run(); recorded.push(s); return true; };
		const adult = await submit(base());
		expectRefusedLate(adult, kidSub, 50); // the record already credited it: kept as it is, nothing reversed
		expect(recorded).toHaveLength(1);
		expect(claimOf(base())).toMatchObject({ reward_recorded_before_refusal: true, referral_credited_to: 'referrer1' });
	});

	it('a claim whose account was created before a stop part-way through finalize: the mark flags the account', async () => {
		await paidClaim();
		Object.assign(db.cols.signup_claims.docs[0], { status: 'processing', account_created_at: new Date(svcNow),
			broadcast_attempted: true, lease_token: 'gone', lease_until: new Date(svcNow - 1000) });
		const res = await submit(kid());
		expect(res.body).toEqual(REFUSED);
		expect(claimOf(base()).age_refused_at).toBeInstanceOf(Date);
		expect(flagged()).toEqual(['newguy']);
		// a failed flag write is logged and changes nothing in the answer
		build(); withGate();
		await paidClaim();
		Object.assign(db.cols.signup_claims.docs[0], { status: 'processing', account_created_at: new Date(svcNow) });
		deps.ageGate.restrict = async () => { throw new Error('db down'); };
		expect((await submit(kid())).body).toEqual(REFUSED);
		expect(claimOf(base()).age_refused_at).toBeInstanceOf(Date);
	});

	it('an open claim with no account yet is marked without flagging anyone', async () => {
		await paidClaim();
		await submit(kid());
		expect(flagged()).toEqual([]);
	});

	it('creates a partial index for the watcher scan of refused claims', async () => {
		const made = [];
		const fakeDb = { collection: () => ({ createIndex: async (keys, opts) => { made.push({ keys, opts }); } }) };
		await swk.ensureSignupIndexes(fakeDb);
		expect(made).toContainEqual({ keys: { age_refused_at: 1 },
			opts: { name: 'signup_age_refused', partialFilterExpression: { age_refused_at: { $exists: true } } } });
	});

	it('a mark landing between taking the lease and renewing the expiry never brings the expiry back', async () => {
		await submit(base()); // not paid yet: this submit keeps the claim open
		later();
		const kidSub = kidDuring();
		const col = db.cols.signup_claims;
		const take = col.findOneAndUpdate;
		col.findOneAndUpdate = async (q, u, o) => {
			const r = await take(q, u, o);
			if (r && r.status === 'processing') { col.findOneAndUpdate = take; await kidSub.run(); }
			return r;
		};
		expect((await submit(base())).body.reason).toBe('payment_pending');
		expect(kidSub.res.body).toEqual(REFUSED);
		expect(claimOf(base())).toMatchObject({ status: 'pending' });
		expect(claimOf(base()).age_refused_at).toBeInstanceOf(Date);
		expect(claimOf(base())).not.toHaveProperty('expires_at');
		expect(created).toHaveLength(0);
	});

	it('a mark landing while the signup is recorded: account flagged, no delegation, the credited reward on the claim', async () => {
		await paidClaim();
		deps.recordSignup = async (s) => { recorded.push(s); await mark(); return true; };
		expect((await submit(base())).body).toEqual(REFUSED);
		expect(claimOf(base())).toMatchObject({ status: 'created', reward_amount: 50, reward_pending: false,
			reward_recorded_before_refusal: true, referral_credited_to: 'referrer1' });
		expect(claimOf(base()).lease_token).toBeUndefined();
		expect(delegated).toHaveLength(0);
		expect(flagged()).toEqual(['newguy']);
	});

	it('a mark landing during the delegation: account flagged, the credited reward on the claim', async () => {
		await paidClaim();
		deps.delegate = async (name) => { delegated.push(name); await mark(); return true; };
		expect((await submit(base())).body).toEqual(REFUSED);
		expect(claimOf(base())).toMatchObject({ status: 'created', reward_amount: 50, reward_pending: false,
			reward_recorded_before_refusal: true });
		expect(claimOf(base()).lease_token).toBeUndefined();
		expect(flagged()).toEqual(['newguy']);
	});

	it('a missing claim, other details or a promo claim get no mark', async () => {
		pay({ memo: memoOf(base()) });
		later();
		expect((await submit(kid())).body).toEqual(REFUSED);
		expect(db.cols.signup_claims.docs).toHaveLength(0);
		await submit(base());
		later();
		const wrong = await request(app).post('/app/signupWithKeys').send({ ...kid({ email: 'other@example.com' }), memo: memoOf(base()) });
		expect(wrong.body).toEqual(REFUSED);
		expect(claimOf(base()).age_refused_at).toBeUndefined();
	});

	it('a marked claim is never created by a later submit without the bracket (checked before the lease)', async () => {
		await paidClaim();
		await submit(kid());
		const hive = deps.hiveCall;
		const accountReads = [];
		deps.hiveCall = async (m, p) => { if (m === 'get_accounts') accountReads.push(p); return hive(m, p); };
		for (let i = 0; i < 2; i++) {
			later();
			const res = await submit(base());
			expect(res.status).toBe(403);
			expect(res.body).toEqual(REFUSED);
		}
		expect(created).toHaveLength(0);
		expect(accountReads).toHaveLength(0); // refused before the lease: no account lookup at all
		expect(claimOf(base())).toMatchObject({ status: 'pending' });
		expect(claimOf(base()).lease_token).toBeUndefined();
	});

	it('a mark that lands under the lease is caught right before the broadcast: nothing created, name freed', async () => {
		await paidClaim();
		const hive = deps.hiveCall;
		deps.hiveCall = async (method, params) => {
			if (method === 'get_accounts' && params[0][0] === 'newguy') await mark();
			return hive(method, params);
		};
		const res = await submit(base());
		expect(res.status).toBe(403);
		expect(res.body).toEqual(REFUSED);
		expect(created).toHaveLength(0);
		expect(db.cols.signup_names.docs).toHaveLength(0);
		expect(claimOf(base())).toMatchObject({ status: 'pending' });
		expect(claimOf(base()).lease_token).toBeUndefined();
	});

	it('a mark that lands while the broadcast is in flight: created, the account flagged, no reward or delegation', async () => {
		await paidClaim();
		createOutcomes.push(async (name) => { await mark(); chain.accounts.add(name); return { created: true, reason: 'created' }; });
		const res = await submit(base());
		expect(res.status).toBe(403);
		expect(res.body).toEqual(REFUSED);
		expect(claimOf(base())).toMatchObject({ status: 'created', reward_amount: 0, reward_pending: false });
		expect(recorded).toHaveLength(0);
		expect(delegated).toHaveLength(0);
		expect(flagged()).toEqual(['newguy']);
		expect(db.cols.age_restrictions.docs[0]).toMatchObject({ source: 'app_signal' });
	});

	it('promo signups are unchanged (never marked; an adult promo signup is created as before)', async () => {
		build({ promo: true });
		withGate();
		db.cols.signup_promo_codes.docs.push({ _id: 'p1', code: 'CODE1', entries: 2, assigned_user: 'promoowner', source: 'partner',
			signup_reward: true, referrer_reward: true, delegation: false, reward: 25 });
		const promoBody = (over = {}) => base({ promo_code: 'CODE1', captcha_token: 'tok', ...over });
		expect((await submit({ ...promoBody(), age_bracket: 'under_13' })).body).toEqual(REFUSED);
		expect(db.cols.signup_claims.docs).toHaveLength(0);
		expect((await submit(promoBody())).body.reason).toBe('created');
		expect(claimOf(promoBody()).age_refused_at).toBeUndefined();
		expect(flagged()).toEqual([]);
	});

	it('an unmarked adult paid signup behaves exactly as without the gate (same answers, same chain calls)', async () => {
		const runFlow = async (gate) => {
			build();
			if (gate) withGate(); else delete deps.ageGate;
			const hive = deps.hiveCall;
			const calls = [];
			deps.hiveCall = async (m, p) => { calls.push(m); return hive(m, p); };
			const answers = [(await submit(base())).body];
			pay({ memo: memoOf(base()) });
			later();
			answers.push((await submit(base())).body);
			return { answers, calls, created: created.length, recorded: recorded.length, delegated: delegated.length };
		};
		const off = await runFlow(false);
		const on = await runFlow(true);
		expect(on).toEqual(off);
		expect(on.answers[1]).toMatchObject({ accountCreated: true, reason: 'created' });
	});
});

describe('kill switch', () => {
	it('takes effect within the cache window on every server', async () => {
		expect((await quote(base())).status).toBe(200);
		db.cols.settings.docs[0].enabled = false;
		expect((await quote(base())).status).toBe(200); // cached
		later(61 * 1000);
		expect((await quote(base())).status).toBe(503);
	});
});
