/**
 * Challenge Engine — F6 read API + notifications + default-contest seeding
 * (Trello #180, epic #171). The client-facing surface: the last mile before
 * web / Android / iOS build against a frozen API. Spec §8, §9, §7.5.
 *
 * Three concerns, one cohesive "consumer surface" module:
 *   - READ models (mostly public, cache-friendly): browse/spectate challenges,
 *     standings, a user's Merits, the shop, a pool's status.
 *   - NOTIFICATIONS: an append-only `arena_events` stream each client renders in
 *     its own channel (emit + list).
 *   - SEED the §7.5 default contest set (incl. Weekend Warrior) — via official
 *     `challenge_create` ops through the F1 indexer, so it reuses all of F1's
 *     validation + I1/I6 enforcement + idempotency (re-seeding is safe).
 *
 * The HTTP routes in app.js are thin wrappers over these functions; keeping the
 * logic here makes it testable without the config/Firebase-bound server.
 *
 * Surface notes / DEFERRED: reads default to PUBLIC challenges (visibility
 * scoping) and sanitize filter values to primitives (no Mongo-operator
 * injection). `seasons/:program/current` (§8) has no reader yet — the `seasons`
 * collection is deferred to F3; the Season-ladder default is typed
 * `league_fixture` because a `season` wrapper is not a challenge type. The
 * scheduled emitters that FIRE notifications from lifecycle (F3/F5), the HTTP
 * routes, and a "refresh" job that rolls the default-contest windows forward
 * (re-seed is a no-op on the fixed ids) are the remaining wiring.
 *
 * Load-time safe: requires only ./arena (config/Firebase-free).
 */

'use strict';

const arena = require('./arena');
const arenaVerify = require('./arena_verify'); // load-time safe
const arenaRoutines = require('./arena_routines'); // load-time safe (files read lazily)

const COLLECTIONS = {
	CHALLENGES: 'challenges',
	PARTICIPANTS: 'challenge_participants',
	STANDINGS: 'standings',
	LEDGER: 'merits_ledger',
	BALANCES: 'merits_balances',
	SHOP: 'rewards_shop',
	POOLS: 'pools',
	EVENTS: 'arena_events',
	RESOLUTIONS: 'challenge_resolutions',
};

// The notification event types clients subscribe to (§9).
const EVENT_TYPES = [
	'challenge_opening', 'you_were_matched', 'fixture_today', 'window_closing',
	'results_settled', 'promoted', 'relegated', 'chest_awarded', 'squad_goal_progress',
];

// ---- READ models (§8) ----------------------------------------------------

/** Only accept a primitive string value into a query — blocks Mongo-operator
 *  injection (e.g. `{$ne:null}`) from request-supplied filters. */
function scalar(v) {
	return typeof v === 'string' ? v : undefined;
}

/** A participant view safe for public reads — strips internal anti-cheat state. */
function publicParticipant(p) {
	const { flags, source, via, ...rest } = p; // eslint-disable-line no-unused-vars
	return rest;
}

// ---- internal test accounts ---------------------------------------------
//
// Our own test accounts take part in challenges like anyone else (they join and
// check in on chain), but they must not inflate what the public sees: the challenge
// detail flags their rows `internal: true` and serves a `participant_count` without
// them, and public standings drop them. The list comes from config `arena_test_accounts`,
// read by the CALLER at request time (this module stays config-free); absent or not
// an array, the default applies. An empty array hides nobody.
const DEFAULT_TEST_ACCOUNTS = Object.freeze(['vevita', 'mynewtestsample']);

/** The set of accounts to hide from public counts, from a configured value. */
function testAccountSet(configured) {
	const list = Array.isArray(configured) ? configured : DEFAULT_TEST_ACCOUNTS;
	return new Set(list.filter((u) => typeof u === 'string').map((u) => u.trim().toLowerCase()).filter(Boolean));
}

/** opts.hidden (a Set, or a list for testAccountSet) or the default list. */
function hiddenFrom(opts) {
	return opts.hidden instanceof Set ? opts.hidden : testAccountSet(opts.hidden);
}

