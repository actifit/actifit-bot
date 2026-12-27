/**
 * Moderator actions approved with a Keychain signature (mod_actions.js): field checks and
 * the signed message. The routes run end to end in tests/integration/funds-pass-retired.test.js.
 */

const m = require('../mod_actions');

describe('normalizeAction', () => {
	test('ban: account cleaned, length and reason checked', () => {
		expect(m.normalizeAction({ targetAction: 'ban', banuser: ' @Bob ', ban_length: '10000', ban_reason: 'spam bot' }))
			.toEqual({ action: 'ban', params: { user: 'bob', ban_length: '10000', ban_reason: 'spam bot' } });
		for (const bad of [
			{ banuser: 'b', ban_length: '1', ban_reason: 'x' },
			{ banuser: { $ne: 'x' }, ban_length: '1', ban_reason: 'x' },
			{ banuser: 'bob', ban_length: '1d', ban_reason: 'x' },
			{ banuser: 'bob', ban_length: 5, ban_reason: 'x' },
			{ banuser: 'bob', ban_length: '1', ban_reason: '' },
			{ banuser: 'bob', ban_length: '1', ban_reason: 'two\\nlines'.replace('\\n', '\n') },
			{ banuser: 'bob', ban_length: '1', ban_reason: 'x'.repeat(301) },
		]) expect(m.normalizeAction(Object.assign({ targetAction: 'ban' }, bad)).error).toBeTruthy();
	});

	test('ban reasons that would read differently in Keychain are refused', () => {
		for (const r of ['spam\u2028user: carol', 'spam\u202Elol', 'a\u0085b', 'zero\u200bwidth'])
			expect(m.normalizeAction({ targetAction: 'ban', banuser: 'bob', ban_length: '1', ban_reason: r }).error).toBeTruthy();
		expect(m.normalizeAction({ targetAction: 'ban', banuser: 'bob', ban_length: '1', ban_reason: 'Spam, café – 2 posts' }).error).toBeUndefined();
	});

	test('ban reasons collapse runs of spaces; links with a user or password part are refused', () => {
		expect(m.normalizeAction({ targetAction: 'ban', banuser: 'bob', ban_length: '1', ban_reason: 'spam' + ' '.repeat(280) + 'user: carol' }).params.ban_reason).toBe('spam user: carol');
		expect(m.normalizeAction({ targetAction: 'ban', banuser: 'bob', ban_length: '1', ban_reason: 'spam' + '\u3000'.repeat(60) + 'action:\u00a0unban' }).params.ban_reason).toBe('spam action: unban');
		expect(m.normalizeAction({ targetAction: 'verifynewbie', account: 'newbie1', verif_link: 'https://a@evil.com/x' }).error).toBeTruthy();
	});

	test('account names follow Hive rules', () => {
		expect(m.normalizeAction({ targetAction: 'unban', unbanuser: 'ab.cde' }).error).toBeTruthy();
		expect(m.normalizeAction({ targetAction: 'unban', unbanuser: 'abc.def' }).error).toBeUndefined();
	});

	test('freesignup: a wanted account name and an https link', () => {
		expect(m.normalizeAction({ targetAction: 'freesignup', signusername: '@NewGuy', txlink: 'https://x.com/r/1' }))
			.toEqual({ action: 'freesignup', params: { user: 'newguy', txlink: 'https://x.com/r/1' } });
		expect(m.normalizeAction({ targetAction: 'freesignup', signusername: 'newguy', txlink: 'http://x.com' }).error).toBeTruthy();
		expect(m.normalizeAction({ targetAction: 'freesignup', signusername: 'newguy', txlink: 'https://x.com/a\nnonce: 1' }).error).toBeTruthy();
		expect(m.normalizeAction({ targetAction: 'freesignup', signusername: 'a', txlink: 'https://x.com' }).error).toBeTruthy();
		// spaces could wrap in Keychain and pass for another line
		expect(m.normalizeAction({ targetAction: 'freesignup', signusername: 'newguy', txlink: 'https://x.io/a' + ' '.repeat(200) + 'user: bob' }).error).toBeTruthy();
		expect(m.normalizeAction({ targetAction: 'verifynewbie', account: 'newbie1', verif_link: 'https://x.io/a  b' }).error).toBeTruthy();
		expect(m.FREE_SIGNUP_LIMITS.map((l) => l.max)).toEqual([3, 10]);
		expect(m.FREE_SIGNUP_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
	});

	test('unban and verifynewbie', () => {
		expect(m.normalizeAction({ targetAction: 'unban', unbanuser: 'alice.fit' })).toEqual({ action: 'unban', params: { user: 'alice.fit' } });
		expect(m.normalizeAction({ targetAction: 'verifynewbie', account: 'newbie1', verif_link: 'https://x.com/p/1' }))
			.toEqual({ action: 'verifynewbie', params: { user: 'newbie1', verif_link: 'https://x.com/p/1' } });
		expect(m.normalizeAction({ targetAction: 'verifynewbie', account: 'newbie1', verif_link: 'javascript:alert(1)' }).error).toBeTruthy();
		expect(m.normalizeAction({ targetAction: 'verifynewbie', account: 'newbie1', verif_link: 'https://' }).error).toBeTruthy();
	});

	test('reward stays off; unknown actions are refused', () => {
		expect(m.normalizeAction({ targetAction: 'reward', fullurl: 'https://x/@a/b', power: '100' })).toMatchObject({ disabled: true });
		expect(m.normalizeAction({ targetAction: 'freesignup' }).disabled).toBeUndefined();
		for (const a of [undefined, 'delete', ['ban'], { $ne: 1 }]) expect(m.normalizeAction({ targetAction: a }).error).toBe('Unknown action');
		expect(m.normalizeAction(null).error).toBe('Unknown action');
	});
});

describe('actionMessage', () => {
	test('names the site, the moderator, the action, every field and the nonce', () => {
		const msg = m.actionMessage('alice', 'ab'.repeat(32), 'ban', { user: 'bob', ban_reason: 'spam', ban_length: '10' });
		expect(msg).toBe('Moderator action on actifit.io\nmoderator: alice\naction: ban\nban_length: 10\nban_reason: spam\nuser: bob\nnonce: ' + 'ab'.repeat(32));
	});
});

describe('verifyActiveSignature', () => {
	const dhive = require('@hiveio/dhive');
	const active = dhive.PrivateKey.fromSeed('mod-test-active');
	const posting = dhive.PrivateKey.fromSeed('mod-test-posting');
	const pub = (k) => k.createPublic().toString();
	const sign = (k, msg) => k.sign(dhive.cryptoUtils.sha256(Buffer.from(msg, 'utf8'))).toString();
	const acct = { posting: { weight_threshold: 1, key_auths: [[pub(posting), 1]] }, active: { weight_threshold: 1, key_auths: [[pub(active), 1]] } };
	test('only a current active key approves', () => {
		expect(m.verifyActiveSignature(acct, 'msg', sign(active, 'msg'))).toBe(pub(active));
		expect(m.verifyActiveSignature(acct, 'msg', sign(posting, 'msg'))).toBeNull();
		expect(m.verifyActiveSignature(acct, 'other', sign(active, 'msg'))).toBeNull();
		expect(m.verifyActiveSignature({ active: { weight_threshold: 2, key_auths: [[pub(active), 1]] } }, 'msg', sign(active, 'msg'))).toBeNull();
		for (const bad of [undefined, '', 'zz', { a: 1 }]) expect(m.verifyActiveSignature(acct, 'msg', bad)).toBeNull();
	});
	test('a key that is also a posting key does not approve; a negative threshold is treated as 1', () => {
		const shared = { posting: { weight_threshold: 1, key_auths: [[pub(active), 1]] }, active: { weight_threshold: 1, key_auths: [[pub(active), 1]] } };
		expect(m.verifyActiveSignature(shared, 'msg', sign(active, 'msg'))).toBeNull();
		expect(m.verifyActiveSignature({ active: { weight_threshold: -5, key_auths: [[pub(active), 0]] } }, 'msg', sign(active, 'msg'))).toBeNull();
	});
	test('serverKeyChecker knows every key in the config, nested too, and reads config only when used', () => {
		const getConfig = jest.fn(() => ({ active_key: active.toString(), nested: { k: posting.toString() }, other: 'x', n: 5 }));
		const isServerKey = m.serverKeyChecker(getConfig);
		expect(getConfig).not.toHaveBeenCalled();
		expect(isServerKey(pub(active))).toBe(true);
		expect(isServerKey(pub(posting))).toBe(true);
		expect(isServerKey(pub(dhive.PrivateKey.fromSeed('someone-else')))).toBe(false);
		expect(getConfig).toHaveBeenCalledTimes(1);
	});
	test('serverKeyChecker finds keys padded, embedded, or nested deep; a config read error is not cached', () => {
		let deep = { k: ' ' + active.toString() + '\n' };
		for (let i = 0; i < 10; i++) deep = { d: deep };
		const cfg = { deep, list: ['user:' + posting.toString()] };
		cfg.self = cfg; // cycles are fine
		const isServerKey = m.serverKeyChecker(() => cfg);
		expect(isServerKey(pub(active))).toBe(true);
		expect(isServerKey(pub(posting))).toBe(true);
		let calls = 0;
		const flaky = m.serverKeyChecker(() => { if (calls++ === 0) throw new Error('not loaded'); return { k: active.toString() }; });
		expect(() => flaky(pub(active))).toThrow();
		expect(flaky(pub(active))).toBe(true);
	});
	test('serviceAccountChecker: @actifit, @actifit.*, and every account the config acts as', () => {
		const isService = m.serviceAccountChecker(() => ({ account: 'actifit', pay_account: 'Actifit.Pay', signup_account: 'acti.signer', flag_signal_accounts: ['spaminator'], other: 'bob' }));
		for (const n of ['actifit', 'actifit.funds', 'actifit.exchange', 'acti.signer']) expect(isService(n)).toBe(true);
		for (const n of ['mcfarhat', 'actifitfan', 'bob']) expect(isService(n)).toBe(false);
	});
	test('serviceAccountChecker: listed team accounts, any case, nested and listed config accounts', () => {
		const isService = m.serviceAccountChecker(() => ({ arena_test_accounts: ['tester.one'], deep: { escrow_acct: 'escrow1' }, beneficiaries: [{ account: 'benef1', weight: 100 }] }));
		for (const n of ['arabpromovault', 'ArabPromoVault', 'ACTIFIT.PAY', 'tester.one', 'escrow1', 'benef1']) expect(isService(n)).toBe(true);
		expect(isService('mcfarhat')).toBe(false);
	});
});

describe('freesignup perform', () => {
	const makeDb = ({ failCount = false } = {}) => {
		const docs = [];
		const col = {
			insertOne: async (d) => { const _id = 'id' + docs.length; docs.push(Object.assign({ _id }, d)); return { insertedId: _id }; },
			countDocuments: async () => { if (failCount) throw new Error('db down'); return docs.length; },
			updateOne: async (q, u) => { Object.assign(docs.find((d) => d._id === q._id), u.$set); },
			deleteOne: async (q) => { docs.splice(docs.findIndex((d) => d._id === q._id), 1); },
		};
		return { docs, db: { collection: () => col } };
	};
	test('a code is enabled only after the limit check passes', async () => {
		const { docs, db } = makeDb();
		const r = await m.perform(db, 'alice', 'freesignup', { user: 'newguy', txlink: 'https://x.com' }, { auditId: 'a1' });
		expect(r.status).toBe('success');
		expect(docs[0]).toMatchObject({ entries: 1, audit_id: 'a1', referrer_reward: false });
	});
	test('a failure during the limit check leaves no code behind', async () => {
		const { docs, db } = makeDb({ failCount: true });
		await expect(m.perform(db, 'alice', 'freesignup', { user: 'newguy', txlink: 'https://x.com' })).rejects.toThrow('db down');
		expect(docs).toHaveLength(0);
	});
});

describe('unban leaves a security hold in place', () => {
	const { createFakeDb } = require('./helpers/fake_mongo');
	test('a plain ban is lifted, a hold is not', async () => {
		const f = createFakeDb();
		await f.db.collection('banned_accounts').insertMany([
			{ user: 'spam', ban_status: 'active' },
			{ user: 'held', ban_status: 'active', ban_type: 'security_hold' },
		]);
		expect(await m.perform(f.db, 'mod', 'unban', { user: 'spam' })).toEqual({ status: 'success' });
		expect((await m.perform(f.db, 'mod', 'unban', { user: 'held' })).status).toMatch(/security hold/);
		expect(await m.perform(f.db, 'mod', 'unban', { user: 'nobody' })).toEqual({ status: '@nobody was not banned' });
		expect(f.rows('banned_accounts').map((r) => [r.user, r.ban_status])).toEqual([['spam', 'inactive'], ['held', 'active']]);
	});
});
