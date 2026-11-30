import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getRegionRanks } from '$lib/server/region-ranks';

/**
 * 某个玩家在地区服各榜的名次:官方排位页的前 500 名 + ddquery 补的全量名次。
 *
 * 排位页(/ddnet/players?server=chn)的搜索是在页面 HTML 那 500 行里过滤的,
 * 前 500 名之外的人只能靠这个接口补上。
 */
export const GET: RequestHandler = async ({ url, setHeaders }) => {
	const name = url.searchParams.get('name')?.trim();
	const region = url.searchParams.get('region')?.trim();
	if (!name || !region) return error(400);

	const ranks = await getRegionRanks(name, region);
	if (!ranks) return error(404);

	setHeaders({
		'cache-control': 'public, max-age=600'
	});
	return json({ ...ranks, name, region: region.toUpperCase() });
};
