/**
 * Challenge Engine — F1 live tailer (Trello #175, epic #171).
 *
 * Streams Hive blocks, extracts `actifit_arena` custom_json ops, and feeds each
 * to `arena.indexArenaOp` — turning the validated indexer (arena.js) into a
 * running, resumable chain tailer. This is the last piece of F1's DoD.
 *
 * Structure (pure core → runnable loop, so the logic is unit-testable):
 *   - extractArenaOps(block, blockNum)  — pull the arena ops out of a raw block
 *   - processArenaBlock(db, block, n)   — apply one block's ops to the index
 *   - catchUpOnce(db, hiveClient)       — resume from the saved cursor to head
 *   - startArenaTailer(db, opts)        — schedule catchUpOnce on an interval
 *
 * Progress is persisted in `arena_tailer_state` ({_id:'cursor', block_num}) so a
 * restart resumes where it left off; re-processing a block is safe because
 * indexArenaOp is idempotent (a re-tailed op returns {ok:true, noop:true}).
 *
 * Reorg-safe: indexes up to the LAST-IRREVERSIBLE block, not the reversible head,
 * so an op is only recorded once its block can no longer be orphaned. Cold start
 * snaps to the current target (tails new ops) unless an explicit start block is
 * configured for a backfill. Single-instance: run the tailer on ONE instance —
 * two instances share the one cursor doc and would double-poll (the index stays
 * correct via idempotency, but it wastes node calls).
 *
 * Load-time safe: requires only `arena` (no config/Firebase) and `@hiveio/dhive`
 * (a library). No hive client is built until startArenaTailer() runs.
 */

'use strict';

const dhive = require('@hiveio/dhive');
const arena = require('./arena');

const TAILER_STATE = 'arena_tailer_state';
// Ops not indexed because a signer is under a posting-key rotation flag (see
// processArenaBlock). Never applied automatically; replayHeldOps (run by hand through
// scripts/replay_arena_held_ops.js) indexes the ones the CURRENT flag state allows.
const HELD_OPS = 'arena_held_ops';
const CURSOR_ID = 'cursor';
const MAX_ACCOUNTS_PER_LOOKUP = 1000; // what a Hive node answers in one call
const DEFAULT_NODES = ['https://api.hive.blog', 'https://api.deathwing.me'];

/**
 * Pull the `actifit_arena` custom_json ops out of a raw Hive block, shaped as
 * the chainOp objects indexArenaOp expects.
 */
function extractArenaOps(block, blockNum) {
	const out = [];
	if (!block || !Array.isArray(block.transactions)) return out;
	const ids = Array.isArray(block.transaction_ids) ? block.transaction_ids : [];
	block.transactions.forEach((tx, i) => {
		const ops = (tx && Array.isArray(tx.operations)) ? tx.operations : [];
		for (const op of ops) {
			if (!Array.isArray(op) || op[0] !== 'custom_json') continue;
			const payload = op[1] || {};
			if (payload.id !== arena.ARENA_JSON_ID) continue;
			out.push({
				id: payload.id,
				json: payload.json,
				required_posting_auths: payload.required_posting_auths || [],
				required_auths: payload.required_auths || [],
				trx_id: ids[i] || null,
				block_num: blockNum,
				timestamp: block.timestamp || null,
			});
		}
	});
	return out;
}

/** Every account that signed the op (posting and active auths), de-duplicated. */
function opSigners(chainOp) {
	const all = [].concat(chainOp.required_posting_auths || [], chainOp.required_auths || []);
	return [...new Set(all.filter((a) => typeof a === 'string' && a))];
}

/**
 * The key-rotation check the HTTP routes have, for ops read from the chain. With
 * `opts.keyRotationCheck(account, chainOp)` (key_rotation createTracker().checkChainOp), an
 * op whose signer is under a rotation flag - or signed before a cleared flag's key change -
 * is NOT indexed: it may carry an exposed key. It is recorded in arena_held_ops (once, however
 * often the block is re-tailed) and reported as {ok:false, held:true, reason}. A failing
 * check throws, so the block is retried on the next tick instead of being passed over.
 * Returns null when the op may be indexed.
 */
async function holdForKeyRotation(db, chainOp, opts) {
	if (typeof opts.keyRotationCheck !== 'function') return null;
	for (const account of opSigners(chainOp)) {
		const verdict = await opts.keyRotationCheck(account, chainOp);
		if (verdict && verdict.allowed === false) {
			const reason = verdict.code || 'KEY_ROTATION_REQUIRED';
			await db.collection(HELD_OPS).updateOne(
				{ trx_id: chainOp.trx_id, block_num: chainOp.block_num, json: chainOp.json },
				{ $setOnInsert: Object.assign({}, chainOp, { account, reason, held_at: new Date(), own_key_checked: typeof opts.signedWithOwnKeys === 'function' }) },
				{ upsert: true }
			);
			return { ok: false, held: true, reason };
		}
	}
	return null;
}

