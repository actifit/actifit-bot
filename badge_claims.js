/**
 * Badges a user has earned but not claimed yet, in one list for every client
 * (GET /badgeClaimable/:user: the website banner and the apps' dashboard card), and the
 * reminder job that tells users about them once per badge (push + inbox, category 'badges').
 *
 * Two kinds of badges:
 * - first wave (badges.js): a family's next level, or a limited edition inside its claim window
 * - the older ones, checked by the legacy branch of /claimBadge: rewarded activity levels
 *   (rewarded "Post" transactions), ISO (iso_participants), Lucky Doubled UP (a lucky_winner
 *   "Post") and Charity Donor (a "Charity Post" giver)
 *
 * Load-time safe: no config or DB access at require.
 */
const badges = require('./badges');

// [max rewarded reports, level]: level L needs MORE than RULES[L-1][0] (as /claimBadge checks)
const REWARDED_RULES = [[9, 0], [29, 1], [59, 2], [89, 3], [119, 4], [179, 5], [359, 6], [539, 7], [719, 8], [1079, 9], [1080, 10]];
const REWARDED_PREFIX = 'rewarded_activity_lev_';
const REWARDED_TOP = 10;
const LEGACY = [
	{ badge: 'iso', name: 'ISO', fact: 'iso' },
	{ badge: 'doubledup_badge', name: 'Lucky Doubled UP', fact: 'lucky' },
	{ badge: 'charity_badge', name: 'Charity Donor', fact: 'charity' },
];
const USER_RE = /^[a-z][a-z0-9.-]{2,15}$/;

/** Rewarded-activity level reached with `count` rewarded reports (0-10). */
function rewardedLevel(count) {
	const n = Number(count);
	if (!Number.isFinite(n)) return 0;
	let level = 0;
	for (const [max, lvl] of REWARDED_RULES) if (n > max) level = Math.min(lvl + 1, REWARDED_TOP);
	return level;
}

/**
 * The older badges `user` can claim, from facts { rewardedCount, iso, lucky, charity }.
 * Every earned activity level not held counts: /claimBadge accepts any of them.
 */
function legacyClaimable(facts, claimed) {
	const out = [];
	const level = rewardedLevel(facts.rewardedCount);
	for (let l = 1; l <= level; l++) {
		if (!claimed.has(REWARDED_PREFIX + l)) out.push({ badge: REWARDED_PREFIX + l, name: 'Rewarded Activity level ' + l });
	}
	for (const b of LEGACY) {
		if (facts[b.fact] && !claimed.has(b.badge)) out.push({ badge: b.badge, name: b.name });
	}
	return out;
}

/** First-wave badges claimable now, from badges.progress(). */
function familyClaimable(stats, claimed, now = Date.now()) {
	const p = badges.progress(stats, claimed, now);
	const names = {};
	for (const f of badges.FAMILIES) names[f.id] = f.name;
	for (const l of badges.LIMITED) names[l.id] = l.name;
	const out = [];
	for (const f of p.families) {
		if (f.next && f.next.claimable) out.push({ badge: f.next.badge, name: names[f.id] + ' level ' + f.next.level });
	}
	for (const l of p.limited) if (l.claimable) out.push({ badge: l.id, name: names[l.id] });
	return out;
}

/** The older badges' facts for one user (one profile view or one API call). */
async function legacyFacts(db, user) {
	const tx = db.collection('token_transactions');
	const [rewardedCount, iso, lucky, charity] = await Promise.all([
		tx.countDocuments({ reward_activity: 'Post', user }),
		db.collection('iso_participants').findOne({ user }),
		tx.findOne({ user, reward_activity: 'Post', lucky_winner: 1 }),
		tx.findOne({ reward_activity: 'Charity Post', giver: user }),
	]);
	return { rewardedCount, iso: !!iso, lucky: !!lucky, charity: !!charity };
}

