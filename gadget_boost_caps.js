'use strict';
/*
 * The most that stacked gadgets may add to one report, per boost kind (`<boost_unit>:<boost_type>`).
 * The voter applies the caps and stores the ones in force each round in the settings doc
 * {_id: 'gadget_boost_caps', caps, until, updated_at}; GET /gadgetBoostCaps serves them for display.
 *
 * Answers { caps, until }: `until` is the ISO time a temporary cap ends, or null. `caps` is {} when
 * nothing usable is stored: no doc, one the voter has not refreshed for MAX_AGE_MS, or one whose
 * `until` has passed (the voter's next round stores the normal caps). Clients then show no limits
 * rather than wrong ones.
 * Load-time safe: no config or DB access at require.
 */

const MAX_AGE_MS = 3 * 24 * 3600 * 1000;
const time = (v) => (v instanceof Date ? v.getTime() : NaN);

async function currentCaps(db, nowMs = Date.now()) {
	const doc = await db.collection('settings').findOne({ _id: 'gadget_boost_caps' });
	if (!doc || !doc.caps || typeof doc.caps !== 'object' || !(nowMs - time(doc.updated_at) <= MAX_AGE_MS)) return { caps: {}, until: null };
	if (time(doc.until) <= nowMs) return { caps: {}, until: null };
	const caps = {};
	for (const [kind, cap] of Object.entries(doc.caps)) if (Number.isFinite(cap) && cap >= 0) caps[kind] = cap;
	return { caps, until: Number.isFinite(time(doc.until)) ? doc.until.toISOString() : null };
}

module.exports = { currentCaps, MAX_AGE_MS };
