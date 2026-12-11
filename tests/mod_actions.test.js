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

	test('unban and verifynewbie', () => {
		expect(m.normalizeAction({ targetAction: 'unban', unbanuser: 'alice.fit' })).toEqual({ action: 'unban', params: { user: 'alice.fit' } });
		expect(m.normalizeAction({ targetAction: 'verifynewbie', account: 'newbie1', verif_link: 'https://x.com/p/1' }))
			.toEqual({ action: 'verifynewbie', params: { user: 'newbie1', verif_link: 'https://x.com/p/1' } });
		expect(m.normalizeAction({ targetAction: 'verifynewbie', account: 'newbie1', verif_link: 'javascript:alert(1)' }).error).toBeTruthy();
		expect(m.normalizeAction({ targetAction: 'verifynewbie', account: 'newbie1', verif_link: 'https://' }).error).toBeTruthy();
	});

	test('reward and free signup stay off; unknown actions are refused', () => {
		expect(m.normalizeAction({ targetAction: 'reward', fullurl: 'https://x/@a/b', power: '100' })).toMatchObject({ disabled: true });
		expect(m.normalizeAction({ targetAction: 'freesignup' })).toMatchObject({ disabled: true });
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