/** Browse challenges by optional type / state / community / entity filters.
 *  Returns PUBLIC challenges only unless `filter.includeNonPublic` is set. */
async function listChallenges(db, filter = {}) {
	const q = {};
	for (const k of ['type', 'state', 'community', 'origin_tier']) {
		const v = scalar(filter[k]);
		if (v !== undefined) q[k] = v;
	}
	if (!filter.includeNonPublic) q.visibility = 'public';
	let rows = await db.collection(COLLECTIONS.CHALLENGES).find(q).toArray();
	const entity = scalar(filter.entity);
	if (entity) {
		const parts = await db.collection(COLLECTIONS.PARTICIPANTS).find({ entity }).toArray();
		const ids = new Set(parts.map((p) => p.challenge_id));
		rows = rows.filter((c) => ids.has(c.id));
	}
	return rows;
}

const isHidden = (hidden, entity) => typeof entity === 'string' && hidden.has(entity.toLowerCase());

/**
 * One challenge + its participants (internal flags/source projected out). The list
 * stays complete, so every client (old builds too) still finds a test account's own
 * row and shows it as joined; internal test accounts (opts.hidden, default
 * DEFAULT_TEST_ACCOUNTS) are flagged `internal: true`, and `participant_count` counts
 * the active participants without them, for clients to show as "N joined".
 */
async function getChallenge(db, id, opts = {}) {
	const challenge = await db.collection(COLLECTIONS.CHALLENGES).findOne({ id: scalar(id) });
	if (!challenge) return null;
	const hidden = hiddenFrom(opts);
	const parts = await db.collection(COLLECTIONS.PARTICIPANTS).find({ challenge_id: challenge.id }).toArray();
	const participants = parts.map((p) => (isHidden(hidden, p.entity) ? { ...publicParticipant(p), internal: true } : publicParticipant(p)));
	const participant_count = parts.filter((p) => p.state !== 'left' && !isHidden(hidden, p.entity)).length;
	return { challenge, participants, participant_count };
}

/**
 * A user's check-in status on a self-reported routine challenge (Trello #187) —
 * the immediate feedback the app shows, since the check-in itself is an on-chain
 * op the tailer indexes a few seconds later. Read-only; check-ins are on-chain
 * and public anyway. Returns null for an unknown challenge, and
 * { error } for one that does not take check-ins.
 *   days_completed  completed days in the window (the challenge score)
 *   streak          longest consecutive-day run
 *   days_remaining  UTC days, INCLUDING today, still inside the window
 * A scheduled routine (metric routine_sessions, Trello #203) adds:
 *   schedule            { days, sessions } as stored on the challenge
 *   sessions_completed  = days_completed (only scheduled days count)
 *   sessions_total      scheduled days in the window
 *   sessions_remaining  scheduled days from today (included) to the end
 *   scheduled_today     today is a session day (a check-in today would count)
 *   next_session        the next session day after today, or null
 * and `streak` counts consecutive scheduled sessions.
 */
