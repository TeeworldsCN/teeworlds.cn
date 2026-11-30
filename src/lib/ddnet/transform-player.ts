/**
 * Client-side transform: converts raw API response {player, skin}
 * into the shape expected by +page.svelte.
 *
 * Extracted from the old +page.ts (SSR data transform).
 */
/** 排位记录卡片要用的一条(服务端算好名次/排序/回放,见 /api/player-detail/[name]) */
export type RankRecord = {
	map: string;
	type: string;
	points: number;
	/** min(个人名次, 团队名次) */
	rank: number;
	kind: 'solo' | 'team';
	personal: number | null;
	team: number | null;
	time: number | null;
	demo: { uuid: string; time: number; kind: string; names?: string[] } | null;
};

export function transformPlayerData(data: { player: any; skin: any; top_ranks?: RankRecord[] }) {
	const player = data.player;

	const last_finish = player.last_finishes[0] || {
		timestamp: 0,
		map: '',
		time: 0,
		country: '',
		type: ''
	};

	let types = Object.keys(player.types);
	types.unshift('points');

	let points = {
		type: 'points',
		rank: player.points.rank,
		points: 0,
		total_points: 0,
		finishes: 0,
		total_map: 0
	};

	// setup stats
	let stats = types
		.filter((type: string) => type != 'Fun')
		.map((type: string) => {
			if (type == 'points') return points;
			const data = player.types[type];
			const result = {
				type,
				rank: data.points.rank,
				points: data.points.points || 0,
				total_points: data.points.total,
				finishes: Object.entries(data.maps as Record<string, any>).filter(
					([_, map]) => map.finishes
				).length,
				total_map: Object.keys(data.maps).length
			};

			points.points += result.points;
			points.total_points += result.total_points;
			points.finishes += result.finishes;
			points.total_map += result.total_map;
			return result;
		});

	let statsCols = [
		stats.slice(0, Math.ceil(stats.length / 2)),
		stats.slice(Math.ceil(stats.length / 2))
	];

	// setup ranks
	// 地区服的三张卡片可以在「常玩服 / 国服」之间切换(页头的开关),所以每条里
	// 都带了国服那份数据。complete: 那个地区榜是否查全了 —— 查全了还说查不到,
	// 就是真的没上榜(显示"未获得"而不是"未进前 500 名")。
	type RegionPayload = {
		region: string;
		points?: { rank: number; points: number };
		rank?: { rank: number; points: number };
		team?: { rank: number; points: number };
		complete: boolean;
	};
	const serverRanks = player.server_ranks as RegionPayload | undefined;
	const chnRanks = player.chn_ranks as RegionPayload | undefined;
	const regionRank = (icon: string, name: string, kind: 'points' | 'rank' | 'team') => ({
		icon,
		name,
		region: serverRanks?.region || player.favorite_server?.server,
		rank: serverRanks?.[kind] || {},
		complete: !!serverRanks?.complete,
		chn: chnRanks
			? {
					region: chnRanks.region,
					rank: chnRanks[kind] || {},
					complete: !!chnRanks.complete
				}
			: undefined
	});

	let ranks: {
		icon: string;
		name: string;
		region?: string;
		complete?: boolean;
		chn?: {
			region: string;
			rank: { points?: number; rank?: number | null; pending?: number };
			complete: boolean;
		};
		rank: {
			points?: number;
			rank?: number | null;
			pending?: number;
		};
	}[] = [
		{ icon: '🌎', name: '里程', rank: { ...player.points, pending: player.pending_points } },
		{ icon: '👥', name: '团队排位分', rank: player.team_rank },
		{ icon: '👤', name: '个人排位分', rank: player.rank },
		regionRank('SV', '里程排名', 'points'),
		regionRank('SV', '个人排位', 'rank'),
		regionRank('SV', '团队排位', 'team'),
		{ icon: '📅', name: '近期里程 (近365天)', rank: player.points_last_year },
		{ icon: '📅', name: '近期里程 (近30天)', rank: player.points_last_month },
		{ icon: '📅', name: '近期里程 (近7天)', rank: player.points_last_week }
	];

	// setup activity
	const day = 24 * 60 * 60 * 1000;
	const today = new Date(Date.now() - 7 * 60 * 60 * 1000);
	today.setHours(0, 0, 0, 0);
	const firstActivity = new Date(today.getTime() - 365 * day);

	const activityMap = new Map<number, number>();
	for (const date of player.activity) {
		const key = Math.round(new Date(date.date).getTime() / day);
		activityMap.set(key, date.hours_played);
	}

	const marginDays = firstActivity.getDay() - 1;
	const startDate = new Date(firstActivity.getTime() - marginDays * day);
	const todayKey = Math.round(new Date(today.getTime()).getTime() / day);
	const startKey = Math.round(startDate.getTime() / day);

	const columns = Math.ceil((marginDays + 365) / 7);
	const activityCols: { date: string; hours: number }[][] = [];
	for (let y = 0; y < 7; y++) {
		const row: { date: string; hours: number }[] = [];
		for (let x = 0; x < columns; x++) {
			const date = new Date(startDate.getTime() + (x * 7 + y) * day);
			const key = Math.round(date.getTime() / day);
			const hours = activityMap.get(key) || 0;
			if (key < startKey || key > todayKey) {
				row.push({ date: '', hours: hours });
			} else {
				row.push({ date: date.toLocaleDateString('zh-CN'), hours: hours });
			}
		}
		activityCols.push(row);
	}

	// setup growth
	const dedup = new Set<string>();
	let maps = Object.keys(player.types)
		.flatMap((type: string) =>
			Object.entries(player.types[type].maps as Record<string, any>).map(([name, map]) => {
				if (map.points == 0) {
					map.rank = undefined;
					map.team_rank = undefined;
				}
				return { name, type, map };
			})
		)
		.sort((a, b) => (b.map.first_finish || 0) - (a.map.first_finish || 0));
	maps = maps.reduce(
		(acc, map) => {
			if (!dedup.has(map.name)) {
				dedup.add(map.name);
				acc.push(map);
			}
			return acc;
		},
		[] as typeof maps
	);

	// setup deleted ranks
	const deletedRanks: {
		map: string;
		time: number;
		timestamp: number;
		country: string;
		deleted_at: number;
	}[] = Array.isArray(player.deleted_ranks) ? player.deleted_ranks : [];

	const deletedMapNames = new Set(deletedRanks.map((rank) => rank.map));
	const finishedMapNames = new Set<string>();
	const countedDeletedMaps = new Set<string>();

	// map finishes accumulated from types -> type -> maps -> map -> finishes
	let mapFinishes = 0;
	for (const type of Object.keys(player.types)) {
		for (const [name, map] of Object.entries(player.types[type].maps as Record<string, any>)) {
			mapFinishes += map.finishes || 0;
			if (map.finishes) finishedMapNames.add(name);
		}
	}

	// points of maps that exist in deleted ranks but are no longer finished
	let deletedPoints = 0;
	for (const type of Object.keys(player.types)) {
		for (const [name, map] of Object.entries(player.types[type].maps as Record<string, any>)) {
			if (
				!deletedMapNames.has(name) ||
				finishedMapNames.has(name) ||
				countedDeletedMaps.has(name)
			) {
				continue;
			}
			countedDeletedMaps.add(name);
			deletedPoints += map.points || 0;
		}
	}

	// points of last 365 days
	let currentPoints = 0;
	const endOfDay = new Date().setHours(23, 59, 59, 0) / 1000;
	let currentDate = endOfDay - 364 * 24 * 60 * 60;

	const growth: number[] = [];

	const finishedMaps = maps.filter((map) => map.map.first_finish).reverse();
	let mapIndex = 0;

	for (let i = 0; i < 365; i++) {
		while (finishedMaps[mapIndex] && finishedMaps[mapIndex].map.first_finish! <= currentDate) {
			currentPoints += finishedMaps[mapIndex].map.points;
			mapIndex++;
		}
		growth.push(currentPoints);
		currentDate += 24 * 60 * 60;
	}

	growth[growth.length - 1] = player.points.points;

	return {
		player: {
			player: player.player,
			first_finish: player.first_finish,
			hours_played_past_365_days: player.hours_played_past_365_days,
			data_update_time: player.data_update_time,
			favorite_server: player.favorite_server,
			favorite_partners: player.favorite_partners,
			last_finishes: player.last_finishes,
			pending_unknown: player.pending_unknown,
			pending_points: player.pending_points,
			points: player.points
		},
		activity: activityCols,
		skin: data.skin,
		top_ranks: data.top_ranks ?? [],
		last_finish,
		statsCols,
		ranks,
		growth,
		endOfDay,
		maps,
		deleted_ranks: deletedRanks,
		deletedStats: {
			deleted_ranks: deletedRanks.length,
			map_finishes: mapFinishes,
			deleted_points: deletedPoints,
			points: player.points.points || 0
		}
	};
}