/** Everything `user` can claim now: [{ badge, name }], first wave first. */
async function claimableFor(db, user, { now = Date.now(), facts = null } = {}) {
	const [stats, claimed, legacy] = await Promise.all([
		badges.userStats(db, user, now), badges.claimedSet(db, user), facts ? Promise.resolve(facts) : legacyFacts(db, user),
	]);
	return familyClaimable(stats, claimed, now).concat(legacyClaimable(legacy, claimed));
}

/** Notification text for the badges not reminded yet (the first one named). */
function reminderText(fresh, total) {
	const first = fresh[0].name;
	if (total === 1) return 'You earned the ' + first + ' badge. Claim it on your Actifit profile.';
	return 'You have ' + total + ' badges ready to claim, including ' + first + '. Claim them on your Actifit profile.';
}

/**
 * One reminder run: users who posted in the last `days` days, each told once per badge.
 * A user with new claimable badges gets ONE notification for all of them; every badge in
 * it is remembered in badge_reminders, so it is never announced again (claimed or not).
 * `max` caps notifications per run, so the first run's backlog spreads over a few days.
 * @param notify async (user, details, url) => true once the inbox entry is written
 */
async function runReminders(db, notify, { now = Date.now(), days = 7, max = 300, log = console.log } = {}) {
	const since = new Date(now - days * 86400000);
	const authors = (await db.collection('verified_posts').distinct('author', { date: { $gte: since } }))
		.filter((u) => typeof u === 'string' && USER_RE.test(u)).sort();
	// the older badges' facts in bulk: one read each, not one per user
	const tx = db.collection('token_transactions');
	const [isoUsers, luckyUsers, charityUsers] = await Promise.all([
		db.collection('iso_participants').distinct('user', {}),
		tx.distinct('user', { reward_activity: 'Post', lucky_winner: 1 }),
		tx.distinct('giver', { reward_activity: 'Charity Post' }),
	]);
	const iso = new Set(isoUsers);
	const lucky = new Set(luckyUsers);
	const charity = new Set(charityUsers);
	const reminders = db.collection('badge_reminders');
	if (typeof reminders.createIndex === 'function') {
		await reminders.createIndex({ user: 1, badge: 1 }, { unique: true }).catch((err) => log('badge_reminders index: ' + (err && err.message)));
	}
	const summary = { users: authors.length, notified: 0, badges: 0, failed: 0, capped: false };
	for (const user of authors) {
		if (summary.notified >= max) { summary.capped = true; break; }
		try {
			const rewardedCount = await tx.countDocuments({ reward_activity: 'Post', user });
			const facts = { rewardedCount, iso: iso.has(user), lucky: lucky.has(user), charity: charity.has(user) };
			const list = await claimableFor(db, user, { now, facts });
			if (!list.length) continue;
			const told = new Set((await reminders.find({ user, badge: { $in: list.map((b) => b.badge) } })
				.project({ _id: 0, badge: 1 }).toArray()).map((r) => r.badge));
			const fresh = list.filter((b) => !told.has(b.badge));
			if (!fresh.length) continue;
			const sent = await notify(user, reminderText(fresh, list.length), 'https://actifit.io/' + user + '?tab=badges');
			// false: notifications switched off, or the inbox write failed. Nothing is
			// remembered, so a later run tries again (and sends nothing while they stay off).
			if (sent !== true) continue;
			await reminders.insertMany(fresh.map((b) => ({ user, badge: b.badge, date: new Date(now) })), { ordered: false })
				.catch((err) => { if (!(err && err.code === 11000)) throw err; });
			summary.notified++;
			summary.badges += fresh.length;
		} catch (err) {
			summary.failed++;
			log('badge reminder for ' + user + ' failed: ' + (err && err.message ? err.message : err));
		}
	}
	return summary;
}

module.exports = {
	REWARDED_RULES, REWARDED_PREFIX, rewardedLevel, legacyClaimable, familyClaimable, legacyFacts, claimableFor,
	reminderText, runReminders, USER_RE,
};