async function checkinStatus(db, id, user, opts = {}) {
	const cid = scalar(id);
	const entity = scalar(user);
	if (!cid || !entity) return null;
	const ch = await db.collection(COLLECTIONS.CHALLENGES).findOne({ id: cid });
	if (!ch) return null;
	if (!arenaVerify.isSelfReportedMetric(ch.scoring && ch.scoring.metric)) {
		return { error: 'challenge does not take check-ins' };
	}
	const startMs = Date.parse(ch.window && ch.window.start);
	const endMs = Date.parse(ch.window && ch.window.end);
	if (!(startMs < endMs)) return { error: 'challenge has no valid window' };
	const nowMs = Number.isFinite(opts.now) ? opts.now : Date.now();
	const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
	const today = dayOf(nowMs);
	const rows = await arenaVerify.fetchRoutineCompletions(db, cid, entity, ch.window);
	const score = arenaVerify.computeWindowScore(rows, ch.scoring, ch.schedule);
	const p = await db.collection(COLLECTIONS.PARTICIPANTS).findOne({ challenge_id: cid, entity });
	let scheduled = {};
	if (ch.scoring.metric === 'routine_sessions') {
		const sessions = arenaVerify.scheduledDays(ch.schedule, ch.window);
		const open = nowMs < endMs;
		scheduled = {
			schedule: ch.schedule || null,
			sessions_completed: score.total,
			sessions_total: sessions.length,
			sessions_remaining: open ? sessions.filter((d) => d >= today).length : 0,
			scheduled_today: open && nowMs >= startMs && sessions.includes(today),
			// Before the window opens, a session later today is still the next one.
			next_session: (open && sessions.find((d) => (nowMs < startMs ? d >= today : d > today))) || null,
		};
	}
	const days_remaining = nowMs >= endMs ? 0
		: (Date.parse(dayOf(endMs - 1)) - Date.parse(dayOf(Math.max(nowMs, startMs)))) / DAY + 1;
	return {
		challenge_id: cid,
		user: entity,
		participant: !!(p && p.state !== 'left'),
		state: ch.state,
		window: ch.window,
		days_completed: score.total,
		streak: score.streak,
		checked_in_today: score.per_day.some((d) => d.day === today && d.value > 0),
		days_remaining,
		// UTC days (YYYY-MM-DD) with a check-in, for the client's day calendar.
		completed_days: arenaVerify.completedDays(score),
		...scheduled,
	};
}

/** A standings doc for display: internal test accounts' rows left out and the rest
 *  re-ranked densely (rows that shared a rank still share one; no gaps where a test
 *  account was). A copy: the stored doc, which settlement reads, is never changed. */
function publicStandings(doc, hidden) {
	if (!doc || !Array.isArray(doc.rows) || !hidden.size) return doc;
	const rows = doc.rows.filter((r) => !(r && isHidden(hidden, r.entity)));
	if (rows.length === doc.rows.length) return doc;
	const ranks = [...new Set(rows.map((r) => r.rank).filter(Number.isFinite))].sort((a, b) => a - b);
	const dense = new Map(ranks.map((r, i) => [r, i + 1]));
	return { ...doc, rows: rows.map((r) => (dense.has(r.rank) ? { ...r, rank: dense.get(r.rank) } : r)) };
}

/** A materialized standings table (weekly/season) by id or scope/cohort, without
 *  internal test accounts (opts.hidden, default DEFAULT_TEST_ACCOUNTS). */
async function getStandings(db, params = {}, opts = {}) {
	const hidden = hiddenFrom(opts);
	const id = scalar(params.id);
	if (id) return publicStandings(await db.collection(COLLECTIONS.STANDINGS).findOne({ id }), hidden);
	const q = {};
	for (const k of ['scope', 'cohort']) {
		const v = scalar(params[k]);
		if (v !== undefined) q[k] = v;
	}
	return (await db.collection(COLLECTIONS.STANDINGS).find(q).toArray()).map((d) => publicStandings(d, hidden));
}

// Hard cap on a returned page — bounds the response for public reads.
const MAX_PAGE = 200;
function pageLimit(v) {
	const n = Number(v);
	return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), MAX_PAGE) : 50;
}

/** A user's Merit balance (authoritative counter, ledger-sum fallback) + a page
 *  of their ledger (newest first). */
async function getMerits(db, user, opts = {}) {
	const u = scalar(user);
	const rows = await db.collection(COLLECTIONS.LEDGER).find({ user: u }).toArray();
	const bal = await db.collection(COLLECTIONS.BALANCES).findOne({ user: u });
	const balance = (bal && Number.isFinite(bal.balance)) ? bal.balance : rows.reduce((s, r) => s + (Number(r.delta) || 0), 0);
	const sorted = rows.slice().sort((a, b) => String(b.at).localeCompare(String(a.at)));
	return { user, balance, ledger: sorted.slice(0, pageLimit(opts.limit)) };
}

