/**
 * age_held_rewards.js - age assurance (18+): lists the rewards held for an account (what it
 * would have been paid while flagged, age_held_rewards), and marks one paid once support has
 * paid it by hand. Marking is refused while the account is flagged, and when the payout's own
 * records show it was paid automatically. Nothing is paid here. Run by support only after the
 * owner has approved the case.
 *
 * USAGE (on a server with config.json):
 *   node scripts/age_held_rewards.js <account>
 *   node scripts/age_held_rewards.js <account> --mark-paid <id> --by <support name>
 */

const ageGate = require('../age_gate');
const { parseArgs, printHeld, main } = require('./age_support');

async function run(db, args, print = console.log) {
	const a = parseArgs(args, ['--by', '--mark-paid']);
	if (a.error) print('error: ' + a.error);
	const usage = 'usage: node scripts/age_held_rewards.js <account> [--mark-paid <id> --by <name>]';
	if (!a.account) { print(usage); return 2; }
	if (a.markPaid) {
		if (!a.by) { print(usage); return 2; }
		const item = await db.collection(ageGate.HELD_COLLECTION).findOne({ _id: a.markPaid });
		const own = item && (item.user === a.account || (item.ref && item.ref.orig_account === a.account));
		const r = own ? await ageGate.markHeldPaid(db, a.markPaid, { by: a.by }) : { ok: false, reason: 'no such item for @' + a.account };
		print(r.ok ? a.markPaid + ': marked paid by ' + a.by : a.markPaid + ': not marked (' + r.reason + ')');
		await printHeld(db, a.account, print);
		return r.ok ? 0 : 1;
	}
	await printHeld(db, a.account, print);
	return 0;
}

module.exports = { run };
if (require.main === module) main(run);