// The chainOp fields indexArenaOp reads, from a held-op row.
const CHAIN_OP_FIELDS = ['id', 'json', 'required_posting_auths', 'required_auths', 'trx_id', 'block_num', 'timestamp'];

/**
 * Re-check every held op (not yet replayed) against the CURRENT key-rotation state, oldest
 * block first, and - with `opts.apply` - index the ones that are now allowed through the
 * same indexArenaOp path as the tailer (idempotent: an op already indexed is a no-op). An op
 * signed with the new key before the account's flag was cleared becomes allowed once the
 * clear records the key-change block (decideChainOp). Each replayed row is marked with
 * `replayed_at` and `replay_result` (indexArenaOp's answer, which may be a rejection) and is
 * never replayed again. Without `apply` nothing is written (dry run). A row held without the
 * own-key check (no `own_key_checked`) stays held.
 *
 * @param {object} db
 * @param {object} opts  keyRotationCheck (required), apply, and the indexArenaOp options
 * @returns {Promise<Array<{trx_id, block_num, status: 'still_held'|'would_replay'|'replayed'|'rejected', reason?, result?}>>}
 */
async function replayHeldOps(db, opts = {}) {
	if (typeof opts.keyRotationCheck !== 'function') throw new Error('replayHeldOps needs keyRotationCheck');
	const held = await db.collection(HELD_OPS).find({ replayed_at: { $exists: false } }).sort({ block_num: 1, _id: 1 }).toArray();
	const out = [];
	for (const row of held) {
		const chainOp = {};
		for (const k of CHAIN_OP_FIELDS) chainOp[k] = row[k];
		const ref = { trx_id: row.trx_id, block_num: row.block_num };
		let blocked = row.own_key_checked === true ? null : 'OWN_KEY_UNCHECKED';
		for (const account of blocked ? [] : opSigners(chainOp)) {
			const verdict = await opts.keyRotationCheck(account, chainOp);
			if (verdict && verdict.allowed === false) { blocked = verdict.code || 'KEY_ROTATION_REQUIRED'; break; }
		}
		if (blocked) { out.push(Object.assign(ref, { status: 'still_held', reason: blocked })); continue; }
		if (!opts.apply) { out.push(Object.assign(ref, { status: 'would_replay' })); continue; }
		const result = await arena.indexArenaOp(db, chainOp, opts);
		await db.collection(HELD_OPS).updateOne(
			{ trx_id: row.trx_id, block_num: row.block_num, json: row.json },
			{ $set: { replayed_at: new Date(), replay_result: result } }
		);
		out.push(Object.assign(ref, { status: result.ok ? 'replayed' : 'rejected', result }));
	}
	return out;
}

/**
 * Arena ops must be signed with the account's own keys: the ids of the block's arena
 * transactions for which `opts.signedWithOwnKeys(tx, getAccounts)` is false. They are refused,
 * not held. The accounts are read once for the whole block (`opts.getAccounts`). A failing
 * check throws, so the block is retried.
 */
async function notOwnKeyTrxIds(block, chainOps, opts) {
	const out = new Set();
	if (typeof opts.signedWithOwnKeys !== 'function') return out;
	const txs = new Map(chainOps.map(({ trx_id }) => [trx_id, block.transactions[(block.transaction_ids || []).indexOf(trx_id)]]));
	const named = new Set();
	for (const tx of txs.values()) {
		for (const [type, op] of tx ? tx.operations : []) {
			if (type === 'custom_json') opSigners(op).forEach((name) => named.add(name));
		}
	}
	const names = [...named];
	const accounts = new Map();
	for (let i = 0; i < names.length; i += MAX_ACCOUNTS_PER_LOOKUP) {
		for (const a of await opts.getAccounts(names.slice(i, i + MAX_ACCOUNTS_PER_LOOKUP))) accounts.set(a.name, a);
	}
	const fromBlock = async (wanted) => wanted.filter((n) => accounts.has(n)).map((n) => accounts.get(n));
	for (const [trxId, tx] of txs) {
		if (!tx || !(await opts.signedWithOwnKeys(tx, fromBlock))) out.add(trxId);
	}
	return out;
}

/** Apply every arena op in one block to the index. Returns the per-op results. */
async function processArenaBlock(db, block, blockNum, opts = {}) {
	const chainOps = extractArenaOps(block, blockNum);
	const notOwnKey = await notOwnKeyTrxIds(block, chainOps, opts);
	const results = [];
	for (const chainOp of chainOps) {
		const res = notOwnKey.has(chainOp.trx_id) ? { ok: false, reason: 'not signed with the account\'s own key' }
			: (await holdForKeyRotation(db, chainOp, opts)) || await arena.indexArenaOp(db, chainOp, opts);
		results.push({ trx_id: chainOp.trx_id, ...res });
		if (typeof opts.log === 'function') {
			const status = res.ok ? `${res.action}${res.noop ? ' (noop)' : ''}` : `${res.held ? 'HELD' : 'REJECTED'} ${res.reason}`;
			// an ineligible signer is logged without its trx id
			opts.log(res.reason === arena.NOT_ELIGIBLE ? `arena blk ${blockNum}: ${status}` : `arena blk ${blockNum} ${chainOp.trx_id}: ${status}`);
		}
	}
	return results;
}

