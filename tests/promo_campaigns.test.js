/**
 * promo_campaigns.js (Meta CAPI, inactivity undelegation, per-code report) and recaptcha.js.
 * The undelegation job and the report run against a real MongoDB (set MONGO_TEST_URI); they
 * are skipped without it.
 */

const pc = require('../promo_campaigns');
const { verifyRecaptcha, judgeSignupCaptcha } = require('../recaptcha');

const NOW = Date.parse('2026-12-18T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const TOKEN = 'EAAtestSECRETtoken123';

describe('recaptcha', () => {
	const post = (fn) => async (url, body, opts) => fn(url, body, opts);

	it('posts the token and secret form-encoded with a timeout, and reports what Google said', async () => {
		let seen;
		const r = await verifyRecaptcha({ token: 't1', url: 'https://g/verify', secret: 's3',
			post: post((url, body, opts) => { seen = { url, body, opts }; return { data: { success: true, score: 0.8, action: 'signup' } }; }) });
		expect(r).toMatchObject({ ok: true, codes: [], data: { score: 0.8 } });
		expect(seen.url).toBe('https://g/verify');
		expect(new URLSearchParams(seen.body).get('secret')).toBe('s3');
		expect(new URLSearchParams(seen.body).get('response')).toBe('t1');
		expect(seen.opts.timeout).toBeGreaterThan(0);
	});

	it('tells a failed call (unreachable) apart from a rejected token', async () => {
		expect(await verifyRecaptcha({ token: 't', url: 'u', secret: 's', post: post(() => { throw new Error('ETIMEDOUT'); }) }))
			.toMatchObject({ ok: false, unreachable: true });
		expect(await verifyRecaptcha({ token: 't', url: 'u', secret: 's', post: post(() => ({ data: { success: false, 'error-codes': ['invalid-input-response'] } })) }))
			.toEqual(expect.objectContaining({ ok: false, codes: ['invalid-input-response'] }));
		expect((await verifyRecaptcha({ token: 't', url: 'u', secret: 's', post: post(() => ({ data: { success: false } })) })).unreachable).toBeUndefined();
	});

	it('does not call Google without a token, and counts a missing secret as unreachable', async () => {
		const p = jest.fn();
		expect((await verifyRecaptcha({ token: '', url: 'u', secret: 's', post: p })).ok).toBe(false);
		expect((await verifyRecaptcha({ token: 't', url: 'u', secret: undefined, post: p })).unreachable).toBe(true);
		expect(p).not.toHaveBeenCalled();
	});

	it('judges a promo signup: score >= min, action signup, fail closed otherwise', () => {
		const ok = (data) => ({ ok: true, data: { hostname: 'actifit.io', ...data }, codes: [] });
		expect(judgeSignupCaptcha(ok({ score: 0.5, action: 'signup' }), { minScore: 0.5 })).toBeNull();
		expect(judgeSignupCaptcha(ok({ score: 0.9 }), { minScore: 0.5 })).toBeNull(); // no action reported
		expect(judgeSignupCaptcha(ok({ score: 0.49, action: 'signup' }), { minScore: 0.5 })).toBe('captcha_failed');
		expect(judgeSignupCaptcha(ok({ action: 'signup' }), { minScore: 0.5 })).toBe('captcha_failed');
		expect(judgeSignupCaptcha(ok({ score: 0.9, action: 'login' }), { minScore: 0.5 })).toBe('captcha_failed');
		expect(judgeSignupCaptcha({ ok: false, codes: ['browser-error'] }, { minScore: 0.5 })).toBe('captcha_failed');
		expect(judgeSignupCaptcha({ ok: false, unreachable: true, codes: [] }, { minScore: 0.5 })).toBe('captcha_unavailable');
		expect(judgeSignupCaptcha(null, { minScore: 0.5 })).toBe('captcha_unavailable');
		expect(judgeSignupCaptcha(ok({ score: 0.9, hostname: 'www.actifit.io' }), { minScore: 0.5 })).toBeNull();
		expect(judgeSignupCaptcha(ok({ score: 0.9, hostname: 'evil.example' }), { minScore: 0.5 })).toBe('captcha_failed');
		expect(judgeSignupCaptcha(ok({ score: 0.9, hostname: undefined }), { minScore: 0.5 })).toBe('captcha_failed');
		expect(judgeSignupCaptcha(ok({ score: 0.9, hostname: 'dev.local' }), { minScore: 0.5, hostnames: ['dev.local'] })).toBeNull();
	});
});

describe('Meta CAPI', () => {
	const ev = { event_id: 'signup:abc', promo_code: 'HS1', campaign: 'hs_meta_jan', user_agent: 'Mozilla/5.0',
		fbp: 'fb.1.1700000000000.123456', fbc: 'fb.1.1700000000000.IwAR0abc' };
	const make = (config, post) => {
		const logs = [];
		const send = pc.createMetaCapi({ getConfig: () => config, post, log: (m) => logs.push(m), now: () => NOW });
		return { send, logs };
	};

	it('is off without both meta_capi_token and meta_pixel_id', async () => {
		const post = jest.fn();
		for (const config of [{}, { meta_capi_token: TOKEN }, { meta_pixel_id: '1003110165851596' }, { meta_capi_token: TOKEN, meta_pixel_id: 'x' }]) {
			expect(await make(config, post).send(ev)).toEqual({ sent: false, reason: 'off' });
		}
		expect(post).not.toHaveBeenCalled();
	});

	it('sends one CompleteRegistration with the claim id as event_id, no email or IP, token only in the body', async () => {
		let seen;
		const { send, logs } = make({ meta_capi_token: TOKEN, meta_pixel_id: '1003110165851596' },
			async (url, body, opts) => { seen = { url, body, opts }; return { data: { events_received: 1 } }; });
		expect(await send(ev)).toEqual({ sent: true });
		expect(seen.url).toBe('https://graph.facebook.com/' + pc.META_GRAPH_VERSION + '/1003110165851596/events');
		expect(seen.url).not.toContain(TOKEN);
		expect(seen.opts.timeout).toBeLessThanOrEqual(5000);
		expect(seen.body.access_token).toBe(TOKEN);
		expect(seen.body.data).toEqual([{
			event_name: 'CompleteRegistration', event_time: Math.floor(NOW / 1000), event_id: 'signup:abc',
			action_source: 'website', event_source_url: 'https://actifit.io/signup',
			user_data: { client_user_agent: 'Mozilla/5.0', fbp: ev.fbp, fbc: ev.fbc },
			custom_data: { promo_code: 'HS1', campaign: 'hs_meta_jan' },
		}]);
		expect(logs.join('\n')).not.toContain(TOKEN);
	});

	it('drops malformed browser ids and adds test_event_code when configured', () => {
		const body = pc.capiPayload({ ...ev, fbp: 'evil', fbc: { $ne: 1 } }, 1, 'TEST123');
		expect(body.data[0].user_data).toEqual({ client_user_agent: 'Mozilla/5.0' });
		expect(body.test_event_code).toBe('TEST123');
	});

	it('never throws and never logs the token when Meta refuses or the network fails', async () => {
		const refuse = async () => { const e = new Error('Request failed with status code 400 ' + TOKEN);
			e.response = { status: 400, data: { error: { type: 'OAuthException', code: 190, message: 'Invalid token ' + TOKEN } } }; throw e; };
		const a = make({ meta_capi_token: TOKEN, meta_pixel_id: '1003110165851596' }, refuse);
		expect(await a.send(ev)).toEqual({ sent: false, reason: 'error' });
		expect(a.logs.join('\n')).toContain('400');
		expect(a.logs.join('\n')).not.toContain(TOKEN);
		const b = make({ meta_capi_token: TOKEN, meta_pixel_id: '1003110165851596' }, async () => { const e = new Error('timeout of 5000ms exceeded ' + TOKEN); e.code = 'ECONNABORTED'; throw e; });
		expect(await b.send(ev)).toEqual({ sent: false, reason: 'error' });
		expect(b.logs.join('\n')).not.toContain(TOKEN);
	});
});

describe('broadcastOk (signup delegation / undelegation result)', () => {
	it('counts only a result with a transaction id; utils.delegateRC answers an Error on failure', () => {
		expect(pc.broadcastOk({ id: 'abc', block_num: 1 })).toBe(true);
		expect(pc.broadcastOk(new Error('missing required posting authority'))).toBe(false);
		const withId = Object.assign(new Error('x'), { id: 'abc' });
		expect(pc.broadcastOk(withId)).toBe(false);
		expect(pc.broadcastOk(undefined)).toBe(false);
		expect(pc.broadcastOk({})).toBe(false);
	});
});

describe('findClusters', () => {
	it('groups same IP, same /24 with different IPs, and numbered names; never shows an IP', () => {
		const out = pc.findClusters([
			{ name: 'alice', ip: '10.0.0.1' }, { name: 'bob', ip: '10.0.0.1' },
			{ name: 'carol', ip: '10.0.0.7' },
			{ name: 'fitjoe1', ip: '8.8.8.8' }, { name: 'fitjoe2', ip: '9.9.9.9' },
			{ name: 'solo', ip: '1.1.1.1' }, { name: 'nobody', ip: 'unknown' }, { name: 'nobody2', ip: 'unknown' },
		]);
		expect(out).toEqual(expect.arrayContaining([
			{ kind: 'same_ip', group: 'ip-1', accounts: ['alice', 'bob'] },
			{ kind: 'same_net24', group: 'net-1', accounts: ['alice', 'bob', 'carol'] },
			{ kind: 'numbered_names', group: 'fitjoe<n>', accounts: ['fitjoe1', 'fitjoe2'] },
		]));
		expect(out.filter((c) => c.kind === 'same_ip')).toHaveLength(1); // 'unknown' is not an IP
		expect(JSON.stringify(out)).not.toMatch(/\d+\.\d+\.\d+/);
	});
});

const MONGO_URI = process.env.MONGO_TEST_URI;
(MONGO_URI ? describe : describe.skip)('against a real MongoDB', () => {
	const { MongoClient } = require('mongodb');
	let client, db;
	const chainTs = (ms) => new Date(ms).toISOString().slice(0, 19);

	beforeAll(async () => {
		client = await MongoClient.connect(MONGO_URI);
		db = client.db('promo_campaigns_test_' + process.pid);
	});
	afterAll(async () => {
		if (db) await db.dropDatabase();
		if (client) await client.close();
	});
	beforeEach(async () => {
		for (const c of ['signup_claims', 'token_transactions', 'challenge_participants', 'routine_completions', 'signup_promo_codes']) {
			await db.collection(c).deleteMany({});
		}
	});

	const claim = (name, over = {}) => ({ _id: 'signup:' + name, path: 'promo', status: 'created', new_account: name,
		promo_campaign: 'hs_meta_jan', promo_code: 'HS1', promo_ip: '10.0.0.1', delegated: true,
		finalized_at: new Date(NOW - 40 * DAY), ...over });

	describe('inactivity undelegation', () => {
		let onChain, broadcasts, logs;
		const job = (config = {}) => pc.createCampaignUndelegator({
			getDb: () => db, getConfig: () => config, now: () => NOW, log: (m) => logs.push(m),
			stillDelegated: async (name) => onChain.has(name),
			undelegate: async (names) => { broadcasts.push(names); names.forEach((n) => onChain.delete(n)); return 'trx1'; },
		});
		beforeEach(async () => {
			onChain = new Set(['idle', 'poster', 'joiner', 'checker', 'young', 'paidguy', 'nocamp']);
			broadcasts = []; logs = [];
			await db.collection('signup_claims').insertMany([
				claim('idle'), claim('poster'), claim('joiner'), claim('checker'), claim('gone'),
				claim('young', { finalized_at: new Date(NOW - 10 * DAY) }),
				claim('nocamp', { promo_campaign: undefined }),
				claim('paidguy', { path: 'paid' }),
				claim('notdeleg', { delegated: false }),
			]);
			await db.collection('token_transactions').insertOne({ user: 'poster', reward_activity: 'Post', date: new Date(NOW - 3 * DAY) });
			await db.collection('token_transactions').insertOne({ user: 'idle', reward_activity: 'Post', date: new Date(NOW - 35 * DAY) });
			await db.collection('challenge_participants').insertOne({ entity: 'joiner', challenge_id: 'c1', joined_at: chainTs(NOW - 5 * DAY) });
			await db.collection('routine_completions').insertOne({ entity: 'checker', challenge_id: 'c1', day: '2026-12-10', at: new Date(NOW - 8 * DAY) });
		});

		it('picks only campaign promo signups past 30 days with no report, join or check-in, and only logs in a dry run', async () => {
			const out = await job({}).run();
			expect(out).toMatchObject({ live: false, candidates: 5, inactive: 2, would_undelegate: ['idle'], none_on_chain: 1 });
			expect(broadcasts).toEqual([]);
			expect(await db.collection('signup_claims').countDocuments({ undelegated_at: { $exists: true } })).toBe(0);
			expect(logs.join('\n')).toMatch(/dry run.*would be undelegated: idle/);
		});

		it('undelegates once when live, records it, and is a no-op on the next run', async () => {
			const out = await job({ promo_undelegate_live: true }).run();
			expect(out).toMatchObject({ undelegated: 1, none_on_chain: 1, failed: 0 });
			expect(broadcasts).toEqual([['idle']]);
			expect(await db.collection('signup_claims').findOne({ _id: 'signup:idle' })).toMatchObject({ undelegate_trx: 'trx1' });
			expect((await db.collection('signup_claims').findOne({ _id: 'signup:gone' })).undelegate_note).toBe('none_on_chain');
			const again = await job({ promo_undelegate_live: true }).run();
			expect(again).toMatchObject({ candidates: 3, inactive: 0, undelegated: 0 });
			expect(broadcasts).toHaveLength(1);
		});

		it('leaves a failed broadcast for the next run', async () => {
			const j = pc.createCampaignUndelegator({ getDb: () => db, getConfig: () => ({ promo_undelegate_live: true }), now: () => NOW,
				log: () => {}, stillDelegated: async () => true, undelegate: async () => { throw new Error('node down'); } });
			expect(await j.run()).toMatchObject({ failed: 2, undelegated: 0 });
			expect(await db.collection('signup_claims').countDocuments({ undelegated_at: { $exists: true } })).toBe(0);
		});

		it('honours promo_undelegate_inactive_days', async () => {
			const out = await job({ promo_undelegate_inactive_days: 45 }).run();
			expect(out.candidates).toBe(0);
		});
	});

	describe('JoinChallenge (arena tailer hook)', () => {
		let sent;
		const make = (enabled = true) => {
			const send = async (ev) => { sent.push(ev); return { sent: true }; };
			send.enabled = () => enabled;
			return pc.createJoinConversions({ getDb: () => db, send, now: () => NOW, log: () => {} });
		};
		const joinAt = chainTs(NOW - 2 * DAY);
		beforeEach(async () => {
			sent = [];
			await db.collection('promo_capi_events').deleteMany({});
			await db.collection('signup_claims').insertMany([
				claim('fan', { finalized_at: new Date(NOW - 5 * DAY), promo_capi: { fbp: 'fb.1.1700000000000.1', user_agent: 'UA' } }),
				claim('noconsent', { finalized_at: new Date(NOW - 5 * DAY) }),
				claim('modcode', { finalized_at: new Date(NOW - 5 * DAY), promo_campaign: undefined, promo_capi: { user_agent: 'UA' } }),
				claim('oldfan', { finalized_at: new Date(NOW - 40 * DAY), promo_capi: { user_agent: 'UA' } }),
			]);
		});

		it('sends one event for a consented campaign account, a random event_id (never the trx id), and never again on replay', async () => {
			const onJoined = make();
			expect(await onJoined({ entity: 'fan', challenge_id: 'c1', trx_id: 'tx1', at: joinAt })).toEqual({ sent: true });
			const marker = await db.collection('promo_capi_events').findOne({ _id: 'JoinChallenge:fan:c1' });
			expect(marker.event_id).toMatch(/^[0-9a-f]{32}$/);
			expect(sent).toEqual([{ fbp: 'fb.1.1700000000000.1', user_agent: 'UA', event_name: 'JoinChallenge', event_id: marker.event_id,
				event_time: Math.floor(Date.parse(joinAt + 'Z') / 1000), event_source_url: 'https://actifit.io/arena',
				custom_data: { challenge_id: 'c1', campaign: 'hs_meta_jan' } }]);
			expect(await onJoined({ entity: 'fan', challenge_id: 'c1', trx_id: 'tx1', at: joinAt })).toMatchObject({ reason: 'already_sent' });
			await onJoined({ entity: 'fan', challenge_id: 'c2', trx_id: 'tx2', at: joinAt });
			expect(sent).toHaveLength(2);
			// never the public trx id: it would name the Hive account to Meta
			expect(sent.map((e) => e.event_id)).not.toContain('tx1');
			expect(sent[1].event_id).not.toBe(sent[0].event_id);
		});

		it('sends nothing for non-consented, non-campaign, unknown or old signups, or a join too old for Meta', async () => {
			const onJoined = make();
			for (const entity of ['noconsent', 'modcode', 'oldfan', 'stranger']) {
				expect((await onJoined({ entity, challenge_id: 'c1', trx_id: 't-' + entity, at: joinAt })).sent).toBe(false);
			}
			expect((await onJoined({ entity: 'fan', challenge_id: 'c1', trx_id: 't', at: chainTs(NOW - 8 * DAY) })).sent).toBe(false);
			expect(sent).toEqual([]);
		});

		it('does nothing (no DB read) while CAPI is off, and never throws', async () => {
			const onJoined = pc.createJoinConversions({ getDb: () => { throw new Error('no db'); },
				send: Object.assign(async () => ({ sent: true }), { enabled: () => false }) });
			expect(await onJoined({ entity: 'fan', challenge_id: 'c1', trx_id: 'tx1', at: joinAt })).toEqual({ sent: false, reason: 'off' });
			const broken = pc.createJoinConversions({ getDb: () => { throw new Error('no db'); }, now: () => NOW,
				send: Object.assign(async () => ({ sent: true }), { enabled: () => true }), log: () => {} });
			expect(await broken({ entity: 'fan', challenge_id: 'c1', trx_id: 'tx1', at: joinAt })).toEqual({ sent: false, reason: 'error' });
		});

		it('drops a join too old for Meta before any DB read', async () => {
			const onJoined = pc.createJoinConversions({ getDb: () => { throw new Error('no db'); }, now: () => NOW,
				send: Object.assign(async () => ({ sent: true }), { enabled: () => true }), log: () => {} });
			expect(await onJoined({ entity: 'fan', challenge_id: 'c1', trx_id: 'tx1', at: chainTs(NOW - 8 * DAY) }))
				.toEqual({ sent: false, reason: 'out_of_window' });
		});

		it('removes the browser ids from signups past the window, and keeps them on younger ones', async () => {
			expect(await pc.purgeExpiredCapi(db, () => NOW)).toBe(1);
			const left = await db.collection('signup_claims').find({ promo_capi: { $exists: true } }).toArray();
			expect(left.map((c) => c.new_account).sort()).toEqual(['fan', 'modcode']);
			expect(await pc.purgeExpiredCapi(db, () => NOW)).toBe(0);
		});

		it('is off in the real sender without the CAPI config', () => {
			expect(pc.createMetaCapi({ getConfig: () => ({}), post: jest.fn() }).enabled()).toBe(false);
			expect(pc.createMetaCapi({ getConfig: () => ({ meta_capi_token: 't', meta_pixel_id: '1003110165851596' }), post: jest.fn() }).enabled()).toBe(true);
		});
	});

	describe('report', () => {
		it('counts signups, arena joins and check-ins per campaign, code and UTC day, and flags clusters', async () => {
			const day1 = new Date(NOW - DAY);
			await db.collection('signup_promo_codes').insertOne({ _id: 'p-old', code: 'OLD1' });
			await db.collection('signup_claims').insertMany([
				claim('runner1', { finalized_at: day1 }),
				claim('runner2', { finalized_at: day1 }),
				claim('maria', { finalized_at: new Date(NOW - 1000), promo_ip: '10.0.0.9' }),
				claim('legacy', { finalized_at: day1, promo_campaign: undefined, promo_code: undefined, promo_ip: undefined, promo_id: 'p-old' }),
				claim('ancient', { finalized_at: new Date(NOW - 20 * DAY) }),
				claim('pending1', { status: 'pending', finalized_at: day1 }),
			]);
			await db.collection('challenge_participants').insertMany([{ entity: 'runner1', challenge_id: 'a' }, { entity: 'runner1', challenge_id: 'b' }]);
			await db.collection('routine_completions').insertMany([{ entity: 'runner1', day: 'd1' }, { entity: 'maria', day: 'd2' }]);

			const r = await pc.buildPromoReport(db, { days: 7, now: () => NOW });
			expect(r.rows).toEqual([
				{ day: '2026-12-17', campaign: '', code: 'OLD1', signups: 1, arena_joiners: 0, arena_joins: 0, checkins: 0 },
				{ day: '2026-12-17', campaign: 'hs_meta_jan', code: 'HS1', signups: 2, arena_joiners: 1, arena_joins: 2, checkins: 1 },
				{ day: '2026-12-18', campaign: 'hs_meta_jan', code: 'HS1', signups: 1, arena_joiners: 0, arena_joins: 0, checkins: 1 },
			]);
			expect(r.clusters).toEqual(expect.arrayContaining([
				{ campaign: 'hs_meta_jan', code: 'HS1', kind: 'same_ip', group: 'ip-1', accounts: ['runner1', 'runner2'] },
				{ campaign: 'hs_meta_jan', code: 'HS1', kind: 'same_net24', group: 'net-1', accounts: ['maria', 'runner1', 'runner2'] },
				{ campaign: 'hs_meta_jan', code: 'HS1', kind: 'numbered_names', group: 'runner<n>', accounts: ['runner1', 'runner2'] },
			]));
			expect(JSON.stringify(r)).not.toContain('10.0.0');
			const only = await pc.buildPromoReport(db, { days: 7, now: () => NOW, campaign: 'nope' });
			expect(only.rows).toEqual([]);
		});
	});
});
