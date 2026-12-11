/**
 * Moderator actions, each approved with a Keychain signature.
 *
 * A moderator's login session alone is not enough: the 2026-10-21 attack forged login
 * sessions, so a session could ban users or vote. Every action now takes two steps:
 *  1. POST /modActionChallenge (logged in): the server checks the moderator and the
 *     action's fields, stores them under a single-use nonce, and returns a message that
 *     spells out the action.
 *  2. POST /modAction (logged in) with { nonce, signature }: the signature must be by one
 *     of the moderator's CURRENT posting keys, read from the chain, over that exact message.
 *     The server then performs the stored action - never fields from the second request.
 * A signature therefore approves one action, once, for a short time.
 */

const crypto = require('crypto');
const { verifyPostingSignature } = require('./login_challenge');

const CHALLENGE_TTL_MS = 3 * 60 * 1000;
const COLLECTION = 'mod_action_challenges';
const HIVE_NAME = /^(?=.{3,16}$)[a-z][a-z0-9-]*[a-z0-9](\.[a-z][a-z0-9-]*[a-z0-9])*$/;

// Actions that can run today. 'reward' (votes from the rewards account) and 'freesignup'
// (free account codes) stay off until they get their own limits.
const ENABLED_ACTIONS = new Set(['ban', 'unban', 'verifynewbie']);
const KNOWN_ACTIONS = new Set(['ban', 'unban', 'verifynewbie', 'reward', 'freesignup']);

const text = (v) => (typeof v === 'string' ? v.trim() : null);
// single line, no control characters, so the signed message cannot be made ambiguous
const cleanLine = (v, max) => {
	const s = text(v);
	if (s === null || s.length > max || /[\u0000-\u001f\u007f]/.test(s)) return null;
	return s;
};
const account = (v) => {
	const s = text(v);
	if (s === null) return null;
	const name = s.replace(/^@/, '').toLowerCase();
	return HIVE_NAME.test(name) ? name : null;
};

/**
 * Check one action's fields. Returns { action, params } or { error }.
 * Field names are those the website has always sent.
 */
function normalizeAction(body) {
	const b = body && typeof body === 'object' ? body : {};
	const action = b.targetAction;
	if (typeof action !== 'string' || !KNOWN_ACTIONS.has(action)) return { error: 'Unknown action' };
	if (!ENABLED_ACTIONS.has(action)) return { error: 'This moderator action is not available yet.', disabled: true };
	switch (action) {
		case 'ban': {
			const user = account(b.banuser);
			if (!user) return { error: 'Enter a valid Hive account to ban' };
			const length = text(b.ban_length);
			if (length === null || !/^\d{1,6}$/.test(length)) return { error: 'Ban length must be a whole number' };
			const reason = cleanLine(b.ban_reason, 300);
			if (!reason) return { error: 'Enter a ban reason (one line, up to 300 characters)' };
			return { action, params: { user, ban_length: length, ban_reason: reason } };
		}
		case 'unban': {
			const user = account(b.unbanuser);
			if (!user) return { error: 'Enter a valid Hive account to unban' };
			return { action, params: { user } };
		}
		case 'verifynewbie': {
			const user = account(b.account);
			if (!user) return { error: 'Enter a valid Hive account to verify' };
			const link = cleanLine(b.verif_link, 300);
			let ok = false;
			try { ok = !!link && new URL(link).protocol === 'https:'; } catch (e) { ok = false; }
			if (!ok) return { error: 'Enter the https link that verifies this user' };
			return { action, params: { user, verif_link: link } };
		}
		default:
			return { error: 'Unknown action' };
	}
}

// What the moderator signs: the site, the purpose, every field of the action, and the nonce.
function actionMessage(moderator, nonce, action, params) {
	const lines = ['Moderator action on actifit.io', 'moderator: ' + moderator, 'action: ' + action];
	for (const key of Object.keys(params).sort()) lines.push(key + ': ' + params[key]);
	lines.push('nonce: ' + nonce);
	return lines.join('\n');
}

let ttlIndexReady = null;

async function createChallenge(db, moderator, action, params, now = Date.now) {
	if (!ttlIndexReady) {
		ttlIndexReady = db.collection(COLLECTION).createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 })
			.catch((err) => { ttlIndexReady = null; console.log(COLLECTION + ' TTL index: ' + (err && err.message ? err.message : err)); });
	}
	const nonce = crypto.randomBytes(32).toString('hex');
	await db.collection(COLLECTION).insertOne({
		_id: nonce, moderator, action, params,
		expires_at: new Date(now() + CHALLENGE_TTL_MS), created_at: new Date(now()),
	});
	return { nonce, message: actionMessage(moderator, nonce, action, params), expires_in: Math.floor(CHALLENGE_TTL_MS / 1000) };
}

