/**
 * signup_steps.js: where people stop on a campaign link. Runs against a real MongoDB (set
 * MONGO_TEST_URI); skipped without it.
 */
const { createSignupSteps, stepsReport, ensureStepIndexes, STEPS, COLLECTION } = require('../signup_steps');
const pc = require('../promo_campaigns');

const NOW = Date.parse('2027-01-05T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const withMongo = process.env.MONGO_TEST_URI ? describe : describe.skip;

withMongo('signup steps', () => {
	const { MongoClient } = require('mongodb');
	let client, db;
	beforeAll(async () => {
		client = await MongoClient.connect(process.env.MONGO_TEST_URI);
		db = client.db('signup_steps_test_' + process.pid);
	});
	afterAll(async () => { await db.dropDatabase(); await client.close(); });
	beforeEach(async () => {
		await db.dropDatabase();
		await db.collection('signup_promo_codes').insertMany([
			{ code: 'hs_ads', source: 'campaign', campaign: 'hs' },
			{ code: 'other', source: 'campaign', campaign: 'else' },
			{ code: 'FRIEND1', source: 'earned' },
		]);
	});
	const make = (now = () => NOW) => createSignupSteps({ getDb: () => db, now });

	it('counts each step per code and UTC day, all at once too, and stores nothing else', async () => {
		const s = make();
		await Promise.all(Array.from({ length: 20 }, () => s.count({ code: 'hs_ads', step: 'form' })));
		await s.count({ code: 'hs_ads', step: 'created', ip: '1.2.3.4', name: 'x' });
		expect(await db.collection(COLLECTION).find().toArray()).toEqual([{
			_id: '2027-01-05|hs_ads', day: '2027-01-05', code: 'hs_ads', campaign: 'hs', steps: { form: 20, created: 1 },
			expires_at: new Date(NOW + 120 * DAY),
		}]);
	});

	it.each([
		['an unknown code', { code: 'nope', step: 'form' }],
		['a member\'s own code', { code: 'FRIEND1', step: 'form' }],
		['an unknown step', { code: 'hs_ads', step: 'steps.$where' }],
		['a step that is not text', { code: 'hs_ads', step: ['form'] }],
		['a code that is a query', { code: { $ne: null }, step: 'form' }],
		['nothing', undefined],
	])('ignores %s', async (_, body) => {
		expect(await make().count(body)).toBe(false);
		expect(await db.collection(COLLECTION).countDocuments()).toBe(0);
	});

	it('looks a code up once a minute at most', async () => {
		let t = NOW, reads = 0;
		const spy = { collection: (n) => { if (n === 'signup_promo_codes') reads++; return db.collection(n); } };
		const s = createSignupSteps({ getDb: () => spy, now: () => t });
		for (let i = 0; i < 5; i++) { await s.count({ code: 'hs_ads', step: 'form' }); await s.count({ code: 'nope', step: 'form' }); }
		expect(reads).toBe(2);
		t += 61 * 1000;
		await s.count({ code: 'hs_ads', step: 'form' });
		expect(reads).toBe(3);
	});

	it('reports every step per day, only in the period and campaign asked for', async () => {
		await make(() => NOW - 10 * DAY).count({ code: 'hs_ads', step: 'form' });
		await make(() => NOW - DAY).count({ code: 'hs_ads', step: 'form' });
		await make().count({ code: 'hs_ads', step: 'saved' });
		await make().count({ code: 'other', step: 'form' });
		const zero = Object.fromEntries(STEPS.map((s) => [s, 0]));
		const mine = { campaign: 'hs', code: 'hs_ads', ...zero };
		expect(await stepsReport(db, { since: new Date(NOW - 7 * DAY), campaign: 'hs' }))
			.toEqual([{ ...mine, day: '2027-01-04', form: 1 }, { ...mine, day: '2027-01-05', saved: 1 }]);
		const full = await pc.buildPromoReport(db, { days: 7, now: () => NOW });
		expect(full.steps.map((r) => r.day + ' ' + r.code)).toEqual(['2027-01-04 hs_ads', '2027-01-05 hs_ads', '2027-01-05 other']);
	});

	it('old counts expire by index', async () => {
		await ensureStepIndexes(db);
		expect((await db.collection(COLLECTION).indexes()).find((i) => i.name === 'signup_steps_ttl')).toMatchObject({ key: { expires_at: 1 }, expireAfterSeconds: 0 });
	});
});
