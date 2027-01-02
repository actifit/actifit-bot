/**
 * Session tokens are stored only as a SHA-256 hash (`token_hash` in user_login_token).
 * The raw token is returned to the client once and never saved, so reading the
 * database does not yield usable sessions.
 *
 * Rows written before this change hold the raw token in `token`. They are still matched,
 * but a token is only accepted while its JWT is valid (24 hours). Rows kept by "keep me
 * logged in" are not cleaned up on their own, so the existing rows are migrated to
 * `token_hash` once after deploy.
 */

const crypto = require('crypto');

function hashToken(token) {
	return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// Mongo filter for the session row of `user` holding `token`.
function sessionFilter(user, token) {
	const t = String(token);
	return { user: String(user), $or: [{ token_hash: hashToken(t) }, { token: t }] };
}

// Sessions stay 12 hours after the login; with "keep me logged in" the row stays until the next
// login, and the token itself ends after 24 hours.
const KEEP_LOGGED_IN = [true, 'true']; // rows from before store what the client sent
const KEEP_MS = 12 * 60 * 60 * 1000;

/** Moves old sessions to the history, without keys or tokens. Answers how many. */
async function cleanOldSessions(db, now = Date.now()) {
	const old = { lastlogin: { $lt: new Date(now - KEEP_MS) }, keeploggedin: { $nin: KEEP_LOGGED_IN } };
	const rows = await db.collection('user_login_token').find(old).toArray();
	if (!rows.length) return 0;
	const ids = rows.map((r) => r._id);
	for (const row of rows) {
		delete row._id; // a login reuses its row, so the same one can come here again
		delete row.ppkey;
		delete row.token;
		delete row.token_hash;
	}
	await db.collection('user_login_history').insertMany(rows);
	// only the rows just moved, and not one that logged in again meanwhile
	const gone = await db.collection('user_login_token').deleteMany({ _id: { $in: ids }, ...old });
	return gone.deletedCount;
}

module.exports = { hashToken, sessionFilter, cleanOldSessions, KEEP_LOGGED_IN };
