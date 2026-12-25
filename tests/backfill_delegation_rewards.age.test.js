/**
 * Age assurance (18+): scripts/backfill_delegation_rewards.js --apply records the day's held
 * items before it writes the rows (as the daily job does), and a failed hold stops the day
 * before anything is paid. The delegations module and the DB are stubbed; nothing real runs.
 */

const runScript = async ({ argv, holdFails = false }) => {
	jest.resetModules();
	const order = [];
	const held = [{ id: 'delegation_reward:HIVE:2026-11-03:kid', user: 'kid', amount: 4 }];
	const d = {
		connectRewardsDb: jest.fn(async () => ({ collection: () => ({ countDocuments: async () => 0 }) })),
		updateProperties: jest.fn(async () => {}),
		processDelegations: jest.fn(async () => {}),
		computeDelegationRewards: jest.fn(async () => ({ rows: [{ user: 'alice', token_count: 10 }], total: 10, maxTotal: 100, skipped: [], capped: [], held })),
		upsertRewardTransaction: jest.fn(async (r) => { order.push('row:' + r.user); }),
		updateUserTokens: jest.fn(async () => { order.push('balances'); }),
	};
	jest.doMock('../delegations', () => d);
	jest.doMock('../utils', () => ({ getConfig: () => ({ account: 'actifit' }) }));
	const holdReward = jest.fn(async (db, item) => {
		order.push('hold:' + item.id);
		if (holdFails) throw new Error('db down');
		return true;
	});
	jest.doMock('../age_gate', () => ({ holdReward }));
	const exited = new Promise((resolve) => {
		jest.spyOn(process, 'exit').mockImplementation((code) => { resolve(code); });
	});
	const logs = [];
	jest.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));
	jest.spyOn(console, 'error').mockImplementation((m) => logs.push(String(m)));
	const prevArgv = process.argv;
	process.argv = ['node', 'backfill_delegation_rewards.js', ...argv];
	try {
		require('../scripts/backfill_delegation_rewards');
		const code = await exited;
		return { code, order, logs, holdReward, d };
	} finally {
		process.argv = prevArgv;
		jest.restoreAllMocks();
	}
};

describe('backfill_delegation_rewards.js: held items (18+)', () => {
	beforeEach(() => {
		jest.useFakeTimers({ now: new Date('2026-11-05T12:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] });
	});
	afterEach(() => { jest.useRealTimers(); });

	test('--apply: the held item is recorded before the rows are written', async () => {
		const r = await runScript({ argv: ['--from', '2026-11-03', '--to', '2026-11-03', '--apply'] });
		expect(r.code).toBe(0);
		expect(r.order).toEqual(['hold:delegation_reward:HIVE:2026-11-03:kid', 'row:alice', 'balances']);
		expect(r.logs.join('\n')).toMatch(/held 1/);
	});

	test('a failed hold stops the day before any row is written', async () => {
		const r = await runScript({ argv: ['--from', '2026-11-03', '--to', '2026-11-03', '--apply'], holdFails: true });
		expect(r.code).toBe(1);
		expect(r.order).toEqual(['hold:delegation_reward:HIVE:2026-11-03:kid']);
		expect(r.d.upsertRewardTransaction).not.toHaveBeenCalled();
	});

	test('dry run: nothing held, nothing written', async () => {
		const r = await runScript({ argv: ['--from', '2026-11-03', '--to', '2026-11-03'] });
		expect(r.code).toBe(0);
		expect(r.holdReward).not.toHaveBeenCalled();
		expect(r.order).toEqual([]);
		expect(r.logs.join('\n')).toMatch(/held 1 .*\[dry run\]/);
	});
});
