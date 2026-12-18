/**
 * Server-side reCAPTCHA verification (Google siteverify), shared by /verifyLoginCaptcha and
 * the promo signup path (signup_with_keys.js).
 *
 * verifyRecaptcha() only calls Google and reports what it said; each caller decides what to
 * accept (the login lets `browser-error` through, promo signups need a score). It never logs
 * and never returns the secret.
 *
 * Load-time safe: no config access at require; the caller passes url, secret and `post`.
 */

'use strict';

const VERIFY_TIMEOUT_MS = 10000;
// sites a signup token may come from (config captcha_hostnames overrides)
const DEFAULT_SIGNUP_HOSTNAMES = ['actifit.io', 'www.actifit.io'];

/**
 * @returns {Promise<{ok: boolean, unreachable?: boolean, data?: object, codes: string[]}>}
 *   ok: Google said success. unreachable: the call itself failed (network, timeout, non-2xx),
 *   so nothing is known about the token. codes: Google's error-codes (never sensitive).
 */
async function verifyRecaptcha({ token, url, secret, post, timeoutMs = VERIFY_TIMEOUT_MS }) {
	if (typeof token !== 'string' || !token) return { ok: false, codes: ['missing-input-response'] };
	if (typeof url !== 'string' || !url || typeof secret !== 'string' || !secret) {
		return { ok: false, unreachable: true, codes: ['not-configured'] };
	}
	let data;
	try {
		const res = await post(url, new URLSearchParams({ secret, response: token }).toString(),
			{ headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: timeoutMs });
		data = res && res.data;
	} catch (err) {
		return { ok: false, unreachable: true, codes: [], error: err && err.message };
	}
	if (!data || typeof data !== 'object') return { ok: false, codes: [] };
	return { ok: data.success === true, data, codes: Array.isArray(data['error-codes']) ? data['error-codes'] : [] };
}

/**
 * Judge a reCAPTCHA v3 result for a free (promo) signup. Fails closed: a missing score, a
 * different action, a token from another site or a score under `minScore` is refused, and so
 * is Google being unreachable.
 * @returns {null | 'captcha_failed' | 'captcha_unavailable'}
 */
function judgeSignupCaptcha(result, { minScore, action = 'signup', hostnames = DEFAULT_SIGNUP_HOSTNAMES }) {
	if (!result || result.unreachable) return 'captcha_unavailable';
	if (!result.ok) return 'captcha_failed';
	const d = result.data || {};
	if (d.action !== undefined && d.action !== action) return 'captcha_failed';
	if (!hostnames.includes(d.hostname)) return 'captcha_failed';
	if (typeof d.score !== 'number' || !(d.score >= minScore)) return 'captcha_failed';
	return null;
}

module.exports = { verifyRecaptcha, judgeSignupCaptcha };