/** The stored cursor (last block fully processed), or null if none exists yet. */
async function loadCursor(db) {
	const doc = await db.collection(TAILER_STATE).findOne({ _id: CURSOR_ID });
	return (doc && Number.isInteger(doc.block_num)) ? doc.block_num : null;
}

async function saveCursor(db, blockNum, blockTimestamp) {
	const t = blockTimestamp ? arena.chainTime(blockTimestamp) : null;
	await db.collection(TAILER_STATE).replaceOne(
		{ _id: CURSOR_ID },
		{
			_id: CURSOR_ID, block_num: blockNum, updated_at: new Date(),
			// The chain time the index is complete up to. Settlement of a self-reported
			// routine challenge waits for this to pass window.end (see indexedThrough).
			...(t && !Number.isNaN(t.getTime()) ? { block_time: t } : {}),
		},
		{ upsert: true }
	);
}

/** The chain time (Date) every arena op up to which has been indexed, or null if
 *  unknown (no cursor yet, or a cursor saved before block_time was recorded). */
async function indexedThrough(db) {
	const doc = await db.collection(TAILER_STATE).findOne({ _id: CURSOR_ID });
	return doc && doc.block_time ? new Date(doc.block_time) : null;
}

/**
 * The highest block the tailer should index up to. Prefers **last-irreversible**
 * (reorg-safe: an op only counts once its block can no longer be orphaned, which
 * matters for a system-of-record); falls back to the head block if the client
 * cannot report LIB.
 */
async function getTargetBlock(hiveClient) {
	if (hiveClient.database && typeof hiveClient.database.getDynamicGlobalProperties === 'function') {
		const props = await hiveClient.database.getDynamicGlobalProperties();
		const lib = props && props.last_irreversible_block_num;
		if (Number.isInteger(lib)) return lib;
	}
	return hiveClient.blockchain.getCurrentBlockNum();
}

/**
 * Process every block from the saved cursor up to the current target (bounded to
 * `maxBlocksPerTick`), persisting the cursor after each block so a crash resumes
 * cleanly. Returns { from, to, processed }.
 *
 * Cold start: with no stored cursor, begin at `opts.startBlock` when it is set
 * to a positive block, otherwise **snap to the current target** — so enabling
 * the tailer tails NEW ops rather than crawling from genesis.
 */
async function catchUpOnce(db, hiveClient, opts = {}) {
	const maxBatch = opts.maxBlocksPerTick || 100;
	const target = await getTargetBlock(hiveClient);

	let cursor = await loadCursor(db);
	if (cursor === null) {
		cursor = (Number.isInteger(opts.startBlock) && opts.startBlock > 0) ? opts.startBlock : target;
		await saveCursor(db, cursor);
	}

	if (!Number.isInteger(target) || target <= cursor) {
		return { from: cursor + 1, to: cursor, processed: 0 };
	}
	const stopAt = Math.min(target, cursor + maxBatch);
	let processed = 0;
	for (let n = cursor + 1; n <= stopAt; n++) {
		const block = await hiveClient.database.getBlock(n);
		if (!block) break; // not available yet — stop, retry next tick
		await processArenaBlock(db, block, n, opts);
		await saveCursor(db, n, block.timestamp);
		processed++;
	}
	return { from: cursor + 1, to: cursor + processed, processed };
}

/**
 * Start the resumable tailer on a polling interval. Config-gated by the CALLER
 * (app.js only calls this when config.arena_tailer_enabled is set), so it never
 * auto-starts in production without an explicit opt-in.
 * @returns a handle with .stop().
 */
function startArenaTailer(db, opts = {}) {
	const hiveClient = opts.hiveClient || new dhive.Client(opts.nodes || DEFAULT_NODES);
	const pollMs = opts.pollMs || 3000;
	const handle = { stopped: false, timer: null };

	arena.ensureArenaIndexes(db).catch((e) => {
		if (typeof opts.log === 'function') opts.log(`ensureArenaIndexes failed: ${e.message}`);
	});

	const tick = async () => {
		if (handle.stopped) return;
		try {
			await catchUpOnce(db, hiveClient, opts);
		} catch (e) {
			if (typeof opts.log === 'function') opts.log(`arena tailer tick error: ${e.message}`);
		}
		if (!handle.stopped) handle.timer = setTimeout(tick, pollMs);
	};

	handle.timer = setTimeout(tick, pollMs);
	handle.stop = () => { handle.stopped = true; if (handle.timer) clearTimeout(handle.timer); };
	return handle;
}

module.exports = {
	TAILER_STATE,
	NOT_ELIGIBLE: arena.NOT_ELIGIBLE,
	HELD_OPS,
	extractArenaOps,
	processArenaBlock,
	replayHeldOps,
	loadCursor,
	saveCursor,
	indexedThrough,
	getTargetBlock,
	catchUpOnce,
	startArenaTailer,
};
