/**
 * 一个玩家在某个地区服(chn / rus / ger …)的排行。
 *
 * 数据来自两处,按"谁更全"分工:
 * 1. 官方地区排位页 ddnet.org/ranks/<地区>/ —— 最新,但每个榜只有前 500 名;
 * 2. ddquery 的每日快照 —— 全量榜名次,但只有预计算过的地区(目前是 chn),
 *    而且最多比官方页旧一天。
 *
 * 所以先问官方页(前 500 名以内拿到的就是官方正在显示的数字),缺的那几榜再问
 * ddquery。ddquery 不可用时这里只会返回前 500 名里查到的东西,调用方照旧显示
 * "未进前 500 名"。
 */

import { queryLadder } from './ddquery';
import { regionalRanks } from './fetches/ranks';

export type RegionRank = {
	rank: number;
	points: number;
};

/** 键名和官方排位页的 RankInfo['ranks'] 一致(团队榜在 ddquery 里叫 teamrank) */
export type RegionRanks = {
	points?: RegionRank;
	rank?: RegionRank;
	team?: RegionRank;
	yearly?: RegionRank;
	monthly?: RegionRank;
	weekly?: RegionRank;
	/**
	 * 名次是否查全了。
	 * false = 只有官方前 500 名,查不到只能算"未进前 500";
	 * true  = ddquery 给了全量答案,查不到就是真的没上榜(0 分)。
	 */
	complete: boolean;
};

const LADDERS = ['points', 'rank', 'team', 'yearly', 'monthly', 'weekly'] as const;

const pick = (list: { name: string; rank: number; points: number }[], name: string) => {
	const entry = list.find((item) => item.name == name);
	return entry ? { rank: entry.rank, points: entry.points } : undefined;
};

/**
 * @param name 玩家的准确名字(ddquery 和官方页都是大小写敏感匹配)
 * @param region 地区代码,大小写都行;取不到就是 null
 */
export const getRegionRanks = async (
	name: string,
	region: string | null | undefined
): Promise<RegionRanks | null> => {
	const player = name?.trim();
	const slug = region?.trim().toLowerCase();
	if (!player || !slug) return null;

	const result: RegionRanks = { complete: false };

	// 1) 官方地区排位页(整个页面是缓存过的,只有前 500 名)
	try {
		const cache = await regionalRanks(slug);
		if (cache) {
			const { ranks } = (await cache.fetchCache()).result;
			result.points = pick(ranks.points, player);
			result.rank = pick(ranks.rank, player);
			result.team = pick(ranks.team, player);
			result.yearly = pick(ranks.yearly, player);
			result.monthly = pick(ranks.monthly, player);
			result.weekly = pick(ranks.weekly, player);
		}
	} catch (error) {
		console.warn(`[ranks] 地区排位页查询失败(${slug}),先看 ddquery 能不能补`, error);
	}

	// 2) 前 500 名之外的用 ddquery 补(它只有 chn 的全量榜)
	if (LADDERS.some((ladder) => !result[ladder])) {
		const ladders = await queryLadder(player, slug);
		if (ladders) {
			result.complete = true;
			result.points ??= ladders.points;
			result.rank ??= ladders.rank;
			result.team ??= ladders.teamrank;
			result.yearly ??= ladders.yearly;
			result.monthly ??= ladders.monthly;
			result.weekly ??= ladders.weekly;
		}
	}

	return result;
};
