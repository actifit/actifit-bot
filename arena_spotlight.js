/**
 * Arena Spotlight — a verifiable random shout-out for the finishers of a settled round.
 *
 * Once a qualifying Arena round (challenge) has settled, this job:
 *   1. takes that round's FINISHERS from the stored settlement (challenge_resolutions),
 *      minus test accounts, Actifit's own/internal accounts, actively banned accounts
 *      and the phishing blacklist (frozen when the round's doc is created, so the
 *      published finishers list is what the draw ran on);
 *   2. derives a public seed from the chain and orders the finishers by it (see
 *      ALGORITHM below — anyone can re-run it);
 *   3. votes from the official account (default 30%) on an Actifit thread reply by each
 *      of the first ceil(finishers * 2 / 5) in that order (at least 1, at most 10),
 *      moving on to the next finisher when someone has nothing votable for 48 hours;
 *   4. publishes one Ecency Wave and one InLeo Thread naming the winners.
 *
 * The draw is stored in `arena_spotlight`, one document per round (unique on
 * challenge_id). Every step is claim-before-act and resumable: a restart, a second run
 * or a crash mid-way never redraws, never votes twice, and never posts twice (a publish
 * re-uses a deterministic permlink, so a retry edits the same comment).
 *
 * WHICH ROUNDS: official, public, individual rounds of any scoring metric, except daily
 * ones (recurrence 'Daily' or a window of a day or less). `arena_spotlight_metrics`
 * can restrict the metrics.
 *
 * WHAT GETS VOTED — only a short THREAD REPLY: a reply by the winner directly under a
 * container post of ecency.waves / peak.snaps / leothreads. Never a top-level post (Actifit
 * reports are already voted by the official account). One made from the Actifit app or
 * website (json_metadata.app 'actifit' or 'actifit/...') comes first. Per winner, newest first:
 *   a. an Actifit reply whose json_metadata.arena.round_id is this round's challenge id;
 *   b. otherwise any untagged Actifit reply created since the round started (and within 7
 *      days), then one tagged with another round whose spotlight no longer needs it, then
 *      (once they have waited anyAppAfterMs, 24h) a reply made in another app people
 *      write in (fallbackApps), short, and not an app's auto-post (fallbackDeny);
 *   c. otherwise they wait (waiting_since is stored); after 48h they are skipped and the
 *      next finisher in the seeded order takes the slot. A comment history that could not
 *      be read is not "nothing": it never starts or expires that clock; only 7 days of
 *      unreadable history (lookup_failed_since) skips the winner.
 *      A winner who starts waiting gets one "You've been drawn" notice (inbox + push,
 *      type arena_spotlight, linking to the round page) when the caller passes notify.
 * A reply voted in this sweep is never picked again for another round, and an "already
 * voted" error drops that reply unless it is the very post our earlier claim broadcast.
 * Draws made under v1 finish with the v1 selection (pickPostV1).
 * The reply must pass qualityCheck (real words, not gibberish or just the prefill), accept
 * votes, not be voted by the official account yet, and pay out more than 13h from now
 * (Hive refuses upvotes in the last 12h). A reply whose vote fails permanently, or 3
 * times, is marked bad and the winner picks again.
 *
 * WHEN: the round's doc is created as soon as its resolution exists (state
 * pending_settle) and moves on once the settle op is broadcast (settle_trx), so a slow
 * settle never makes a round miss its spotlight. Unfinished docs are always resumed;
 * `lookbackDays` only bounds which already-resolved rounds get a doc, i.e. the backfill
 * when the feature is first switched on. Each sweep is time-boxed (deadlineMs) so it
 * cannot hold up the next settlement tick.
 *
 * NOTE: this intentionally overrides the older curation rule that challenge
 * participants are not voted — only for spotlight winners, only on the posts above.
 *
 * Load-time safe: requires only node built-ins and load-safe arena modules. All chain
 * access goes through an injected adapter (createHiveAdapter builds the real one), so
 * the module is unit-testable without a network.
 */

'use strict';

const crypto = require('crypto');
const arenaVerify = require('./arena_verify'); // load-time safe; isSelfReportedMetric
const arenaNotify = require('./arena_notify'); // load-time safe; quotableTitle

const COLLECTION = 'arena_spotlight';
const RESOLUTIONS = 'challenge_resolutions';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// v2: the number of winners scales with the finishers (was a fixed 3).
const ALGORITHM_VERSION = 'arena-spotlight-v2';
const ALGORITHM = [
	'1. block = the first Hive block whose timestamp is >= the round\'s window.end (UTC); it must be irreversible.',
	'2. seed = sha256_hex(block_id + ":" + challenge_id).',
	'3. finishers = the round\'s finishers (settle standings meeting the finish rule), minus excluded accounts (see exclusion_rules), lowercased, de-duplicated, sorted ascending; this list is published.',
	'4. order = finishers sorted by sha256_hex(seed + ":" + username) ascending (username breaks a tie).',
	'5. winners = the first W in order, W = min(max_winners, max(1, ceil(finishers * winners_per_5 / 5))) as published in winner_rule; a winner with no votable thread reply (Waves / Snaps / Threads; one made from Actifit first; after 24h of waiting, one written in Ecency, PeakD, InLeo or hive.blog) for 48 hours is skipped and the next in order takes the slot.',
].join(' ');
// What v1 draws (fixed 3 winners) were published under; kept so their API stays accurate.
const ALGORITHM_V1 = ALGORITHM.replace(/5\. winners = .*$/, '5. winners = the first 3 in order (all of them if 3 or fewer); a winner with no votable post for 48 hours is skipped and the next in order takes the slot.');

const EXCLUSION_RULES = Object.freeze([
	'Arena test accounts (arena_test_accounts)',
	'Actifit internal accounts (arena_spotlight_exclude) and the official account',
	'accounts with an active Actifit ban',
	'accounts on the Hive phishing blacklist',
]);

// Hive refuses upvotes in the last 12h before payout; keep an hour of margin.
const CASHOUT_MARGIN_MS = 13 * HOUR;
const MAX_VOTE_ATTEMPTS = 3;
// Vote errors that will never succeed on that post: drop it and pick another.
const PERMANENT_VOTE_ERROR = /twelve hours|12 hours|last 12|lockout|not allowed|allow_votes|too small|dust|payout window|paid out|cashout|does not exist|unknown key|missing posting authority/i;
// Live container posts, by permlink prefix (their containers outlive payout; no age check).
const CONTAINER_PREFIX = Object.freeze({ 'ecency.waves': 'waves-', leothreads: 'leothread-' });
const SHOUTOUT_MAX = 240;

const DEFAULTS = {
	winnersPer5: 2,
	maxWinners: 10,
	voteWeight: 3000,
	waitMs: 48 * HOUR,
	postMaxAgeMs: 7 * DAY,
	lookbackDays: 3,
	voteSpacingMs: 3500,
	minRcPct: 10,
	metrics: null, // any metric; an array restricts it
	officialOnly: true,
	requireSettled: true,
	waveContainer: 'ecency.waves',
	threadContainer: 'leothreads',
	shareContainers: ['ecency.waves', 'peak.snaps', 'leothreads'],
	leaseMs: 15 * MINUTE,
	voteClaimRetryMs: 2 * MINUTE,
	maxPublishAttempts: 24,
	minVpPct: 70,
	deadlineMs: 10 * MINUTE,
	maxCommentPages: 50,       // x20 per page (Hivemind's cap): heavy commenters post 60+/day
	lookupGiveUpMs: 7 * DAY,   // a winner whose comments stay unreadable this long is skipped
	// Fallback to a thread reply from another app: only after the winner has waited this
	// long (they get the "post from Actifit" notice first), only from apps people write in,
	// never an app's auto-post (game reports, calendar doors, reward claims), and short.
	anyAppAfterMs: 24 * HOUR,
	fallbackApps: ['ecency', 'peakd', 'inleo', 'leothreads', 'hiveblog', 'hive.blog'],
	fallbackDeny: ['advent calendar', 'ecency ?advent', 'opened door \\d+', 'daily rewards?', 'daily (empire|game|farm|battle) ?report', 'mydempire',
		'claim (yours|your rewards?)\\b', '\\b(won|got|earned) \\d+ (ecency )?points\\b', 'check out this post by'],
	fallbackMaxChars: 1000,
	settleGiveUpMs: 7 * DAY,
	quality: {
		minLetters: 20,            // letters left after stripping prefill, links, mentions, tags, emoji
		minWords: 5,               // real words (2+ letters; Latin words need a vowel)
		minDenseChars: 12,         // Han/Thai text: characters instead of letters + words
		minSyllabicChars: 8,       // Hangul/kana text: syllables instead of letters + words
		minDistinctLetters: 8,     // "aaaa bbbb" style text has very few
		minUniqueWordRatio: 0.5,   // "great great great great great" fails
		minVowelWordRatio: 0.6,    // share of Latin words that contain a vowel
		maxMashWordRatio: 0.2,     // share of Latin words that are keyboard runs (asdf, qwerty...)
		maxVowelPairRatio: 0.45,   // share of vowel-vowel letter pairs ("aeiou eaoui" mash)
		minDistinctPairRatio: 0.2, // distinct letter pairs / pairs ("ababab abab" mash)
	},
};

