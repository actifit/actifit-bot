/**
 * Arena Spotlight — finishers, verifiable draw, votes, publishing, idempotency, API.
 * All chain access goes through a fake adapter: no network.
 */

const express = require('express');
const request = require('supertest');
const crypto = require('crypto');
const { createMockDb } = require('./helpers/mock-db');
const sp = require('../arena_spotlight');
const { registerArenaRoutes } = require('../arena_routes');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const END = '2026-12-07T00:00:00.000Z';
const END_MS = Date.parse(END);
const NOW = END_MS + 2 * HOUR;
const BLOCK_ID = '06a4c1f0aabbccddeeff00112233445566778899';
const FUTURE = '2026-12-13T00:00:00';

const GOOD = 'Planks felt much easier today, my core is finally getting stronger after two weeks!';
const hiveTs = (ms) => new Date(ms).toISOString().slice(0, 19); // chain format, no Z
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function routineChallenge(over = {}) {
	return {
		id: 'def_hold_strong@2026-11-23', title: 'Hold Strong', origin_tier: 'official', visibility: 'public',
		participants_kind: 'user', state: 'settled',
		scoring: { metric: 'routine_sessions', threshold: 4 },
		window: { start: '2026-11-23T00:00:00.000Z', end: END },
		...over,
	};
}

function resolution(id, standings, over = {}) {
	return { challenge_id: id, settlePayload: { op: 'settle', standings }, at: new Date(END_MS + HOUR).toISOString(), settle_trx: 'abc', ...over };
}

const row = (entity, score) => ({ entity, rank: 1, score_verified: score });

/**
 * Fake chain: blocks every 3s from block 1000 at T0; comment history per user (`posts` and
 * `shares` are both served as the user's comments); records votes and comments.
 */
function fakeChain(opts = {}) {
	const T0 = END_MS - 3000 * 500 + 1000; // block 1500 is the first >= END
	const head = 3000;
	const votes = [];
	const comments = [];
	const content = new Map();
	const posts = opts.posts || {};
	const shares = opts.shares || {};
	for (const list of [...Object.values(posts), ...Object.values(shares)]) {
		for (const p of list) content.set(p.author + '/' + p.permlink, p);
	}
	const chain = {
		votes, comments, content,
		failVote: null,
		getDynamicGlobalProperties: async () => ({
			head_block_number: head, time: hiveTs(T0 + (head - 1000) * 3000), last_irreversible_block_num: opts.lib || head - 20,
		}),
		getBlockTimestamp: async (n) => hiveTs(T0 + (n - 1000) * 3000),
		getBlockId: async (n) => (n === 1500 ? BLOCK_ID : 'id' + n),
		getContent: async (a, p) => content.get(a + '/' + p) || null,
		getAccountComments: async (u, start) => (start ? [] : [...(posts[u] || []), ...(shares[u] || [])]),
		getRecentRootPosts: async (acct) => [
			{ author: acct, permlink: 'something-else' },
			{ author: acct, permlink: (acct === 'leothreads' ? 'leothread-' : 'waves-') + '2026-12-07' },
		],
		getRcPercent: async () => (opts.rc !== undefined ? opts.rc : 80),
		vote: jest.fn(async (v) => {
			if (chain.failVote) throw new Error(chain.failVote);
			votes.push(v);
			const c = content.get(v.author + '/' + v.permlink);
			if (c) c.active_votes = [...(c.active_votes || []), { voter: v.voter, percent: v.weight }];
			return { id: 'tx-' + v.author };
		}),
		comment: jest.fn(async (c) => { comments.push(c); return { id: 'ctx-' + comments.length }; }),
	};
	return chain;
}

/** An Actifit thread reply (the only thing the spotlight votes), not tied to a round. */
function post(author, permlink, over = {}) {
	return {
		author, permlink, parent_author: 'ecency.waves', parent_permlink: 'waves-container', depth: 1, created: hiveTs(NOW - DAY),
		cashout_time: FUTURE, active_votes: [], body: GOOD, json_metadata: '{"app":"actifit/0.17.1","tags":["actifit"]}', ...over,
	};
}

function checkinShare(author, permlink, roundId, over = {}) {
	return {
		author, permlink, parent_author: 'ecency.waves', parent_permlink: 'waves-container', depth: 1,
		created: hiveTs(NOW - HOUR), cashout_time: FUTURE, active_votes: [], body: GOOD,
		json_metadata: JSON.stringify({ app: 'actifit/1.0', arena: { challenge_id: roundId, round_id: roundId, day: '2026-12-06' } }),
		...over,
	};
}

function setup({ standings, chain, ch = routineChallenge(), res } = {}) {
	const db = createMockDb();
	db.collection('challenges').__seed([ch]);
	db.collection('challenge_resolutions').__seed([res || resolution(ch.id, standings)]);
	return { db, ch, chain };
}

const run = (db, chain, over = {}) => sp.runSpotlight(db, {
	enabled: true, chain, voter: 'actifit', now: NOW, sleep: async () => {}, ...over,
});

const doc = (db, id) => db.collection('arena_spotlight').__data().find((d) => d.challenge_id === id);

describe('finishers', () => {
	test('routine: needs score >= threshold; positive score elsewhere', () => {
		const ch = routineChallenge();
		const res = resolution(ch.id, [row('alice', 4), row('bob', 3), row('carol', 6), row('dan', 0)]);
		expect(sp.finishersOf(ch, res)).toEqual(['alice', 'carol']);
		const steps = routineChallenge({ scoring: { metric: 'steps' } });
		expect(sp.finishersOf(steps, res)).toEqual(['alice', 'bob', 'carol']);
	});

	test('routine without a valid threshold has no finishers (fail closed)', () => {
		const ch = routineChallenge({ scoring: { metric: 'routine_completion' } });
		expect(sp.finishersOf(ch, resolution(ch.id, [row('alice', 10)]))).toEqual([]);
	});

	test('test accounts, internal accounts and the voter are excluded', () => {
		const ch = routineChallenge();
		const ex = sp.excludedAccounts({ arena_spotlight_exclude: ['zed'] }, ['actifit']);
		const res = resolution(ch.id, ['alice', 'vevita', 'mynewtestsample', 'actifit', 'actifit.pay', 'zed'].map((u) => row(u, 5)));
		expect(sp.finishersOf(ch, res, ex)).toEqual(['alice']);
		// a configured test-account list replaces the default
		expect(sp.testAccounts({ arena_test_accounts: ['x'] })).toEqual(['x']);
		expect(sp.testAccounts({})).toEqual(['vevita', 'mynewtestsample']);
	});

	test('qualifies: official public user rounds of any metric, never daily ones', () => {
		expect(sp.qualifies(routineChallenge())).toBe(true);
		expect(sp.qualifies(routineChallenge({ scoring: { metric: 'routine_completion', threshold: 3 } }))).toBe(true);
		// non-routine official round
		expect(sp.qualifies(routineChallenge({ id: 'def_weekly_steps@x', scoring: { metric: 'steps' }, recurrence: 'Weekly' }))).toBe(true);
		// daily rounds: by recurrence, or by a window of a day or less
		expect(sp.qualifies(routineChallenge({ id: 'def_daily_focus@x', scoring: { metric: 'goal_hit' }, recurrence: 'Daily' }))).toBe(false);
		expect(sp.qualifies(routineChallenge({ window: { start: '2026-12-06T00:00:00.000Z', end: END } }))).toBe(false);
		expect(sp.qualifies(routineChallenge({ id: 'def_daily_focus@2026-12-01' }))).toBe(false); // by id, any window
		expect(sp.qualifies(routineChallenge({ id: 'x@1', parent_id: 'def_daily_stretch' }))).toBe(false);
		expect(sp.qualifies(routineChallenge({ id: 'def_dailyish_weekly@2026-12-01' }))).toBe(true); // not def_daily_*
		expect(sp.qualifies(routineChallenge({ recurrence: 'Daily (UTC)' }))).toBe(false);
		// a config override still restricts metrics
		expect(sp.qualifies(routineChallenge({ scoring: { metric: 'steps' } }), { metrics: ['routine_sessions'] })).toBe(false);
		expect(sp.optionsFromConfig({}).metrics).toBeNull();
		expect(sp.qualifies(routineChallenge({ origin_tier: 'friendly' }))).toBe(false);
		expect(sp.qualifies(routineChallenge({ origin_tier: 'friendly' }), { officialOnly: false })).toBe(true);
		expect(sp.qualifies(routineChallenge({ visibility: 'private' }))).toBe(false);
		expect(sp.qualifies(routineChallenge({ participants_kind: 'squad' }))).toBe(false);
	});
});

describe('verifiable draw', () => {
	test('seed and order golden values', () => {
		const seed = sp.seedFor(BLOCK_ID, 'def_hold_strong@2026-11-23');
		expect(seed).toBe(sha(BLOCK_ID + ':def_hold_strong@2026-11-23'));
		expect(seed).toBe('9b2e7da27fd093139f30d3d0bd13463e7c8ea6c760edb21424c54e9d2cf24fa5');
		const order = sp.drawOrder(seed, ['dave', 'alice', 'carol', 'bob', 'erin', 'Alice']);
		expect(order.map((o) => o.username)).toEqual(GOLDEN_ORDER);
		// re-derivable by anyone: order by sha256(seed:username)
		const manual = ['alice', 'bob', 'carol', 'dave', 'erin']
			.sort((a, b) => sha(seed + ':' + a).localeCompare(sha(seed + ':' + b)));
		expect(order.map((o) => o.username)).toEqual(manual);
	});

	test('block search survives missed blocks and a bad 3s estimate', async () => {
		// 2000 missed slots before the target push the 3s estimate far off; brute force agrees.
		const T = END_MS;
		const tsOf = (n) => T - 4000000 + n * 3000 + (n > 600 ? 6000000 : 0);
		const head = 3000;
		const chain = {
			getDynamicGlobalProperties: async () => ({ head_block_number: head, time: hiveTs(tsOf(head)), last_irreversible_block_num: head }),
			getBlockTimestamp: async (n) => hiveTs(tsOf(n)),
			getBlockId: async (n) => 'id' + n,
		};
		let expected = 1;
		while (Math.floor(tsOf(expected) / 1000) * 1000 < T) expected++;
		const r = await sp.findBlockAtOrAfter(chain, T);
		expect(r.block_num).toBe(expected);
	});

	test('finds the first block at/after window.end, only when irreversible', async () => {
		const chain = fakeChain();
		expect(await sp.findBlockAtOrAfter(chain, END_MS)).toEqual({ block_num: 1500, block_id: BLOCK_ID, block_time: hiveTs(END_MS + 1000) + '.000Z' });
		const young = fakeChain({ lib: 1400 });
		expect((await sp.findBlockAtOrAfter(young, END_MS)).pending).toMatch(/irreversible/);
	});
});

