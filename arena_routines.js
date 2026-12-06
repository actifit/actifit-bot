/**
 * Arena routine content served to web/Android/iOS (Trello #203, epic "Arena
 * Challenge Series").
 *
 * Routine challenges used to ship their moves inside each client (web
 * utils/arenaRoutine.js, Android ArenaRoutine.java, iOS ArenaRoutine.swift), so a
 * new challenge needed three app releases. The content now lives here as reviewed
 * JSON files (arena_routines/<id>.json) and is served by GET /arena/routines/:id;
 * a challenge names its routine with `routine_id`. Changing or adding a routine is
 * a bot deploy, not an app release.
 *
 * Shape (validateRoutine is the contract; tests run it over every file):
 *   { id, version, title, minutes, safety, default_level,
 *     art: { base },                       // move art: <base><key>.svg / .webp / -sm.webp
 *     levels: { easy?, standard, hard? : { moves: [
 *       { key, name, focus, dose: { type: 'reps'|'hold', value, per_side?, sets?, rest_s? }, cues: [..] } ] } },
 *     i18n: { <lang>: { title?, safety?, moves: { <key>: { name?, focus?, cues? } } } } }
 * English is the base text; a client falls back to it for any missing translation.
 * The response adds `art.moves[key] = { still, loop, loop_sm }` for every move, so
 * clients get explicit URLs and the file naming can change server-side.
 *
 * Content only: no scoring, rewards or anything that decides who earns a badge.
 * Load-time safe: requires only fs/path/crypto; files are read lazily and cached.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROUTINES_DIR = path.join(__dirname, 'arena_routines');
const ID_RE = /^[a-z0-9_]{1,60}$/;
const KEY_RE = /^[a-z0-9-]{1,60}$/;
const LEVELS = ['easy', 'standard', 'hard'];
const DOSE_TYPES = ['reps', 'hold'];
const LANG_RE = /^[a-z]{2}(-[A-Za-z]{2})?$/;

const str = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const posInt = (v, max) => Number.isInteger(v) && v > 0 && v <= max;

function validateMove(m, where, errors) {
	if (!m || typeof m !== 'object') { errors.push(`${where}: move must be an object`); return; }
	if (!(typeof m.key === 'string' && KEY_RE.test(m.key))) errors.push(`${where}: key must match ${KEY_RE}`);
	if (!str(m.name, 80)) errors.push(`${where}: name is required (max 80)`);
	if (m.focus !== undefined && !str(m.focus, 80)) errors.push(`${where}: focus max 80`);
	const d = m.dose;
	if (!d || !DOSE_TYPES.includes(d.type)) errors.push(`${where}: dose.type must be ${DOSE_TYPES.join('|')}`);
	else {
		// reps: up to 200; hold: seconds, up to 10 minutes.
		if (!posInt(d.value, d.type === 'hold' ? 600 : 200)) errors.push(`${where}: dose.value must be a positive whole number`);
		if (d.per_side !== undefined && typeof d.per_side !== 'boolean') errors.push(`${where}: dose.per_side must be true/false`);
		if (d.sets !== undefined && !posInt(d.sets, 20)) errors.push(`${where}: dose.sets must be 1-20`);
		if (d.rest_s !== undefined && !(Number.isInteger(d.rest_s) && d.rest_s >= 0 && d.rest_s <= 600)) errors.push(`${where}: dose.rest_s must be 0-600`);
	}
	if (!Array.isArray(m.cues) || m.cues.length > 8 || !m.cues.every((c) => str(c, 200))) errors.push(`${where}: cues must be up to 8 strings (max 200)`);
}

/** Check one routine document. Returns { valid, errors }. Pure. */
function validateRoutine(r) {
	const errors = [];
	if (!r || typeof r !== 'object') return { valid: false, errors: ['routine must be an object'] };
	if (!(typeof r.id === 'string' && ID_RE.test(r.id))) errors.push(`id must match ${ID_RE}`);
	if (!posInt(r.version, 1e6)) errors.push('version must be a positive whole number');
	if (!str(r.title, 120)) errors.push('title is required (max 120)');
	if (!posInt(r.minutes, 180)) errors.push('minutes must be 1-180');
	if (r.safety !== undefined && !str(r.safety, 500)) errors.push('safety max 500');
	if (!r.art || !(typeof r.art.base === 'string' && /^https:\/\/[^\s]+\/$/.test(r.art.base))) errors.push('art.base must be an https URL ending in /');
	const levels = r.levels && typeof r.levels === 'object' ? r.levels : {};
	const names = Object.keys(levels);
	if (!names.length) errors.push('at least one level is required');
	for (const n of names) {
		if (!LEVELS.includes(n)) { errors.push(`unknown level "${n}" (allowed: ${LEVELS.join(', ')})`); continue; }
		const moves = levels[n] && levels[n].moves;
		if (!Array.isArray(moves) || !moves.length || moves.length > 20) { errors.push(`levels.${n}.moves must hold 1-20 moves`); continue; }
		moves.forEach((m, i) => validateMove(m, `levels.${n}.moves[${i}]`, errors));
		const keys = moves.map((m) => m && m.key);
		if (new Set(keys).size !== keys.length) errors.push(`levels.${n}: move keys must be unique`);
	}
	if (!names.includes(r.default_level)) errors.push('default_level must name one of the levels');
	if (r.i18n !== undefined) {
		if (!r.i18n || typeof r.i18n !== 'object' || Array.isArray(r.i18n)) errors.push('i18n must be an object');
		else {
			for (const [lang, t] of Object.entries(r.i18n)) {
				if (!LANG_RE.test(lang)) { errors.push(`i18n: bad language code "${lang}"`); continue; }
				if (!t || typeof t !== 'object') { errors.push(`i18n.${lang} must be an object`); continue; }
				if (t.title !== undefined && !str(t.title, 120)) errors.push(`i18n.${lang}.title max 120`);
				if (t.safety !== undefined && !str(t.safety, 500)) errors.push(`i18n.${lang}.safety max 500`);
				for (const [k, mt] of Object.entries(t.moves || {})) {
					if (!mt || typeof mt !== 'object') { errors.push(`i18n.${lang}.moves.${k} must be an object`); continue; }
					if (mt.name !== undefined && !str(mt.name, 80)) errors.push(`i18n.${lang}.moves.${k}.name max 80`);
					if (mt.focus !== undefined && !str(mt.focus, 80)) errors.push(`i18n.${lang}.moves.${k}.focus max 80`);
					if (mt.cues !== undefined && !(Array.isArray(mt.cues) && mt.cues.length <= 8 && mt.cues.every((c) => str(c, 200)))) errors.push(`i18n.${lang}.moves.${k}.cues must be up to 8 strings`);
				}
			}
		}
	}
	return { valid: errors.length === 0, errors };
}

