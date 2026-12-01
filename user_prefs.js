/**
 * Per-user app preferences shared by the Android, iOS and web apps.
 *
 * Today this holds the user's chosen spirit animal ("companion") so it follows the
 * account to any device and other users can see it. The value is an index into the
 * apps' animal list (AuraView.ANIMAL_NAMES on Android: 0 Wolf ... 19 Unicorn).
 *
 * Collection `user_prefs`: one document per account, `{ user, companion, updated_at }`,
 * unique on `user`. The account always comes from the verified session, never the body.
 *
 * Load-time safe: requires nothing config/Firebase-bound.
 */

'use strict';

const COLLECTION = 'user_prefs';
// Number of companions the apps offer (AuraView.companionCount() on Android). Adding an
// animal to the apps means raising this, or saves of the new index are refused.
const COMPANION_COUNT = 20;
const HIVE_NAME = /^[a-z][a-z0-9.-]{2,15}$/;

/** Lowercase, trim and drop a leading '@'. Returns '' for anything that is not a string. */
function normalizeUser(v) {
	if (typeof v !== 'string') return '';
	return v.trim().toLowerCase().replace(/^@/, '');
}

function isValidUser(user) {
	return HIVE_NAME.test(user);
}

/** A companion index is a JSON integer in 0..COMPANION_COUNT-1 (no strings, no floats). */
function isValidCompanion(v) {
	return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < COMPANION_COUNT;
}

async function ensureIndexes(db) {
	await db.collection(COLLECTION).createIndex({ user: 1 }, { unique: true });
}

/** The stored companion index for `user`, or null when none is set. */
async function getCompanion(db, user) {
	const doc = await db.collection(COLLECTION).findOne({ user });
	return doc && isValidCompanion(doc.companion) ? doc.companion : null;
}

async function setCompanion(db, user, companion) {
	const write = () => db.collection(COLLECTION).updateOne(
		{ user },
		{ $set: { companion, updated_at: new Date() } },
		{ upsert: true }
	);
	try {
		await write();
	} catch (err) {
		// Two first saves racing: one upsert inserts, the other hits the unique index.
		// The document exists now, so a retry updates it.
		if (!err || err.code !== 11000) throw err;
		await write();
	}
}

/**
 * Register the routes on an Express app (mirrors featured.js so it can be tested on a
 * bare app). `getDb` resolves the live handle per request. `opts.auth` is the session
 * middleware (checkHdrs in app.js) and must set `req.user._id` to the verified account.
 */
function registerUserPrefsRoutes(app, getDb, opts = {}) {
	if (typeof opts.auth !== 'function') throw new Error('registerUserPrefsRoutes: auth middleware required');
	const log = typeof opts.log === 'function' ? opts.log : () => {};
	const readMw = typeof opts.readLimiter === 'function' ? [opts.readLimiter] : [];
	const writeMw = typeof opts.writeLimiter === 'function' ? [opts.writeLimiter] : [];

	app.post('/userCompanion', ...writeMw, opts.auth, async (req, res) => {
		const user = normalizeUser(req.user._id);
		if (!isValidUser(user)) return res.status(400).send({ error: 'invalid' });
		const companion = req.body ? req.body.companion : undefined;
		if (!isValidCompanion(companion)) return res.status(400).send({ error: 'invalid' });
		try {
			await setCompanion(getDb(), user, companion);
			res.send({ user, companion });
		} catch (err) {
			log('userCompanion save: ' + (err && err.message), 'api');
			res.status(500).send({ error: 'failed' });
		}
	});

	app.get('/userCompanion/:user', ...readMw, async (req, res) => {
		const user = normalizeUser(req.params.user);
		if (!isValidUser(user)) return res.status(400).send({ error: 'invalid' });
		try {
			res.send({ user, companion: await getCompanion(getDb(), user) });
		} catch (err) {
			log('userCompanion read: ' + (err && err.message), 'api');
			res.status(500).send({ error: 'failed' });
		}
	});
}

module.exports = {
	COLLECTION,
	COMPANION_COUNT,
	normalizeUser,
	isValidCompanion,
	ensureIndexes,
	getCompanion,
	setCompanion,
	registerUserPrefsRoutes,
};
