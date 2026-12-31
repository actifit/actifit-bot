// An in-memory stand-in for the MongoDB driver's Db, enough for the gadget order paths: filters
// with $or/$and/$exists/$ne/$in/$lt/$lte/$gt/$gte and dotted paths, the update operators the code
// uses, duplicate _id errors (11000) and findOneAndUpdate with includeResultMetadata like driver 5.
// `failOn(collection, op, n)` makes the n-th call (1-based) of that op throw, as a dropped database
// would; `failNext(collection, op)` the next one.
const { ObjectId } = require('mongodb');

const same = (a, b) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : String(a) === String(b));
const num = (v) => (v instanceof Date ? v.getTime() : v);
const cmp = (a, b) => (typeof a === 'string' && typeof b === 'string' ? (a < b ? -1 : a > b ? 1 : 0) : num(a) - num(b));

function get(doc, path) {
	return path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), doc);
}

function matchValue(v, cond) {
	if (cond && typeof cond === 'object' && !(cond instanceof ObjectId) && !(cond instanceof Date) && !Array.isArray(cond)
		&& Object.keys(cond).some((k) => k[0] === '$')) {
		return Object.entries(cond).every(([op, x]) => {
			switch (op) {
			case '$exists': return (v !== undefined) === !!x;
			case '$ne': return Array.isArray(v) ? !v.some((e) => same(e, x)) : !(v !== undefined && same(v, x));
			case '$nin': return !matchValue(v, { $in: x });
			case '$in': return x.some((e) => (Array.isArray(v) ? v.some((y) => same(y, e)) : v !== undefined && same(v, e)));
			case '$lt': return v !== undefined && cmp(v, x) < 0;
			case '$lte': return v !== undefined && cmp(v, x) <= 0;
			case '$gt': return v !== undefined && cmp(v, x) > 0;
			case '$gte': return v !== undefined && cmp(v, x) >= 0;
			default: return false;
			}
		});
	}
	if (Array.isArray(v) && !Array.isArray(cond)) return v.some((e) => same(e, cond));
	return v !== undefined && same(v, cond);
}

function matches(doc, filter = {}) {
	return Object.entries(filter).every(([f, cond]) => {
		if (f === '$or') return cond.some((alt) => matches(doc, alt));
		if (f === '$and') return cond.every((alt) => matches(doc, alt));
		return matchValue(get(doc, f), cond);
	});
}

function apply(doc, update, inserting) {
	Object.assign(doc, update.$set || {});
	if (inserting) Object.assign(doc, update.$setOnInsert || {});
	for (const f of Object.keys(update.$unset || {})) delete doc[f];
	for (const [f, n] of Object.entries(update.$inc || {})) doc[f] = (Number(doc[f]) || 0) + n;
	for (const [f, v] of Object.entries(update.$addToSet || {})) {
		doc[f] = doc[f] || [];
		if (!doc[f].some((e) => same(e, v))) doc[f].push(v);
	}
	for (const [f, v] of Object.entries(update.$push || {})) (doc[f] = doc[f] || []).push(v);
}

function seedFromFilter(filter) {
	const d = {};
	for (const [f, v] of Object.entries(filter || {})) {
		if (f[0] !== '$' && !(v && typeof v === 'object' && !(v instanceof ObjectId) && !(v instanceof Date) && Object.keys(v).some((k) => k[0] === '$'))) d[f] = v;
	}
	return d;
}

function cursor(rows, projection) {
	let list = rows.slice();
	const c = {
		sort: (spec) => {
			const [[f, dir]] = Object.entries(spec || { _id: 1 });
			list.sort((a, b) => dir * (cmp(get(a, f), get(b, f)) || 0));
			return c;
		},
		limit: (n) => { if (n) list = list.slice(0, n); return c; },
		skip: (n) => { list = list.slice(n); return c; },
		project: () => c,
		toArray: async () => list.map((d) => {
			const c2 = { ...d };
			for (const [f, v] of Object.entries(projection || {})) if (v === 0) delete c2[f];
			return c2;
		}),
	};
	return c;
}