/** The routine as served: explicit art URLs for every move. Pure. */
function servedRoutine(r) {
	const moves = {};
	for (const lvl of Object.values(r.levels)) {
		for (const m of lvl.moves) {
			moves[m.key] = { still: r.art.base + m.key + '.svg', loop: r.art.base + m.key + '.webp', loop_sm: r.art.base + m.key + '-sm.webp' };
		}
	}
	return { ...r, art: { base: r.art.base, moves }, i18n: r.i18n || {} };
}

let cache = null;
let problemsLogged = false;

/** Read and validate every routine file. An invalid file is skipped and reported
 *  (never served half-checked); the tests fail on any invalid file. */
function loadAll(dir = ROUTINES_DIR) {
	const routines = new Map();
	const problems = [];
	let files = [];
	let readable = true;
	try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch (e) { readable = false; problems.push(`cannot read ${dir}: ${e.message}`); }
	for (const f of files) {
		let r;
		try { r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { problems.push(`${f}: ${e.message}`); continue; }
		const v = validateRoutine(r);
		if (!v.valid) { problems.push(`${f}: ${v.errors.join('; ')}`); continue; }
		if (f !== r.id + '.json') { problems.push(`${f}: file name must be ${r.id}.json`); continue; }
		const body = servedRoutine(r);
		const etag = '"' + crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16) + '"';
		routines.set(r.id, { body, etag });
	}
	return { routines, problems, readable };
}

/** The served routine for `id` ({ body, etag }), or null. Cached after first read. */
function getRoutine(id) {
	if (typeof id !== 'string' || !ID_RE.test(id)) return null;
	if (!cache) {
		const loaded = loadAll();
		if (problemsLogged === false && loaded.problems.length) { problemsLogged = true; console.error('arena_routines: ' + loaded.problems.join(' | ')); }
		// A failed directory read (e.g. EMFILE) is retried on the next request rather
		// than cached as "no routines" until the next restart.
		if (!loaded.readable) return null;
		cache = loaded;
	}
	return cache.routines.get(id) || null;
}

/** True when a routine file exists for `id` (used to validate challenge ops). */
function hasRoutine(id) {
	return !!getRoutine(id);
}

module.exports = { ROUTINES_DIR, ID_RE, LEVELS, validateRoutine, servedRoutine, loadAll, getRoutine, hasRoutine };
