/**
 * earned_signups_legacy_codes.js
 *
 * Signup codes made by the retired earned-links route are assigned to a user but carry no
 * `source`, no expiry and the referrer reward. The signup path no longer redeems them
 * (signup_with_keys.js notLegacyAssigned), so they are harmless as they are; this script
 * reports them and, with --neutralise, sets their entries to 0 so they also disappear from
 * every count. Moderator codes (source 'moderator', no assigned_user) and new earned codes
 * (source 'earned') are never touched.
 *
 * USAGE (on a server with config.json):
 *   node scripts/earned_signups_legacy_codes.js               # read-only report
 *   node scripts/earned_signups_legacy_codes.js --neutralise  # entries -> 0, marks them
 */

const { MongoClient } = require('mongodb');
const config = require('../config.json');

const NEUTRALISE = process.argv.slice(2).includes('--neutralise');
const LEGACY = { assigned_user: { $exists: true, $ne: null }, source: { $exists: false } };

(async () => {
	const client = new MongoClient(config.testing ? config.mongo_local : config.mongo_uri);
	await client.connect();
	try {
		const promos = client.db(config.db_name).collection('signup_promo_codes');
		const all = await promos.countDocuments(LEGACY);
		const usable = await promos.countDocuments(Object.assign({ entries: { $gt: 0 } }, LEGACY));
		const owners = await promos.distinct('assigned_user', Object.assign({ entries: { $gt: 0 } }, LEGACY));
		console.log('legacy assigned codes: ' + all + ' in all, ' + usable + ' with entries left, held by ' + owners.length + ' account(s)');
		if (!NEUTRALISE) { console.log('read-only: run with --neutralise to set their entries to 0'); return; }
		const r = await promos.updateMany(Object.assign({ entries: { $gt: 0 } }, LEGACY),
			{ $set: { entries: 0, neutralised_at: new Date(), neutralised_reason: 'retired earned-links route' } });
		console.log('neutralised ' + r.modifiedCount + ' code(s)');
	} finally {
		await client.close();
	}
})().catch((e) => { console.error(e && e.message); process.exit(1); });