function createFakeDb() {
	const data = {};
	const fails = [];
	const calls = {};
	const rows = (name) => (data[name] = data[name] || []);
	function maybeFail(name, op) {
		const k = name + '.' + op;
		calls[k] = (calls[k] || 0) + 1;
		const i = fails.findIndex((f) => f.k === k && (f.n === calls[k] || f.n === 'next'));
		if (i !== -1) {
			fails.splice(i, 1);
			throw new Error('connection reset');
		}
	}
	function insert(name, doc) {
		if (doc._id === undefined) doc._id = new ObjectId();
		if (rows(name).some((r) => same(r._id, doc._id))) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
		rows(name).push({ ...doc });
		return doc._id;
	}
	const collections = {};
	const indexes = {};
	function collection(name) {
		if (collections[name]) return collections[name];
		collections[name] = {
			find: (filter, opts = {}) => { maybeFail(name, 'find'); return cursor(rows(name).filter((r) => matches(r, filter)), opts.projection); },
			findOne: async (filter) => {
				maybeFail(name, 'findOne');
				const d = rows(name).find((r) => matches(r, filter));
				return d ? { ...d } : null;
			},
			insertOne: async (doc) => { maybeFail(name, 'insertOne'); return { insertedId: insert(name, doc) }; },
			insertMany: async (docs) => { maybeFail(name, 'insertMany'); docs.forEach((d) => insert(name, d)); return { insertedCount: docs.length }; },
			updateOne: async (filter, update, opts = {}) => {
				maybeFail(name, 'updateOne');
				const d = rows(name).find((r) => matches(r, filter));
				if (d) {
					const before = JSON.stringify(d);
					apply(d, update, false);
					return { matchedCount: 1, modifiedCount: JSON.stringify(d) === before ? 0 : 1 };
				}
				if (opts.upsert) {
					const doc = seedFromFilter(filter);
					apply(doc, update, true);
					return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: insert(name, doc) };
				}
				return { matchedCount: 0, modifiedCount: 0 };
			},
			replaceOne: async (filter, doc, opts = {}) => {
				maybeFail(name, 'replaceOne');
				const i = rows(name).findIndex((r) => matches(r, filter));
				if (i >= 0) { rows(name)[i] = { ...doc, _id: rows(name)[i]._id }; return { matchedCount: 1, modifiedCount: 1 }; }
				if (opts.upsert) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: insert(name, { ...doc }) };
				return { matchedCount: 0, modifiedCount: 0 };
			},
			updateMany: async (filter, update) => {
				maybeFail(name, 'updateMany');
				const hit = rows(name).filter((r) => matches(r, filter));
				hit.forEach((d) => apply(d, update, false));
				return { matchedCount: hit.length, modifiedCount: hit.length };
			},
			findOneAndUpdate: async (filter, update, opts = {}) => {
				maybeFail(name, 'findOneAndUpdate');
				const d = rows(name).find((r) => matches(r, filter));
				let doc = null;
				if (d) {
					const before = { ...d };
					apply(d, update, false);
					doc = opts.returnDocument === 'after' ? { ...d } : before;
				}
				return opts.includeResultMetadata === false ? doc : { value: doc, ok: 1 };
			},
			deleteOne: async (filter) => {
				const i = rows(name).findIndex((r) => matches(r, filter));
				if (i !== -1) rows(name).splice(i, 1);
				return { deletedCount: i === -1 ? 0 : 1 };
			},
			deleteMany: async (filter) => {
				const keep = rows(name).filter((r) => !matches(r, filter));
				const n = rows(name).length - keep.length;
				data[name] = keep;
				return { deletedCount: n };
			},
			countDocuments: async (filter) => rows(name).filter((r) => matches(r, filter)).length,
			distinct: async (f, filter) => [...new Set(rows(name).filter((r) => matches(r, filter)).map((r) => get(r, f)))],
			aggregate: () => cursor([]),
			createIndex: async (spec, opts = {}) => {
				maybeFail(name, 'createIndex');
				(indexes[name] = indexes[name] || []).push({ spec, ...opts });
				return opts.name || 'ok';
			},
			createIndexes: async () => ['ok'],
			indexes: async () => [],
		};
		return collections[name];
	}
	return {
		db: { collection, command: async () => ({ ok: 1 }) },
		rows,
		indexes: (name) => indexes[name] || [],
		failOn: (name, op, n) => fails.push({ k: name + '.' + op, n }),
		failNext: (name, op) => fails.push({ k: name + '.' + op, n: 'next' }),
		reset: () => { for (const k of Object.keys(data)) delete data[k]; fails.length = 0; for (const k of Object.keys(calls)) delete calls[k]; },
	};
}

module.exports = { createFakeDb };
