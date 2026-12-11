/**
 * Moderator actions, each approved with a Keychain signature.
 *
 * A moderator's login session alone is not enough: the 2026-10-21 attack forged login
 * sessions, so a session could ban users or vote. Every action now takes two steps:
 *  1. POST /modActionChallenge (logged in): the server checks the moderator and the
 *     action's fields, stores them under a single-use nonce, and returns a message that
 *     spells out the action.
 *  2. POST /modAction (logged in) with { nonce, signature }: the signature must be by one
 *     of the moderator's CURRENT ACTIVE keys, read from the chain, over that exact message.
 *     Active, not posting: posting keys are shared with many Hive apps and could be typed
 *     into this server's posting-key login. A key that is ALSO in the posting authority, or
 *     that this server itself holds, never approves; and Actifit's SERVICE accounts (@actifit,
 *     @actifit.*, and every account this config acts as) cannot moderate at all, because
 *     their keys live on servers (api, api2, the voter, post-creator): whoever takes one of
 *     them must not be able to moderate.
 *     The server then performs the stored action - never fields from the second request.
 * A signature therefore approves one action, once, for a short time.
 */

const crypto = require('crypto');
const dhive = require('@hiveio/dhive');

const CHALLENGE_TTL_MS = 3 * 60 * 1000;
const COLLECTION = 'mod_action_challenges';
// Hive account names: 3-16 characters, dot-separated segments of at least 3
const HIVE_NAME = /^(?=.{3,16}$)[a-z][a-z0-9-]+[a-z0-9](\.[a-z][a-z0-9-]+[a-z0-9])*$/;

// Actions that can run today. 'reward' (votes from the rewards account) and 'freesignup'
// (free account codes) stay off until they get their own limits.
const ENABLED_ACTIONS = new Set(['ban', 'unban', 'verifynewbie']);
const KNOWN_ACTIONS = new Set(['ban', 'unban', 'verifynewbie', 'reward', 'freesignup']);