/** Winners for a round with `n` eligible finishers: ceil(n * per5 / 5), at least 1, at most max. */
function winnersFor(n, per5 = DEFAULTS.winnersPer5, max = DEFAULTS.maxWinners) {
	if (!(n > 0)) return 0;
	return Math.min(n, max, Math.max(1, Math.ceil((n * per5) / 5)));
}

const DEFAULT_TEST_ACCOUNTS = Object.freeze(['vevita', 'mynewtestsample']);
// Actifit's own and service accounts: never spotlighted, whatever the config adds.
const DEFAULT_EXCLUDE = Object.freeze(['actifit', 'actifit.pay', 'actifit.funds', 'actifit.exchange', 'actifit.signup']);

// ---- config helpers -------------------------------------------------------------

function isOn(v) {
	return v === true || v === 'true';
}

/**
 * Test accounts (config `arena_test_accounts`, default vevita + mynewtestsample).
 * Same key and default as the arena_api helper proposed in PRs #242/#243; kept local so
 * this module does not depend on unmerged code — fold into that helper once it lands.
 */
function testAccounts(config) {
	const v = config && config.arena_test_accounts;
	return Array.isArray(v) ? v : DEFAULT_TEST_ACCOUNTS;
}

/** Accounts never drawn: test accounts, internal accounts, the voter itself. */
function excludedAccounts(config, extra = []) {
	const cfg = config && Array.isArray(config.arena_spotlight_exclude) ? config.arena_spotlight_exclude : [];
	return new Set([...DEFAULT_EXCLUDE, ...cfg, ...testAccounts(config), ...extra]
		.filter((u) => typeof u === 'string' && u.trim())
		.map((u) => u.trim().toLowerCase()));
}

/** arena_spotlight_quality: { min_letters, min_words, ... } (snake_case of DEFAULTS.quality). */
function qualityFromConfig(q) {
	const out = {};
	if (!q || typeof q !== 'object') return out;
	for (const k of Object.keys(DEFAULTS.quality)) {
		const snake = k.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
		if (Number.isFinite(Number(q[snake])) && q[snake] !== '' && q[snake] !== null) out[k] = Number(q[snake]);
	}
	return out;
}

/** Options for runSpotlight from config.json (tolerant of string numbers). */
function optionsFromConfig(config = {}) {
	const num = (v, d) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
	const weight = Math.round(num(config.arena_spotlight_vote_weight, DEFAULTS.voteWeight));
	return {
		enabled: isOn(config.arena_spotlight_enabled),
		voter: config.arena_official_account || config.account || 'actifit',
		voteWeight: Math.min(10000, Math.max(1, weight)),
		winnersPer5: Math.min(5, Math.max(1, num(config.arena_spotlight_winners_per_5, DEFAULTS.winnersPer5))),
		maxWinners: Math.min(25, Math.max(1, Math.round(num(config.arena_spotlight_max_winners, DEFAULTS.maxWinners)))),
		metrics: Array.isArray(config.arena_spotlight_metrics) ? config.arena_spotlight_metrics : DEFAULTS.metrics,
		quality: Object.assign({}, DEFAULTS.quality, qualityFromConfig(config.arena_spotlight_quality)),
		officialOnly: config.arena_spotlight_official_only === undefined ? DEFAULTS.officialOnly : isOn(config.arena_spotlight_official_only),
		lookbackDays: num(config.arena_spotlight_lookback_days, DEFAULTS.lookbackDays),
		minRcPct: num(config.arena_spotlight_min_rc_pct, DEFAULTS.minRcPct),
		minVpPct: num(config.arena_spotlight_min_vp_pct, DEFAULTS.minVpPct),
		anyAppAfterMs: Math.min(DEFAULTS.waitMs, Math.max(0, num(config.arena_spotlight_any_app_after_hours, DEFAULTS.anyAppAfterMs / HOUR)) * HOUR),
		fallbackApps: Array.isArray(config.arena_spotlight_fallback_apps) ? config.arena_spotlight_fallback_apps.map((a) => String(a).toLowerCase()) : DEFAULTS.fallbackApps,
		fallbackDeny: Array.isArray(config.arena_spotlight_fallback_deny) ? config.arena_spotlight_fallback_deny.map(String) : DEFAULTS.fallbackDeny,
		exclude: excludedAccounts(config, [config.account, config.arena_official_account]),
	};
}

// ---- pure helpers -----------------------------------------------------------------

function sha256(s) {
	return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

function chainTime(ts) {
	if (!ts) return NaN;
	const s = String(ts);
	return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s + 'Z');
}

function seedFor(blockId, challengeId) {
	return sha256(String(blockId) + ':' + String(challengeId));
}

/** Step 4 of ALGORITHM: [{ username, hash }] in draw order. Pure. */
function drawOrder(seed, finishers) {
	const names = [...new Set((finishers || []).map((u) => String(u).toLowerCase()))].sort();
	return names
		.map((username) => ({ username, hash: sha256(seed + ':' + username) }))
		.sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : (a.username < b.username ? -1 : 1)));
}

/** Whether a round gets a spotlight at all. */
function qualifies(ch, opts = {}) {
	if (!ch || !ch.id || (ch.participants_kind || 'user') !== 'user') return false;
	if ((ch.visibility || 'public') !== 'public') return false;
	if ((opts.officialOnly !== undefined ? opts.officialOnly : DEFAULTS.officialOnly) && ch.origin_tier !== 'official') return false;
	if (isDaily(ch)) return false;
	const metrics = Array.isArray(opts.metrics) ? opts.metrics : DEFAULTS.metrics;
	return !metrics || metrics.includes(ch.scoring && ch.scoring.metric);
}

/** A daily round (recurrence 'Daily', or a window of a day or less): never spotlighted. */
function isDaily(ch) {
	if (typeof ch.recurrence === 'string' && /^\s*daily/i.test(ch.recurrence)) return true;
	const base = String(ch.parent_id || ch.id || '').split('@')[0];
	if (/^def_daily(_|$)/.test(base)) return true;
	const start = Date.parse(ch.window && ch.window.start);
	const end = Date.parse(ch.window && ch.window.end);
	return Number.isFinite(start) && Number.isFinite(end) && end - start <= DAY;
}

/**
 * The round's finishers from its settle standings, by the same rule that grants the
 * finisher badge (arena_rewards.badgePrizes): a routine round needs score >= its
 * scoring.threshold (no valid threshold = nobody; fail closed), any other round a
 * positive verified score. Exclusions applied; sorted ascending.
 */
function finishersOf(ch, resolution, exclude = new Set()) {
	const standings = (resolution && resolution.settlePayload && Array.isArray(resolution.settlePayload.standings))
		? resolution.settlePayload.standings : [];
	const scoring = (ch && ch.scoring) || {};
	const routine = arenaVerify.isSelfReportedMetric(scoring.metric);
	const min = routine ? (Number.isInteger(scoring.threshold) && scoring.threshold >= 1 ? scoring.threshold : Infinity) : 0;
	const out = new Set();
	for (const r of standings) {
		if (!r || typeof r.entity !== 'string') continue;
		const score = Number(r.score_verified != null ? r.score_verified : r.score);
		if (!(score > 0) || score < min) continue;
		const u = r.entity.trim().toLowerCase();
		if (!u || exclude.has(u)) continue;
		out.add(u);
	}
	return [...out].sort();
}

function parseMeta(m) {
	if (m && typeof m === 'object') return m;
	if (typeof m !== 'string' || !m) return {};
	try { const o = JSON.parse(m); return o && typeof o === 'object' ? o : {}; } catch (_) { return {}; }
}

function isActifitApp(app) {
	return typeof app === 'string' && /^actifit(\/|$)/i.test(app.trim());
}

/** A reply by `user` from any app, directly under one of the thread containers. */
function isThreadReply(c, user, containers) {
	if (!c || c.author !== user || !c.parent_author || !containers.includes(c.parent_author)) return false;
	return c.depth === undefined || Number(c.depth) === 1;
}

/** A reply by `user` made from Actifit, directly under one of the thread containers. */
function isActifitThreadReply(c, user, containers) {
	return isThreadReply(c, user, containers) && isActifitApp(parseMeta(c.json_metadata).app);
}

/**
 * Whether a thread reply from another app may be the fallback vote: written in one of
 * `fallbackApps` (the app name before '/'), at most `fallbackMaxChars`, and not matching
 * an auto-post wording in `fallbackDeny` (regex sources, case-insensitive).
 */