describe('runSpotlight', () => {
	const fiveFinishers = ['alice', 'bob', 'carol', 'dave', 'erin'].map((u) => row(u, 5));
	const postsFor = (users) => Object.fromEntries(users.map((u) => [u, [post(u, 'p-' + u)]]));

	test('flag off: nothing happens', async () => {
		const chain = fakeChain({ posts: postsFor(['alice']) });
		const { db } = setup({ standings: fiveFinishers, chain });
		const r = await sp.runSpotlight(db, { enabled: false, chain, now: NOW });
		expect(r.disabled).toBe(true);
		expect(chain.vote).not.toHaveBeenCalled();
		expect(db.collection('arena_spotlight').__data()).toEqual([]);
		expect(sp.optionsFromConfig({}).enabled).toBe(false);
	});

	test('votes ceil(5*2/5)=2 winners in seeded order at 30%, then publishes wave + thread once', async () => {
		const users = ['alice', 'bob', 'carol', 'dave', 'erin'];
		const chain = fakeChain({ posts: postsFor(users) });
		const { db, ch } = setup({ standings: fiveFinishers, chain });
		await run(db, chain);
		const d = doc(db, ch.id);
		expect(d.seed).toBe(sp.seedFor(BLOCK_ID, ch.id));
		const expected = sp.drawOrder(d.seed, users).slice(0, 2).map((o) => o.username);
		expect(chain.votes.map((v) => v.author)).toEqual(expected);
		expect(chain.votes.every((v) => v.weight === 3000 && v.voter === 'actifit')).toBe(true);
		expect(sp.optionsFromConfig({}).voteWeight).toBe(3000);
		expect(d.winner_rule).toEqual({ winners_per_5: 2, max_winners: 10, min_winners: 1, winners: 2 });
		expect(d.algorithm).toBe('arena-spotlight-v2');
		expect(d.state).toBe('done');
		expect(chain.comments.map((c) => c.parent_author)).toEqual(['ecency.waves', 'leothreads']);
		const body = chain.comments[0].body;
		expect(body).toBe('🏆 Arena Spotlight, Hold Strong round Nov 23–Dec 6, 2026: '
			+ expected.map((u) => '@' + u).join(', ')
			+ ', picked at random from everyone who finished (seed: block 1500). Join the next round: actifit.io/arena #actifit #fitness');
		expect(chain.comments.map((c) => c.parent_permlink)).toEqual(['waves-2026-12-07', 'leothread-2026-12-07']);
		expect(JSON.parse(chain.comments[0].json_metadata).arena_spotlight.block_id).toBe(BLOCK_ID);
		expect(body).not.toMatch(/steem|AFIT|HIVE/i);
		expect(JSON.parse(chain.comments[0].json_metadata).tags).toEqual(['actifit', 'fitness']);

		// second run: no redraw, no second vote, no second post
		await run(db, chain, { now: NOW + HOUR });
		expect(chain.vote).toHaveBeenCalledTimes(2);
		expect(chain.comment).toHaveBeenCalledTimes(2);
		expect(doc(db, ch.id).seed).toBe(d.seed);
	});

	test('shoutout stays within 240 characters with long names and titles', () => {
		const long = 'abcdefghijklmnop'; // 16, the Hive maximum
		const d = {
			challenge_title: 'A Very Long Official Challenge Title That Goes On And On For Ages',
			window: { start: '2026-11-23T00:00:00.000Z', end: END }, block_num: 123456789,
			candidates: ['a', 'b', 'c'].map((x) => ({ username: long.slice(0, 15) + x, status: 'voted' })),
		};
		const t = sp.shoutoutText(d);
		expect(t.length).toBeLessThanOrEqual(240);
		expect(t).toContain('seed: block 123456789');
		expect(t).toContain('actifit.io/arena');
		expect(t).not.toContain('https://');
		const short = sp.shoutoutText({ ...d, challenge_title: 'Hold Strong', candidates: [{ username: 'al', status: 'voted' }] });
		expect(short).toContain('Hold Strong round');
	});

	test('winner count: ceil(finishers * 2 / 5), at least 1, at most 10', () => {
		const table = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => sp.winnersFor(n));
		expect(table).toEqual([1, 1, 2, 2, 2, 3, 3, 4, 4, 4, 5, 5]);
		expect(sp.winnersFor(0)).toBe(0);
		expect(sp.winnersFor(25)).toBe(10);
		expect(sp.winnersFor(100)).toBe(10);
		expect(sp.winnersFor(10, 3, 4)).toBe(4);
		const o = sp.optionsFromConfig({ arena_spotlight_winners_per_5: 3, arena_spotlight_max_winners: '6' });
		expect([o.winnersPer5, o.maxWinners]).toEqual([3, 6]);
		const capped = sp.optionsFromConfig({ arena_spotlight_winners_per_5: 0.2, arena_spotlight_max_winners: 500 });
		expect([capped.winnersPer5, capped.maxWinners]).toEqual([1, 25]);
	});

	test('shoutout lists as many names as fit, then "+N more", within 240 characters', () => {
		const names = Array.from({ length: 10 }, (_, i) => 'abcdefghijklmn' + String(i).padStart(2, '0'));
		const d = {
			challenge_title: 'Weekly Step League',
			window: { start: '2026-11-30T00:00:00.000Z', end: END }, block_num: 123456789,
			candidates: names.map((username) => ({ username, status: 'voted' })),
		};
		const t = sp.shoutoutText(d);
		expect(t.length).toBeLessThanOrEqual(240);
		const m = t.match(/\+(\d+) more/);
		expect(m).not.toBeNull();
		const listed = (t.match(/@abcdefghijklmn\d\d/g) || []).length;
		expect(listed + Number(m[1])).toBe(10);
		expect(listed).toBeGreaterThan(0);
		expect(t).toContain('Weekly Step League round');
		expect(sp.shoutoutText({ ...d, candidates: d.candidates.slice(0, 2) })).not.toMatch(/more/);
		// a cut title never leaves half an emoji
		const emoji = sp.shoutoutText({ ...d, challenge_title: '💪'.repeat(80) });
		expect(emoji.length).toBeLessThanOrEqual(240);
		expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emoji)).toBe(false);
	});

	test('one reply never serves two rounds in the same sweep', async () => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'only-reply')] } });
		const a = routineChallenge();
		const b = routineChallenge({ id: 'def_weekly_steps@2026-11-30', title: 'Weekly Step League', scoring: { metric: 'steps' }, window: { start: '2026-11-30T00:00:00.000Z', end: END } });
		const db = createMockDb();
		db.collection('challenges').__seed([a, b]);
		db.collection('challenge_resolutions').__seed([resolution(a.id, [row('alice', 5)]), resolution(b.id, [row('alice', 5)])]);
		// as if the node still served the pre-vote state: only the sweep's own record stops a second vote
		chain.vote.mockImplementation(async (v) => { chain.votes.push(v); return { id: 'tx' }; });
		await run(db, chain);
		expect(chain.votes.map((v) => v.permlink)).toEqual(['only-reply']);
		const states = [a.id, b.id].map((id) => doc(db, id).candidates[0].status).sort();
		expect(states).toEqual(['voted', 'waiting']);
	});

	test('a reply tagged with another round: used last, and only once that round no longer needs it', async () => {
		const id = routineChallenge().id;
		const other = 'def_weekly_steps@2026-11-30';
		const chain = fakeChain({ shares: { bob: [checkinShare('bob', 'tagged-other', other)] } });
		const base = { ...sp.DEFAULTS, nowMs: NOW, voter: 'actifit', log: () => {}, roundStartMs: Date.parse(routineChallenge().window.start) };
		expect(await sp.pickPost(chain, 'bob', id, { ...base, heldElsewhere: async () => true })).toBe(null);
		expect(await sp.pickPost(chain, 'bob', id, { ...base, heldElsewhere: async () => false }))
			.toEqual({ author: 'bob', permlink: 'tagged-other', kind: 'actifit_reply' });
		// heldElsewhere: only an unfinished round where bob is still an open candidate holds it
		const db = createMockDb();
		const seed = (state, status) => db.collection('arena_spotlight').__seed([{ challenge_id: other, state, candidates: [{ username: 'bob', status }] }]);
		expect(await sp.heldElsewhere(db, other, 'bob')).toBe(false); // no spotlight doc
		seed('voting', 'waiting');
		expect(await sp.heldElsewhere(db, other, 'bob')).toBe(true);
		expect(await sp.heldElsewhere(db, other, 'carol')).toBe(false);
		for (const [state, status] of [['done', 'waiting'], ['voting', 'skipped'], ['voting', 'voted']]) {
			db.collection('arena_spotlight').__data().length = 0;
			seed(state, status);
			expect(await sp.heldElsewhere(db, other, 'bob')).toBe(false);
		}
		// a 'pending' candidate beyond that round's W not-skipped candidates does not hold it
		const draw = (cands) => {
			db.collection('arena_spotlight').__data().length = 0;
			db.collection('arena_spotlight').__seed([{ challenge_id: other, state: 'voting', winner_rule: { winners: 1 }, candidates: cands }]);
		};
		draw([{ username: 'alice', status: 'pending' }, { username: 'bob', status: 'pending' }]);
		expect(await sp.heldElsewhere(db, other, 'alice')).toBe(true);
		expect(await sp.heldElsewhere(db, other, 'bob')).toBe(false);
		draw([{ username: 'alice', status: 'pending' }, { username: 'bob', status: 'waiting' }]);
		expect(await sp.heldElsewhere(db, other, 'bob')).toBe(true);
		draw([{ username: 'alice', status: 'skipped' }, { username: 'bob', status: 'pending' }]);
		expect(await sp.heldElsewhere(db, other, 'bob')).toBe(true); // moved up into the slot
	});

	test('after a claimed post is dropped as unvotable, "already voted" on the new pick is not counted as voted', async () => {
		const posts = { alice: [post('alice', 'old')] };
		const chain = fakeChain({ posts });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		chain.failVote = 'network timeout';
		await run(db, chain);
		expect(doc(db, ch.id).candidates[0].status).toBe('voting');
		chain.content.get('alice/old').cashout_time = hiveTs(NOW); // no longer votable
		const fresh = post('alice', 'new', { created: hiveTs(NOW - 2 * DAY) });
		posts.alice.push(fresh); chain.content.set('alice/new', fresh);
		chain.failVote = 'Your current vote on this comment is identical to this vote.';
		await run(db, chain, { now: NOW + 5 * 60 * 1000 });
		const c = doc(db, ch.id).candidates[0];
		expect(c.status).toBe('pending');
		expect(c.bad_posts).toEqual(['alice/old', 'alice/new']);
	});

	test('"already voted" on a FRESH pick drops that reply (only a resumed claim counts as voted)', async () => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'first'), post('alice', 'second', { created: hiveTs(NOW - 2 * DAY) })] } });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		chain.failVote = 'Your current vote on this comment is identical to this vote.';
		await run(db, chain);
		const c = doc(db, ch.id).candidates[0];
		expect(c.status).toBe('pending');
		expect(c.bad_posts).toEqual(['alice/first']);
	});

	test('a v1 draw mid-vote finishes with v1 selection and its fixed 3 winners', async () => {
		const chain = fakeChain({});
		const top = { author: 'alice', permlink: 'v1-top-level', parent_author: '', depth: 0, created: hiveTs(NOW - DAY), cashout_time: FUTURE, active_votes: [], json_metadata: '{}' };
		chain.content.set('alice/v1-top-level', top);
		chain.getAccountPosts = async (u) => (u === 'alice' ? [top] : []);
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		db.collection('arena_spotlight').__seed([{
			challenge_id: ch.id, challenge_title: 'Hold Strong', window: ch.window, state: 'voting', algorithm: 'arena-spotlight-v1',
			finishers: ['alice'], excluded_count: 0, block_num: 1500, block_id: BLOCK_ID, seed: 'v1seed', order: ['alice'],
			candidates: [{ username: 'alice', status: 'pending' }], publish: {}, lease_until: 0, created_at: new Date(NOW).toISOString(),
		}]);
		await run(db, chain);
		expect(chain.votes.map((v) => v.permlink)).toEqual(['v1-top-level']);
		const view = sp.publicView(doc(db, ch.id));
		expect(view.algorithm.version).toBe('arena-spotlight-v1');
		expect(view.winner_rule.max_winners).toBe(3);
	});

	test('waits up to 48h for a reply, then moves to the next finisher', async () => {
		const users = ['alice', 'bob', 'carol', 'dave', 'erin', 'fred']; // 6 finishers -> 3 winners
		const seed = sp.seedFor(BLOCK_ID, routineChallenge().id);
		const order = sp.drawOrder(seed, users).map((o) => o.username);
		const postless = order[0];
		const chain = fakeChain({ posts: postsFor(users.filter((u) => u !== postless)) });
		const { db, ch } = setup({ standings: users.map((u) => row(u, 5)), chain });

		await run(db, chain);
		expect(chain.votes.map((v) => v.author)).toEqual(order.slice(1, 3)); // two slots filled, one held
		let d = doc(db, ch.id);
		expect(d.candidates.find((c) => c.username === postless).status).toBe('waiting');
		expect(d.state).toBe('voting');
		expect(chain.comment).not.toHaveBeenCalled(); // no shout-out until every slot is resolved

		await run(db, chain, { now: NOW + 47 * HOUR });
		expect(chain.vote).toHaveBeenCalledTimes(2);

		await run(db, chain, { now: NOW + 48 * HOUR + 1 });
		d = doc(db, ch.id);
		expect(d.candidates.find((c) => c.username === postless).status).toBe('skipped');
		expect(chain.votes.map((v) => v.author)).toEqual([order[1], order[2], order[3]]);
		expect(d.state).toBe('done');
		expect(chain.comments[0].body).not.toContain('@' + postless);
	});

	test('a failed comment lookup never runs out the 48h wait; the winner is voted once lookups work', async () => {
		const chain = fakeChain({ posts: {} });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		chain.getAccountComments = async () => { throw new Error('Assert Exception:limit = 50 outside valid range [1:20]'); };
		await run(db, chain);
		let c = doc(db, ch.id).candidates[0];
		expect(c.status).toBe('waiting');
		expect(c.waiting_since).toBeUndefined(); // a failed read does not start the clock
		await run(db, chain, { now: NOW + 72 * HOUR });
		expect(doc(db, ch.id).candidates[0].status).toBe('waiting'); // and never skips
		expect(chain.vote).not.toHaveBeenCalled();
		// lookups recover: the reply is found and voted
		const p = post('alice', 'recovered', { created: hiveTs(NOW + 70 * HOUR) });
		chain.content.set('alice/recovered', p);
		chain.getAccountComments = async (u, start) => (start ? [] : [p]);
		await run(db, chain, { now: NOW + 73 * HOUR });
		expect(chain.votes.map((v) => v.permlink)).toEqual(['recovered']);
	});

	test('an earlier wait clock expires only after a successful lookup finds nothing', async () => {
		const chain = fakeChain({ posts: {} });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain); // successful empty lookup starts the clock
		expect(doc(db, ch.id).candidates[0].waiting_since).toBeDefined();
		const ok = chain.getAccountComments;
		chain.getAccountComments = async () => { throw new Error('hivemind down'); };
		await run(db, chain, { now: NOW + 49 * HOUR });
		expect(doc(db, ch.id).candidates[0].status).toBe('waiting');
		chain.getAccountComments = ok;
		await run(db, chain, { now: NOW + 50 * HOUR });
		expect(doc(db, ch.id).candidates[0].status).toBe('skipped');
	});

	test('comments unreadable for 7 days skip the winner so the round can finish', async () => {
		const chain = fakeChain({ posts: {} });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		chain.getAccountComments = async () => { throw new Error('hivemind down'); };
		await run(db, chain);
		expect(doc(db, ch.id).candidates[0].lookup_failed_since).toBeDefined();
		await run(db, chain, { now: NOW + 7 * DAY - 1 });
		expect(doc(db, ch.id).candidates[0].status).toBe('waiting');
		await run(db, chain, { now: NOW + 7 * DAY });
		const c = doc(db, ch.id).candidates[0];
		expect(c.status).toBe('skipped');
		expect(c.reason).toBe('comment history unreadable');
	});

	test('a successful read clears the unreadable timer', async () => {
		const chain = fakeChain({ posts: {} });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		const ok = chain.getAccountComments;
		chain.getAccountComments = async () => { throw new Error('hivemind down'); };
		await run(db, chain);
		chain.getAccountComments = ok;
		await run(db, chain, { now: NOW + HOUR });
		expect(doc(db, ch.id).candidates[0].lookup_failed_since).toBeUndefined();
	});

	test('an account that does not exist on Hive is an empty history: normal 48h wait, then skipped', async () => {
		const chain = fakeChain({ posts: {} });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		chain.getAccountComments = async () => {
			const e = new Error('Assert Exception'); e.jse_info = { extension: { assertion_expression: 'Account alice does not exist' } }; throw e;
		};
		await run(db, chain);
		expect(doc(db, ch.id).candidates[0].waiting_since).toBeDefined();
		await run(db, chain, { now: NOW + 48 * HOUR + 1 });
		expect(doc(db, ch.id).candidates[0].status).toBe('skipped');
	});

	test('a later page failing still lets a qualifying reply from page 1 be voted', async () => {
		const chain = fakeChain({ posts: {} });
		const { db } = setup({ standings: [row('alice', 5)], chain });
		const p = post('alice', 'page-one', { created: hiveTs(NOW - HOUR) });
		chain.content.set('alice/page-one', p);
		chain.getAccountComments = async (u, start) => { if (start) throw new Error('page 2 down'); return [p]; };
		await run(db, chain);
		expect(chain.votes.map((v) => v.permlink)).toEqual(['page-one']);
	});

	test('read errors log the Hivemind reason (jse_info), and the page cap is logged', async () => {
		const logs = [];
		const chain = fakeChain();
		chain.getAccountComments = async () => { const e = new Error('Assert Exception'); e.jse_info = { assertion_expression: 'limit = 50 outside valid range [1:20]' }; throw e; };
		const base = { ...sp.DEFAULTS, nowMs: NOW, voter: 'actifit', log: (m) => logs.push(m), roundStartMs: 0 };
		await sp.pickPost(chain, 'alice', routineChallenge().id, base);
		expect(logs.join('\n')).toContain('outside valid range [1:20]');
		let n = 0;
		chain.getAccountComments = async () => [post('alice', 'c' + (n++), { created: hiveTs(NOW - HOUR), parent_author: 'someone' })];
		await sp.pickPost(chain, 'alice', routineChallenge().id, { ...base, maxCommentPages: 3 });
		expect(n).toBe(3);
		expect(logs.join('\n')).toContain('3-page cap');
	});

	test('the missing-account check reads the full error, not a truncated one', async () => {
		const chain = fakeChain();
		chain.getAccountComments = async () => {
			const e = new Error(' category=hivemind');
			e.jse_info = { stack: [{ format: 'x'.repeat(600) }], extension: { assertion_expression: 'Account ghost does not exist' } };
			throw e;
		};
		const r = await sp.pickPost(chain, 'ghost', routineChallenge().id, { ...sp.DEFAULTS, nowMs: NOW, voter: 'actifit', log: () => {}, roundStartMs: 0 });
		expect(r).toBe(null);
	});

	test('the sweep deadline stops paging (a partial read, not "no reply")', async () => {
		const chain = fakeChain();
		let n = 0;
		chain.getAccountComments = async () => [post('alice', 'c' + (n++), { created: hiveTs(NOW - HOUR), parent_author: 'someone' })];
		const r = await sp.pickPost(chain, 'alice', routineChallenge().id, { ...sp.DEFAULTS, nowMs: NOW, voter: 'actifit', log: () => {}, roundStartMs: 0, timeUp: () => n >= 2 });
		expect(n).toBe(2);
		expect(r).toBe(sp.LOOKUP_FAILED);
	});

	test('a successful read that cannot vote yet (low mana) still clears the unreadable timer', async () => {
		const p = post('alice', 'ok');
		const chain = fakeChain({ posts: { alice: [p] } });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		const ok = chain.getAccountComments;
		chain.getAccountComments = async () => { throw new Error('hivemind down'); };
		await run(db, chain);
		expect(doc(db, ch.id).candidates[0].lookup_failed_since).toBeDefined();
		chain.getAccountComments = ok;
		chain.getVotingPowerPct = async () => 10; // below minVpPct: advanceVotes returns before voting
		await run(db, chain, { now: NOW + HOUR });
		expect(doc(db, ch.id).candidates[0].lookup_failed_since).toBeUndefined();
		expect(chain.vote).not.toHaveBeenCalled();
	});

	test('a drawn winner with no reply yet is told once, with the 48h deadline and a link', async () => {
		const sent = [];
		const chain = fakeChain({ posts: {} });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		const notify = async (n) => { sent.push(n); return true; };
		await run(db, chain, { notify });
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ user: 'alice', type: 'arena_spotlight', category: 'arena',
			url: 'https://actifit.io/arena/' + encodeURIComponent(ch.id) + '?spotlight=1' });
		const deadline = new Date(NOW + 48 * HOUR).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
		expect(sent[0].details).toContain(deadline);
		expect(sent[0].details).toContain('"Hold Strong"');
		expect(sent[0].details).not.toMatch(/steem/i);
		await run(db, chain, { notify, now: NOW + HOUR });
		expect(sent).toHaveLength(1); // never twice
		expect(doc(db, ch.id).candidates[0].notified_at).toBeDefined();
	});

	test('a winner with a votable reply is voted, not notified; no notify hook is fine', async () => {
		const sent = [];
		const chain = fakeChain({ posts: { alice: [post('alice', 'ready')] } });
		const { db } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain, { notify: async (n) => { sent.push(n); return true; } });
		expect(chain.votes.map((v) => v.permlink)).toEqual(['ready']);
		expect(sent).toHaveLength(0);
		const chain2 = fakeChain({ posts: {} });
		const s2 = setup({ standings: [row('bob', 5)], chain: chain2 });
		await run(s2.db, chain2); // no notify: just waits
		expect(doc(s2.db, s2.ch.id).candidates[0].status).toBe('waiting');
	});

	test('a failed send is retried on the next sweep; a failed lookup sends nothing', async () => {
		const sent = [];
		const chain = fakeChain({ posts: {} });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain, { notify: async () => { throw new Error('push down'); } });
		expect(doc(db, ch.id).candidates[0].notified_at).toBeUndefined();
		await run(db, chain, { notify: async (n) => { sent.push(n); return true; }, now: NOW + HOUR });
		expect(sent).toHaveLength(1);
		const chain2 = fakeChain({ posts: {} });
		chain2.getAccountComments = async () => { throw new Error('hivemind down'); };
		const s2 = setup({ standings: [row('bob', 5)], chain: chain2 });
		const sent2 = [];
		await run(s2.db, chain2, { notify: async (n) => { sent2.push(n); return true; } });
		expect(sent2).toHaveLength(0);
	});

	test('notify returning false (as sendNotification does) releases the claim for a retry', async () => {
		const chain = fakeChain({ posts: {} });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		let calls = 0;
		await run(db, chain, { notify: async () => { calls++; return false; } });
		expect(doc(db, ch.id).candidates[0].notified_at).toBeUndefined();
		await run(db, chain, { notify: async () => { calls++; return true; }, now: NOW + HOUR });
		expect(calls).toBe(2);
		expect(doc(db, ch.id).candidates[0].notified_at).toBeDefined();
	});

	test('no notice with under 2h left before the skip', async () => {
		const chain = fakeChain({ posts: {} });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain); // starts waiting, no notifier yet
		const sent = [];
		await run(db, chain, { notify: async (n) => { sent.push(n); return true; }, now: NOW + 47 * HOUR });
		expect(sent).toHaveLength(0);
		expect(doc(db, ch.id).candidates[0].status).toBe('waiting');
	});

	test('waiting -> voting -> waiting again never sends a second notice', async () => {
		const chain = fakeChain({ posts: {} });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		const sent = [];
		const notify = async (n) => { sent.push(n); return true; };
		await run(db, chain, { notify });
		const p = post('alice', 'later', { created: hiveTs(NOW + HOUR) });
		chain.content.set('alice/later', p);
		chain.getAccountComments = async (u, start) => (start ? [] : [p]);
		chain.failVote = 'missing required posting authority:Missing Posting Authority actifit'; // hived's text: permanent, the post is dropped
		await run(db, chain, { notify, now: NOW + 2 * HOUR });
		expect(doc(db, ch.id).candidates[0].bad_posts).toEqual(['alice/later']);
		chain.failVote = null;
		await run(db, chain, { notify, now: NOW + 3 * HOUR });
		expect(doc(db, ch.id).candidates[0].status).toBe('waiting');
		expect(chain.votes).toHaveLength(0);
		expect(sent).toHaveLength(1);
	});

	test('the next finisher is told when a skipped winner hands them the slot', async () => {
		const users = ['alice', 'bob']; // 2 finishers -> 1 winner
		const order = sp.drawOrder(sp.seedFor(BLOCK_ID, routineChallenge().id), users).map((o) => o.username);
		const chain = fakeChain({ posts: {} });
		const { db } = setup({ standings: users.map((u) => row(u, 5)), chain });
		const sent = [];
		const notify = async (n) => { sent.push(n); return true; };
		await run(db, chain, { notify });
		expect(sent.map((n) => n.user)).toEqual([order[0]]);
		await run(db, chain, { notify, now: NOW + 48 * HOUR + 1 });
		expect(sent.map((n) => n.user)).toEqual([order[0], order[1]]);
	});

	test('pickPost returns LOOKUP_FAILED (not null) when comments cannot be read', async () => {
		const chain = fakeChain();
		chain.getAccountComments = async () => { throw new Error('boom'); };
		const r = await sp.pickPost(chain, 'alice', routineChallenge().id, { ...sp.DEFAULTS, nowMs: NOW, voter: 'actifit', log: () => {}, roundStartMs: 0 });
		expect(r).toBe(sp.LOOKUP_FAILED);
	});

	test('a winner who posts during the wait gets the vote', async () => {
		const chain = fakeChain({ posts: {} });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain);
		expect(doc(db, ch.id).candidates[0].status).toBe('waiting');
		const p = post('alice', 'late', { created: hiveTs(NOW + 10 * HOUR) });
		chain.content.set('alice/late', p);
		chain.getAccountComments = async (u, start) => (start ? [] : [p]);
		await run(db, chain, { now: NOW + 12 * HOUR });
		expect(chain.votes).toEqual([{ voter: 'actifit', author: 'alice', permlink: 'late', weight: 3000 }]);
	});

	test('vote selection: round reply preferred over a newer generic Actifit reply; wrong round falls back to generic', async () => {
		const id = routineChallenge().id;
		const chain = fakeChain({
			posts: { alice: [post('alice', 'generic-newest', { created: hiveTs(NOW - 10 * 60 * 1000) })], bob: [post('bob', 'generic-b', { created: hiveTs(NOW - 2 * DAY) })] },
			shares: {
				alice: [checkinShare('alice', 'share-old', id, { created: hiveTs(NOW - 5 * HOUR) }), checkinShare('alice', 'share-new', id)],
				bob: [checkinShare('bob', 'share-other-round', 'def_weekly_steps@2026-11-30', { created: hiveTs(NOW - HOUR) })],
			},
		});
		const pickFor = (u) => sp.pickPost(chain, u, id, { ...sp.DEFAULTS, nowMs: NOW, voter: 'actifit', log: () => {}, roundStartMs: Date.parse(routineChallenge().window.start) });
		expect(await pickFor('alice')).toEqual({ author: 'alice', permlink: 'share-new', kind: 'round_reply' });
		// a NEWER reply tagged with another round belongs to that round: never used here
		expect(await pickFor('bob')).toEqual({ author: 'bob', permlink: 'generic-b', kind: 'actifit_reply' });
	});

	test('a non-routine official round (steps) gets a spotlight too', async () => {
		const ch = routineChallenge({ id: 'def_weekly_steps@2026-11-30', title: 'Weekly Step League', recurrence: 'Weekly', scoring: { metric: 'steps' }, window: { start: '2026-11-30T00:00:00.000Z', end: END } });
		const chain = fakeChain({ posts: { alice: [post('alice', 'p')] } });
		const { db } = setup({ standings: [row('alice', 12000), row('bob', 0)], chain, ch });
		await run(db, chain);
		expect(chain.votes.map((v) => v.author)).toEqual(['alice']);
		expect(doc(db, ch.id).finishers).toEqual(['alice']);
	});

	test('only Actifit-app replies directly under a thread container count', () => {
		const C = sp.DEFAULTS.shareContainers;
		const ok = checkinShare('a', 'x', 'r1');
		expect(sp.isActifitThreadReply(ok, 'a', C)).toBe(true);
		expect(sp.isRoundReply(ok, 'r1')).toBe(true);
		expect(sp.isActifitThreadReply({ ...ok, json_metadata: JSON.stringify({ app: 'ecency/3', arena: { round_id: 'r1' } }) }, 'a', C)).toBe(false);
		expect(sp.isActifitThreadReply({ ...ok, json_metadata: '{"app":"actifitx/1"}' }, 'a', C)).toBe(false);
		expect(sp.isActifitThreadReply({ ...ok, parent_author: 'someone' }, 'a', C)).toBe(false);
		expect(sp.isActifitThreadReply({ ...ok, parent_author: '' }, 'a', C)).toBe(false); // top-level
		expect(sp.isActifitThreadReply({ ...ok, depth: 2 }, 'a', C)).toBe(false); // a reply to a reply
		expect(sp.isActifitThreadReply({ ...ok, parent_author: 'peak.snaps', json_metadata: { app: 'actifit' } }, 'a', C)).toBe(true);
	});

	// The exact prefills the website (utils/arenaShare.js + lang/*.js) and the Android app
	// (ArenaShare.java + values-*/strings.xml) build.
	const TAIL = (join, https) => ' — ' + join + ': ' + (https ? 'https://' : '') + 'actifit.io/arena #actifit #actifitarena';
	const PREFILLS = {
		web_en: 'Day 3/14 · 14-Day Mobility ✅ Hip Flow (Easy)' + TAIL('join me', true),
		web_en_session: 'Session 2/6 · Hold Strong ✅ Plank Ladder (Hard)' + TAIL('join me', true),
		web_es: 'Día 3/14 · Movilidad de 14 días ✅ Flujo de cadera (Fácil)' + TAIL('únete', true),
		web_it: 'Giorno 3/14 · Mobilità in 14 giorni ✅' + TAIL('unisciti a me', true),
		web_ar: 'اليوم 3/14 · تحدي المرونة ✅ تمارين الورك' + TAIL('انضم إليّ', true),
		web_de: 'Einheit 2/6 · Hold Strong ✅ Plank-Leiter (Schwer)' + TAIL('mach mit', true),
		android_en: 'Day 3/14 of the 14-Day Mobility ✅ Hip Flow (Easy)' + TAIL('join me', false),
		android_es: 'Sesión 2/6: Hold Strong ✅' + TAIL('únete', false),
		android_it: 'Giorno 3/14: Mobilità in 14 giorni ✅ Flusso anche (Facile)' + TAIL('unisciti a me', false),
		android_ar: 'الجلسة 2/6 من Hold Strong ✅' + TAIL('انضم إليّ', false),
		android_de: 'Tag 3/14: 14-Tage-Mobilität ✅ Hüftfluss (Leicht)' + TAIL('mach mit', false),
		android_ko: '14일 모빌리티 3/14일차 ✅ 고관절 플로우' + TAIL('함께해요', false),
		android_zh: '14天灵活性挑战 第 3/14 天 ✅' + TAIL('和我一起', false),
		android_hi: '14-दिवसीय गतिशीलता का दिन 3/14 ✅' + TAIL('मेरे साथ जुड़ें', false),
	};
	const q = (t) => sp.qualityCheck(t).ok;

	test('an 80-char official title (quotableTitle max) is still recognised as prefill', () => {
		const title = 'Eighty Character Official Arena Title For Testing The Prefill Head Limits Ok Yes';
		expect(title.length).toBe(80);
		const web = 'Day 3/14 · ' + title + ' ✅ Hip Flow (Easy)' + TAIL('join me', true);
		const android = 'Day 3/14 of the ' + title + ' ✅ Hip Flow (Easy)' + TAIL('join me', false);
		for (const t of [web, android]) {
			expect(q(t)).toBe(false);
			expect(q(t + '\n' + t)).toBe(false);
			expect(q(t + ' My hips feel so much looser after this week, really enjoying it.')).toBe(true);
		}
	});

	test.each(Object.entries(PREFILLS))('an unedited prefill fails, alone or pasted twice (%s)', (name, text) => {
		expect(q(text)).toBe(false);
		expect(q(text + '\n' + text)).toBe(false);
	});

	test.each(Object.entries(PREFILLS))('the prefill plus a real sentence passes (%s)', (name, text) => {
		expect(q(text + ' My hips feel so much looser after this week, really enjoying it.')).toBe(true);
	});

	test.each(Object.entries(PREFILLS))('text BEFORE the prefill is kept, same line or line above (%s)', (name, text) => {
		const mine = 'My hips feel so much looser after this week, really enjoying it.';
		expect(q(mine + ' ' + text)).toBe(true);
		expect(q(mine + '\n' + text)).toBe(true);
		expect(q(text + ' ' + text)).toBe(false); // pasted twice on one line
	});

	test('a ✅ in the user\'s own text is not a prefill; a message in the routine-detail slot counts', () => {
		expect(q('Finished my 5k run this morning before work ✅ legs ok')).toBe(true);
		expect(q('Finished my 5k run this morning before work, legs are fine ✅')).toBe(true);
		expect(q('Day 3/14 · 14-Day Mobility ✅ My hips feel so much looser after this week, really enjoying it — join me: https://actifit.io/arena #actifit #actifitarena')).toBe(true);
		expect(q('Day 3/14 · 14-Day Mobility ✅ Hip Flow (Easy) — join me: https://actifit.io/arena #actifit #actifitarena')).toBe(false);
	});

	test('quality filter: gibberish, greetings, generic comments and lorem ipsum fail; real sentences pass', () => {
		expect(q(GOOD)).toBe(true);
		expect(q('Rainy walk today but got my steps in')).toBe(true);
		expect(q('soooooo good today, really proud of finishing it all')).toBe(true); // runs collapse
		expect(q('Oggi mi sono allenato molto e mi sento davvero bene')).toBe(true);
		expect(q('Hoy terminé la rutina completa y me siento con mucha energía')).toBe(true);
		expect(q('hi')).toBe(false);
		expect(q('hello hello gm test hi hey hello gm test hi')).toBe(false);
		expect(q('Nice post, thanks for sharing, keep it up! Great work')).toBe(false);
		expect(q('lorem ipsum dolor sit amet consectetur adipiscing elit sed do')).toBe(false);
		expect(q('asdf qwer zxcv asdfgh jkl qwerty uiop hjkl fghj')).toBe(false);
		expect(q('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe(false);
		expect(q('great great great great great great great great')).toBe(false);
		expect(q('xkcd bcdf ghjkl mnpq rstvw xzbc dfgh brrr')).toBe(false);
		expect(q('baeiou teaoui miaeou souiea luoeai riaeou')).toBe(false); // vowel-heavy mash
		expect(q('🔥🔥🔥💪💪💪 #actifit #fitness #hive @friend https://example.com/x')).toBe(false);
		// words that merely contain a 4-key run are not mash
		expect(q('Property values and liberty matter less than a good workout every morning')).toBe(true);
		// thresholds come from config
		const strict = sp.optionsFromConfig({ arena_spotlight_quality: { min_words: 40 } }).quality;
		expect(strict.minWords).toBe(40);
		expect(sp.qualityCheck(GOOD, strict).ok).toBe(false);
	});

	test('quality filter: non-Latin scripts are measured fairly', () => {
		expect(q('오늘 스트레칭이 정말 시원했어요 내일도 꼭 할게요')).toBe(true);
		expect(q('今天的拉伸感觉很好，明天继续坚持锻炼身体')).toBe(true);
		expect(q('आज की सैर बहुत अच्छी रही और मैंने अपने कदम पूरे किए')).toBe(true);
		expect(q('今天很好')).toBe(false); // under 12 characters
		expect(q('오늘 운동 완료! 기분 좋아요')).toBe(true); // 11 Hangul syllables, threshold 8
		expect(q('운동 완료')).toBe(false);
		expect(q('йцукен фывапр ячсмит йцукен фыва')).toBe(false); // Cyrillic keyboard mash
		expect(q('Сегодня хорошо потренировался, ноги устали но настроение отличное')).toBe(true);
		expect(q('Nice post my friend, very good buddy')).toBe(false);
		expect(q('Sed ut perspiciatis unde omnis iste natus error sit voluptatem')).toBe(false);
	});

	test('a low-quality round reply is passed over for a good generic one', async () => {
		const id = routineChallenge().id;
		const chain = fakeChain({
			posts: { alice: [post('alice', 'good-generic', { created: hiveTs(NOW - 2 * DAY) })] },
			shares: { alice: [checkinShare('alice', 'round-mash', id, { body: 'asdf qwer zxcv asdfgh jkl qwerty' })] },
		});
		const { db } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain);
		expect(chain.votes.map((v) => v.permlink)).toEqual(['good-generic']);
	});

	test('top-level posts are never voted; a newer non-Actifit reply waits behind an Actifit one; voted, paid-out and old replies are skipped', async () => {
		const chain = fakeChain({
			posts: {
				alice: [
					post('alice', 'top-level', { parent_author: '', depth: 0 }),
					post('alice', 'ecency-wave', { json_metadata: '{"app":"ecency/3.2"}' }),
					post('alice', 'reply-to-friend', { parent_author: 'friend' }),
					post('bob', 'not-hers'),
					post('alice', 'already', { active_votes: [{ voter: 'actifit' }] }),
					post('alice', 'paid', { cashout_time: '1969-12-31T23:59:59' }),
					post('alice', 'old', { created: hiveTs(NOW - 8 * DAY) }),
					post('alice', 'good', { created: hiveTs(NOW - 3 * DAY) }),
				],
			},
		});
		const { db } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain);
		expect(chain.votes.map((v) => v.permlink)).toEqual(['good']);
	});

	test('with no Actifit reply, a reply written in another app is voted only after 24h of waiting', async () => {
		const chain = fakeChain({
			posts: {
				alice: [
					post('alice', 'top-level', { parent_author: '', depth: 0, json_metadata: '{"app":"peakd/2026"}' }),
					post('alice', 'reply-to-friend', { parent_author: 'friend', json_metadata: '{"app":"peakd/2026"}' }),
					post('alice', 'snap', { parent_author: 'peak.snaps', json_metadata: '{"app":"peakd/2026"}', created: hiveTs(NOW - 2 * DAY) }),
				],
			},
		});
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain);
		expect(chain.vote).not.toHaveBeenCalled(); // first they wait (and get the "post from Actifit" notice)
		expect(doc(db, ch.id).candidates[0].status).toBe('waiting');
		await run(db, chain, { now: NOW + 23 * HOUR });
		expect(chain.vote).not.toHaveBeenCalled();
		await run(db, chain, { now: NOW + 25 * HOUR });
		expect(chain.votes.map((v) => v.permlink)).toEqual(['snap']);
		expect(doc(db, ch.id).candidates[0].post.kind).toBe('thread_reply');
	});

	test('an Actifit reply posted during the grace period wins over the other-app one', async () => {
		const list = [post('alice', 'snap', { json_metadata: '{"app":"ecency/4.4"}', created: hiveTs(NOW - 2 * DAY) })];
		const chain = fakeChain({ posts: { alice: list } });
		const { db } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain);
		const fresh = post('alice', 'from-actifit', { created: hiveTs(NOW + 2 * HOUR) });
		list.unshift(fresh);
		chain.content.set('alice/from-actifit', fresh);
		await run(db, chain, { now: NOW + 3 * HOUR });
		expect(chain.votes.map((v) => v.permlink)).toEqual(['from-actifit']);
	});

	test.each([
		['an app people do not write in', { json_metadata: '{"app":"mydempire/1.0"}', body: 'Daily report from my empire today, gold and wood went up nicely again' }],
		['an Ecency Advent auto-post', { json_metadata: '{"app":"ecency/4.4.4-vision"}', body: '#ecencyadvent I opened door 13 of the Ecency Advent Calendar and won some points today' }],
		['a daily rewards claim', { json_metadata: '{"app":"peakd/2026"}', body: 'I claimed my HiveSuite daily rewards today! Streak is fourteen days, claim yours too' }],
		['a long body', { json_metadata: '{"app":"peakd/2026"}', body: 'Walked to the market and back with my friends today. '.repeat(30) }],
		['gibberish', { json_metadata: '{"app":"ecency/3.2"}', body: 'asdf qwer zxcv asdfgh jkl qwerty' }],
		['a reworded Advent post', { json_metadata: '{"app":"ecency/4.4"}', body: 'Day 13 of #ecencyadvent: unwrapped the surprise and got 25 points, go get yours' }],
		['a reworded game report', { json_metadata: '{"app":"peakd/2026"}', body: 'MydEmpire update day 45: gold wood stone and army power all went up again today' }],
	])('the other-app fallback never votes %s', async (_, over) => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'auto', over)] } });
		const { db } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain);
		await run(db, chain, { now: NOW + 25 * HOUR });
		expect(chain.vote).not.toHaveBeenCalled();
	});

	test('an Actifit reply held by another round falls back to a reply from another app, once allowed', async () => {
		const id = routineChallenge().id;
		const other = 'def_weekly_steps@2026-11-30';
		const chain = fakeChain({
			posts: { bob: [post('bob', 'wave', { json_metadata: '{"app":"ecency/3.2","arena":{"round_id":"' + id + '"}}', created: hiveTs(NOW - 2 * DAY) })] },
			shares: { bob: [checkinShare('bob', 'tagged-other', other)] },
		});
		const base = { ...sp.DEFAULTS, nowMs: NOW, voter: 'actifit', log: () => {}, roundStartMs: Date.parse(routineChallenge().window.start) };
		expect(await sp.pickPost(chain, 'bob', id, { ...base, heldElsewhere: async () => true })).toBe(null);
		// a forged round tag on another app's reply is ignored: it stays a plain thread_reply
		expect(await sp.pickPost(chain, 'bob', id, { ...base, allowAnyApp: true, heldElsewhere: async () => true }))
			.toEqual({ author: 'bob', permlink: 'wave', kind: 'thread_reply' });
		expect(await sp.pickPost(chain, 'bob', id, { ...base, allowAnyApp: true, heldElsewhere: async () => false }))
			.toEqual({ author: 'bob', permlink: 'tagged-other', kind: 'actifit_reply' });
	});

	test('a partly unreadable history never settles on another app\'s reply (an older Actifit one may be unread)', async () => {
		const id = routineChallenge().id;
		const chain = fakeChain({ posts: { bob: [post('bob', 'wave', { json_metadata: '{"app":"ecency/3.2"}' })] } });
		const firstPage = chain.getAccountComments;
		chain.getAccountComments = async (u, start) => { if (start) throw new Error('node timeout'); return firstPage(u, start); };
		const base = { ...sp.DEFAULTS, nowMs: NOW, voter: 'actifit', log: () => {}, roundStartMs: Date.parse(routineChallenge().window.start) };
		expect(await sp.pickPost(chain, 'bob', id, { ...base, allowAnyApp: true })).toBe(sp.LOOKUP_FAILED);
	});

	test('real fitness replies in another app are not caught by the auto-post patterns', () => {
		const ok = (body) => sp.fallbackOk({ body, json_metadata: '{"app":"peakd/2026"}' }, sp.DEFAULTS);
		expect(ok('My daily step report: walked 12k steps around the lake with my dog')).toBe(true);
		expect(ok('Finally claimed my spot in the top ten of the step challenge this week')).toBe(true);
		expect(ok('I opened door 13 of the advent calendar')).toBe(false);
		const log = jest.fn();
		expect(sp.fallbackOk({ body: 'a fine walk today', json_metadata: '{"app":"peakd"}' }, { ...sp.DEFAULTS, fallbackDeny: ['('], log })).toBe(false);
		expect(log).toHaveBeenCalled();
	});

	test('fallback config: hours, clamps and arrays', () => {
		expect(sp.optionsFromConfig({ arena_spotlight_any_app_after_hours: '12' }).anyAppAfterMs).toBe(12 * HOUR);
		expect(sp.optionsFromConfig({ arena_spotlight_any_app_after_hours: 500 }).anyAppAfterMs).toBe(48 * HOUR);
		expect(sp.optionsFromConfig({ arena_spotlight_any_app_after_hours: -5 }).anyAppAfterMs).toBe(0);
		expect(sp.optionsFromConfig({}).anyAppAfterMs).toBe(24 * HOUR);
		expect(sp.optionsFromConfig({ arena_spotlight_fallback_apps: 'peakd' }).fallbackApps).toEqual(sp.DEFAULTS.fallbackApps);
		expect(sp.optionsFromConfig({ arena_spotlight_fallback_apps: ['PeakD'] }).fallbackApps).toEqual(['peakd']);
	});

	test('a reply made before the round started is not used', async () => {
		const ch = routineChallenge({ window: { start: '2026-12-03T00:00:00.000Z', end: END } });
		const chain = fakeChain({ posts: { alice: [post('alice', 'before-round', { created: hiveTs(Date.parse('2026-12-02T12:00:00Z')) })] } });
		const { db } = setup({ standings: [row('alice', 5)], chain, ch });
		await run(db, chain);
		expect(chain.vote).not.toHaveBeenCalled();
	});

	test('resume: a claimed vote that landed is recorded, not re-sent', async () => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'p-alice')] } });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		chain.failVote = 'network timeout';
		await run(db, chain);
		let d = doc(db, ch.id);
		expect(d.candidates[0].status).toBe('voting');
		expect(chain.comment).not.toHaveBeenCalled();
		// the vote actually reached the chain despite the error
		chain.content.get('alice/p-alice').active_votes = [{ voter: 'actifit' }];
		chain.failVote = null;
		await run(db, chain, { now: NOW + HOUR });
		d = doc(db, ch.id);
		expect(d.candidates[0].status).toBe('voted');
		expect(chain.votes).toEqual([]); // never broadcast again
		expect(d.state).toBe('done');
	});

	test('resume: a claimed vote that did not land is retried after the grace period', async () => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'p-alice')] } });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		chain.failVote = 'network timeout';
		await run(db, chain);
		chain.failVote = null;
		await run(db, chain, { now: NOW + 30 * 1000 }); // still inside the grace period
		expect(chain.votes).toEqual([]);
		await run(db, chain, { now: NOW + 5 * 60 * 1000 });
		expect(chain.votes.map((v) => v.permlink)).toEqual(['p-alice']);
		expect(doc(db, ch.id).state).toBe('done');
	});

	test('resume: a failed publish retries with the same permlink, the done one is not re-posted', async () => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'p-alice')] } });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		const realComment = chain.comment;
		chain.comment = jest.fn(async (c) => {
			if (c.parent_author === 'leothreads') throw new Error('rpc down');
			return realComment(c);
		});
		await run(db, chain);
		expect(doc(db, ch.id).state).toBe('publishing');
		chain.comment = realComment;
		await run(db, chain, { now: NOW + HOUR });
		const d = doc(db, ch.id);
		expect(d.state).toBe('done');
		expect(chain.comments.map((c) => c.parent_author)).toEqual(['ecency.waves', 'leothreads']);
		expect(chain.comments[1].permlink).toBe(sp.publishPermlink(ch.id, 'threads'));
		expect(chain.vote).toHaveBeenCalledTimes(1);
	});

	test('waits for an irreversible block', async () => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'p')] }, lib: 1400 });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain);
		expect(doc(db, ch.id).state).toBe('pending_block');
		expect(doc(db, ch.id).seed).toBeNull();
	});

	test('a slow settle: the doc is created at resolution and resumes once settle_trx lands, even past the lookback', async () => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'p', { cashout_time: '2026-12-20T00:00:00' })] } });
		const id = routineChallenge().id;
		const { db } = setup({ standings: [row('alice', 5)], chain, res: resolution(id, [row('alice', 5)], { settle_trx: undefined }) });
		await run(db, chain);
		expect(doc(db, id).state).toBe('pending_settle');
		expect(chain.vote).not.toHaveBeenCalled();
		// settles 5 days later, beyond the 3-day lookback
		db.collection('challenge_resolutions').__data()[0].settle_trx = 'late';
		await run(db, chain, { now: NOW + 5 * DAY });
		expect(chain.votes.map((v) => v.permlink)).toEqual(['p']);
		expect(doc(db, id).state).toBe('done');
	});

	test('a round that never settles is closed after 7 days', async () => {
		const chain = fakeChain({});
		const id = routineChallenge().id;
		const { db } = setup({ standings: [row('alice', 5)], chain, res: resolution(id, [row('alice', 5)], { settle_trx: undefined }) });
		await run(db, chain);
		await run(db, chain, { now: NOW + 8 * DAY });
		expect(doc(db, id).state).toBe('done');
		expect(doc(db, id).done_reason).toMatch(/never settled/);
	});

	test('low RC defers the votes without skipping anyone', async () => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'p')] }, rc: 3 });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain);
		expect(chain.vote).not.toHaveBeenCalled();
		expect(doc(db, ch.id).candidates[0].status).toBe('pending');
	});

	test('low voting mana defers the votes (arena_spotlight_min_vp_pct)', async () => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'p')] } });
		chain.getVotingPowerPct = async () => 65;
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain);
		expect(chain.vote).not.toHaveBeenCalled();
		chain.getVotingPowerPct = async () => 71;
		await run(db, chain, { now: NOW + HOUR });
		expect(chain.vote).toHaveBeenCalledTimes(1);
		expect(doc(db, ch.id).state).toBe('done');
		expect(sp.optionsFromConfig({ arena_spotlight_min_vp_pct: '80' }).minVpPct).toBe(80);
	});

	test('posts inside the 12h pre-payout lockout or with allow_votes=false are not votable', () => {
		const at = (h) => hiveTs(NOW + h * HOUR);
		expect(sp.votable(post('a', 'x', { cashout_time: at(12.5) }), 'actifit', NOW)).toBe(false);
		expect(sp.votable(post('a', 'x', { cashout_time: at(13.5) }), 'actifit', NOW)).toBe(true);
		expect(sp.votable(post('a', 'x', { allow_votes: false }), 'actifit', NOW)).toBe(false);
	});

	test('a post that enters the lockout is replaced by the next newest one', async () => {
		const chain = fakeChain({
			posts: { alice: [post('alice', 'newest', { cashout_time: hiveTs(NOW + 6 * HOUR) }), post('alice', 'older', { created: hiveTs(NOW - 2 * DAY) })] },
		});
		const { db } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain);
		expect(chain.votes.map((v) => v.permlink)).toEqual(['older']);
	});

	test('a permanent vote error drops that post and picks another', async () => {
		const chain = fakeChain({
			posts: { alice: [post('alice', 'first'), post('alice', 'second', { created: hiveTs(NOW - 2 * DAY) })] },
		});
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		chain.failVote = 'Voting weight is too small, please accumulate more voting power';
		await run(db, chain);
		let c = doc(db, ch.id).candidates[0];
		expect(c.status).toBe('pending');
		expect(c.bad_posts).toEqual(['alice/first']);
		chain.failVote = null;
		await run(db, chain, { now: NOW + HOUR });
		c = doc(db, ch.id).candidates[0];
		expect(c.status).toBe('voted');
		expect(chain.votes.map((v) => v.permlink)).toEqual(['second']);
	});

	test('3 transient vote failures drop the post; with nothing else it waits then moves on', async () => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'only')], bob: [post('bob', 'b')] } });
		const { db, ch } = setup({ standings: [row('alice', 5), row('bob', 5), row('carol', 5), row('dan', 5)], chain });
		chain.vote.mockImplementation(async (v) => {
			if (v.author === 'alice') throw new Error('network timeout');
			chain.votes.push(v);
			chain.content.get(v.author + '/' + v.permlink).active_votes = [{ voter: 'actifit' }];
			return { id: 'tx' };
		});
		for (let i = 0; i < 4; i++) await run(db, chain, { now: NOW + i * 10 * 60 * 1000 });
		const a = doc(db, ch.id).candidates.find((c) => c.username === 'alice');
		expect(a.bad_posts).toEqual(['alice/only']);
		expect(chain.vote.mock.calls.filter((x) => x[0].author === 'alice')).toHaveLength(3);
		expect(a.status).toBe('waiting');
	});

	test('banned and phishing accounts are excluded before the draw and counted', async () => {
		const chain = fakeChain({ posts: postsFor(['alice', 'bob', 'carol']) });
		const { db, ch } = setup({ standings: ['alice', 'bob', 'carol', 'mallory', 'phish', 'vevita', 'oldban'].map((u) => row(u, 5)), chain });
		db.collection('banned_accounts').__seed([{ user: 'mallory', ban_status: 'active' }, { user: 'oldban', ban_status: 'inactive' }]);
		await run(db, chain, { isBlocked: (u) => u === 'phish' });
		const d = doc(db, ch.id);
		expect(d.finishers).toEqual(['alice', 'bob', 'carol', 'oldban']);
		expect(d.excluded_count).toBe(3);
		expect(sp.publicView(d).excluded_count).toBe(3);
	});

	test('the Wave and the Thread are spaced like votes', async () => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'p')] } });
		const { db } = setup({ standings: [row('alice', 5)], chain });
		const sleeps = [];
		await run(db, chain, { sleep: async (ms) => { sleeps.push(ms); } });
		// vote, then wave, then thread: two gaps
		expect(sleeps).toEqual([3500, 3500]);
	});

	test('no live container post (permlink pattern) means retry later, not a reply to the wrong post', async () => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'p')] } });
		chain.getRecentRootPosts = async (acct) => [{ author: acct, permlink: 'announcement' }];
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain);
		expect(chain.comment).not.toHaveBeenCalled();
		expect(doc(db, ch.id).state).toBe('publishing');
		expect(doc(db, ch.id).publish.waves.parent).toBeUndefined();
	});

	test('a publish that keeps failing is marked failed after maxPublishAttempts', async () => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'p')] } });
		chain.comment = jest.fn(async () => { throw new Error('rpc down'); });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain, { maxPublishAttempts: 2 });
		await run(db, chain, { now: NOW + HOUR, maxPublishAttempts: 2 });
		const d = doc(db, ch.id);
		expect(d.publish.waves.status).toBe('failed');
		expect(d.publish.threads.status).toBe('failed');
		expect(d.state).toBe('done');
	});

	test('the sweep stops at its deadline and resumes next tick', async () => {
		const six = ['alice', 'bob', 'carol', 'dave', 'erin', 'fred']; // 3 winners
		const chain = fakeChain({ posts: postsFor(six) });
		const { db, ch } = setup({ standings: six.map((u) => row(u, 5)), chain });
		let t = Date.now();
		const clock = () => t;
		chain.vote.mockImplementation(async (v) => {
			t += 6 * 60 * 1000; // each vote "takes" 6 minutes
			chain.votes.push(v);
			chain.content.get(v.author + '/' + v.permlink).active_votes = [{ voter: 'actifit' }];
			return { id: 'tx' };
		});
		await run(db, chain, { clock });
		expect(chain.votes).toHaveLength(2);
		expect(doc(db, ch.id).state).toBe('voting');
		expect(doc(db, ch.id).lease_until).toBe(0);
		await run(db, chain, { clock, now: NOW + HOUR });
		expect(chain.votes).toHaveLength(3);
		expect(doc(db, ch.id).state).toBe('done');
	});

	test('a round leased by another runner is left alone', async () => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'p')] } });
		const { db, ch } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain);
		db.collection('arena_spotlight').__data()[0].lease_until = Date.now() + 60000;
		db.collection('arena_spotlight').__data()[0].state = 'voting';
		const r = await run(db, chain, { now: NOW + HOUR });
		expect(r.states.busy).toBe(1);
		expect(doc(db, ch.id).lease_until).toBeGreaterThan(Date.now()); // not released by us
	});

	test('ensureDraw: losing the insert race (E11000) returns the winner\'s doc', async () => {
		const { db, ch } = setup({ standings: [row('alice', 5)] });
		const col = db.collection('arena_spotlight');
		const winner = { challenge_id: ch.id, state: 'voting', seed: 'theirs', finishers: ['alice'] };
		col.insertOne.mockImplementationOnce(async () => {
			col.__seed([winner]);
			const e = new Error('E11000 duplicate key'); e.code = 11000; throw e;
		});
		col.findOne.mockImplementationOnce(async () => null);
		const d = await sp.ensureDraw(db, ch, resolution(ch.id, [row('alice', 5)]), { exclude: new Set(), isBlocked: () => false, nowMs: NOW });
		expect(d.seed).toBe('theirs');
	});

	test('check-in share lookup pages back to the round start', async () => {
		const id = routineChallenge().id;
		const filler = (i) => ({ author: 'alice', permlink: 'c' + i, parent_author: 'x', created: hiveTs(NOW - HOUR - i * 1000), json_metadata: '{}' });
		const page1 = Array.from({ length: 50 }, (_, i) => filler(i));
		const share = checkinShare('alice', 'deep-share', id, { created: hiveTs(NOW - 3 * DAY) });
		const chain = fakeChain({ posts: { alice: [post('alice', 'report')] } });
		chain.content.set('alice/deep-share', share);
		const pages = [];
		chain.getAccountComments = async (u, start) => { pages.push(start); return start ? [share] : page1; };
		const { db } = setup({ standings: [row('alice', 5)], chain });
		await run(db, chain);
		expect(pages[1]).toEqual({ author: 'alice', permlink: 'c49' });
		expect(chain.votes.map((v) => v.permlink)).toEqual(['deep-share']);
	});

	test('community, daily and long-settled rounds are ignored', async () => {
		const chain = fakeChain({ posts: { alice: [post('alice', 'p')] } });
		const community = setup({ standings: [row('alice', 5)], chain, ch: routineChallenge({ origin_tier: 'community', scoring: { metric: 'steps' } }) });
		await run(community.db, chain);
		const daily = setup({ standings: [row('alice', 5)], chain, ch: routineChallenge({ id: 'def_daily_focus@2026-12-06', recurrence: 'Daily', scoring: { metric: 'goal_hit' }, window: { start: '2026-12-06T00:00:00.000Z', end: END } }) });
		await run(daily.db, chain);
		expect(daily.db.collection('arena_spotlight').__data()).toEqual([]);
		const old = setup({ standings: [row('alice', 5)], chain, res: resolution(routineChallenge().id, [row('alice', 5)], { at: new Date(NOW - 10 * DAY).toISOString() }) });
		await run(old.db, chain);
		expect(chain.vote).not.toHaveBeenCalled();
	});
});