/**
 * Every collectible badge a user has EARNED across challenges, newest first —
 * derived from their settled participant results (result.reward.badges) and
 * enriched with each challenge's title/art/type for a profile "badges" showcase.
 * Public read; a user with no settled badges returns an empty list, not an error.
 * One entry per (challenge, badge) so a challenge awarding several badges expands.
 *
 * `count` is the TOTAL earned; `badges` is a newest-first page bounded by
 * pageLimit(opts.limit) — so count > badges.length signals a truncated page.
 *
 * PRIVACY: badges from NON-PUBLIC (private/community) challenges are excluded —
 * this endpoint is keyed on a public, guessable username, so surfacing a
 * non-public challenge's title/id here would both leak the browse surface's
 * hidden data and let a caller pivot to getChallenge by that id. A missing
 * challenge doc (unindexed/deleted) has no title/visibility to leak, so it is
 * kept with the challenge_id as its title.
 */
async function getBadges(db, user, opts = {}) {
	const u = scalar(user);
	if (!u) return { user, count: 0, badges: [] };
	const parts = await db.collection(COLLECTIONS.PARTICIPANTS).find({ entity: u }).toArray();
	// Keep only settled results that actually granted at least one badge.
	const earned = parts.filter((p) => p && p.result && p.result.reward
		&& Array.isArray(p.result.reward.badges) && p.result.reward.badges.length > 0);
	if (!earned.length) return { user, count: 0, badges: [] };

	// Enrich in TWO batched queries (not a findOne per challenge — this is a public
	// endpoint): the challenge (title/art/type) and the settlement time (from the
	// resolution marker; challenge window end as fallback), keyed by challenge id.
	const ids = [...new Set(earned.map((p) => p.challenge_id))];
	const challenges = await db.collection(COLLECTIONS.CHALLENGES).find({ id: { $in: ids } }).toArray();
	const chById = new Map(challenges.map((c) => [c.id, c]));
	const resolutions = await db.collection(COLLECTIONS.RESOLUTIONS).find({ challenge_id: { $in: ids } }).toArray();
	const atById = new Map(resolutions.filter((r) => r && r.at).map((r) => [r.challenge_id, r.at]));

	const badges = [];
	for (const p of earned) {
		const ch = chById.get(p.challenge_id) || null;
		// PRIVACY: skip a confirmed non-public challenge (see header). A missing
		// challenge has no title/visibility to leak, so it is kept.
		if (ch && ch.visibility && ch.visibility !== 'public') continue;
		const at = atById.get(p.challenge_id) || (ch && ch.window && ch.window.end) || null;
		for (const b of p.result.reward.badges) {
			if (typeof b !== 'string' || !b.trim()) continue;
			badges.push({
				badge: b.trim(),
				challenge_id: p.challenge_id,
				title: ch ? (ch.title || ch.id) : p.challenge_id,
				art: ch ? (ch.art || null) : null,
				type: ch ? (ch.type || null) : null,
				// Provenance so a client can label a community/user-created badge as
				// unofficial (a badge name is free text — don't let it pass as official).
				origin_tier: ch ? (ch.origin_tier || null) : null,
				rank: (p.result.rank != null) ? p.result.rank : null,
				at,
			});
		}
	}
	// Newest first (ISO timestamps sort lexicographically); undated rows sink last.
	badges.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
	return { user, count: badges.length, badges: badges.slice(0, pageLimit(opts.limit)) };
}

/** The rewards-shop catalog (optionally only in-stock items). */
async function getShop(db, opts = {}) {
	let items = await db.collection(COLLECTIONS.SHOP).find({}).toArray();
	if (opts.inStockOnly) items = items.filter((i) => i.stock === 'unlimited' || Number(i.stock) > 0);
	return items;
}

/** A pool's public status (budget/committed/paid) — funding transparency. */
async function getPool(db, id) {
	return db.collection(COLLECTIONS.POOLS).findOne({ id: scalar(id) });
}

// ---- NOTIFICATIONS (§9) --------------------------------------------------

const MAX_EVENT_DATA_CHARS = 4096;

/** Append one arena event to the stream. Unknown event types + oversized data
 *  are rejected. */
