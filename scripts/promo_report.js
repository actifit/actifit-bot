/**
 * promo_report.js
 *
 * Daily report of promo-code signups (promo_campaigns.buildPromoReport): per campaign, code
 * and UTC day the signups, how many of those accounts joined the Arena (and how often) and
 * their routine check-ins, then suspicious clusters per code (same IP, same /24, numbered
 * names). IPs are never printed: clusters label them ip-1, net-1. Read-only.
 * Same data as GET /admin/promoReport (x-admin-token).
 *
 * USAGE (on a server with config.json):
 *   node scripts/promo_report.js                         # last 7 UTC days
 *   node scripts/promo_report.js --days 30
 *   node scripts/promo_report.js --campaign hs_meta_jan
 *   node scripts/promo_report.js --json
 */

const { MongoClient } = require('mongodb');
const config = require('../config.json');
const { buildPromoReport } = require('../promo_campaigns');

const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i !== -1 ? args[i + 1] : undefined; };
const days = Math.min(Math.max(parseInt(arg('--days'), 10) || 7, 1), 90);
const campaign = arg('--campaign');

(async () => {
	const client = new MongoClient(config.testing ? config.mongo_local : config.mongo_uri);
	await client.connect();
	try {
		const report = await buildPromoReport(client.db(config.db_name), { days, campaign });
		if (args.includes('--json')) { console.log(JSON.stringify(report, null, 2)); return; }
		console.log('promo signups since ' + report.since + (campaign ? ' (campaign ' + campaign + ')' : ''));
		console.table(report.rows);
		console.log('where people stop (page visits per step, signup_steps.js)');
		console.table(report.steps);
		if (!report.clusters.length) { console.log('no suspicious clusters'); return; }
		console.log('suspicious clusters:');
		for (const c of report.clusters) {
			console.log('  ' + (c.campaign || '-') + ' / ' + c.code + ': ' + c.kind + ' ' + c.group + ' -> ' + c.accounts.join(', '));
		}
	} finally {
		await client.close();
	}
})().catch((e) => { console.error(e && e.message); process.exit(1); });
