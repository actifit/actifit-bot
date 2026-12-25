/**
 * Shared by the age assurance (18+) support scripts (age_flag.js, age_clear.js,
 * age_held_rewards.js): argument parsing, the held-rewards listing, and the connection.
 * Each script exports run(db, args, print) for tests; only a direct run reads config.json.
 */

const ageGate = require('../age_gate');

/** {account, by, dryRun, markPaid} from argv (after the script name). */
function parseArgs(args) {
	const out = { account: null, by: null, dryRun: false, markPaid: null };
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '--by') out.by = args[++i] || null;
		else if (a === '--mark-paid') out.markPaid = args[++i] || null;
		else if (a === '--dry-run') out.dryRun = true;
		else if (!out.account && !a.startsWith('--')) out.account = ageGate.accountKey(a);
	}
	return out;
}

async function printHeld(db, account, print) {
	const items = await ageGate.heldRewards(db, account);
	if (!items.length) { print('held rewards for @' + account + ': none'); return items; }
	print('held rewards for @' + account + ' (' + items.length + '):');
	for (const h of items) {
		print('  ' + h._id + '  ' + h.kind + '  ' + h.amount + ' ' + h.currency + '  ' + h.status
			+ '  held ' + h.held_at + (h.user !== account ? '  payee @' + h.user : '')
			+ (h.status === 'paid' ? '  paid ' + h.paid_at + ' by ' + h.paid_by : ''));
	}
	return items;
}

/** Runs `run(db, args, print)` against the configured database, then exits with its code. */
function main(run) {
	const { MongoClient } = require('mongodb');
	const config = require('../config.json');
	(async () => {
		const client = new MongoClient(config.testing ? config.mongo_local : config.mongo_uri);
		await client.connect();
		try {
			process.exitCode = await run(client.db(config.db_name), process.argv.slice(2), console.log);
		} finally {
			await client.close();
		}
	})().catch((e) => { console.error(e && e.message); process.exit(1); });
}

module.exports = { parseArgs, printHeld, main };
