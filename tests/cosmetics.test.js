// cosmetics.js: GET /activeCosmetics/:user (Snow Globe frame, holiday 2026 part 2).
const { createMockDb } = require('./helpers/mock-db');
const cos = require('../cosmetics');

describe('cosmetics', () => {
	const NOW = Date.parse('2026-12-23T12:00:00Z');
	const UNTIL = '2027-01-06T00:00:00Z';
	const globe = (over = {}) => ({ _id: 'p-globe', name: 'Snow Globe', cosmetic: { kind: 'frame', id: 'snow_globe' }, cosmetic_until: UNTIL, ...over });
	const seed = (products, rows) => createMockDb({ products, user_gadgets: rows });

	test('a held copy shows the cosmetic as a bare array entry with an ISO until', async () => {
		const db = seed([globe(), { _id: 'p-other', name: 'Boost' }], [{ user: 'alice', gadget: 'p-globe', status: 'bought' }]);
		expect(await cos.activeCosmetics(db, 'alice', NOW)).toEqual([{ id: 'snow_globe', kind: 'frame', until: '2027-01-06T00:00:00.000Z' }]);
	});

	test('bought, active and used-up copies and @-prefixed rows count; friend boosts and other statuses do not', async () => {
		const db = seed([globe()], [{ user: '@bob', gadget: 'p-globe', status: 'active' }, { user: 'carol', gadget: 'p-globe', status: 'consumed' },
			{ user: 'erin', benefic: 'dave', gadget: 'p-globe', status: 'active' }, { user: 'frank', gadget: 'p-globe', status: 'placed' }]);
		expect((await cos.activeCosmetics(db, 'bob', NOW)).map((c) => c.id)).toEqual(['snow_globe']);
		expect((await cos.activeCosmetics(db, 'carol', NOW)).map((c) => c.id)).toEqual(['snow_globe']);
		expect(await cos.activeCosmetics(db, 'dave', NOW)).toEqual([]);
		expect(await cos.activeCosmetics(db, 'frank', NOW)).toEqual([]);
	});

	test('a cosmetic past, at, or without a valid cosmetic_until does not show', async () => {
		for (const until of ['2026-12-01T00:00:00Z', new Date(NOW).toISOString(), undefined, 'soon']) {
			const db = seed([globe({ cosmetic_until: until })], [{ user: 'alice', gadget: 'p-globe', status: 'bought' }]);
			expect(await cos.activeCosmetics(db, 'alice', NOW)).toEqual([]);
		}
	});

	test('unknown, malformed or missing users get []', async () => {
		const db = seed([globe()], [{ user: 'alice', gadget: 'p-globe', status: 'bought' }]);
		expect(await cos.activeCosmetics(db, 'nobody', NOW)).toEqual([]);
		for (const bad of ['', undefined, null, 'ab', 'Robert"); drop', 'a'.repeat(17), '{"$ne":1}']) {
			expect(await cos.activeCosmetics(db, bad, NOW)).toEqual([]);
		}
		expect(await cos.activeCosmetics(db, '@Alice', NOW)).toHaveLength(1);
	});

	test('two products with the same cosmetic give one entry, with the later until', async () => {
		const db = seed([globe(), globe({ _id: 'p-globe2', cosmetic_until: '2027-02-01T00:00:00Z' })],
			[{ user: 'alice', gadget: 'p-globe', status: 'bought' }, { user: 'alice', gadget: 'p-globe2', status: 'active' }, { user: 'alice', gadget: 'p-globe', status: 'active' }]);
		expect(await cos.activeCosmetics(db, 'alice', NOW)).toEqual([{ id: 'snow_globe', kind: 'frame', until: '2027-02-01T00:00:00.000Z' }]);
	});

	test('a malformed cosmetic field is ignored, and kind defaults to frame', async () => {
		for (const cosmetic of [null, 'snow_globe', { kind: 'frame' }, { id: 'Snow Globe!' }, { id: 5 }]) {
			const db = seed([globe({ cosmetic })], [{ user: 'alice', gadget: 'p-globe', status: 'bought' }]);
			expect(await cos.activeCosmetics(db, 'alice', NOW)).toEqual([]);
		}
		const db = seed([globe({ cosmetic: { id: 'snow_globe' } })], [{ user: 'alice', gadget: 'p-globe', status: 'bought' }]);
		expect((await cos.activeCosmetics(db, 'alice', NOW))[0].kind).toBe('frame');
	});

	test('a malformed user never reaches the user_gadgets query', async () => {
		const db = seed([globe()], [{ gadget: 'p-globe', status: 'bought' }]);
		for (const bad of ['', null, undefined, 'x']) expect(await cos.activeCosmetics(db, bad, NOW)).toEqual([]);
		expect(db.collection('user_gadgets').find).not.toHaveBeenCalled();
	});

	test('ObjectId product ids match the row\'s gadget ObjectId, and an unsafe kind falls back to frame', async () => {
		const { ObjectId } = require('mongodb');
		const id = new ObjectId();
		const db = seed([globe({ _id: id, cosmetic: { kind: '<b>x</b>', id: 'snow_globe' } })], [{ user: 'alice', gadget: new ObjectId(String(id)), status: 'bought' }]);
		expect(await cos.activeCosmetics(db, 'alice', NOW)).toEqual([{ id: 'snow_globe', kind: 'frame', until: '2027-01-06T00:00:00.000Z' }]);
	});

	test('only rows of the showing products are read, and only their gadget field', async () => {
		const db = seed([globe(), globe({ _id: 'p-old', cosmetic_until: '2026-01-01T00:00:00Z' })],
			[{ user: 'alice', gadget: 'p-globe', status: 'consumed' }, { user: 'alice', gadget: 'p-boost', status: 'consumed' }]);
		expect(await cos.activeCosmetics(db, 'alice', NOW)).toHaveLength(1);
		const [query, opts] = db.collection('user_gadgets').find.mock.calls[0];
		expect(query.gadget).toEqual({ $in: ['p-globe'] });
		expect(opts).toEqual({ projection: { gadget: 1 } });
		expect(db.collection('products').find.mock.calls[0][1]).toEqual({ projection: { cosmetic: 1, cosmetic_until: 1 } });
	});

	test('with no showing cosmetic product, user_gadgets is not read', async () => {
		const db = seed([globe({ cosmetic_until: '2026-01-01T00:00:00Z' })], [{ user: 'alice', gadget: 'p-globe', status: 'bought' }]);
		expect(await cos.activeCosmetics(db, 'alice', NOW)).toEqual([]);
		expect(db.collection('user_gadgets').find).not.toHaveBeenCalled();
	});
});