// Remove and return the stored action, if the nonce is this moderator's and still valid.
async function consumeChallenge(db, moderator, nonce, now = Date.now) {
	if (typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce)) return null;
	const res = await db.collection(COLLECTION).findOneAndDelete({
		_id: nonce, moderator, expires_at: { $gt: new Date(now()) },
	});
	const doc = res && Object.prototype.hasOwnProperty.call(res, 'value') ? res.value : res;
	return doc || null;
}

async function perform(db, moderator, action, params) {
	switch (action) {
		case 'ban': {
			const existing = await db.collection('banned_accounts').findOne({ user: params.user, ban_status: 'active' });
			if (existing) return { status: '@' + params.user + ' is already banned' };
			await db.collection('banned_accounts').insertOne({
				user: params.user, ban_date: new Date(), ban_length: params.ban_length,
				ban_status: 'active', ban_reason: params.ban_reason, banned_by: moderator,
			});
			return { status: 'success' };
		}
		case 'unban': {
			const r = await db.collection('banned_accounts').updateMany(
				{ user: params.user, ban_status: 'active' }, { $set: { ban_status: 'inactive', unbanned_by: moderator, unban_date: new Date() } });
			const n = r && typeof r.modifiedCount === 'number' ? r.modifiedCount : null;
			return { status: n === 0 ? '@' + params.user + ' was not banned' : 'success' };
		}
		case 'verifynewbie': {
			await db.collection('verified_newbie').insertOne({
				user: params.user, verify_date: new Date(), sm_verif_lnk: params.verif_link, verif_mod: moderator,
			});
			return { status: 'success' };
		}
		default:
			throw new Error('unsupported action ' + action);
	}
}

/**
 * Express handlers. Both expect checkHdrs to have set req.user to the session's account.
 * @param {object} deps
 * @param {() => object} deps.getDb
 * @param {(username) => Promise<object|null>} deps.getAccount   the Hive account from chain
 * @param {(username) => Promise<boolean>} deps.isModerator
 */
function createHandlers({ getDb, getAccount, isModerator, log = console.log }) {
	async function moderatorOf(req, res) {
		const moderator = req.user && req.user._id;
		if (typeof moderator !== 'string' || !(await isModerator(moderator))) {
			res.status(403).send({ error: 'Account does not have proper privileges' });
			return null;
		}
		return moderator;
	}

	async function challenge(req, res) {
		try {
			const moderator = await moderatorOf(req, res);
			if (!moderator) return;
			const n = normalizeAction(req.body);
			if (n.error) return res.status(n.disabled ? 503 : 400).send({ error: n.error });
			const c = await createChallenge(getDb(), moderator, n.action, n.params);
			return res.send(Object.assign({ success: true }, c));
		} catch (err) {
			log('modActionChallenge error - ' + (err && err.message ? err.message : err));
			return res.status(503).send({ error: 'Please try again shortly.' });
		}
	}

	async function execute(req, res) {
		try {
			const moderator = await moderatorOf(req, res);
			if (!moderator) return;
			const body = req.body || {};
			if (typeof body.nonce !== 'string' || typeof body.signature !== 'string') {
				return res.status(400).send({ error: 'Approve the action with Hive Keychain first' });
			}
			// consumed first: a nonce is never tried twice, whatever the outcome
			const c = await consumeChallenge(getDb(), moderator, body.nonce);
			if (!c) return res.status(403).send({ error: 'This approval expired. Please try again.' });
			if (!ENABLED_ACTIONS.has(c.action)) return res.status(503).send({ error: 'This moderator action is not available yet.' });
			const acct = await getAccount(moderator);
			if (!acct || !acct.posting) return res.status(503).send({ error: 'Please try again shortly.' });
			const signer = verifyPostingSignature(acct, actionMessage(moderator, c._id, c.action, c.params), body.signature);
			if (!signer) {
				log('modAction refused for ' + moderator + ': signature does not match a current posting key');
				return res.status(403).send({ error: 'The Keychain approval did not match. Please try again.' });
			}
			const result = await perform(getDb(), moderator, c.action, c.params);
			await getDb().collection('team_transactions').insertOne(Object.assign(
				{ moderator, action: c.action, date: new Date(), signed_by: signer, result: result.status }, c.params));
			log('modAction ' + c.action + ' by ' + moderator + ' on @' + c.params.user + ': ' + result.status);
			return res.send(result);
		} catch (err) {
			log('modAction error - ' + (err && err.message ? err.message : err));
			return res.status(503).send({ error: 'Please try again shortly.' });
		}
	}

	return { challenge, execute };
}

module.exports = {
	createHandlers, normalizeAction, actionMessage, createChallenge, consumeChallenge, perform,
	ENABLED_ACTIONS, CHALLENGE_TTL_MS,
};
