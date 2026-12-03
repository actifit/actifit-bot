/**
 * /phishingAccounts: @hiveio's public blacklist (phishing spreaders), read from Hive at most
 * every 10 minutes and served from memory. It fails open: when Hive cannot be reached, the
 * last good copy (or an empty list) is served, never an error.
 */
const { registerPhishingAccountsRoute, _test } = require('../phishing_accounts');

const { handler, currentAccounts, refreshIfDue, reset, setPost, constants } = _test;
const NODES = ['https://hiveapi.actifit.io', 'https://api.hive.blog'];

function fakeHive(result, { failNodes = [] } = {}) {
	const calls = [];
	setPost(async (url, body) => {
		calls.push({ url, body });
		if (failNodes.includes(url)) throw new Error('down');
		return { data: { result } };
	});
	return calls;
}

const names = (...n) => n.map((name) => ({ name, blacklist_description: '<script>x</script>', muted_list_description: '' }));

function fakeRes() {
	const res = { headers: {}, body: undefined };
	res.set = (k, v) => { res.headers[k.toLowerCase()] = v; return res; };
	res.send = (b) => { res.body = b; return res; };
	return res;
}

beforeEach(() => reset());
afterEach(() => jest.restoreAllMocks());

describe('phishing accounts list', () => {
	test('asks the bridge for the @hiveio blacklist', async () => {
		const calls = fakeHive(names('hive.airdrop'));
		expect(await currentAccounts(1000)).toEqual(['hive.airdrop']);
		expect(calls[0].url).toBe(NODES[0]);
		expect(calls[0].body).toMatchObject({ method: 'bridge.get_follow_list', params: { observer: constants.OBSERVER, follow_type: 'blacklisted' } });
	});

	test('keeps only valid, distinct account names and nothing else from the list', async () => {
		fakeHive([...names('hive.notice', 'Bad<Name>', 'a', 'hive.notice', 'x'.repeat(17)), null, 'string', { name: 42 }, ...names('karenb54')]);
		expect(await currentAccounts(1000)).toEqual(['hive.notice', 'karenb54']);
	});

	test('requests arriving together share one Hive call', async () => {
		const calls = fakeHive(names('hive.airdrop'));
		const [a, b, c] = await Promise.all([currentAccounts(1000), currentAccounts(1000), currentAccounts(1000)]);
		expect([a, b, c]).toEqual([['hive.airdrop'], ['hive.airdrop'], ['hive.airdrop']]);
		expect(calls.length).toBe(1);
	});

	test('tries the second node when the first fails', async () => {
		const calls = fakeHive(names('airdrop-notice'), { failNodes: [NODES[0]] });
		expect(await currentAccounts(1000)).toEqual(['airdrop-notice']);
		expect(calls.map((c) => c.url)).toEqual(NODES);
	});

	test('reads Hive at most once per 10 minutes', async () => {
		const calls = fakeHive(names('hive.airdrop'));
		const t0 = Date.now();
		await refreshIfDue(t0);
		expect(refreshIfDue(t0 + constants.TTL_MS - 1)).toBeNull();
		await refreshIfDue(t0 + constants.TTL_MS + 1);
		expect(calls.length).toBe(2);
	});

	test('waits a minute before retrying a failed refresh', async () => {
		jest.spyOn(console, 'log').mockImplementation(() => {});
		const calls = fakeHive([], { failNodes: NODES });
		const t0 = Date.now();
		await refreshIfDue(t0);
		expect(refreshIfDue(t0 + constants.RETRY_MS - 1)).toBeNull();
		await refreshIfDue(t0 + constants.RETRY_MS + 1);
		expect(calls.length).toBe(4); // two nodes, twice
	});

	test('keeps the last good copy when a later refresh fails', async () => {
		jest.spyOn(console, 'log').mockImplementation(() => {});
		fakeHive(names('hive.airdrop'));
		const t0 = Date.now();
		await refreshIfDue(t0);
		fakeHive([], { failNodes: NODES });
		await refreshIfDue(t0 + constants.TTL_MS + 1);
		expect(await currentAccounts(0)).toEqual(['hive.airdrop']);
	});

	test('does not wait past its budget for a slow node', async () => {
		setPost(() => new Promise(() => {})); // never answers
		const started = Date.now();
		expect(await currentAccounts(50)).toEqual([]);
		expect(Date.now() - started).toBeLessThan(1000);
	});

	test('never makes a request wait for a routine refresh once a list is loaded', async () => {
		fakeHive(names('hive.airdrop'));
		await refreshIfDue(Date.now() - constants.TTL_MS - 1); // loaded long ago: a refresh is now due
		setPost(() => new Promise(() => {})); // the refresh hangs
		const started = Date.now();
		expect(await currentAccounts(5000)).toEqual(['hive.airdrop']);
		expect(Date.now() - started).toBeLessThan(200);
	});
});

describe('isPhishingAccount (the bot\'s own check, used for notifications)', () => {
	const { isPhishingAccount } = require('../phishing_accounts');

	test('answers from the same copy the route serves, whatever the name\'s case or "@"', async () => {
		const calls = fakeHive(names('hive.airdrop'));
		await currentAccounts(1000);
		expect(isPhishingAccount('hive.airdrop')).toBe(true);
		expect(isPhishingAccount('@Hive.Airdrop ')).toBe(true);
		expect(isPhishingAccount('alice')).toBe(false);
		expect(calls.length).toBe(1); // no second fetch
	});

	test('fails open, without waiting, before the list is loaded, and starts the load', async () => {
		const calls = fakeHive(names('hive.airdrop'));
		expect(isPhishingAccount('hive.airdrop')).toBe(false);
		expect(calls.length).toBe(1);
		await refreshIfDue(); // the load it started
		expect(isPhishingAccount('hive.airdrop')).toBe(true);
	});

	test('fails open while Hive is down and nothing was loaded', async () => {
		jest.spyOn(console, 'log').mockImplementation(() => {});
		fakeHive([], { failNodes: NODES });
		isPhishingAccount('hive.airdrop');
		await refreshIfDue();
		expect(isPhishingAccount('hive.airdrop')).toBe(false);
	});

	test.each([undefined, null, 42, {}])('a missing or odd name (%p) is not listed', (v) => {
		fakeHive([]);
		expect(isPhishingAccount(v)).toBe(false);
	});
});

describe('GET /phishingAccounts', () => {
	test('serves the names as JSON, cacheable for 5 minutes', async () => {
		fakeHive(names('hive.airdrop', 'hive.notice'));
		const res = fakeRes();
		await handler({ method: 'GET' }, res);
		expect(res.headers['cache-control']).toBe('public, max-age=300');
		expect(res.body).toEqual({ accounts: ['hive.airdrop', 'hive.notice'] });
		expect(JSON.stringify(res.body)).not.toMatch(/script/); // descriptions are never passed on
	});

	test('answers with an empty, uncached list when Hive is down', async () => {
		jest.spyOn(console, 'log').mockImplementation(() => {});
		fakeHive([], { failNodes: NODES });
		const res = fakeRes();
		await handler({ method: 'GET' }, res);
		expect(res.body).toEqual({ accounts: [] });
		expect(res.headers['cache-control']).toBe('no-store');
	});

	test('registers a GET route, behind the limiter when one is given', () => {
		const app = { get: jest.fn() };
		const limiter = () => {};
		registerPhishingAccountsRoute(app, { limiter });
		expect(app.get).toHaveBeenCalledWith('/phishingAccounts', limiter, handler);
		registerPhishingAccountsRoute(app);
		expect(app.get).toHaveBeenLastCalledWith('/phishingAccounts', handler);
	});
});
