/**
 * Where people stop on the way through a campaign link (POST /app/signupStep): one counter per
 * campaign code, UTC day and step in `signup_steps`. Counts page visits, not people: nothing
 * about the visitor (address, browser, name) is stored or logged. The numbers come from the
 * visitor's page, so they are a picture of the traffic; real signups are in the claims.
 */
'use strict';

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_DAYS = 120;
const COLLECTION = 'signup_steps';
const CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CODE_CACHE_MS = 60 * 1000;
const MAX_CACHED = 200;

// in the order a visitor meets them; stop_* are refusals on the way
const STEPS = ['challenge', 'form', 'name', 'submit', 'stop_details', 'stop_captcha', 'stop_limit', 'stop_other', 'created', 'saved', 'continue'];

function createSignupSteps({ getDb, now = Date.now }) {
	const known = new Map(); // code -> { until, campaign | null }

	/** The code's campaign name, or null when it is not a campaign code. */
	async function campaignOf(code) {
		const hit = known.get(code);
		if (hit && hit.until > now()) return hit.campaign;
		const promo = await getDb().collection('signup_promo_codes').findOne({ code, source: 'campaign' }, { projection: { campaign: 1 } });
		const campaign = promo ? String(promo.campaign || '') : null;
		if (known.size >= MAX_CACHED) known.clear();
		known.set(code, { until: now() + CODE_CACHE_MS, campaign });
		return campaign;
	}

	/** Resolves true when the step was counted. */
	async function count(body) {
		const { code, step } = body || {};
		if (typeof code !== 'string' || !CODE_RE.test(code) || !STEPS.includes(step)) return false;
		const campaign = await campaignOf(code);
		if (campaign === null) return false;
		const day = new Date(now()).toISOString().slice(0, 10);
		await getDb().collection(COLLECTION).updateOne({ _id: day + '|' + code },
			{ $inc: { ['steps.' + step]: 1 }, $setOnInsert: { day, code, campaign, expires_at: new Date(now() + KEEP_DAYS * DAY_MS) } },
			{ upsert: true });
		return true;
	}

	return { count };
}

/** Per day and code, every step with its count (0 when nobody got there), oldest day first. */
async function stepsReport(db, { since, campaign }) {
	const q = { day: { $gte: since.toISOString().slice(0, 10) } };
	if (campaign) q.campaign = campaign;
	const docs = await db.collection(COLLECTION).find(q).sort({ _id: 1 }).toArray();
	return docs.map((d) => Object.assign({ day: d.day, campaign: d.campaign, code: d.code },
		...STEPS.map((s) => ({ [s]: (d.steps && d.steps[s]) || 0 }))));
}

async function ensureStepIndexes(db, log = () => {}) {
	try {
		await db.collection(COLLECTION).createIndex({ expires_at: 1 }, { expireAfterSeconds: 0, name: 'signup_steps_ttl' });
	} catch (err) {
		log('signup steps index setup failed: ' + (err && err.message));
	}
}

module.exports = { createSignupSteps, stepsReport, ensureStepIndexes, STEPS, COLLECTION };
