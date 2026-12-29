// Push tokens of the apps (`user_app_notif_token`, read by utils.sendNotification).
//
// A registration sent with a valid session replaces the token of that user and app, as always. One
// sent without a session (the apps released so far send none) is only ADDED: it never changes or
// removes a row that a session wrote, and at most MAX_UNPROVEN such rows are kept per user, whatever
// app name they give, the oldest going first. Load-time safe.

const COLLECTION = 'user_app_notif_token';
const MAX_UNPROVEN = 20;
const MAX_PUSH = 500; // Firebase refuses more in one call
const MAX_TOKEN = 4096;
const FIELD = /^[A-Za-z0-9 ._:-]{1,100}$/;

/** The fields to store, or null when one is not plain text of a sane length. */
function cleanRegistration(body, isValidName) {
	const b = body || {};
	if (typeof b.token !== 'string' || !b.token || b.token.length > MAX_TOKEN || /\s/.test(b.token)) return null;
	const user = typeof b.user === 'string' ? b.user.trim().toLowerCase() : '';
	if (!isValidName(user) || typeof b.app !== 'string' || !FIELD.test(b.app)) return null;
	const out = { token: b.token, user, app: b.app };
	if (b.webid) {
		if (typeof b.webid !== 'string' || !FIELD.test(b.webid)) return null;
		out.webid = b.webid;
	}
	return out;
}

/** Store a cleaned registration. `proven`: the request carried a session of that user. */
async function register(db, entry, { proven, now = new Date() }) {
	const col = db.collection(COLLECTION);
	const device = { user: entry.user, app: entry.app, webid: entry.webid || { $exists: false } };
	if (proven) {
		await col.replaceOne({ ...device, proven: true }, { ...entry, proven: true, date: now }, { upsert: true });
		// this device's row from before it sent a session would get every message twice
		await col.deleteMany({ user: entry.user, token: entry.token, proven: { $ne: true } });
		return;
	}
	if (await col.findOne({ user: entry.user, token: entry.token, proven: true })) return;
	await col.replaceOne({ ...device, token: entry.token, proven: { $ne: true } }, { ...entry, date: now }, { upsert: true });
	const rows = await col.find({ user: entry.user, proven: { $ne: true } }).sort({ date: -1 }).toArray();
	const extra = rows.slice(MAX_UNPROVEN).map((r) => r._id);
	if (extra.length) await col.deleteMany({ _id: { $in: extra }, proven: { $ne: true } });
}

/** The tokens to push to, from a user's rows: each one once, those a session stored first, then the newest. */
function pushTokens(rows) {
	const time = (r) => +new Date(r.date) || 0;
	const sorted = rows.filter((r) => typeof r.token === 'string' && r.token)
		.sort((a, b) => (b.proven === true) - (a.proven === true) || time(b) - time(a));
	return [...new Set(sorted.map((r) => r.token))].slice(0, MAX_PUSH);
}

module.exports = { cleanRegistration, register, pushTokens, MAX_UNPROVEN, MAX_PUSH };