async function emitEvent(db, event) {
	if (!event || !EVENT_TYPES.includes(event.type)) return { ok: false, reason: `unknown event type "${event && event.type}"` };
	if (event.data !== undefined && event.data !== null) {
		let size = 0;
		try { size = JSON.stringify(event.data).length; } catch (e) { return { ok: false, reason: 'unserializable event data' }; }
		if (size > MAX_EVENT_DATA_CHARS) return { ok: false, reason: 'event data too large' };
	}
	const doc = {
		type: event.type,
		user: event.user || null,
		challenge_id: event.challenge_id || null,
		data: event.data || null,
		at: event.at || new Date().toISOString(),
	};
	await db.collection(COLLECTIONS.EVENTS).insertOne(doc);
	return { ok: true, event: doc };
}

/** List a user's recent arena events (their notification feed, newest first). */
async function listEvents(db, user, opts = {}) {
	const rows = await db.collection(COLLECTIONS.EVENTS).find({ user: scalar(user) }).toArray();
	const sorted = rows.slice().sort((a, b) => String(b.at).localeCompare(String(a.at)));
	return sorted.slice(0, pageLimit(opts.limit));
}

/** Index the append-only, per-user-polled event stream. Safe no-op if absent. */
async function ensureEventsIndexes(db) {
	const col = db.collection(COLLECTIONS.EVENTS);
	if (typeof col.createIndex === 'function') {
		await col.createIndex({ user: 1, at: -1 });
		// The closing-soon sweep looks up who was already reminded, per challenge.
		await col.createIndex({ challenge_id: 1, type: 1 });
	}
}

// ---- SEED default contest set (§7.5) -------------------------------------

const DAY = 24 * 60 * 60 * 1000;

function windowFrom(startMs, days) {
	return { start: new Date(startMs).toISOString(), end: new Date(startMs + days * DAY).toISOString(), tz: 'UTC' };
}

/**
 * The §7.5 default contest set as official `challenge_create` op bodies, anchored
 * at `nowMs` (epoch millis — passed in so this stays deterministic/testable).
 * All are skill/goal-based and free-entry (I1/I6 clean).
 */
function defaultContests(nowMs) {
	const base = { origin_tier: 'official', entry: { mode: 'free' } };
	// Presentation copy (Trello #182) shared by every client. Recognition/goal
	// framing only — no wagering (house rule). `art` maps to a client banner.
	return [
		{ op: 'challenge_create', v: 1, id: 'def_weekly_step_league', type: 'league_fixture',
			title: 'Weekly Step League', window: windowFrom(nowMs, 7),
			scoring: { metric: 'activity_count', rule: 'max' },
			recurrence: 'Weekly', art: 'step-league',
			tagline: 'Climb the weekly leaderboard by staying active every day.',
			how_it_works: 'Every activity you log during the week counts toward your score. The most active members rise to the top of the league table.',
			prize_summary: 'Earn AFIT and a featured spot on the weekly leaderboard.', ...base },
		{ op: 'challenge_create', v: 1, id: 'def_daily_focus', type: 'daily_focus',
			title: 'Daily Focus Goal', window: windowFrom(nowMs, 1),
			scoring: { metric: 'goal_hit', rule: 'threshold', threshold: 10000 },
			recurrence: 'Daily', art: 'daily-focus',
			tagline: 'Hit your daily step goal and keep your streak alive.',
			how_it_works: 'Reach the daily target to clear the challenge. It resets every day, so consistency is everything.',
			prize_summary: 'Collect AFIT for every day you reach your goal.', ...base },
		{ op: 'challenge_create', v: 1, id: 'def_season_ladder', type: 'league_fixture',
			title: 'Season Ladder', window: windowFrom(nowMs, 14),
			scoring: { metric: 'activity_count', rule: 'max' },
			recurrence: 'Seasonal', art: 'season-ladder',
			tagline: 'A two-week climb to the top of the ladder.',
			how_it_works: 'Your verified activity accumulates across the whole season. Finish high on the ladder to reach the podium.',
			prize_summary: 'Season AFIT rewards plus podium recognition for the top finishers.', ...base },
		{ op: 'challenge_create', v: 1, id: 'def_weekly_top_n', type: 'liveops',
			title: 'Weekly Global Top-N', window: windowFrom(nowMs, 7),
			scoring: { metric: 'activity_count', rule: 'max' },
			recurrence: 'Weekly', art: 'global-top',
			tagline: 'Compete with the whole community to finish in the global Top-N.',
			how_it_works: 'Everyone competes on one global board. Finish among the top ranks by the end of the week.',
			prize_summary: 'Top finishers earn bonus AFIT.', ...base },
		{ op: 'challenge_create', v: 1, id: 'def_weekend_warrior', type: 'liveops',
			title: 'Weekend Warrior', window: windowFrom(nowMs, 2),
			scoring: { metric: 'activity_count', rule: 'max' },
			recurrence: 'Weekly', art: 'weekend-warrior',
			tagline: 'A 48-hour weekend blitz — go all out.',
			how_it_works: 'A short, high-energy sprint across the weekend. Pack in as much activity as you can before it closes.',
			prize_summary: 'Weekend AFIT rewards for the most active warriors.', ...base },
		{ op: 'challenge_create', v: 1, id: 'def_monthly_liveops', type: 'liveops',
			title: 'Monthly Live-Ops Event', window: windowFrom(nowMs, 30),
			scoring: { metric: 'activity_count', rule: 'max' },
			recurrence: 'Monthly', art: 'monthly-event',
			tagline: 'A month-long event with milestones all the way to the finish.',
			how_it_works: 'Hit milestones through the month and finish strong — a marathon, not a sprint.',
			prize_summary: 'Milestone AFIT rewards plus a special monthly reward.', ...base },
	];
}

