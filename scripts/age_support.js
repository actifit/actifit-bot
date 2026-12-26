/**
 * Shared by the age assurance (18+) support scripts (age_flag.js, age_clear.js,
 * age_held_rewards.js): argument parsing, the held-rewards listing, and the connection.
 * Each script exports run(db, args, print) for tests; only a direct run reads config.json.
 */

const ageGate = require('../age_gate');

/** A support name for --by: letters, digits, '.', '_' and '-', 1 to 32 characters. */
const BY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

/**
 * {account, by, dryRun, markPaid, error} from argv (after the script name). Strict, so a typo
 * never acts: an unknown option, a missing or '--' value, a bad --by, or anything but exactly
 * one valid account name sets `error` (and the scripts then do nothing). `allowed` lists the
 * options this script takes: another script's option is refused too (it would not act here).
 */
function parseArgs(args, allowed) {
	const empty = { account: null, by: null, dryRun: false, markPaid: null, error: null };
	const out = { ...empty };
	const positional = [];
	const value = (i, name) => {
		const v = args[i];
		if (typeof v !== 'string' || v === '' || v.startsWith('--')) throw new Error(name + ' needs a value');
		return v;
	};
	try {
		for (let i = 0; i < args.length; i++) {
			const a = args[i];
			if (a.startsWith('--') && !allowed.includes(a)) throw new Error('unknown option ' + a);
			if (a === '--by') out.by = value(++i, '--by');
			else if (a === '--mark-paid') out.markPaid = value(++i, '--mark-paid');
			else if (a === '--dry-run') out.dryRun = true;
			else positional.push(a);
		}
		if (out.by !== null && !BY_RE.test(out.by)) throw new Error('--by must be a simple name');
		if (positional.length !== 1) throw new Error('give exactly one account');
		out.account = ageGate.accountKey(positional[0]);
		if (!out.account) throw new Error('not a valid account name');
	} catch (e) {
		return { ...empty, error: e.message };
	}
	return out;
}

/**
 * Prints the account's held items, one per line. A held item whose payout's own records show
 * it paid is marked ALREADY PAID; an item's note (e.g. the weekly file to check) is printed too.
 */
async function printHeld(db, account, print) {
	const items = await ageGate.heldRewards(db, account);
	if (!items.length) { print('held rewards for @' + account + ': none'); return items; }
	print('held rewards for @' + account + ' (' + items.length + '):');
	for (const h of items) {
		const paid = h.status === 'held' && await ageGate.paidInLedger(db, h);
		print('  ' + h._id + '  ' + h.kind + '  ' + h.amount + ' ' + h.currency + '  ' + h.status
			+ '  held ' + h.held_at + (h.user !== account ? '  payee @' + h.user : '')
			+ (h.status === 'paid' ? '  paid ' + h.paid_at + ' by ' + h.paid_by : '')
			+ (paid ? '  ALREADY PAID - do not pay' : '')
			+ (h.note ? '  note: ' + h.note : ''));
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
