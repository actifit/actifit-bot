/**
 * promo_watch.js: what makes a campaign code pause, alert or stay open. The rules are pure and
 * always tested; the job runs against a real MongoDB (set MONGO_TEST_URI) and is skipped without it.
 */

const pw = require('../promo_watch');

const NOW = Date.parse('2027-01-05T12:00:00Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WORDS = ['anna', 'bert', 'cleo', 'dora', 'emil', 'fred', 'gina', 'hugo', 'iris', 'jack', 'kira', 'liam'];
/** n unrelated signups, one every `step` ms, each from its own network. */
const spread = (n, step = 2 * HOUR) => Array.from({ length: n }, (_, i) =>
	({ new_account: WORDS[i], promo_ip: (20 + i) + '.1.1.1', finalized_at: new Date(NOW - i * step) }));
const rate = (recent, older = [], cap = 10) => pw.judge(recent, older, cap, pw.DEFAULT_LIMITS);

describe('networkOf', () => {
	it.each([['10.1.2.3', '10.1.2'], ['::ffff:10.1.2.3', '10.1.2'], ['2001:db8:1:200::/56', '2001:db8:1'],
		['2001:0DB8:0001:ff00::1', '2001:db8:1'], ['2001:db8::1', '2001:db8:0'], ['::1', '0:0:0'],
		['2001:db8:1:2:3:4:5:6', '2001:db8:1'], ['unknown', null], ['', null], [undefined, null]])('%s -> %s', (ip, want) => {
		expect(pw.networkOf(ip)).toBe(want);
	});
});

describe('limitsFrom', () => {
	it('takes whole positive numbers from the settings and the defaults for the rest', () => {
		expect(pw.limitsFrom(null)).toEqual(pw.DEFAULT_LIMITS);
		expect(pw.limitsFrom({ promo_watch: { net: 6, numbered: 0, burst_min: '9', join_min: -1, other: 5 } })).toEqual({ ...pw.DEFAULT_LIMITS, net: 6 });
	});
});

describe('judge', () => {
	it('leaves ordinary signups alone', () => {
		expect(rate(spread(10))).toEqual({ pause: [], alerts: [] });
		expect(rate([])).toEqual({ pause: [], alerts: [] });
	});

	it('pauses on the 4th signup from one network, IPv4 or IPv6, not on the 3rd', () => {
		for (const ip of [(i) => '10.0.0.' + i, (i) => '2001:db8:7:' + i + '00::/56']) {
			const rows = spread(6).map((r, i) => (i < 4 ? { ...r, promo_ip: ip(i) } : r));
			expect(rate(rows).pause).toEqual([expect.stringContaining('4 signups from one network')]);
			expect(rate(rows.slice(1)).pause).toEqual([]);
		}
	});

	it('signups without a known address are not one network', () => {
		expect(rate(spread(8).map((r) => ({ ...r, promo_ip: 'unknown' }))).pause).toEqual([]);
	});

	it('pauses on the 3rd numbered version of a name, not on the 2nd', () => {
		const rows = spread(5).map((r, i) => (i < 3 ? { ...r, new_account: 'fitjoe' + (i + 7) } : r));
		expect(rate(rows).pause).toEqual([expect.stringContaining('3 numbered names')]);
		expect(rate(rows.slice(1)).pause).toEqual([]);
	});

	it('a burst alone only alerts; with a weaker sign it pauses', () => {
		const burst = spread(5, 7 * MIN);
		expect(rate(burst)).toEqual({ pause: [], alerts: [{ key: 'burst', text: '5 signups within 30 minutes' }] });
		expect(rate(spread(5, 8 * MIN)).alerts).toEqual([]);
		expect(rate(burst, [], 30).alerts).toEqual([]); // half of a larger day
		expect(rate(burst.map((r, i) => (i < 3 ? { ...r, promo_ip: '10.0.0.' + i } : r))).pause).toEqual([expect.stringContaining('one network')]);
		expect(rate(burst.map((r, i) => (i < 2 ? { ...r, new_account: 'joe' + i } : r))).pause).toEqual([expect.stringContaining('numbered names')]);
		expect(rate(burst, spread(10).map((r) => ({ ...r, joined: false }))).pause).toEqual([expect.stringContaining('joined a challenge')]);
	});

	it('few joins only alert, and only with a full sample', () => {
		const older = (joined, n = 10) => spread(n).map((r, i) => ({ ...r, joined: i < joined }));
		expect(rate([], older(1))).toEqual({ pause: [], alerts: [expect.objectContaining({ key: 'joins' })] });
		expect(rate([], older(2)).alerts).toEqual([]);
		expect(rate([], older(0, 9)).alerts).toEqual([]);
	});

	it('never names an address', () => {
		const rows = spread(5, MIN).map((r, i) => ({ ...r, promo_ip: '10.0.0.' + i, new_account: 'joe' + i }));
		expect(JSON.stringify(rate(rows))).not.toContain('10.0.0');
	});
});

const MONGO_URI = process.env.MONGO_TEST_URI;
(MONGO_URI ? describe : describe.skip)('the job, against a real MongoDB', () => {
	const { MongoClient } = require('mongodb');
	let client, db, mails, mailOk, clock, watch, logs, config;
	const codes = () => db.collection('signup_promo_codes');
	const code = (id) => codes().findOne({ _id: id });
	const beat = () => db.collection('signup_watch_state').findOne({ _id: 'promo_watch' });
	const addCode = (id, over = {}) => codes().insertOne({ _id: id, code: 'C' + id, source: 'campaign', campaign: 'hs', entries: 50, daily_cap: 10, ...over });
	const addClaims = (id, rows, over = {}) => db.collection('signup_claims').insertMany(rows.map((r) => ({ promo_id: id, status: 'created', ...r, ...over })));
	const oneNet = (n = 4) => spread(n).map((r, i) => ({ ...r, promo_ip: '10.0.0.' + i }));

	beforeAll(async () => {
		client = await MongoClient.connect(MONGO_URI);
		db = client.db('promo_watch_test_' + process.pid);
	});
	afterAll(async () => {
		if (db) await db.dropDatabase();
		if (client) await client.close();
	});
	beforeEach(async () => {
		for (const c of ['signup_claims', 'signup_promo_codes', 'signup_watch_state', 'settings', 'challenge_participants']) await db.collection(c).deleteMany({});
		mails = []; mailOk = true; clock = NOW; logs = []; config = { report_emails: ['ops@example.invalid'] };
		watch = pw.createPromoWatch({ getDb: () => db, getConfig: () => config, now: () => clock, log: (m) => logs.push(m),
			sendMail: async (subject, body) => { if (!mailOk) throw new Error('smtp'); mails.push(subject + '\n' + body); } });
	});

	it('pauses only the code with the signs, mails once without an address, and keeps cap and entries', async () => {
		await addCode('a'); await addCode('b');
		await addClaims('a', oneNet()); await addClaims('b', spread(6));
		expect(await watch.run()).toMatchObject({ checked: 2, paused: ['Ca'], errors: 0 });
		expect(await code('a')).toMatchObject({ paused: true, daily_cap: 10, entries: 50, paused_at: new Date(NOW), watch_after: new Date(NOW) });
		expect((await code('a')).pause_mail_pending).toBeUndefined();
		expect((await code('b')).paused).toBeUndefined();
		expect(mails).toHaveLength(1);
		expect(mails[0]).toContain('Ca is paused');
		expect(mails[0] + logs.join()).not.toContain('10.0.0');
		await watch.run();
		expect(mails).toHaveLength(1);
	});

	it('a person can resume the code: the signups already looked at do not pause it again, new ones do', async () => {
		await addCode('a'); await addClaims('a', oneNet());
		await watch.run();
		await codes().updateOne({ _id: 'a' }, { $unset: { paused: '' } });
		clock += 10 * MIN;
		await watch.run();
		expect((await code('a')).paused).toBeUndefined();
		await addClaims('a', oneNet().map((r, i) => ({ ...r, finalized_at: new Date(clock + i) })));
		clock += 10 * MIN;
		await watch.run();
		expect((await code('a')).paused).toBe(true);
	});

	it('pauses even when mail is down, and mails once it is back', async () => {
		await addCode('a'); await addClaims('a', oneNet()); mailOk = false;
		await watch.run();
		expect(await code('a')).toMatchObject({ paused: true, pause_mail_pending: true });
		expect((await beat()).at).toEqual(new Date(NOW));
		mailOk = true;
		await watch.run(); await watch.run();
		expect(mails).toHaveLength(1);
	});

	it('looks only at accounts made in the last 24 hours with that code', async () => {
		await addCode('a');
		await addClaims('a', oneNet().map((r) => ({ ...r, finalized_at: new Date(NOW - DAY - 1) })));
		await addClaims('a', oneNet(), { status: 'failed' });
		await addClaims('other', oneNet());
		await watch.run();
		expect((await code('a')).paused).toBeUndefined();
	});

	it('leaves other codes, expired codes and codes paused by hand alone', async () => {
		await addCode('mod', { source: 'moderator' }); await addCode('old', { expires_at: new Date(NOW - 1) }); await addCode('hand', { paused: true });
		for (const id of ['mod', 'old', 'hand']) await addClaims(id, oneNet());
		expect(await watch.run()).toMatchObject({ checked: 0, paused: [] });
		expect(mails).toEqual([]);
	});

	it('an alert is mailed once a day and the code stays open', async () => {
		await addCode('a'); await addClaims('a', spread(5, MIN));
		await watch.run(); clock += HOUR; await watch.run();
		expect(mails).toHaveLength(1);
		expect((await code('a')).paused).toBeUndefined();
		await addClaims('a', spread(5, MIN).map((r) => ({ ...r, finalized_at: new Date(NOW + DAY + HOUR) })));
		clock = NOW + DAY + 2 * HOUR; await watch.run();
		expect(mails).toHaveLength(2);
	});

	it('counts who joined among the newest ten older signups', async () => {
		await addCode('a');
		const older = spread(12).map((r, i) => ({ ...r, finalized_at: new Date(NOW - DAY - (i + 1) * MIN) }));
		await addClaims('a', older);
		await db.collection('challenge_participants').insertMany([{ entity: older[0].new_account }, { entity: older[0].new_account }, { entity: older[11].new_account }]);
		await watch.run();
		expect(mails.join()).toContain('only 1 of the last 10');
	});

	it('follows the limits in the settings doc', async () => {
		await db.collection('settings').insertOne({ _id: 'signup_with_keys', promo_watch: { net: 5 } });
		await addCode('a'); await addClaims('a', oneNet());
		await watch.run();
		expect((await code('a')).paused).toBeUndefined();
	});

	it('writes no heartbeat when a check fails, still checks the other codes, and mails after three failures', async () => {
		await addCode('a'); await addCode('b'); await addClaims('b', oneNet());
		const real = db.collection.bind(db);
		const broken = { collection: (n) => (n !== 'signup_claims' ? real(n) : { find: (q, o) => { if (q.promo_id === 'a') throw new Error('boom'); return real(n).find(q, o); } }) };
		watch = pw.createPromoWatch({ getDb: () => broken, getConfig: () => config, now: () => clock, sendMail: async (s) => { mails.push(s); } });
		expect(await watch.run()).toMatchObject({ errors: 1, paused: ['Cb'] });
		expect(await beat()).toBeNull();
		await watch.run(); await watch.run(); await watch.run();
		expect(mails.filter((m) => m.includes('failing'))).toHaveLength(1);
	});

	it('shares one run between overlapping calls and never throws', async () => {
		await addCode('a'); await addClaims('a', oneNet());
		const [x, y] = await Promise.all([watch.run(), watch.run()]);
		expect(x).toBe(y);
		watch = pw.createPromoWatch({ getDb: () => { throw new Error('no db'); }, getConfig: () => config, sendMail: async () => {} });
		expect(await watch.run()).toMatchObject({ errors: 1 });
	});
});