function fallbackOk(c, opts) {
	const app = String(parseMeta(c.json_metadata).app || '').trim().toLowerCase().split('/')[0];
	const apps = opts.fallbackApps || DEFAULTS.fallbackApps;
	const body = String(c.body || '');
	if (!apps.includes(app) || body.length > (opts.fallbackMaxChars || DEFAULTS.fallbackMaxChars)) return false;
	return !(opts.fallbackDeny || DEFAULTS.fallbackDeny).some((src) => {
		try { return new RegExp(src, 'i').test(body); } catch (e) {
			if (typeof opts.log === 'function') opts.log(`arena spotlight: bad arena_spotlight_fallback_deny pattern ${JSON.stringify(src)} blocks every fallback vote: ${e.message}`);
			return true; // fails closed
		}
	});
}

/** The round a reply is tagged with (json_metadata.arena.round_id), or null. */
function replyRound(c) {
	const meta = parseMeta(c && c.json_metadata);
	return meta.arena && typeof meta.arena === 'object' && typeof meta.arena.round_id === 'string' ? meta.arena.round_id : null;
}

function isRoundReply(c, roundId) {
	return replyRound(c) === roundId;
}

// The app/site prefill: "<head> ✅[ <routine detail>] — <join me>: actifit.io/arena #actifit #actifitarena",
// where <head> is the localized "Day n/total · <title>" (word order varies by locale, so it
// is matched by its "n/total" and the ✅). Only the prefill itself is removed, and only when
// the actifit.io/arena tail follows: user text before or after it, and a ✅ in the user's own
// text, are kept. The routine detail is dropped only when it looks like a routine name
// (60 chars or less, no . ! ?); a message written in that slot is scored. Not kept: user
// text on the same line just before the head with no sentence punctuation in between.
const PREFILL = new RegExp(
	'[^\\n✅.!?。！？]{0,100}?\\p{Nd}+\\s*/\\s*\\p{Nd}+[^\\n✅]{0,100}✅' // head: "… 3/14 … ✅" (titles up to 80 chars)
	+ '([^\\n✅—]{0,200}?)' // routine detail (group 1)
	+ '\\s*—\\s*[^—\\n]{0,40}?:\\s*(?:https?://)?(?:www\\.)?actifit\\.io/arena/?' // "— join me: actifit.io/arena"
	+ '(?:\\s*#actifit(?:arena)?(?![\\p{L}\\p{N}_]))*', 'giu');
const PREFILL_TAIL = /—\s*[^—\n]{0,40}?:\s*(?:https?:\/\/)?(?:www\.)?actifit\.io\/arena\/?/gi;
const PREFILL_MAX_DETAIL = 60; // routine title + level; a longer text there is the user's

