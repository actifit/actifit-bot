/**
 * age_clear.js - age assurance (18+): support clears a flag (any source). The row is kept as a
 * record (under18: false, cleared_at, cleared_by: <name>, cleared_source: 'support'), and the
 * account's held rewards are printed (pay them by hand, then age_held_rewards.js --mark-paid).
 * After clearing, tell the user to clear the Actifit app's storage (or reinstall the app) so
 * the phone's own flag goes too. Other API processes see the change within 60s.
 *
 * USAGE (on a server with config.json):
 *   node scripts/age_clear.js <account> --by <support name> [--dry-run]
 */

const ageGate = require('../age_gate');
const { parseArgs, printHeld, main } = require('./age_support');

async function run(db, args, print = console.log) {
	const a = parseArgs(args, ['--by', '--dry-run']);
	if (a.error) print('error: ' + a.error);
	if (!a.account || !a.by) { print('usage: node scripts/age_clear.js <account> --by <name> [--dry-run]'); return 2; }
	const row = await db.collection(ageGate.COLLECTION).findOne({ _id: a.account });
	let code = 0;
	if (!row || row.under18 !== true) {
		print('@' + a.account + ': not flagged, nothing to clear');
	} else if (a.dryRun) {
		print('@' + a.account + ': flagged (source ' + (row.source || 'unknown') + '); dry run, nothing changed');
	} else if (await ageGate.clearFlag(db, a.account, { by: a.by, source: ageGate.SUPPORT_SOURCE })) {
		print('@' + a.account + ': flag cleared by ' + a.by);
		print('tell the user to clear the Actifit app\'s storage (or reinstall the app) so the phone\'s own flag goes too');
	} else {
		print('@' + a.account + ': changed meanwhile, nothing cleared; run again');
		code = 1;
	}
	await printHeld(db, a.account, print);
	return code;
}

module.exports = { run };
if (require.main === module) main(run);