describe('prefill detail = a routine title', () => {
	const pre = (d) => 'Day 3/14 ✅ ' + d + ' — Join me: actifit.io/arena #actifit #actifitarena';
	const LONG = ['Rutina de fuerza y estiramiento para todo el cuerpo']; // a future long title (> 60 chars with a level)
	test.each([
		'Hold Strong routine', 'Hold Strong routine!', 'Hold Strong routine (Hard).', 'Hold Strong routine · Difícil',
		'Hold Strong routine - Schwer 💪', 'Hard: Hold Strong routine', 'Rutina Hold Strong (Difícil)!!', 'Hold Strong 루틴 · 어려움',
		'Комплекс Hold Strong（Сложный）', 'HOLD  STRONG\u00a0ROUTINE?!', '14-Day Mobility routine.',
	])('"%s" is a routine title (+ level)', (d) => {
		expect(sp.knownRoutineTitle(d)).toBe(true);
	});
	test.each([
		'Hold Strong routine (finally nailed the plank, so proud)', 'Hold Strong routine was tough today', 'My own words', '',
		'Hold Strong', 'Hard',
	])('"%s" is NOT (the user\'s text stays)', (d) => {
		expect(sp.knownRoutineTitle(d)).toBe(false);
	});
	test('an unedited share of a long routine title fails in every form; user text after it still counts', () => {
		for (const d of [LONG[0] + ' (Difícil)', LONG[0] + ' · Difícil', LONG[0] + ' · Difícil!! 💪', 'Difícil: ' + LONG[0] + '.']) {
			expect(sp.knownRoutineTitle(d, LONG)).toBe(true);
		}
		expect(sp.knownRoutineTitle(LONG[0] + ' (hoy terminé todas las series sin parar, estoy orgulloso)', LONG)).toBe(false);
	});
	test('bare shares of today\'s routines fail the quality check; text after the prefill passes', () => {
		expect(sp.qualityCheck(pre('Hold Strong routine · Difícil!!')).ok).toBe(false);
		expect(sp.qualityCheck(pre('Hold Strong routine (finally nailed the plank, so proud of myself today)')).ok).toBe(true);
		expect(sp.qualityCheck(pre('Hold Strong routine (Hard)') + ' My plank went way longer today and I feel stronger').ok).toBe(true);
	});
	test('stripPrefill uses the rule (looser thresholds, so only the strip decides)', () => {
		const q = { ...sp.DEFAULTS.quality, minWords: 2, minLetters: 10 };
		expect(sp.qualityCheck(pre('Hold Strong routine!'), q).ok).toBe(false);
		expect(sp.qualityCheck(pre('Hold Strong routine · Difícil!!'), q).ok).toBe(false);
	});
	test('the routine title set (KEEP IN STEP: update the site ROUTINE_TITLES when this changes)', () => {
		expect([...sp.routineTitles()].sort()).toEqual([
			'14-Day Mobility routine', 'Hold Strong Routine', 'Hold Strong routine', 'Hold Strong rutini', 'Hold Strong रूटीन',
			'Hold Strong ルーティン', 'Hold Strong 练习', 'Hold Strong 루틴', 'Hold Strong-routine', 'Rotina Hold Strong',
			'Routine Hold Strong', 'Rutina Hold Strong', 'Trening Hold Strong', 'Ìlànà Hold Strong', 'Комплекс Hold Strong',
			'روتين Hold Strong',
			'Daily Hops routine', 'Daily Hops Routine', 'Daily Hops rutini', 'Daily Hops रूटीन', 'Daily Hops ルーティン', 'Daily Hops 练习',
			'Daily Hops 루틴', 'Daily Hops-routine', 'Rotina Daily Hops', 'Routine Daily Hops', 'Rutina Daily Hops', 'Trening Daily Hops',
			'Ìlànà Daily Hops', 'Комплекс Daily Hops', 'روتين Daily Hops',
		].sort());
	});
});