// Routine titles in every language (arena_routines/*.json title + i18n.*.title) and the
// level names the site and apps write next to them (web lang Arena_Level_*, Android
// arena_level_*). A prefill detail whose letters and digits are exactly a title, or a
// title plus a level name (either order), is prefill whatever its brackets, separator
// (" (Hard)", " · Hard", " - Hard"), punctuation, emoji or length. Anything else there
// is the user's text. KEEP IN STEP with the site (actifit-landingpage
// utils/arenaSpotlight.js ROUTINE_TITLES / LEVEL_NAMES) and Android.
const LEVEL_NAMES = Object.freeze([
	'Easy', 'Standard', 'Hard', 'سهل', 'عادي', 'صعب', 'Leicht', 'Schwer', 'Fácil', 'Estándar', 'Difícil', 'Facile', 'Difficile', 'आसान', 'सामान्य', 'कठिन', 'やさしい', '標準', 'きつい', 'Łatwy', 'Standardowy', 'Trudny', 'Padrão', 'Лёгкий', 'Стандартный', 'Сложный', 'Kolay', 'Standart', 'Zor', 'Легкий', 'Стандартний', 'Складний', '简单', '标准', '困难', '쉬움', '보통', '어려움', 'Makkelijk', 'Standaard', 'Zwaar', 'Normal', 'Rọrùn', 'Àárín', 'Le',
]);
const titleKey = (t) => String(t || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
let prefillDetailKeys = null;
/** Every routine title (all languages), read once per process (a deploy restarts it). */
function routineTitles() {
	const out = new Set();
	const fs = require('fs');
	const path = require('path');
	const dir = require('./arena_routines').ROUTINES_DIR;
	let files = [];
	try { files = fs.readdirSync(dir).filter((x) => x.endsWith('.json')); } catch (e) { console.error('arena spotlight: cannot read routines for prefill titles: ' + e.message); }
	for (const f of files) {
		try {
			const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
			for (const t of [r.title, ...Object.values(r.i18n || {}).map((x) => x && x.title)]) if (t && titleKey(t)) out.add(String(t));
		} catch (e) { console.error('arena spotlight: routine ' + f + ' skipped for prefill titles: ' + e.message); }
	}
	return out;
}
function knownRoutineTitle(detail, titles) {
	let keys = prefillDetailKeys;
	if (titles || !keys) {
		keys = new Set();
		const levels = LEVEL_NAMES.map(titleKey).filter(Boolean);
		for (const t of (titles || routineTitles())) {
			const k = titleKey(t);
			keys.add(k);
			for (const l of levels) { keys.add(k + l); keys.add(l + k); }
		}
		if (!titles && keys.size) prefillDetailKeys = keys; // an unreadable folder retries next time
	}
	const d = titleKey(detail);
	return d !== '' && keys.has(d);
}

function stripPrefill(text) {
	return text
		.replace(PREFILL, (m, detail) => {
			const d = detail.trim();
			if (knownRoutineTitle(d)) return ' ';
			return d.length <= PREFILL_MAX_DETAIL && !/[.!?。！？؟]/.test(d) ? ' ' : ' ' + detail + ' ';
		})
		.replace(PREFILL_TAIL, ' '); // a tail left without its head
}

// Content-free comments: a reply made only of these (plus filler) is rejected.
const GENERIC = new RegExp('\\b(?:' + ['thanks for sharing', 'congratulations', 'keep it up', 'keep going', 'well done',
	'good job', 'great work', 'great job', 'nice post', 'great post', 'thank you', 'awesome', 'amazing', 'congrats',
	'my friend', 'testing', 'thanks', 'buddy', 'great', 'hello', 'nice', 'good', 'cool', 'very', 'test', 'wow', 'hey', 'lol',
	'done', 'hi', 'gm', 'gn', 'ok', 'yo']
	.join('|') + ')\\b', 'gi'); // longest first, so a phrase wins over its first word
const LOREM = /\blorem\s+ipsum\b|\bdolor\s+sit\s+amet\b|\b(?:consectetur|adipiscing|perspiciatis)\b/i;
// QWERTY and the Russian ЙЦУКЕН rows.
const KEYBOARD_ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm', 'йцукенгшщзхъ', 'фывапролджэ', 'ячсмитьбю'];
const MASH_WORDS = new Set(['qwer', 'asdf', 'zxcv', 'hjkl', 'uiop', 'sdfg', 'dfgh', 'fghj', 'ghjk', 'xcvb', 'cvbn', 'vbnm',
	'йцук', 'фыва', 'ячсм']);
// Han, Hangul, kana and Thai pack a word into few characters (and Han/kana/Thai use no
// spaces), so those texts are measured in characters instead of words. A Han or Thai
// character carries more than a Hangul or kana syllable, hence two thresholds.
const DENSE = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/gu;
const SYLLABIC = /[\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/gu;

function isMashWord(w) {
	if (MASH_WORDS.has(w)) return true;
	for (const row of KEYBOARD_ROWS) {
		for (const r of [row, [...row].reverse().join('')]) {
			for (let k = 0; k + 5 <= r.length; k++) if (w.includes(r.slice(k, k + 5))) return true;
		}
	}
	return false;
}

/**
 * Whether a reply's text is a real sentence, not gibberish or just the app's prefill.
 *
 * 1. Strips the prefill structurally (stripPrefill), links, images, @mentions, #hashtags
 *    and emoji, and collapses letter runs ("sooooo" -> "soo").
 * 2. Rejects lorem ipsum, and text that is only generic comments/greetings ("nice post,
 *    keep it up").
 * 3. Han/Thai text needs `minDenseChars` characters and Hangul/kana `minSyllabicChars`
 *    (mixed text is credited per script; no word count).
 *    Other text needs `minLetters` letters (a letter plus its combining marks counts once)
 *    and `minWords` real words (2+ letters; Latin words need a vowel).
 * 4. Rejects few distinct letters, one word repeated, keyboard mash in Latin or Cyrillic
 *    (whole words like "asdf", or 5+ keys of one keyboard row), and for Latin text
 *    vowel-less words and implausible letter pairs (mostly vowel-vowel pairs, or very
 *    few distinct pairs).
 *
 * NOT caught: fluent but off-topic or copied text, nonsense made of real words, mash in
 * other non-Latin scripts. Rejected though genuine: replies below the thresholds, and a
 * short message typed into the prefill's routine slot (60 chars or less, no . ! ?).
 * Thresholds: DEFAULTS.quality / arena_spotlight_quality.
 * @returns {{ok:boolean, reason?:string}}
 */
function qualityCheck(body, q = DEFAULTS.quality) {
	const text = stripPrefill(String(body || ''))
		.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
		.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/\bhttps?:\/\/\S+/gi, ' ')
		.replace(/\b(?:www\.)?[a-z0-9-]+\.(?:io|com|net|org|blog|app|me|tv|co)\b\S*/gi, ' ')
		.replace(/(^|\s)[@#][\p{L}\p{N}_.-]+/gu, ' ')
		.replace(/\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}\u200d\ufe0f]/gu, ' ')
		.replace(/(\p{L})\1{2,}/gu, '$1$1')
		.toLowerCase();
	if (LOREM.test(text)) return { ok: false, reason: 'lorem ipsum' };
	if (((text.replace(GENERIC, ' ').match(/\p{L}/gu)) || []).length < 5) return { ok: false, reason: 'no content beyond prefill or generic comments' };
	const letters = text.match(/\p{L}\p{M}*/gu) || [];
	const dense = (text.match(DENSE) || []).length;
	const words = (text.match(/\p{L}[\p{L}\p{M}'’-]*/gu) || []).filter((w) => w.length >= 2);
	if (dense > 0 && dense >= letters.length / 2) {
		const syllabic = (text.match(SYLLABIC) || []).length;
		// Mixed text (kanji + kana) is credited per script: e.g. 6 Han + 4 kana = 0.5 + 0.5.
		if ((dense - syllabic) / q.minDenseChars + syllabic / q.minSyllabicChars < 1) return { ok: false, reason: 'too short' };
	} else {
		if (letters.length < q.minLetters) return { ok: false, reason: 'too short' };
		const real = words.filter((w) => !/^[a-z'’-]+$/.test(w) || /[aeiouy]/.test(w));
		if (real.length < q.minWords) return { ok: false, reason: 'too few words' };
	}
	if (new Set(letters).size < q.minDistinctLetters) return { ok: false, reason: 'too few distinct letters' };
	if (words.length && new Set(words).size / words.length < q.minUniqueWordRatio) return { ok: false, reason: 'repeated words' };
	const cyrillic = words.filter((w) => /^[\p{Script=Cyrillic}'’-]+$/u.test(w));
	if (cyrillic.length && cyrillic.filter(isMashWord).length / cyrillic.length > q.maxMashWordRatio) return { ok: false, reason: 'keyboard mash' };
	const latin = words.filter((w) => /^[a-z'’-]+$/.test(w));
	if (latin.length) {
		if (latin.filter((w) => /[aeiouy]/.test(w)).length / latin.length < q.minVowelWordRatio) return { ok: false, reason: 'no vowels' };
		if (latin.filter(isMashWord).length / latin.length > q.maxMashWordRatio) return { ok: false, reason: 'keyboard mash' };
		const pairs = [];
		for (const w of latin) { const l = w.replace(/[^a-z]/g, ''); for (let k = 0; k + 1 < l.length; k++) pairs.push(l.slice(k, k + 2)); }
		if (pairs.length >= 10) {
			if (pairs.filter((x) => /^[aeiouy]{2}$/.test(x)).length / pairs.length > q.maxVowelPairRatio) return { ok: false, reason: 'implausible letters' };
			if (new Set(pairs).size / pairs.length < q.minDistinctPairRatio) return { ok: false, reason: 'implausible letters' };
		}
	}
	return { ok: true };
}

function hasVoted(content, voter) {
	return Array.isArray(content && content.active_votes) && content.active_votes.some((v) => v && v.voter === voter);
}

/**
 * On the CURRENT chain state: accepts votes, pays out more than 13h from now (paid-out
 * posts carry the 1969 sentinel) and not already voted by `voter`.
 */
function votable(content, voter, nowMs) {
	if (!content || !content.author || !content.permlink) return false;
	if (content.allow_votes === false) return false;
	const cashout = chainTime(content.cashout_time);
	if (!(cashout > nowMs + CASHOUT_MARGIN_MS)) return false;
	return !hasVoted(content, voter);
}

const postKey = (p) => p.author + '/' + p.permlink;

function fmtDay(ms) {
	return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** "Dec 1–Dec 14, 2026" for [start, end) (end is exclusive, so the last day is end-1ms). */
function roundDates(window) {
	const s = Date.parse(window && window.start);
	const e = Date.parse(window && window.end) - 1;
	if (!Number.isFinite(s) || !Number.isFinite(e)) return '';
	return fmtDay(s) + '–' + fmtDay(e) + ', ' + new Date(e).getUTCFullYear();
}

/** The longest prefix of `s` within `max` UTF-16 units, cut on code points (never half an emoji). */
function cutTitle(s, max) {
	let out = '';
	for (const ch of s) {
		if (out.length + ch.length > max) break;
		out += ch;
	}
	return out.trimEnd();
}

/**
 * The shout-out text (no amounts, no other chains named), at most SHOUTOUT_MAX
 * characters: the title is shortened to fit. The full block id is in json_metadata and
 * the API; the text names the block number.
 */
function shoutoutText(doc) {
	const names = (doc.candidates || []).filter((c) => c.status === 'voted').map((c) => '@' + c.username);
	const fullTitle = doc.challenge_title || 'Arena challenge';
	const text = (title, k) => '🏆 Arena Spotlight, ' + (title ? title + ' round ' : 'round ') + roundDates(doc.window) + ': '
		+ names.slice(0, k).join(', ') + (k < names.length ? ' +' + (names.length - k) + ' more' : '')
		+ ', picked at random from everyone who finished (seed: block ' + doc.block_num + '). '
		+ 'Join the next round: actifit.io/arena #actifit #fitness';
	// As many names as fit with at least a short title; then '+N more'.
	for (let k = names.length; k >= 1; k--) {
		const room = SHOUTOUT_MAX - text('', k).length - 1; // a title adds itself plus one space
		if (room >= Math.min(fullTitle.length, 12)) {
			const title = fullTitle.length > room ? cutTitle(fullTitle, room - 1) + '…' : fullTitle;
			return text(title, k);
		}
	}
	return text('', 1);
}

/** Deterministic permlink per (round, target), so a retried publish edits, never duplicates. */
function publishPermlink(challengeId, target) {
	return 'arena-spotlight-' + sha256(challengeId).slice(0, 16) + '-' + target;
}

// ---- chain lookups ------------------------------------------------------------------

/**
 * Step 1 of ALGORITHM: { block_num, block_id, block_time } of the first block with
 * timestamp >= targetMs, or { pending: reason } when the chain is not there yet or the
 * block is not irreversible. Binary search over block timestamps (3s blocks).
 */
async function findBlockAtOrAfter(chain, targetMs) {
	const props = await chain.getDynamicGlobalProperties();
	const head = Number(props.head_block_number);
	const headMs = chainTime(props.time);
	if (!(head > 0) || !Number.isFinite(headMs)) throw new Error('bad global properties');
	if (headMs < targetMs) return { pending: 'chain not past window.end yet' };
	const cache = new Map();
	const ts = async (n) => {
		if (!cache.has(n)) cache.set(n, chainTime(await chain.getBlockTimestamp(n)));
		return cache.get(n);
	};
	// Estimate from 3s blocks, then widen until lo is strictly before the target.
	const est = head - Math.floor((headMs - targetMs) / 3000);
	let lo = Math.max(1, est - 1200);
	let step = 1200;
	while (lo > 1 && (await ts(lo)) >= targetMs) { step *= 2; lo = Math.max(1, lo - step); }
	let hi = head; // ts(head) >= target
	while (lo < hi) {
		const mid = Math.floor((lo + hi) / 2);
		if ((await ts(mid)) >= targetMs) hi = mid; else lo = mid + 1;
	}
	const lib = Number(props.last_irreversible_block_num);
	if (Number.isFinite(lib) && hi > lib) return { pending: 'block ' + hi + ' not irreversible yet' };
	const blockId = await chain.getBlockId(hi);
	if (!blockId) throw new Error('no block id for ' + hi);
	return { block_num: hi, block_id: blockId, block_time: new Date(await ts(hi)).toISOString() };
}

/**
 * pickPost result when the user's comments could not be read (node or Hivemind error).
 * It is not "no reply": the winner keeps waiting and the 48h skip clock does not run out on it.
 */
const LOOKUP_FAILED = Object.freeze({ lookupFailed: true });

/**
 * "You've been drawn": once per (round, winner), to a winner who has no votable Actifit
 * thread reply yet, so they know a vote is waiting for one. Claimed on the candidate
 * (notified_at) before sending, released again if the send throws so the next sweep
 * retries. `o.notify` is app.js's arena notifier (null = arena notifications off).
 */
const TYPE_DRAWN = 'arena_spotlight';
const DRAWN_MIN_LEFT_MS = 2 * HOUR; // too late to act on: do not tell them "by <minutes from now>"
function drawnMessage(doc, deadlineMs) {
	const when = new Date(deadlineMs).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
	// challenge_title is quotableTitle(): null unless official + public, already capped.
	const round = doc.challenge_title ? '"' + doc.challenge_title + '"' : 'your Arena round';
	return 'You\'ve been drawn in the Arena Spotlight for ' + round
		+ '! Post a short thread from Actifit about your training, in your own words, by ' + when + ' to receive Actifit\'s vote.';
}
async function notifyDrawn(db, doc, c, o) {
	if (typeof o.notify !== 'function' || c.notified_at) return;
	const deadlineMs = Date.parse(c.waiting_since) + o.waitMs;
	if (deadlineMs - o.nowMs < DRAWN_MIN_LEFT_MS) { o.log(`arena spotlight: drawn notice for @${c.username} on ${doc.challenge_id} not sent: under 2h left`); return; }
	// Claim first (never twice); a crash right after the claim loses this one notice.
	c.notified_at = new Date(o.nowMs).toISOString();
	await saveCandidates(db, doc, o);
	let delivered;
	try {
		delivered = await o.notify({
			user: c.username, type: TYPE_DRAWN, category: 'arena',
			details: drawnMessage(doc, deadlineMs),
			url: 'https://actifit.io/arena/' + encodeURIComponent(doc.challenge_id) + '?spotlight=1',
		});
	} catch (e) {
		o.log(`arena spotlight: drawn notice for @${c.username} on ${doc.challenge_id} failed: ${e && e.message}`);
		delivered = false;
	}
	// utils.sendNotification never throws: false = not stored/sent (DB error or the user's
	// notifications are off). Release, so the next sweep tries again, as arena_notify does.
	if (delivered === false) {
		delete c.notified_at;
		await saveCandidates(db, doc, o).catch((e) => o.log(`arena spotlight: releasing the drawn notice for @${c.username} failed: ${e && e.message}`));
	}
}

/** dhive keeps a Hivemind assert's real reason in jse_info/data, not in message. */
function rpcErrorText(e) {
	const extra = e && (e.jse_info || e.data);
	let detail = '';
	try { detail = extra ? JSON.stringify(extra) : ''; } catch (_) { /* circular */ }
	return ((e && e.message) || String(e)) + (detail ? ' ' + detail : '');
}
const NO_SUCH_ACCOUNT = /account \S+ does not exist/i;

/**
 * The user's comments back to `sinceMs` (paged, newest first, bounded), as
 * { comments, failed }. A read error keeps the pages already read and sets `failed`; an
 * account that does not exist on Hive is an empty history, not a failure.
 */
async function commentsSince(chain, user, sinceMs, opts) {
	const out = [];
	const seen = new Set();
	let start = null;
	for (let page = 0; page < opts.maxCommentPages; page++) {
		// A slow node must not let one round eat every sweep's deadline.
		if (page > 0 && typeof opts.timeUp === 'function' && opts.timeUp()) return { comments: out, failed: true };
		let batch;
		try {
			batch = (await chain.getAccountComments(user, start)) || [];
		} catch (e) {
			const why = rpcErrorText(e);
			if (NO_SUCH_ACCOUNT.test(why)) return { comments: out, failed: false };
			opts.log(`arena spotlight: comments for ${user} failed (page ${page + 1}): ${why.slice(0, 400)}`);
			return { comments: out, failed: true };
		}
		const fresh = batch.filter((c) => c && c.permlink && !seen.has(postKey(c)));
		if (!fresh.length) return { comments: out, failed: false };
		for (const c of fresh) { seen.add(postKey(c)); out.push(c); }
		const last = fresh[fresh.length - 1];
		if (chainTime(last.created) < sinceMs) return { comments: out, failed: false };
		start = { author: last.author, permlink: last.permlink };
	}
	opts.log(`arena spotlight: comments for ${user} hit the ${opts.maxCommentPages}-page cap before the round start`);
	return { comments: out, failed: false };
}

/**
 * Steps a/b of the vote rule: the Actifit thread reply to vote for `user`, or null.
 * `opts.skip` holds "author/permlink" keys of replies whose vote already failed for good.
 * A reply tagged with another round is used last, and only when `opts.heldElsewhere(tag,
 * user)` says that round's spotlight is not still waiting to vote this user.
 */
async function pickPost(chain, user, roundId, opts) {
	const nowMs = opts.nowMs;
	const skip = new Set([...(opts.skip || []), ...(opts.votedKeys || [])]);
	const sinceMs = Math.max(Number.isFinite(opts.roundStartMs) ? opts.roundStartMs : 0, nowMs - opts.postMaxAgeMs);
	const { comments, failed } = await commentsSince(chain, user, sinceMs, opts);
	const replies = comments
		.filter((c) => isThreadReply(c, user, opts.shareContainers) && !skip.has(postKey(c)) && chainTime(c.created) >= sinceMs)
		.sort((x, y) => chainTime(y.created) - chainTime(x.created));
	const fromActifit = (c) => isActifitApp(parseMeta(c.json_metadata).app);
	const actifit = replies.filter(fromActifit);
	// a. this round's Actifit replies, then b. untagged recent Actifit replies, then Actifit
	// replies tagged with ANOTHER round (if that round no longer needs them), then c. once
	// opts.allowAnyApp, a thread reply from another app; newest first in each.
	const ordered = [...actifit.filter((c) => isRoundReply(c, roundId)), ...actifit.filter((c) => replyRound(c) === null),
		...actifit.filter((c) => replyRound(c) !== null && !isRoundReply(c, roundId)),
		...(opts.allowAnyApp ? replies.filter((c) => !fromActifit(c)) : [])];
	for (const r of ordered) {
		const content = await chain.getContent(r.author, r.permlink);
		// Re-check on the live content: metadata, text or payout may have changed.
		if (!content || !isThreadReply(content, user, opts.shareContainers) || !votable(content, opts.voter, nowMs)) continue;
		const isActifit = fromActifit(content);
		if (!isActifit) {
			// An unread page may still hold an Actifit reply, which outranks this one.
			if (failed) return LOOKUP_FAILED;
			if (!fallbackOk(content, opts)) continue;
		}
		const tag = isActifit ? replyRound(content) : null; // only Actifit replies carry a round tag
		if (tag !== null && tag !== roundId && opts.heldElsewhere && await opts.heldElsewhere(tag, user)) continue;
		if (!qualityCheck(content.body, opts.quality).ok) continue;
		const kind = !isActifit ? 'thread_reply' : tag === roundId ? 'round_reply' : 'actifit_reply';
		return { author: content.author, permlink: content.permlink, kind };
	}
	return failed ? LOOKUP_FAILED : null;
}

// ---- legacy v1 post selection (arena-spotlight-v1 draws only) ------------------------

/**
 * A "share" is never voted through the top-level path: a reblog (someone else's post on
 * the user's blog), a cross-post, or an Actifit check-in share (those are only voted
 * through the round-matched check-in path).
 */
function isSharePost(post, user) {
	if (!post) return true;
	if (user && post.author !== user) return true;
	if (Array.isArray(post.reblogged_by) && post.reblogged_by.length) return true;
	const meta = parseMeta(post.json_metadata);
	if (meta.original_author || meta.original_permlink || meta.cross_post_key) return true;
	const tags = Array.isArray(meta.tags) ? meta.tags.map((t) => String(t).toLowerCase()) : [];
	if (tags.includes('cross-post') || tags.includes('crosspost')) return true;
	if (meta.arena && typeof meta.arena === 'object') return true;
	return false;
}

function isTopLevel(post) {
	return !!post && (!post.parent_author || post.parent_author === '') && (post.depth === undefined || Number(post.depth) === 0);
}

/** A round-matched check-in share by `user` under one of the share containers. */
function isCheckinShare(c, user, roundId, containers) {
	if (!c || c.author !== user || !containers.includes(c.parent_author)) return false;
	return isActifitApp(parseMeta(c.json_metadata).app) && isRoundReply(c, roundId);
}

/**
 * LEGACY v1 selection, kept only so v1 draws finish the way they were published: the
 * round's check-in share, else the newest top-level post (never a share). `opts.skip` holds
 * "author/permlink" keys of posts whose vote already failed for good.
 */
async function pickPostV1(chain, user, roundId, opts) {
	const nowMs = opts.nowMs;
	const skip = new Set([...(opts.skip || []), ...(opts.votedKeys || [])]);
	// a. this round's check-in share, newest first
	const { comments, failed } = await commentsSince(chain, user, Number.isFinite(opts.roundStartMs) ? opts.roundStartMs : nowMs - opts.postMaxAgeMs, opts);
	const shares = comments.filter((c) => isCheckinShare(c, user, roundId, opts.shareContainers) && !skip.has(postKey(c)))
		.sort((x, y) => chainTime(y.created) - chainTime(x.created));
	for (const s of shares) {
		const content = await chain.getContent(s.author, s.permlink);
		if (content && content.author === user && votable(content, opts.voter, nowMs)
			&& isCheckinShare(content, user, roundId, opts.shareContainers)) {
			return { author: content.author, permlink: content.permlink, kind: 'checkin_share' };
		}
	}
	if (failed) return LOOKUP_FAILED; // b. must not win over a share we could not see
	// b. newest top-level post from the last 7 days, never a share
	const posts = (await chain.getAccountPosts(user)) || [];
	const candidates = posts
		.filter((p) => p && p.author === user && isTopLevel(p) && !isSharePost(p, user) && !skip.has(postKey(p))
			&& nowMs - chainTime(p.created) < opts.postMaxAgeMs)
		.sort((x, y) => chainTime(y.created) - chainTime(x.created));
	for (const p of candidates) {
		const content = await chain.getContent(p.author, p.permlink);
		// Re-check on the live content: metadata or payout may have changed.
		if (content && isTopLevel(content) && !isSharePost(content, user) && votable(content, opts.voter, nowMs)) {
			return { author: content.author, permlink: content.permlink, kind: 'post' };
		}
	}
	return null;
}

// ---- the job ------------------------------------------------------------------------

function resolvedOpts(opts) {
	const o = Object.assign({}, DEFAULTS, opts);
	o.log = typeof opts.log === 'function' ? opts.log : () => {};
	o.sleep = typeof opts.sleep === 'function' ? opts.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
	o.nowMs = Number.isFinite(opts.now) ? opts.now : (opts.now ? Date.parse(opts.now) : Date.now());
	// Real elapsed time (leases, the sweep deadline), separate from the logical `now`.
	o.clock = typeof opts.clock === 'function' ? opts.clock : Date.now;
	o.deadline = o.clock() + o.deadlineMs;
	o.timeUp = () => o.clock() >= o.deadline;
	o.voter = opts.voter || 'actifit';
	o.exclude = opts.exclude instanceof Set ? opts.exclude : excludedAccounts({}, [o.voter]);
	o.isBlocked = typeof opts.isBlocked === 'function' ? opts.isBlocked : () => false;
	o.broadcasts = 0;
	// Replies voted in this sweep, across rounds: one reply never serves two spotlights.
	o.votedKeys = new Set();
	return o;
}

/** Waits voteSpacingMs before every broadcast after the first one of this sweep. */
async function spaceBroadcast(o) {
	if (o.broadcasts > 0) await o.sleep(o.voteSpacingMs);
	o.broadcasts++;
}

/** Finishers minus every exclusion rule (see EXCLUSION_RULES), plus how many were dropped. */
async function eligibleFinishers(db, ch, resolution, o) {
	const all = finishersOf(ch, resolution);
	const banned = new Set((await db.collection('banned_accounts')
		.find({ ban_status: 'active' }, { projection: { user: 1, _id: 0 } }).toArray())
		.map((b) => String(b && b.user || '').toLowerCase()));
	const kept = [];
	for (const u of all) {
		if (o.exclude.has(u) || banned.has(u) || await o.isBlocked(u)) continue;
		kept.push(u);
	}
	return { finishers: kept, excluded_count: all.length - kept.length };
}

/** Creates the round's draw document once (or returns the existing one). */
async function ensureDraw(db, ch, resolution, o) {
	const col = db.collection(COLLECTION);
	const existing = await col.findOne({ challenge_id: ch.id });
	if (existing) return existing;
	const { finishers, excluded_count } = await eligibleFinishers(db, ch, resolution, o);
	const doc = {
		challenge_id: ch.id,
		challenge_title: arenaNotify.quotableTitle(ch),
		window: { start: ch.window.start, end: ch.window.end },
		state: 'pending_settle',
		algorithm: ALGORITHM_VERSION,
		finishers,
		excluded_count,
		block_num: null, block_id: null, block_time: null, seed: null,
		order: [], candidates: [],
		publish: {},
		lease_until: 0,
		created_at: new Date(o.nowMs).toISOString(),
		updated_at: new Date(o.nowMs).toISOString(),
	};
	try {
		await col.insertOne(doc);
	} catch (e) {
		if (!(e && e.code === 11000)) throw e; // another run won the insert: use its doc
	}
	return col.findOne({ challenge_id: ch.id });
}

async function setFields(db, id, fields, o) {
	await db.collection(COLLECTION).updateOne({ challenge_id: id }, { $set: Object.assign({}, fields, { updated_at: new Date(o.nowMs).toISOString() }) });
}

/** Seeds and orders the draw once the round's block is irreversible. */
async function drawIfReady(db, doc, o) {
	if (doc.seed) return doc;
	const b = await findBlockAtOrAfter(o.chain, Date.parse(doc.window.end));
	if (b.pending) { o.log(`arena spotlight: ${doc.challenge_id} waits: ${b.pending}`); return null; }
	const seed = seedFor(b.block_id, doc.challenge_id);
	const order = drawOrder(seed, doc.finishers);
	const fields = {
		block_num: b.block_num, block_id: b.block_id, block_time: b.block_time, seed,
		algorithm: ALGORITHM_VERSION,
		// Fixed at draw time, so a later config change never alters a published draw.
		winner_rule: { winners_per_5: o.winnersPer5, max_winners: o.maxWinners, min_winners: 1, winners: winnersFor(order.length, o.winnersPer5, o.maxWinners) },
		order: order.map((x) => x.username),
		candidates: order.map((x) => ({ username: x.username, status: 'pending' })),
		state: order.length ? 'voting' : 'done',
		...(order.length ? {} : { done_reason: 'no eligible finishers' }),
	};
	// Write once: only a doc still without a seed takes it (the seed never changes).
	await db.collection(COLLECTION).updateOne({ challenge_id: doc.challenge_id, seed: null },
		{ $set: Object.assign(fields, { updated_at: new Date(o.nowMs).toISOString() }) });
	o.log(`arena spotlight: ${doc.challenge_id} drawn from block ${b.block_num} (${order.length} finisher(s))`);
	return db.collection(COLLECTION).findOne({ challenge_id: doc.challenge_id });
}

async function saveCandidates(db, doc, o) {
	await setFields(db, doc.challenge_id, { candidates: doc.candidates }, o);
}

/** Drops the candidate's current post for good; they pick another next time. */
function dropPost(c, reason) {
	if (c.post) c.bad_posts = [...new Set([...(c.bad_posts || []), postKey(c.post)])];
	c.status = 'pending';
	c.last_error = String(reason).slice(0, 200);
	delete c.post; delete c.vote_claimed_at; c.vote_attempts = 0;
}

/** Whether the official account has the RC and voting mana for spotlight votes now. */
async function canVote(o) {
	const rc = o.chain.getRcPercent ? await o.chain.getRcPercent(o.voter) : 100;
	if (!(rc >= o.minRcPct)) { o.log(`arena spotlight: ${o.voter} RC ${rc}% below ${o.minRcPct}% - votes deferred`); return false; }
	const vp = o.chain.getVotingPowerPct ? await o.chain.getVotingPowerPct(o.voter) : 100;
	if (!(vp >= o.minVpPct)) { o.log(`arena spotlight: ${o.voter} voting power ${vp}% below ${o.minVpPct}% - votes deferred`); return false; }
	return true;
}

const UNFINISHED = ['pending_settle', 'pending_block', 'voting', 'publishing'];

/**
 * Whether round `id`'s spotlight still needs `user`'s reply tagged for it: the round is
 * unfinished and `user` is being voted or waited for there ('voting'/'waiting'), or is
 * not yet voted and within that round's first W not-skipped candidates. A candidate far
 * down the order, who may never be reached, does not block the reply.
 */
async function heldElsewhere(db, id, user) {
	const d = await db.collection(COLLECTION).findOne({ challenge_id: id });
	if (!d || !UNFINISHED.includes(d.state)) return false;
	const open = (d.candidates || []).filter((c) => c.status !== 'skipped');
	const slots = d.winner_rule ? d.winner_rule.winners : Math.min(3, open.length);
	return open.some((c, i) => c.username === user && c.status !== 'voted'
		&& (c.status === 'voting' || c.status === 'waiting' || i < slots));
}

/** Votes until the draw's winner count is voted or nobody is left. */
async function advanceVotes(db, doc, o) {
	// v1 draws (before winner_rule) kept their fixed 3.
	const slots = doc.winner_rule ? doc.winner_rule.winners : Math.min(3, doc.candidates.length);
	const voted = () => doc.candidates.filter((c) => c.status === 'voted').length;
	let checked = false;
	let held = 0; // earlier candidates not yet voted or skipped keep their slot
	const holds = (c) => c.status !== 'voted' && c.status !== 'skipped';
	for (const c of doc.candidates) {
		if (voted() + held >= slots) break;
		if (!holds(c)) continue;
		if (o.timeUp()) return { finished: false };

		// Resume a claimed vote: it either landed (record it) or is re-sent after a grace period.
		// `claimed` is the post our earlier broadcast may have voted.
		let claimed = c.status === 'voting' && c.post ? postKey(c.post) : null;
		if (claimed) {
			const content = await o.chain.getContent(c.post.author, c.post.permlink);
			if (hasVoted(content, o.voter)) {
				c.status = 'voted'; c.voted_at = c.voted_at || new Date(o.nowMs).toISOString();
				await saveCandidates(db, doc, o);
				continue;
			}
			if (o.nowMs - Date.parse(c.vote_claimed_at) < o.voteClaimRetryMs) { held++; continue; } // may still be in flight
			if (!votable(content, o.voter, o.nowMs)) { dropPost(c, 'post no longer votable'); claimed = null; }
		}

		let post = c.status === 'voting' ? c.post : null;
		if (!post) {
			// v1 draws finish with the selection they were published under.
			const pick = doc.algorithm === 'arena-spotlight-v1' ? pickPostV1 : pickPost;
			post = await pick(o.chain, c.username, doc.challenge_id,
				Object.assign({}, o, {
					skip: c.bad_posts, roundStartMs: Date.parse(doc.window.start), heldElsewhere: (id, user) => heldElsewhere(db, id, user),
					allowAnyApp: !!c.waiting_since && o.nowMs - Date.parse(c.waiting_since) >= o.anyAppAfterMs,
				}));
		}
		if (post === LOOKUP_FAILED) {
			// Could not look: the 48h clock neither starts nor expires on a failed read, but
			// history unreadable for lookupGiveUpMs (e.g. a broken account) must not hold the
			// round's shout-out forever.
			if (!c.lookup_failed_since) c.lookup_failed_since = new Date(o.nowMs).toISOString();
			if (o.nowMs - Date.parse(c.lookup_failed_since) >= o.lookupGiveUpMs) {
				c.status = 'skipped'; c.reason = 'comment history unreadable';
				o.log(`arena spotlight: ${doc.challenge_id} skips @${c.username} (comment history unreadable)`);
			} else {
				c.status = 'waiting';
			}
			await saveCandidates(db, doc, o);
			if (holds(c)) held++;
			continue;
		}
		if (c.lookup_failed_since) { delete c.lookup_failed_since; await saveCandidates(db, doc, o); } // before any early return
		if (!post) {
			if (!c.waiting_since) c.waiting_since = new Date(o.nowMs).toISOString();
			if (o.nowMs - Date.parse(c.waiting_since) >= o.waitMs) {
				c.status = 'skipped'; c.reason = 'no votable post within 48h';
				o.log(`arena spotlight: ${doc.challenge_id} skips @${c.username} (no votable post in 48h)`);
			} else {
				c.status = 'waiting';
			}
			await saveCandidates(db, doc, o);
			if (c.status === 'waiting') await notifyDrawn(db, doc, c, o);
			if (holds(c)) held++;
			continue;
		}

		if (!checked) {
			checked = true;
			if (!(await canVote(o))) return { finished: false };
		}
		await spaceBroadcast(o);
		// Claim before acting: a crash after the broadcast resumes above, never re-picks.
		c.status = 'voting'; c.post = post; c.vote_claimed_at = new Date(o.nowMs).toISOString();
		await saveCandidates(db, doc, o);
		try {
			const r = await o.chain.vote({ voter: o.voter, author: post.author, permlink: post.permlink, weight: o.voteWeight });
			c.status = 'voted'; c.tx_id = (r && (r.id || r.trx_id)) || null; c.voted_at = new Date(o.nowMs).toISOString();
			o.votedKeys.add(postKey(post));
			o.log(`arena spotlight: voted @${post.author}/${post.permlink} for ${doc.challenge_id}`);
		} catch (e) {
			const msg = (e && e.message) || String(e);
			if (/identical|already voted/i.test(msg) && claimed === postKey(post)) {
				// Our own earlier broadcast landed after all.
				c.status = 'voted'; c.voted_at = new Date(o.nowMs).toISOString();
			} else if (/identical|already voted/i.test(msg)) {
				// A fresh pick someone (another round's spotlight) already voted: not ours, pick again.
				dropPost(c, msg);
			} else {
				c.vote_attempts = (c.vote_attempts || 0) + 1;
				o.log(`arena spotlight: vote for @${c.username} on ${doc.challenge_id} failed (${c.vote_attempts}): ${msg}`);
				// A permanent error, or too many tries: drop this post and pick another next
				// time. Otherwise it stays 'voting' and the next run checks active_votes first.
				if (PERMANENT_VOTE_ERROR.test(msg) || c.vote_attempts >= MAX_VOTE_ATTEMPTS) dropPost(c, msg);
				else c.last_error = msg.slice(0, 200);
			}
		}
		await saveCandidates(db, doc, o);
		if (holds(c)) held++;
	}
	const open = doc.candidates.some(holds);
	const finished = voted() >= slots || !open;
	if (finished) {
		const anyone = voted() > 0;
		await setFields(db, doc.challenge_id, anyone ? { state: 'publishing' } : { state: 'done', done_reason: 'no winner could be voted' }, o);
		doc.state = anyone ? 'publishing' : 'done';
	}
	return { finished };
}

/** The live container post of `account`: newest of its last 5 root posts with the right permlink prefix. */
async function containerPost(o, account) {
	const recent = (await o.chain.getRecentRootPosts(account, 5)) || [];
	const prefix = CONTAINER_PREFIX[account];
	const hit = recent.find((p) => p && p.author === account && p.permlink && (!prefix || p.permlink.startsWith(prefix)));
	return hit ? { author: hit.author, permlink: hit.permlink } : null;
}

/** Publishes the wave + the thread once each (deterministic permlinks). */
async function advancePublish(db, doc, o) {
	const targets = [
		{ key: 'waves', container: o.waveContainer },
		{ key: 'threads', container: o.threadContainer },
	];
	const publish = Object.assign({}, doc.publish || {});
	const body = shoutoutText(doc);
	for (const t of targets) {
		const p = publish[t.key] || {};
		if (p.status === 'done' || p.status === 'failed') continue;
		if (o.timeUp()) return;
		try {
			// The parent is fixed once a broadcast has been attempted (it may have landed);
			// until then it is picked fresh, so a stale container is never reused.
			const parent = p.parent || await containerPost(o, t.container);
			if (!parent) throw new Error('no live container post for ' + t.container);
			const permlink = publishPermlink(doc.challenge_id, t.key);
			// Claim (parent + permlink) before broadcasting; a retry re-sends the SAME
			// permlink under the SAME parent, which edits rather than duplicates.
			Object.assign(p, { status: 'posting', parent, author: o.voter, permlink });
			publish[t.key] = p;
			await setFields(db, doc.challenge_id, { publish }, o);
			await spaceBroadcast(o);
			const r = await o.chain.comment({
				parent_author: parent.author, parent_permlink: parent.permlink,
				author: o.voter, permlink, title: '', body,
				json_metadata: JSON.stringify({
					app: 'actifit/arena-spotlight', format: 'markdown', tags: ['actifit', 'fitness'],
					arena_spotlight: { round_id: doc.challenge_id, seed: doc.seed, block_num: doc.block_num, block_id: doc.block_id },
				}),
			});
			Object.assign(p, { status: 'done', tx_id: (r && (r.id || r.trx_id)) || null, at: new Date(o.nowMs).toISOString() });
		} catch (e) {
			p.attempts = (p.attempts || 0) + 1;
			p.last_error = ((e && e.message) || String(e)).slice(0, 200);
			if (p.attempts >= o.maxPublishAttempts) p.status = 'failed';
			o.log(`arena spotlight: ${t.key} post for ${doc.challenge_id} failed (${p.attempts}): ${p.last_error}`);
		}
		publish[t.key] = p;
		await setFields(db, doc.challenge_id, { publish }, o);
	}
	doc.publish = publish;
	if (targets.every((t) => publish[t.key] && (publish[t.key].status === 'done' || publish[t.key].status === 'failed'))) {
		await setFields(db, doc.challenge_id, { state: 'done' }, o);
		doc.state = 'done';
	}
}

/** Advances one round's spotlight as far as it can go this run. */
async function processRound(db, ch, resolution, o) {
	let doc = await ensureDraw(db, ch, resolution, o);
	if (!doc || doc.state === 'done') return 'done';
	// Lease: one runner per round at a time. Real clock; only our own lease is released.
	const col = db.collection(COLLECTION);
	const leaseUntil = o.clock() + o.leaseMs;
	const lease = await col.updateOne({ challenge_id: ch.id, lease_until: { $lt: o.clock() } }, { $set: { lease_until: leaseUntil } });
	if (!lease || lease.modifiedCount === 0) return 'busy';
	try {
		doc = await col.findOne({ challenge_id: ch.id });
		if (doc.state === 'pending_settle') {
			if (!o.requireSettled || resolution.settle_trx) {
				await setFields(db, ch.id, { state: 'pending_block' }, o);
				doc.state = 'pending_block';
			} else if (o.nowMs - Date.parse(doc.created_at) > o.settleGiveUpMs) {
				await setFields(db, ch.id, { state: 'done', done_reason: 'round never settled on chain' }, o);
				return 'done';
			} else {
				return 'pending_settle';
			}
		}
		if (!doc.seed) {
			doc = await drawIfReady(db, doc, o);
			if (!doc) return 'pending_block';
		}
		if (doc.state === 'voting') {
			const r = await advanceVotes(db, doc, o);
			if (!r.finished) return 'voting';
		}
		if (doc.state === 'publishing') await advancePublish(db, doc, o);
		return doc.state;
	} finally {
		await col.updateOne({ challenge_id: ch.id, lease_until: leaseUntil }, { $set: { lease_until: 0 } });
	}
}

/**
 * One spotlight pass: creates a doc for every qualifying round resolved within the
 * lookback (first-enable backfill bound; new rounds get theirs on the first tick after
 * resolving) and advances every unfinished doc. Never throws per round; stops at the
 * sweep deadline and resumes next tick.
 * @param {object} opts { enabled, chain, voter, voteWeight, exclude, isBlocked, metrics,
 *   officialOnly, lookbackDays, minRcPct, minVpPct, deadlineMs, now, clock, log, sleep }
 */
async function runSpotlight(db, opts = {}) {
	if (!isOn(opts.enabled)) return { ok: true, disabled: true };
	if (!opts.chain) return { ok: false, reason: 'no chain adapter' };
	const o = resolvedOpts(opts);
	const since = new Date(o.nowMs - o.lookbackDays * DAY).toISOString();
	const recent = await db.collection(RESOLUTIONS).find({ at: { $gte: since } }).toArray();
	const unfinished = await db.collection(COLLECTION).find({ state: { $in: UNFINISHED } }).toArray();
	const ids = [...new Set([...unfinished.map((d) => d.challenge_id), ...recent.map((r) => r.challenge_id)])];
	const summary = { ok: true, rounds: 0, states: {} };
	for (const id of ids) {
		if (o.timeUp()) { summary.timedOut = true; break; }
		try {
			const ch = await db.collection('challenges').findOne({ id });
			if (!qualifies(ch, o) || !ch.window || !Number.isFinite(Date.parse(ch.window.end))) continue;
			const res = recent.find((r) => r.challenge_id === id) || await db.collection(RESOLUTIONS).findOne({ challenge_id: id });
			if (!res) continue;
			const st = await processRound(db, ch, res, o);
			summary.rounds++;
			summary.states[st] = (summary.states[st] || 0) + 1;
		} catch (e) {
			o.log(`arena spotlight: ${id} error: ${e && e.message}`);
		}
	}
	return summary;
}

// ---- public read --------------------------------------------------------------------

function postUrl(p) {
	return p ? 'https://actifit.io/@' + p.author + '/' + p.permlink : null;
}

/** Public shape of a draw: verification data + winners, no internal fields. */
function publicView(doc) {
	if (!doc) return null;
	const cands = Array.isArray(doc.candidates) ? doc.candidates : [];
	const pub = doc.publish || {};
	const link = (k) => (pub[k] && pub[k].status === 'done' ? postUrl({ author: pub[k].author || 'actifit', permlink: pub[k].permlink }) : null);
	return {
		round_id: doc.challenge_id,
		challenge_id: doc.challenge_id,
		challenge_title: doc.challenge_title || null,
		window: doc.window,
		state: doc.state,
		block_num: doc.block_num,
		block_id: doc.block_id,
		block_time: doc.block_time,
		seed: doc.seed,
		algorithm: doc.algorithm === 'arena-spotlight-v1'
			? { version: doc.algorithm, description: ALGORITHM_V1 }
			: { version: ALGORITHM_VERSION, description: ALGORITHM },
		winner_rule: doc.winner_rule
			|| (doc.algorithm === 'arena-spotlight-v1' ? { winners_per_5: null, max_winners: 3, min_winners: 1, winners: Math.min(3, cands.length) } : null),
		finishers: Array.isArray(doc.finishers) ? doc.finishers : [],
		excluded_count: Number.isInteger(doc.excluded_count) ? doc.excluded_count : 0,
		exclusion_rules: EXCLUSION_RULES,
		order: Array.isArray(doc.order) ? doc.order : [],
		winners: cands.filter((c) => c.status === 'voted').map((c) => ({
			username: c.username,
			post: c.post ? { author: c.post.author, permlink: c.post.permlink, kind: c.post.kind, url: postUrl(c.post) } : null,
			voted_at: c.voted_at || null,
			tx_id: c.tx_id || null,
		})),
		skipped: cands.filter((c) => c.status === 'skipped').map((c) => ({ username: c.username, reason: c.reason || null })),
		shoutouts: { waves: link('waves'), threads: link('threads') },
		created_at: doc.created_at,
	};
}

/** The most recently created drawn spotlight (seeded), or null. */
async function getLatest(db) {
	const docs = await db.collection(COLLECTION).find({ seed: { $ne: null } }).sort({ created_at: -1 }).limit(20).toArray();
	docs.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
	return publicView(docs[0] || null);
}

async function getForChallenge(db, challengeId) {
	if (typeof challengeId !== 'string' || !challengeId || challengeId.length > 200) return null;
	const doc = await db.collection(COLLECTION).findOne({ challenge_id: challengeId });
	return doc && doc.seed ? publicView(doc) : null;
}

async function ensureSpotlightIndexes(db) {
	const col = db.collection(COLLECTION);
	if (typeof col.createIndex === 'function') {
		await col.createIndex({ challenge_id: 1 }, { unique: true });
		await col.createIndex({ state: 1 });
		await col.createIndex({ created_at: -1 });
	}
	const res = db.collection(RESOLUTIONS);
	if (typeof res.createIndex === 'function') await res.createIndex({ at: 1 });
}

// ---- real chain adapter -------------------------------------------------------------

/**
 * Builds the chain adapter over a dhive Client. `key` is a dhive PrivateKey (posting
 * authority of `account`); it is never logged or returned.
 */
function createHiveAdapter({ client, key, account, votingPowerPct }) {
	const bridge = (method, params) => client.call('bridge', method, params);
	return {
		getDynamicGlobalProperties: () => client.database.getDynamicGlobalProperties(),
		getBlockTimestamp: async (n) => {
			const h = await client.database.getBlockHeader(n);
			return h && h.timestamp;
		},
		getBlockId: async (n) => {
			const r = await client.call('block_api', 'get_block', { block_num: n });
			return r && r.block && r.block.block_id;
		},
		getContent: (author, permlink) => client.call('condenser_api', 'get_content', [author, permlink]),
		getAccountPosts: (user) => bridge('get_account_posts', { sort: 'posts', account: user, limit: 20 }), // v1 draws only
		getAccountComments: (user, start) => bridge('get_account_posts', Object.assign(
			{ sort: 'comments', account: user, limit: 20 }, // Hivemind rejects limit > 20
			start ? { start_author: start.author, start_permlink: start.permlink } : {})),
		getRecentRootPosts: (container, limit) => bridge('get_account_posts', { sort: 'posts', account: container, limit: limit || 5 }),
		// Voting mana %, through the caller's existing manabar logic (utils.getVotingPower).
		getVotingPowerPct: typeof votingPowerPct === 'function' ? votingPowerPct : undefined,
		getRcPercent: async (who) => {
			const r = await client.call('rc_api', 'find_rc_accounts', { accounts: [who] });
			const a = r && r.rc_accounts && r.rc_accounts[0];
			if (!a) return 0;
			const max = Number(a.max_rc);
			const elapsed = Date.now() / 1000 - Number(a.rc_manabar.last_update_time);
			const cur = Math.min(max, Number(a.rc_manabar.current_mana) + elapsed * max / 432000);
			return max > 0 ? (cur / max) * 100 : 0;
		},
		vote: ({ voter, author, permlink, weight }) => client.broadcast.vote({ voter: voter || account, author, permlink, weight }, key),
		comment: (c) => client.broadcast.comment(c, key),
	};
}

module.exports = {
	heldElsewhere,
	COLLECTION,
	ALGORITHM_VERSION,
	ALGORITHM,
	DEFAULTS,
	DEFAULT_TEST_ACCOUNTS,
	DEFAULT_EXCLUDE,
	EXCLUSION_RULES,
	testAccounts,
	excludedAccounts,
	optionsFromConfig,
	seedFor,
	drawOrder,
	qualifies,
	finishersOf,
	isActifitThreadReply,
	isRoundReply,
	isDaily,
	qualityCheck,
	winnersFor,
	shoutoutText,
	publishPermlink,
	votable,
	ensureDraw,
	findBlockAtOrAfter,
	pickPost,
	LOOKUP_FAILED,
	fallbackOk,
	knownRoutineTitle,
	routineTitles,
	LEVEL_NAMES,
	TYPE_DRAWN,
	drawnMessage,
	runSpotlight,
	publicView,
	getLatest,
	getForChallenge,
	ensureSpotlightIndexes,
	createHiveAdapter,
};