/** Next UTC midnight strictly after `nowMs` (epoch millis). */
function nextUtcMidnight(nowMs) {
	return (Math.floor(nowMs / DAY) + 1) * DAY;
}

/**
 * Official ROUTINE challenges (Trello #184 Phase A / #185): self-reported daily
 * check-ins (`routine_completion`), so they are BADGE-ONLY — never AFIT (ingest
 * and settlement both enforce this). Kept apart from defaultContests so the six
 * live contests are never re-broadcast when this one ships.
 *
 * 14-Day Mobility Challenge: windows start on a UTC midnight (the first full day
 * after `nowMs`) so day 1 is a whole day; `recurrence: 'Seasonal'` = 14-day cadence;
 * every member with >= 10 check-in days in the window earns the `mobility_14d`
 * badge (badge_rule 'all'). The badge art is this challenge's `art`.
 */
function routineContests(nowMs) {
	return [
		{ op: 'challenge_create', v: 1, id: 'def_mobility_14d', type: 'daily_focus',
			title: '14-Day Mobility Challenge', window: windowFrom(nextUtcMidnight(nowMs), 14),
			visibility: 'public', origin_tier: 'official', entry: { mode: 'free' },
			scoring: { metric: 'routine_completion', rule: 'threshold', threshold: 10 },
			rewards: { afit: 0, badges: ['mobility_14d'] }, badge_rule: 'all',
			recurrence: 'Seasonal', art: 'mobility-14d',
			tagline: 'Five couch-based mobility moves a day for 14 days.',
			how_it_works: 'Do the daily routine, then tap Check in. One check-in counts per UTC day. Each round starts at 00:00 UTC. Complete any 10 of the 14 days to finish, so a few missed days are fine.',
			prize_summary: 'Every finisher earns the 14-Day Mobility badge.' },
		// Arena Challenge Series #1 (Trello #203/#204): 4 weeks of isometric holds,
		// Mon/Wed/Fri (12 sessions), finish = 10. A one-off: 'Series' is not a
		// recurrence cadence, so it never rolls. Its routine content is served from
		// arena_routines/hold_strong_v1.json; the broadcast script refuses it until
		// that file exists. Older apps don't know routine_sessions, so how_it_works
		// points them to the web player and to an app update.
		{ op: 'challenge_create', v: 1, id: 'def_hold_strong', type: 'daily_focus',
			title: 'Hold Strong', window: { start: '2027-01-04T00:00:00.000Z', end: '2027-02-01T00:00:00.000Z', tz: 'UTC' },
			visibility: 'public', origin_tier: 'official', entry: { mode: 'free' },
			scoring: { metric: 'routine_sessions', rule: 'threshold', threshold: 10 },
			routine_id: 'hold_strong_v1', schedule: { days: ['mon', 'wed', 'fri'], sessions: 12 },
			rewards: { afit: 0, badges: ['hold_strong'] }, badge_rule: 'all',
			recurrence: 'Series', art: 'hold-strong',
			tagline: 'Four weeks of strength holds, three short sessions a week.',
			how_it_works: 'Every Monday, Wednesday and Friday, do the hold routine at your level, then tap Check in. Sessions count on those UTC days only, from 4 to 31 January. Complete any 10 of the 12 sessions to finish. Older app versions do not show the routine player yet: update the app, or do the routine and check in at https://actifit.io/arena/def_hold_strong',
			prize_summary: 'Every finisher earns the Hold Strong badge.' },
		// Arena Challenge Series #2 (Web 1 #219): 28 days of hops, one session a day,
		// finish = 20. routine_sessions with all seven days rather than routine_completion:
		// apps from before routine serving (#203) would show the bundled Mobility moves for
		// a routine_completion challenge, while they do not know routine_sessions and fall
		// back to how_it_works (as for Hold Strong). One-off, like Hold Strong. The day 1 /
		// day 28 self-test is text only: nothing records it. The id must not start with
		// def_daily: arena_spotlight isDaily() treats those as one-day rounds (no Spotlight).
		{ op: 'challenge_create', v: 1, id: 'def_hops_28d', type: 'daily_focus',
			title: 'Daily Hops', window: { start: '2027-02-01T00:00:00.000Z', end: '2027-03-01T00:00:00.000Z', tz: 'UTC' },
			visibility: 'public', origin_tier: 'official', entry: { mode: 'free' },
			scoring: { metric: 'routine_sessions', rule: 'threshold', threshold: 20 },
			routine_id: 'daily_hops_v1', schedule: { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], sessions: 28 },
			rewards: { afit: 0, badges: ['daily_hops'] }, badge_rule: 'all',
			recurrence: 'Series', art: 'daily-hops',
			tagline: 'A few minutes of hops a day for 28 days: springier calves, steadier ankles.',
			how_it_works: 'Every day, do the hop routine at your level, then tap Check in. One session counts per UTC day, from 1 to 28 February. Complete any 20 of the 28 days to finish, so rest days are fine. Self-test: on day 1 and day 28, count how many clean two-leg pogo hops you can do in 20 seconds and compare (just for you; it is not recorded). Fasting? Do the routine after iftar, or pick an easier level. Older app versions do not show the routine player yet: update the app, or do the routine and check in at https://actifit.io/arena/def_hops_28d',
			prize_summary: 'Every finisher earns the Daily Hops badge.' },
	];
}

