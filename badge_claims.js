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
 * Whether /claimBadge may grant rewarded-activity `badge` to a user with `count` rewarded
 * reports who holds `claimed`. Only the exact name 'rewarded_activity_lev_<L>' is accepted
 * (no padding, suffix or prefix: each variant would be a new badge, claimable again), L must
 * be earned, and L > 1 needs L-1 held, so the levels are claimed in order like the
 * first-wave families. Reasons match badges.canClaim. A held badge is answered earlier.
 */
const REWARDED_RE = /^rewarded_activity_lev_([1-9][0-9]?)$/;
function rewardedVerdict(badge, count, claimed) {
	const m = REWARDED_RE.exec(String(badge));
	const level = m ? Number(m[1]) : 0;
	const rule = REWARDED_RULES[level - 1];
	if (!rule) return { ok: false, reason: 'unknown' };
	if (!(Number(count) > rule[0])) return { ok: false, reason: 'requirements' };
	if (level > 1 && !claimed.has(REWARDED_PREFIX + (level - 1))) return { ok: false, reason: 'previous_level' };
	return { ok: true };
}

/**
 * The older badges `user` can claim, from facts { rewardedCount, iso, lucky, charity }.
 * Every earned activity level not held is listed, lowest first: claimed in that order,
 * each one unlocks the next (rewardedVerdict), and the count and reminder stay whole.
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

/**
 * First-wave badges claimable now: every level a family has reached above the ones held
 * (claimed in order, one at a time, as the older activity levels are), and each limited
 * badge inside its claim window. Listing them all keeps the count and the reminder whole:
 * a 900-day streak hears about On Fire 1-5 once, not five times.
 */
function familyClaimable(stats, claimed, now = Date.now()) {
	const p = badges.progress(stats, claimed, now);
	const out = [];
	for (const f of badges.FAMILIES) {
		const fp = p.families.find((x) => x.id === f.id);
		for (let level = (fp ? fp.claimedLevel : 0) + 1; level <= f.tiers.length; level++) {
			if (!(stats[f.stat] >= f.tiers[level - 1])) break;
			out.push({ badge: f.id + '_lev_' + level, name: f.name + ' level ' + level });
		}
	}
	for (const l of p.limited) {
		if (l.claimable) out.push({ badge: l.id, name: (badges.LIMITED.find((x) => x.id === l.id) || {}).name || l.id });
	}
	return out;
}

const FACTS_TTL_MS = 10 * 60 * 1000;
const FACTS_CACHE_MAX = 5000;
const factsCache = new Map();

/** The older badges' facts for one user, cached 10 minutes like badges.userStats. */
async function legacyFacts(db, user, now = Date.now()) {
	const hit = factsCache.get(user);
	if (hit && now - hit.at < FACTS_TTL_MS) return hit.facts;
	const facts = await readLegacyFacts(db, user);
	factsCache.delete(user);
	if (factsCache.size >= FACTS_CACHE_MAX) factsCache.delete(factsCache.keys().next().value);
	factsCache.set(user, { at: now, facts });
	return facts;
}

async function readLegacyFacts(db, user) {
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
		badges.userStats(db, user, now), badges.claimedSet(db, user), facts ? Promise.resolve(facts) : legacyFacts(db, user, now),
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
async function runReminders(db, notify, { now = Date.now(), days = 7, max = 300, pauseMs = 25, log = console.log } = {}) {
	const started = Date.now();
	const since = new Date(now - days * 86400000);
	const authors = (await db.collection('verified_posts').distinct('author', { date: { $gte: since } }))
		.filter((u) => typeof u === 'string' && USER_RE.test(u)).sort();
	// the older badges' facts in bulk: one read each, not one per user. Lucky winners are
	// looked up for this run's authors only ({user} is indexed; a bare reward_activity
	// filter would read every rewarded report in the ledger).
	const tx = db.collection('token_transactions');
	const [isoUsers, luckyUsers, charityUsers] = await Promise.all([
		db.collection('iso_participants').distinct('user', {}),
		authors.length ? tx.distinct('user', { user: { $in: authors }, reward_activity: 'Post', lucky_winner: 1 }) : [],
		tx.distinct('giver', { reward_activity: 'Charity Post' }),
	]);
	const iso = new Set(isoUsers);
	const lucky = new Set(luckyUsers);
	const charity = new Set(charityUsers);
	const reminders = db.collection('badge_reminders');
	if (typeof reminders.createIndex === 'function') {
		await reminders.createIndex({ user: 1, badge: 1 }, { unique: true }).catch((err) => log('badge_reminders index: ' + (err && err.message)));
	}
	const summary = { users: authors.length, notified: 0, badges: 0, failed: 0, capped: false, ms: 0 };
	for (const user of authors) {
		if (summary.notified >= max) { summary.capped = true; break; }
		// one user at a time with a short pause: a background job, never a burst on Mongo
		if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
		try {
			const rewardedCount = await tx.countDocuments({ reward_activity: 'Post', user });
			const facts = { rewardedCount, iso: iso.has(user), lucky: lucky.has(user), charity: charity.has(user) };
			const list = await claimableFor(db, user, { now, facts });
			if (!list.length) continue;
			const told = new Set((await reminders.find({ user, badge: { $in: list.map((b) => b.badge) } })
				.project({ _id: 0, badge: 1 }).toArray()).map((r) => r.badge));
			const fresh = list.filter((b) => !told.has(b.badge));
			if (!fresh.length) continue;
			// remembered BEFORE sending, so a failure after the send can never repeat it
			const rows = fresh.map((b) => ({ user, badge: b.badge, date: new Date(now) }));
			await reminders.insertMany(rows, { ordered: false })
				.catch((err) => { if (!(err && err.code === 11000)) throw err; });
			const sent = await notify(user, reminderText(fresh, list.length), 'https://actifit.io/' + user + '?tab=badges')
				.catch((err) => { log('badge reminder send for ' + user + ' failed: ' + (err && err.message)); return false; });
			// false: notifications switched off, or the inbox write failed. Forgotten again,
			// so a later run tries again (and sends nothing while they stay off).
			if (sent !== true) {
				await reminders.deleteMany({ user, badge: { $in: fresh.map((b) => b.badge) }, date: new Date(now) });
				continue;
			}
			summary.notified++;
			summary.badges += fresh.length;
		} catch (err) {
			summary.failed++;
			log('badge reminder for ' + user + ' failed: ' + (err && err.message ? err.message : err));
		}
	}
	summary.ms = Date.now() - started;
	return summary;
}

function resetForTests() {
	factsCache.clear();
}

module.exports = {
	REWARDED_RULES, REWARDED_PREFIX, rewardedLevel, rewardedVerdict, legacyClaimable, familyClaimable, legacyFacts, claimableFor,
	reminderText, runReminders, USER_RE, resetForTests,
};
