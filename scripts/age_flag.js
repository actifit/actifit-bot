/**
 * age_flag.js - age assurance (18+): support sets a flag on an account (source 'support', so
 * an 18_plus login never clears it; only age_clear.js does) and ends its sessions.
 *
 * USAGE (on a server with config.json):
 *   node scripts/age_flag.js <account> --by <support name>
 */

const ageGate = require('../age_gate');
const { parseArgs, main } = require('./age_support');

async function run(db, args, print = console.log) {
	const a = parseArgs(args, ['--by']);
	if (a.error) print('error: ' + a.error);
	if (!a.account || !a.by) { print('usage: node scripts/age_flag.js <account> --by <name>'); return 2; }
	// a warning only (support may flag ahead of a first login): a typo usually shows up here
	const known = await db.collection('user_tokens').findOne({ _id: a.account }, { projection: { _id: 1 } })
		|| await db.collection('user_login_token').findOne({ user: a.account }, { projection: { _id: 1 } })
		|| await db.collection(ageGate.COLLECTION).findOne({ _id: a.account }, { projection: { _id: 1 } });
	if (!known) print('warning: @' + a.account + ' has never used Actifit (no balance, session or age record); check the spelling');
	await ageGate.supportFlag(db, a.account, { by: a.by });
	print('@' + a.account + ': flagged by support (' + a.by + '), sessions ended');
	return 0;
}

module.exports = { run };
if (require.main === module) main(run);
