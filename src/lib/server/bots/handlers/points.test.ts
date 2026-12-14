import { beforeEach, describe, expect, mock, test } from 'bun:test';
import * as realDdquery from '$lib/server/ddquery';

// 查分只看名字从哪来, 玩家数据/国服排行/回放都替换成固定结果
let queried: string[] = [];
let lookup: (name: string) => any = (name) => ({
	name,
	points: { points: 1, rank: 2 }
});
/** ddquery 里的国服全量榜(前 500 之外的玩家只有它有) */
let ladders: Record<string, { rank: number; points: number }> | null = null;

mock.module('$lib/server/players', () => ({
	getPlayer: async (name: string) => {
		queried.push(name);
		return lookup(name);
	}
}));

mock.module('$lib/server/fetches/ranks', () => ({
	regionalRanks: async () => null
}));

// 只替换 queryLadder,真实导出原样保留(mock.module 全进程共享,
// 掉了 createLadderQuery 会让 ddquery.test.ts 偶发炸掉)
mock.module('$lib/server/ddquery', () => ({
	...realDdquery,
	queryLadder: async () => ladders
}));

mock.module('$lib/server/fetches/watchable', () => ({
	findPlayerLatestDemo: async () => null
}));

mock.module('$lib/server/filter', () => ({
	allowedText: () => true
}));

const { handlePoints } = await import('./points');

const run = async (options: { args?: string; bind?: string; nickname?: string } = {}) => {
	const replies: string[] = [];
	const user = options.bind
		? ({ uuid: 'u', username: 'qq:u', version: 1, bind_name: options.bind, data: {} } as any)
		: null;

	await handlePoints({
		platform: 'qq',
		uid: 'qq:u',
		user,
		group: 'g',
		permissions: [],
		reply: {
			markdown: (msg: string) => {
				replies.push(msg);
				return {};
			}
		} as any,
		command: '分数',
		args: options.args ?? '',
		mode: 'GROUP',
		nickname: options.nickname,
		fetch: globalThis.fetch
	});

	return replies.join('\n');
};

beforeEach(() => {
	queried = [];
	ladders = null;
	lookup = (name) => ({ name, points: { points: 1, rank: 2 } });
});

describe('handlePoints 默认玩家名', () => {
	test('没写名字也没绑定时用群名片', async () => {
		const reply = await run({ nickname: 'TsFreddie' });

		expect(queried).toEqual(['TsFreddie']);
		expect(reply).toContain('# 🏆 TsFreddie');
	});

	test('绑定名优先于群名片', async () => {
		const reply = await run({ bind: 'Bound', nickname: 'Card' });

		expect(queried).toEqual(['Bound']);
		expect(reply).toContain('# 🏆 Bound');
	});

	test('写了名字时忽略群名片', async () => {
		const reply = await run({ args: 'Explicit', nickname: 'Card' });

		expect(queried).toEqual(['Explicit']);
		expect(reply).toContain('# 🏆 Explicit');
	});

	test('什么都没有时提示用法', async () => {
		const reply = await run();

		expect(queried).toEqual([]);
		expect(reply).toContain('查分');
		expect(reply).toContain('请提供玩家名');
	});

	test('群名片查不到时提示改绑', async () => {
		lookup = () => ({ name: null });
		const reply = await run({ nickname: 'Not a player' });

		expect(queried).toEqual(['Not a player']);
		expect(reply).toContain('群名片');
		expect(reply).toContain('/绑定');
	});

	test('显式名字查不到时保持原来的提示', async () => {
		lookup = () => ({ name: null });
		const reply = await run({ args: 'Not a player', nickname: 'Card' });

		expect(reply).toContain('未找到玩家');
		expect(reply).not.toContain('群名片');
	});
});

describe('handlePoints 国服排位', () => {
	test('不在官方前 500 的国服排位由 ddquery 补上', async () => {
		ladders = {
			points: { rank: 21299, points: 816 },
			rank: { rank: 1096, points: 25 },
			teamrank: { rank: 1507, points: 25 }
		};

		const reply = await run({ args: 'TsFreddie' });

		expect(reply).toContain('国服个人排位');
		expect(reply).toContain('25pts');
		expect(reply).toContain('₁₀₉₆');
		expect(reply).toContain('₁₅₀₇');
	});

	test('ddquery 不可用时和以前一样不显示国服排位', async () => {
		ladders = null;

		const reply = await run({ args: 'TsFreddie' });

		expect(reply).not.toContain('国服个人排位');
	});
});
