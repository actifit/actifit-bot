// gadget_boost_caps.js: GET /gadgetBoostCaps (the voter's per-report caps, for display).
const fs = require('fs');
const path = require('path');
const { createMockDb } = require('./helpers/mock-db');
const { currentCaps, MAX_AGE_MS } = require('../gadget_boost_caps');

describe('gadget boost caps', () => {
	const NOW = Date.parse('2027-01-05T12:00:00Z');
	const NONE = { caps: {}, until: null };
	const doc = (over = {}) => ({ _id: 'gadget_boost_caps', caps: { 'AFIT:unit': 100, 'User Rank:unit': 30 },
		until: new Date('2027-03-01T00:00:00Z'), updated_at: new Date(NOW - 3600e3), ...over });
	const read = (d) => currentCaps(createMockDb({ settings: d ? [d] : [] }), NOW);

	test('serves the stored caps and when a temporary one ends', async () => {
		expect(await read(doc())).toEqual({ caps: { 'AFIT:unit': 100, 'User Rank:unit': 30 }, until: '2027-03-01T00:00:00.000Z' });
		expect((await read(doc({ until: null }))).until).toBe(null);
	});

	test('no doc, a malformed one, or one not refreshed for three days gives none', async () => {
		for (const d of [null, doc({ caps: null }), doc({ caps: 'x' }), doc({ updated_at: undefined }),
			doc({ updated_at: new Date(NOW - MAX_AGE_MS - 1) })]) expect(await read(d)).toEqual(NONE);
		expect((await read(doc({ updated_at: new Date(NOW - MAX_AGE_MS) }))).caps['AFIT:unit']).toBe(100);
	});

	test('from the moment a temporary cap ends, none until the voter stores the normal ones', async () => {
		expect(await read(doc({ until: new Date(NOW) }))).toEqual(NONE);
		expect((await read(doc({ until: new Date(NOW + 1) }))).caps['AFIT:unit']).toBe(100);
	});

	test('a cap that is not a number is left out; 0 is kept', async () => {
		expect((await read(doc({ caps: { a: 'x', b: -1, c: 0, d: Infinity } }))).caps).toEqual({ c: 0 });
	});

	test('the route is wired, rate limited, and answers no limits on a failure', () => {
		const src = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8').replace(/\r/g, '');
		expect(src).toMatch(/app\.get\('\/gadgetBoostCaps', cosmeticsReadRateLimit,[\s\S]{0,120}gadgetBoostCaps\.currentCaps\(db\)[\s\S]{0,140}status\(500\)\.json\(\{ caps: \{\}, until: null \}\)/);
	});
});
