/**
 * Arena Spotlight — a verifiable random shout-out for the finishers of a settled round.
 *
 * Once a qualifying Arena round (challenge) has settled, this job:
 *   1. takes that round's FINISHERS from the stored settlement (challenge_resolutions),
 *      minus test accounts and Actifit's own/internal accounts;
 *   2. derives a public seed from the chain and orders the finishers by it (see
 *      ALGORITHM below — anyone can re-run it);
 *   3. votes from the official account (default 50%) on a post by each of the first
 *      3 in that order (all of them when there are 3 or fewer), moving on to the next
 *      finisher when someone has nothing votable for 48 hours;
 *   4. publishes one Ecency Wave and one InLeo Thread naming the winners.
 *
 * The draw is stored in `arena_spotlight`, one document per round (unique on
 * challenge_id). Every step is claim-before-act and resumable: a restart, a second run
 * or a crash mid-way never redraws, never votes twice, and never posts twice (a publish
 * re-uses a deterministic permlink, so a retry edits the same comment).
 *
 * WHICH POST GETS THE VOTE (per winner, in this order):
 *   a. their check-in SHARE for this round: a reply by the winner under a container post
 *      of ecency.waves / peak.snaps / leothreads whose json_metadata has app 'actifit'
 *      (or 'actifit/<version>') and arena.round_id === this round's challenge id. Newest
 *      first, still before payout, not yet voted by the official account;
 *   b. otherwise their newest TOP-LEVEL post of any kind from the last 7 days that is
 *      still before payout and not yet voted — never a reblog or a cross-post/share
 *      (isSharePost);
 *   c. otherwise they wait (waiting_since is stored); after 48h they are skipped and the
 *      next finisher in the seeded order takes the slot.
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

const ALGORITHM_VERSION = 'arena-spotlight-v1';
const ALGORITHM = [
	'1. block = the first Hive block whose timestamp is >= the round\'s window.end (UTC); it must be irreversible.',
	'2. seed = sha256_hex(block_id + ":" + challenge_id).',
	'3. finishers = the round\'s finishers (settle standings meeting the finish rule), minus test and Actifit-internal accounts, lowercased, de-duplicated, sorted ascending.',
	'4. order = finishers sorted by sha256_hex(seed + ":" + username) ascending (username breaks a tie).',
	'5. winners = the first 3 in order (all of them if 3 or fewer); a winner with no votable post for 48 hours is skipped and the next in order takes the slot.',
].join(' ');

const DEFAULTS = {
	winners: 3,
	voteWeight: 5000,
	waitMs: 48 * HOUR,
	postMaxAgeMs: 7 * DAY,
	lookbackDays: 3,
	voteSpacingMs: 3500,
	minRcPct: 10,
	metrics: ['routine_completion', 'routine_sessions'],
	officialOnly: true,
	requireSettled: true,
	waveContainer: 'ecency.waves',
	threadContainer: 'leothreads',
	shareContainers: ['ecency.waves', 'peak.snaps', 'leothreads'],
	leaseMs: 15 * MINUTE,
	voteClaimRetryMs: 2 * MINUTE,
	maxPublishAttempts: 24,
};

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

/** Options for runSpotlight from config.json (tolerant of string numbers). */
function optionsFromConfig(config = {}) {
	const num = (v, d) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
	const weight = Math.round(num(config.arena_spotlight_vote_weight, DEFAULTS.voteWeight));
	return {
		enabled: isOn(config.arena_spotlight_enabled),
		voter: config.arena_official_account || config.account || 'actifit',
		voteWeight: Math.min(10000, Math.max(1, weight)),
		metrics: Array.isArray(config.arena_spotlight_metrics) ? config.arena_spotlight_metrics : DEFAULTS.metrics,
		officialOnly: config.arena_spotlight_official_only === undefined ? DEFAULTS.officialOnly : isOn(config.arena_spotlight_official_only),
		lookbackDays: num(config.arena_spotlight_lookback_days, DEFAULTS.lookbackDays),
		minRcPct: num(config.arena_spotlight_min_rc_pct, DEFAULTS.minRcPct),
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
	const metrics = Array.isArray(opts.metrics) ? opts.metrics : DEFAULTS.metrics;
	return metrics.includes(ch.scoring && ch.scoring.metric);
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
	const meta = parseMeta(c.json_metadata);
	return isActifitApp(meta.app) && !!meta.arena && typeof meta.arena === 'object' && meta.arena.round_id === roundId;
}

function hasVoted(content, voter) {
	return Array.isArray(content && content.active_votes) && content.active_votes.some((v) => v && v.voter === voter);
}

/** Before payout and not already voted, on the CURRENT chain state. */
function votable(content, voter, nowMs) {
	if (!content || !content.author || !content.permlink) return false;
	const cashout = chainTime(content.cashout_time);
	if (!(cashout > nowMs + MINUTE)) return false; // paid out (1969 sentinel) or about to
	return !hasVoted(content, voter);
}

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

/** The shout-out text (no amounts, no other chains named). */
function shoutoutText(doc) {
	const names = (doc.candidates || []).filter((c) => c.status === 'voted').map((c) => '@' + c.username);
	const title = doc.challenge_title || 'Arena challenge';
	return '🏆 Arena Spotlight, ' + title + ' round ' + roundDates(doc.window) + ': ' + names.join(', ')
		+ ', picked at random from everyone who finished (seed ' + doc.block_id + '). '
		+ 'Join the next round: https://actifit.io/arena #actifit #fitness';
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

/** Steps a/b of the vote rule: the post to vote for `user`, or null. */
async function pickPost(chain, user, roundId, opts) {
	const nowMs = opts.nowMs;
	// a. this round's check-in share, newest first
	let comments = [];
	try { comments = await chain.getAccountComments(user) || []; } catch (e) { opts.log(`arena spotlight: comments for ${user} failed: ${e && e.message}`); }
	const shares = comments.filter((c) => isCheckinShare(c, user, roundId, opts.shareContainers))
		.sort((x, y) => chainTime(y.created) - chainTime(x.created));
	for (const s of shares) {
		const content = await chain.getContent(s.author, s.permlink);
		if (content && content.author === user && votable(content, opts.voter, nowMs)
			&& isCheckinShare(content, user, roundId, opts.shareContainers)) {
			return { author: content.author, permlink: content.permlink, kind: 'checkin_share' };
		}
	}
	// b. newest top-level post from the last 7 days, never a share
	const posts = (await chain.getAccountPosts(user)) || [];
	const candidates = posts
		.filter((p) => p && p.author === user && isTopLevel(p) && !isSharePost(p, user)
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
	o.voter = opts.voter || 'actifit';
	o.exclude = opts.exclude instanceof Set ? opts.exclude : excludedAccounts({}, [o.voter]);
	return o;
}

/** Creates the round's draw document once (or returns the existing one). */
async function ensureDraw(db, ch, resolution, o) {
	const col = db.collection(COLLECTION);
	const existing = await col.findOne({ challenge_id: ch.id });
	if (existing) return existing;
	const doc = {
		challenge_id: ch.id,
		challenge_title: arenaNotify.quotableTitle(ch),
		window: { start: ch.window.start, end: ch.window.end },
		state: 'pending_block',
		algorithm: ALGORITHM_VERSION,
		finishers: finishersOf(ch, resolution, o.exclude),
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

/** Votes until min(3, finishers) winners are voted or nobody is left. */
async function advanceVotes(db, doc, o) {
	const slots = Math.min(o.winners, doc.candidates.length);
	const voted = () => doc.candidates.filter((c) => c.status === 'voted').length;
	let rcChecked = false;
	let broadcasts = 0;
	let held = 0; // earlier candidates still waiting/voting: they keep their slot
	const holds = (c) => c.status === 'waiting' || c.status === 'voting';
	for (const c of doc.candidates) {
		if (voted() + held >= slots) break;
		if (c.status === 'voted' || c.status === 'skipped') continue;

		// Resume a claimed vote: it either landed (record it) or is re-sent after a grace period.
		if (c.status === 'voting' && c.post) {
			const content = await o.chain.getContent(c.post.author, c.post.permlink);
			if (hasVoted(content, o.voter)) {
				c.status = 'voted'; c.voted_at = c.voted_at || new Date(o.nowMs).toISOString();
				await saveCandidates(db, doc, o);
				continue;
			}
			if (o.nowMs - Date.parse(c.vote_claimed_at) < o.voteClaimRetryMs) { held++; continue; } // may still be in flight
			if (!votable(content, o.voter, o.nowMs)) { c.status = 'pending'; delete c.post; }
		}

		let post = c.status === 'voting' ? c.post : null;
		if (!post) post = await pickPost(o.chain, c.username, doc.challenge_id, o);
		if (!post) {
			if (!c.waiting_since) c.waiting_since = new Date(o.nowMs).toISOString();
			if (o.nowMs - Date.parse(c.waiting_since) >= o.waitMs) {
				c.status = 'skipped'; c.reason = 'no votable post within 48h';
				o.log(`arena spotlight: ${doc.challenge_id} skips @${c.username} (no votable post in 48h)`);
			} else {
				c.status = 'waiting';
			}
			await saveCandidates(db, doc, o);
			if (holds(c)) held++;
			continue;
		}

		if (!rcChecked) {
			rcChecked = true;
			const rc = o.chain.getRcPercent ? await o.chain.getRcPercent(o.voter) : 100;
			if (!(rc >= o.minRcPct)) {
				o.log(`arena spotlight: ${o.voter} RC ${rc}% below ${o.minRcPct}% - votes deferred`);
				return { deferred: true };
			}
		}
		if (broadcasts > 0) await o.sleep(o.voteSpacingMs);
		// Claim before acting: a crash after the broadcast resumes above, never re-picks.
		c.status = 'voting'; c.post = post; c.vote_claimed_at = new Date(o.nowMs).toISOString();
		await saveCandidates(db, doc, o);
		try {
			broadcasts++;
			const r = await o.chain.vote({ voter: o.voter, author: post.author, permlink: post.permlink, weight: o.voteWeight });
			c.status = 'voted'; c.tx_id = (r && (r.id || r.trx_id)) || null; c.voted_at = new Date(o.nowMs).toISOString();
			o.log(`arena spotlight: voted @${post.author}/${post.permlink} for ${doc.challenge_id}`);
		} catch (e) {
			const msg = (e && e.message) || String(e);
			if (/identical|already voted/i.test(msg)) {
				c.status = 'voted'; c.voted_at = new Date(o.nowMs).toISOString();
			} else {
				// Stays 'voting': the next run checks active_votes before trying again.
				c.last_error = msg.slice(0, 200);
				o.log(`arena spotlight: vote for @${c.username} on ${doc.challenge_id} failed: ${msg}`);
			}
		}
		await saveCandidates(db, doc, o);
		if (holds(c)) held++;
	}
	const open = doc.candidates.some((c) => c.status === 'waiting' || c.status === 'voting' || c.status === 'pending');
	const finished = voted() >= slots || !open;
	if (finished) {
		const anyone = voted() > 0;
		await setFields(db, doc.challenge_id, anyone ? { state: 'publishing' } : { state: 'done', done_reason: 'no winner could be voted' }, o);
		doc.state = anyone ? 'publishing' : 'done';
	}
	return { finished };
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
		try {
			const parent = p.parent || await o.chain.getLatestRootPost(t.container);
			if (!parent || !parent.permlink) throw new Error('no container post for ' + t.container);
			const permlink = publishPermlink(doc.challenge_id, t.key);
			// Claim (parent + permlink) before broadcasting; a retry re-sends the SAME
			// permlink under the SAME parent, which edits rather than duplicates.
			Object.assign(p, { status: 'posting', parent: { author: parent.author, permlink: parent.permlink }, permlink });
			publish[t.key] = p;
			await setFields(db, doc.challenge_id, { publish }, o);
			const r = await o.chain.comment({
				parent_author: parent.author, parent_permlink: parent.permlink,
				author: o.voter, permlink, title: '', body,
				json_metadata: JSON.stringify({
					app: 'actifit/arena-spotlight', format: 'markdown', tags: ['actifit', 'fitness'],
					arena_spotlight: { round_id: doc.challenge_id, seed: doc.seed, block_num: doc.block_num },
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
	// Lease: one runner per round at a time.
	const lease = await db.collection(COLLECTION).updateOne(
		{ challenge_id: ch.id, lease_until: { $lt: o.nowMs } },
		{ $set: { lease_until: o.nowMs + o.leaseMs } });
	if (!lease || lease.modifiedCount === 0) return 'busy';
	try {
		doc = await db.collection(COLLECTION).findOne({ challenge_id: ch.id });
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
		await db.collection(COLLECTION).updateOne({ challenge_id: ch.id }, { $set: { lease_until: 0 } });
	}
}

/**
 * One spotlight pass: starts a draw for every qualifying round settled within the
 * lookback, and advances every unfinished draw. Never throws per round.
 * @param {object} opts { enabled, chain, voter, voteWeight, exclude, metrics, officialOnly,
 *   lookbackDays, minRcPct, now, log, sleep }
 */
async function runSpotlight(db, opts = {}) {
	if (!isOn(opts.enabled)) return { ok: true, disabled: true };
	if (!opts.chain) return { ok: false, reason: 'no chain adapter' };
	const o = resolvedOpts(opts);
	const since = new Date(o.nowMs - o.lookbackDays * DAY).toISOString();
	const recent = await db.collection(RESOLUTIONS).find({ at: { $gte: since } }).toArray();
	const unfinished = await db.collection(COLLECTION).find({ state: { $in: ['pending_block', 'voting', 'publishing'] } }).toArray();
	const ids = [...new Set([...recent.map((r) => r.challenge_id), ...unfinished.map((d) => d.challenge_id)])];
	const summary = { ok: true, rounds: 0, states: {} };
	for (const id of ids) {
		try {
			const ch = await db.collection('challenges').findOne({ id });
			if (!qualifies(ch, o) || !ch.window || !Number.isFinite(Date.parse(ch.window.end))) continue;
			const res = recent.find((r) => r.challenge_id === id) || await db.collection(RESOLUTIONS).findOne({ challenge_id: id });
			if (!res) continue;
			if (o.requireSettled && !res.settle_trx) continue; // settle op not on chain yet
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
	const link = (k) => (pub[k] && pub[k].status === 'done' ? postUrl({ author: 'actifit', permlink: pub[k].permlink }) : null);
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
		algorithm: { version: ALGORITHM_VERSION, description: ALGORITHM },
		finishers: Array.isArray(doc.finishers) ? doc.finishers : [],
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
function createHiveAdapter({ client, key, account }) {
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
		getAccountPosts: (user) => bridge('get_account_posts', { sort: 'posts', account: user, limit: 20 }),
		getAccountComments: (user) => bridge('get_account_posts', { sort: 'comments', account: user, limit: 50 }),
		getLatestRootPost: async (container) => {
			const posts = await bridge('get_account_posts', { sort: 'posts', account: container, limit: 1 });
			return Array.isArray(posts) && posts[0] ? { author: posts[0].author, permlink: posts[0].permlink } : null;
		},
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
	COLLECTION,
	ALGORITHM_VERSION,
	ALGORITHM,
	DEFAULTS,
	DEFAULT_TEST_ACCOUNTS,
	DEFAULT_EXCLUDE,
	testAccounts,
	excludedAccounts,
	optionsFromConfig,
	seedFor,
	drawOrder,
	qualifies,
	finishersOf,
	isSharePost,
	isCheckinShare,
	shoutoutText,
	publishPermlink,
	findBlockAtOrAfter,
	pickPost,
	runSpotlight,
	publicView,
	getLatest,
	getForChallenge,
	ensureSpotlightIndexes,
	createHiveAdapter,
};