/** Every official contest body: the six defaults plus the routine challenges. */
function officialContests(nowMs) {
	return [...defaultContests(nowMs), ...routineContests(nowMs)];
}

/**
 * Decide which official contests scripts/broadcast_arena_contests.js may send,
 * from its CLI args. Pure (no I/O) so it is testable. Broadcasts are irreversible,
 * so anything ambiguous is an error rather than a guess:
 *   --only <id[,id]> | --only=<id[,id]>  routine contests only; a live default id
 *                                         needs --force as well
 *   --all                                  the six defaults; needs --confirm-live
 *                                          unless --dry (they are already on chain)
 *   --dry alone                            list every official contest
 * Returns { ok, contests, mode } or { ok: false, error }.
 */
function selectBroadcastContests(args, nowMs) {
	const a = Array.isArray(args) ? args : [];
	const has = (f) => a.includes(f);
	const dry = has('--dry');
	// A typo'd flag (e.g. --drry) must never fall through to a live broadcast.
	const KNOWN = ['--dry', '--only', '--all', '--force', '--confirm-live'];
	for (let i = 0; i < a.length; i++) {
		if (a[i] === '--only') { i++; continue; }
		if (a[i].startsWith('--only=')) continue;
		if (!KNOWN.includes(a[i])) return { ok: false, error: `unknown argument "${a[i]}" (known: ${KNOWN.join(' ')})` };
	}
	if (a.filter((x) => x === '--only' || x.startsWith('--only=')).length > 1) return { ok: false, error: 'give --only once, with a comma list if you need several ids' };
	let onlyRaw = null;
	for (let i = 0; i < a.length; i++) {
		if (a[i] === '--only') {
			const v = a[i + 1];
			if (v === undefined || v.startsWith('--')) return { ok: false, error: '--only needs a contest id (e.g. --only def_mobility_14d)' };
			onlyRaw = v;
		} else if (a[i].startsWith('--only=')) {
			onlyRaw = a[i].slice('--only='.length);
		}
	}
	const defaults = defaultContests(nowMs);
	const all = officialContests(nowMs);
	if (onlyRaw !== null) {
		if (has('--all')) return { ok: false, error: 'use --only or --all, not both' };
		const ids = onlyRaw.split(',').map((x) => x.trim()).filter(Boolean);
		if (!ids.length) return { ok: false, error: '--only needs at least one contest id' };
		const unknown = ids.filter((id) => !all.some((c) => c.id === id));
		if (unknown.length) return { ok: false, error: `unknown contest id(s): ${unknown.join(', ')}. Known: ${all.map((c) => c.id).join(', ')}` };
		// A routine challenge whose content file isn't in this build yet would show
		// clients nothing to do; never put it on chain (a broadcast is permanent).
		const noContent = all.filter((c) => ids.includes(c.id) && c.routine_id && !arenaRoutines.hasRoutine(c.routine_id));
		if (noContent.length) return { ok: false, error: `routine content missing for ${noContent.map((c) => `${c.id} (arena_routines/${c.routine_id}.json)`).join(', ')}` };
		const live = ids.filter((id) => defaults.some((c) => c.id === id));
		if (live.length && !has('--force')) return { ok: false, error: `${live.join(', ')} ${live.length > 1 ? 'are' : 'is'} already live on chain; add --force only if you really mean to re-send` };
		return { ok: true, mode: 'only', contests: all.filter((c) => ids.includes(c.id)) };
	}
	if (has('--all')) {
		if (!dry && !has('--confirm-live')) return { ok: false, error: '--all re-sends the six live default contests; add --confirm-live if you really mean it' };
		return { ok: true, mode: 'all', contests: defaults };
	}
	if (dry) return { ok: true, mode: 'list', contests: all };
	return { ok: false, error: 'refusing to broadcast without --only <id[,id]> (or --all --confirm-live for the original six)' };
}

