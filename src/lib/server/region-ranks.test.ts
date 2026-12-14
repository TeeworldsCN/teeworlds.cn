import { beforeEach, describe, expect, mock, test } from 'bun:test';
import * as realDdquery from '$lib/server/ddquery';

// 两个数据源都换成固定结果:官方地区页(只有前 500)和 ddquery(全量)
type OfficialRank = { rank: number; points: number; name: string };

type OfficialLadders = Record<
	'points' | 'rank' | 'team' | 'yearly' | 'monthly' | 'weekly',
	OfficialRank[]
>;

let official: OfficialLadders | null = null;
let officialError: Error | null = null;
let ladders: Record<string, { rank: number; points: number }> | null = null;
let ddqueryCalls: { player: string; variant: string }[] = [];

mock.module('$lib/server/fetches/ranks', () => ({
	regionalRanks: async () => {
		if (officialError) throw officialError;
		if (!official) return null;
		return { fetchCache: async () => ({ result: { ranks: official } }) };
	}
}));

// 只替换 queryLadder,真实导出原样保留:bun 的 mock.module 是整个进程共享的,
// 少了 createLadderQuery 会让同时跑的 ddquery.test.ts 直接炸掉(CI 上偶发)
mock.module('$lib/server/ddquery', () => ({
	...realDdquery,
	queryLadder: async (player: string, variant: string) => {
		ddqueryCalls.push({ player, variant });
		return ladders;
	}
}));

const { getRegionRanks } = await import('./region-ranks');

const entry = (name: string, rank: number, points: number) => ({ name, rank, points });

/** 官方页上只有这些榜有数据(没列出来的榜就是空的) */
const officialRanks = (ladders: Partial<OfficialLadders>): OfficialLadders => ({
	points: [],
	rank: [],
	team: [],
	yearly: [],
	monthly: [],
	weekly: [],
	...ladders
});

beforeEach(() => {
	official = null;
	officialError = null;
	ladders = null;
	ddqueryCalls = [];
});

describe('getRegionRanks', () => {
	test('官方前 500 名里六榜都有的直接用官方的,不去问 ddquery', async () => {
		official = officialRanks({
			points: [entry('TsFreddie', 61, 29345)],
			rank: [entry('TsFreddie', 476, 53)],
			team: [entry('TsFreddie', 1283, 17)],
			yearly: [entry('TsFreddie', 29092, 179)],
			monthly: [entry('TsFreddie', 1234, 45)],
			weekly: [entry('TsFreddie', 567, 12)]
		});
		ladders = { points: { rank: 1, points: 1 } };

		const result = await getRegionRanks('TsFreddie', 'chn');

		expect(result).toEqual({
			points: { rank: 61, points: 29345 },
			rank: { rank: 476, points: 53 },
			team: { rank: 1283, points: 17 },
			yearly: { rank: 29092, points: 179 },
			monthly: { rank: 1234, points: 45 },
			weekly: { rank: 567, points: 12 },
			complete: false
		});
		expect(ddqueryCalls).toEqual([]);
	});

	test('不在前 500 的榜由 ddquery 补全', async () => {
		// 里程榜在官方前 500 里(以官方为准),其它榜不在
		official = officialRanks({ points: [entry('TsFreddie', 61, 29345)] });
		ladders = {
			points: { rank: 21299, points: 816 },
			rank: { rank: 1096, points: 25 },
			teamrank: { rank: 1507, points: 25 }
		};

		const result = await getRegionRanks('TsFreddie', 'chn');

		expect(result).toEqual({
			points: { rank: 61, points: 29345 },
			rank: { rank: 1096, points: 25 },
			team: { rank: 1507, points: 25 },
			complete: true
		});
		expect(ddqueryCalls).toEqual([{ player: 'TsFreddie', variant: 'chn' }]);
	});

	test('ddquery 说玩家没上榜时,complete 为 true(页面显示"未获得")', async () => {
		ladders = {};

		expect(await getRegionRanks('Lao', 'chn')).toEqual({ complete: true });
	});

	test('ddquery 不可用时只留前 500 的数据,回退到"未进前 500"', async () => {
		official = officialRanks({ points: [entry('TsFreddie', 61, 29345)] });
		ladders = null;

		expect(await getRegionRanks('TsFreddie', 'chn')).toEqual({
			points: { rank: 61, points: 29345 },
			complete: false
		});
	});

	test('官方地区页挂了也还能用 ddquery 补', async () => {
		officialError = new Error('ddnet.org timeout');
		ladders = { rank: { rank: 1096, points: 25 } };

		expect(await getRegionRanks('TsFreddie', 'chn')).toEqual({
			rank: { rank: 1096, points: 25 },
			complete: true
		});
	});

	test('没有地区页的地区(或者没名字)返回 null', async () => {
		expect(await getRegionRanks('TsFreddie', null)).toBeNull();
		expect(await getRegionRanks('', 'chn')).toBeNull();
		expect(ddqueryCalls).toEqual([]);
	});

	test('名字大小写敏感:和前 500 对不上就交给 ddquery', async () => {
		official = officialRanks({ points: [entry('TsFreddie', 61, 29345)] });
		ladders = { points: { rank: 21299, points: 816 } };

		const result = await getRegionRanks('tsfreddie', 'chn');

		expect(result).toEqual({ points: { rank: 21299, points: 816 }, complete: true });
	});
});