const text = (v) => (typeof v === 'string' ? v.trim() : null);
// one line of visible text: no control, format (bidi), line or paragraph separator
// characters, so what Keychain shows the moderator reads exactly as the action
const cleanLine = (v, max) => {
	const s = text(v);
	if (s === null || s.length > max || /[\p{C}\p{Zl}\p{Zp}]/u.test(s)) return null;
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
			// checked as typed, then every run of spaces (Unicode ones too) becomes one space: a
			// long pad could wrap in Keychain so the rest reads like a separate field
			const raw = cleanLine(b.ban_reason, 300);
			const reason = raw && raw.replace(/\s+/gu, ' ');
			if (!reason) return { error: 'Enter a ban reason: one line of plain text, up to 300 characters' };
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
			try {
				const u = link && new URL(link);
				ok = !!u && u.protocol === 'https:' && !u.username && !u.password;
			} catch (e) { ok = false; }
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

/**
 * The public key that signed `message`, if it is one of the account's current ACTIVE keys
 * with enough weight on its own; otherwise null.
 */
function verifyActiveSignature(account, message, signatureHex) {
	if (!account || !account.active || !Array.isArray(account.active.key_auths)) return null;
	if (typeof signatureHex !== 'string' || !/^[0-9a-f]{130}$/i.test(signatureHex)) return null;
	let pub;
	try {
		const digest = dhive.cryptoUtils.sha256(Buffer.from(message, 'utf8'));
		pub = dhive.Signature.fromString(signatureHex).recover(digest).toString();
	} catch (err) {
		return null;
	}
	const threshold = Math.max(1, Number(account.active.weight_threshold) || 1);
	const match = account.active.key_auths.find(([key, weight]) => key === pub && Number(weight) >= threshold);
	if (!match) return null;
	// a key that also posts may be known to apps the moderator used
	const posting = account.posting && Array.isArray(account.posting.key_auths) ? account.posting.key_auths : [];
	if (posting.some(([key]) => key === pub)) return null;
	return pub;
}

/**
 * Builds isServerKey(pub): true when `pub` belongs to a private key found anywhere in this
 * server's config (any WIF-looking string value, nested included). Computed on first use,
 * so requiring this module never reads config.
 */
function serverKeyChecker(getConfig) {
	let keys = null;
	const WIF = /5[HJK][1-9A-HJ-NP-Za-km-z]{49}/g;
	const collect = (v, out, seen) => {
		if (typeof v === 'string') {
			for (const m of v.match(WIF) || []) {
				try { out.add(dhive.PrivateKey.fromString(m).createPublic().toString()); } catch (e) { /* not a key */ }
			}
			return;
		}
		if (v && typeof v === 'object' && !seen.has(v)) {
			seen.add(v);
			for (const k of Object.keys(v)) collect(v[k], out, seen);
		}
	};
	return (pub) => {
		if (!keys) {
			const found = new Set();
			collect(getConfig(), found, new Set()); // throws -> the caller refuses; nothing cached
			keys = found;
		}
		return keys.has(pub);
	};
}

// Team, test and service accounts. They never moderate: moderators act from personal accounts.
const SERVICE_ACCOUNTS = new Set(['arabpromovault', 'vevita']);

/**
 * Builds isServiceAccount(name): @actifit, @actifit.<anything>, SERVICE_ACCOUNTS, and every
 * account name found in this server's config under a key that mentions an account
 * (account, *_account, *_accounts, *acct*), at any depth. Read on first use.
 */
function serviceAccountChecker(getConfig) {
	let names = null;
	const NAME = /^[a-z][a-z0-9.-]{2,15}$/;
	const collect = (key, v, out, seen) => {
		if (typeof v === 'string') {
			if (/acc(oun)?t/i.test(key) && NAME.test(v.toLowerCase())) out.add(v.toLowerCase());
			return;
		}
		if (v && typeof v === 'object' && !seen.has(v)) {
			seen.add(v);
			for (const k of Object.keys(v)) collect(Array.isArray(v) ? key : k, v[k], out, seen);
		}
	};
	return (raw) => {
		const name = String(raw).toLowerCase();
		if (/^actifit($|\.)/.test(name) || SERVICE_ACCOUNTS.has(name)) return true;
		if (!names) {
			const found = new Set();
			collect('', getConfig() || {}, found, new Set());
			names = found;
		}
		return names.has(name);
	};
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
			// who banned whom stays in team_transactions: /banned_users publishes these rows
			await db.collection('banned_accounts').insertOne({
				user: params.user, ban_date: new Date(), ban_length: params.ban_length,
				ban_status: 'active', ban_reason: params.ban_reason,
			});
			return { status: 'success' };
		}
		case 'unban': {
			const r = await db.collection('banned_accounts').updateMany(
				{ user: params.user, ban_status: 'active' }, { $set: { ban_status: 'inactive', unban_date: new Date() } });
			const n = r && typeof r.modifiedCount === 'number' ? r.modifiedCount : null;
			return { status: n === 0 ? '@' + params.user + ' was not banned' : 'success' };
		}
		case 'verifynewbie': {
			if (await db.collection('verified_newbie').findOne({ user: params.user })) return { status: '@' + params.user + ' is already verified' };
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
function createHandlers({ getDb, getAccount, isModerator, isServerKey = () => false, isServiceAccount = () => false, log = console.log }) {
	async function moderatorOf(req, res) {
		const moderator = req.user && req.user._id;
		if (typeof moderator !== 'string' || !(await isModerator(moderator))) {
			res.status(403).send({ error: 'Account does not have proper privileges' });
			return null;
		}
		if (isServiceAccount(moderator)) {
			log('modAction refused: service account @' + moderator + ' cannot moderate');
			res.status(403).send({ error: 'Actifit service accounts cannot perform moderator actions. Use your personal account.' });
			return null;
		}
		return moderator;
	}

	async function challenge(req, res) {
		try {
			const moderator = await moderatorOf(req, res);
			if (!moderator) return;
			const n = normalizeAction(req.body);
			if (n.error) return res.status(n.disabled ? 403 : 400).send({ error: n.error });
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
			if (!ENABLED_ACTIONS.has(c.action)) return res.status(403).send({ error: 'This moderator action is not available yet.' });
			const acct = await getAccount(moderator);
			if (!acct || !acct.active) return res.status(503).send({ error: 'Please try again shortly.' });
			const audit = getDb().collection('team_transactions');
			const entry = Object.assign({}, c.params, { moderator, action: c.action, date: new Date() });
			let signer = verifyActiveSignature(acct, actionMessage(moderator, c._id, c.action, c.params), body.signature);
			let refusal = 'refused: signature does not match a current active key';
			let serverHeld = false;
			try { serverHeld = !!signer && isServerKey(signer); } catch (e) { serverHeld = true; } // fail closed
			if (serverHeld) {
				// the clearest sign that a server was taken: keep it apart in the audit
				log('SECURITY modAction refused for ' + moderator + ': signed with a key this server holds');
				refusal = 'refused: signed with a server-held key';
				entry.signed_by = signer;
				signer = null;
			}
			if (!signer) {
				// kept for review: a forged moderator session would show up here
				await audit.insertOne(Object.assign(entry, { result: refusal }))
					.catch((err) => log('modAction audit insert failed - ' + (err && err.message ? err.message : err)));
				log('modAction refused for ' + moderator + ': signature does not match a current active key');
				return res.status(403).send({ error: 'The Keychain approval did not match. Approve it with your active key.' });
			}
			// logged before acting, so an action never runs unrecorded
			const { insertedId } = await audit.insertOne(Object.assign(entry, { signed_by: signer, result: 'pending' }));
			let result;
			try {
				result = await perform(getDb(), moderator, c.action, c.params);
			} catch (err) {
				await audit.updateOne({ _id: insertedId }, { $set: { result: 'error' } }).catch(() => {});
				throw err;
			}
			await audit.updateOne({ _id: insertedId }, { $set: { result: result.status } })
				.catch((err) => log('modAction audit update failed - ' + (err && err.message ? err.message : err)));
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
	createHandlers, serverKeyChecker, serviceAccountChecker, normalizeAction, actionMessage, createChallenge, consumeChallenge, perform, verifyActiveSignature,
	ENABLED_ACTIONS, CHALLENGE_TTL_MS,
};