/**
 * Seed the default contests by applying official `challenge_create` ops through
 * the F1 indexer — reusing its validation, I1/I6 enforcement, and idempotency
 * (a re-seed is a no-op, since the challenge ids already exist). Returns per-op
 * results.
 */
async function seedDefaultContests(db, opts = {}) {
	const officialAccount = opts.officialAccount || 'actifit';
	if (!Number.isFinite(opts.nowMs)) return { ok: false, reason: 'nowMs (epoch millis) is required' };
	const at = opts.at || new Date().toISOString();
	const results = [];
	for (const body of defaultContests(opts.nowMs)) {
		const chainOp = {
			id: arena.ARENA_JSON_ID,
			json: JSON.stringify(body),
			required_posting_auths: [officialAccount],
			required_auths: [],
			trx_id: `seed_${body.id}`,
			block_num: opts.blockNum || 0,
			timestamp: at,
		};
		const res = await arena.indexArenaOp(db, chainOp, { officialAccount });
		results.push({ id: body.id, ...res });
	}
	return { ok: results.every((r) => r.ok), seeded: results.filter((r) => r.ok && !r.noop).length, results };
}

module.exports = {
	COLLECTIONS,
	EVENT_TYPES,
	listChallenges,
	getChallenge,
	DEFAULT_TEST_ACCOUNTS,
	testAccountSet,
	checkinStatus,
	getStandings,
	getMerits,
	getBadges,
	getShop,
	getPool,
	emitEvent,
	listEvents,
	ensureEventsIndexes,
	defaultContests,
	routineContests,
	officialContests,
	selectBroadcastContests,
	seedDefaultContests,
};