describe('chain adapter', () => {
	test('comment history uses bridge.get_account_posts with limit <= 20 (Hivemind rejects more)', async () => {
		const calls = [];
		const client = { call: async (api, method, params) => { calls.push({ api, method, params }); return []; }, database: {} };
		const a = sp.createHiveAdapter({ client, key: null, account: 'actifit' });
		await a.getAccountComments('alice', null);
		await a.getAccountComments('alice', { author: 'alice', permlink: 'p' });
		await a.getAccountPosts('alice');
		await a.getRecentRootPosts('ecency.waves');
		for (const c of calls) {
			expect(c).toMatchObject({ api: 'bridge', method: 'get_account_posts' });
			expect(c.params.limit).toBeGreaterThanOrEqual(1);
			expect(c.params.limit).toBeLessThanOrEqual(20);
		}
		expect(calls[1].params).toMatchObject({ start_author: 'alice', start_permlink: 'p' });
	});
});

describe('API', () => {
	test('GET /arena/spotlight/latest and /arena/spotlight/:id return the public shape only', async () => {
		const users = ['alice', 'bob', 'carol', 'dave'];
		const chain = fakeChain({ posts: Object.fromEntries(users.map((u) => [u, [post(u, 'p-' + u)]])) });
		const { db, ch } = setup({ standings: users.map((u) => row(u, 5)), chain });
		await run(db, chain);
		const app = express();
		registerArenaRoutes(app, () => db);

		const r = await request(app).get('/arena/spotlight/latest');
		expect(r.status).toBe(200);
		expect(Object.keys(r.body).sort()).toEqual(['algorithm', 'block_id', 'block_num', 'block_time', 'challenge_id', 'challenge_title',
			'created_at', 'winner_rule', 'excluded_count', 'exclusion_rules', 'finishers', 'order', 'round_id', 'seed', 'shoutouts', 'skipped', 'state', 'window', 'winners'].sort());
		expect(r.body.exclusion_rules.length).toBeGreaterThan(0);
		expect(r.body.round_id).toBe(ch.id);
		expect(r.body.block_num).toBe(1500);
		expect(r.body.block_id).toBe(BLOCK_ID);
		expect(r.body.algorithm.version).toBe('arena-spotlight-v2');
		expect(r.body.winner_rule).toEqual({ winners_per_5: 2, max_winners: 10, min_winners: 1, winners: 2 });
		expect(r.body.algorithm.description).toMatch(/sha256/);
		expect(r.body.winners).toHaveLength(2);
		expect(Object.keys(r.body.winners[0]).sort()).toEqual(['post', 'tx_id', 'username', 'voted_at']);
		expect(r.body.winners[0].post.url).toMatch(/^https:\/\/actifit\.io\/@/);
		expect(r.body.shoutouts.waves).toMatch(/^https:\/\/actifit\.io\/@actifit\/arena-spotlight-/);
		expect(JSON.stringify(r.body)).not.toMatch(/lease_until|last_error|vote_claimed_at|"_id"|waiting_since/);

		const one = await request(app).get('/arena/spotlight/' + encodeURIComponent(ch.id));
		expect(one.status).toBe(200);
		expect(one.body.seed).toBe(r.body.seed);
		expect((await request(app).get('/arena/spotlight/nope')).status).toBe(404);
	});

	test('latest is 404 when nothing has been drawn', async () => {
		const app = express();
		registerArenaRoutes(app, () => createMockDb());
		const r = await request(app).get('/arena/spotlight/latest');
		expect(r.status).toBe(404);
		expect(r.body).toEqual({ error: 'not found' });
	});
});

// Golden values: fixed so a change to the algorithm cannot pass silently.
const GOLDEN_ORDER = ['bob', 'alice', 'dave', 'erin', 'carol'];
