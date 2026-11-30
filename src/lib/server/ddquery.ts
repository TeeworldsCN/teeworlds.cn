/**
 * ddquery.teeworlds.cn —— DDNet 每日数据快照的只读 SQL 接口。
 *
 * 官方的地区排位页(ddnet.org/ranks/<地区>/)每个榜只渲染前 500 名,500 名之后
 * 的名次在 HTML 里根本不存在。ddquery 的 SQLite 快照里则是全量排行榜
 * (variant = global / 国家代码,kind = points / rank / teamrank / weekly / monthly / yearly),
 * 所以拿它来补"未进前 500"的那部分数据。
 *
 * 这是挂在同一个域名下的附属服务,崩了或者下线了不能连累主站:
 * - 单次查询带超时,任何失败都只返回 null,调用方回退到官方页面(继续显示"未进前 500");
 * - 失败后熔断一段时间,不会让每个请求都白等一个超时;
 * - 成功的查询在进程内缓存几分钟(页面本身也有 10 分钟的 HTTP 缓存)。
 */

export type LadderKind = 'points' | 'rank' | 'teamrank' | 'weekly' | 'monthly' | 'yearly';

export type LadderEntry = {
	rank: number;
	points: number;
};

/** 一个玩家在某个 variant 下的各榜名次;没有的榜就是没上榜 */
export type LadderSet = Partial<Record<LadderKind, LadderEntry>>;

const BASE_URL = 'https://ddquery.teeworlds.cn';
const QUERY_TIMEOUT = 2500;
const CACHE_TTL = 5 * 60 * 1000;
const FAILURE_COOLDOWN = 60 * 1000;
const MAX_CACHE_ENTRIES = 1000;

/** 快照里预计算了哪些地区(对应 ddquery build 的 --countries) */
const VARIANTS = new Set(['chn']);

const KINDS: LadderKind[] = ['points', 'rank', 'teamrank', 'weekly', 'monthly', 'yearly'];

/** SQLite 的字符串字面量没有反斜杠转义,单引号写两遍就行 */
const sqlString = (value: string) => `'${value.replace(/'/g, "''")}'`;

/**
 * 查一个玩家在某个 variant 下的全部榜单。
 *
 * 走 players LEFT JOIN ladder 而不是直接查 v_ladder,是为了区分两件事:
 * - 一行都没有:这个玩家还不在快照里(快照最多比现在旧一天),什么都不该断言;
 * - 有行但 kind/rank/points 是 NULL:玩家在,只是榜上没他 —— 那就是 0 分。
 */
const buildSql = (player: string, variant: string) => `SELECT l.kind, l.rank, l.points
FROM players p LEFT JOIN ladder l ON l.player_id = p.id AND l.variant = ${sqlString(variant)}
WHERE p.name = ${sqlString(player)}`;

/** 把 [kind, rank, points] 行转成按榜名索引的对象(列顺序见 buildSql) */
const parseRows = (rows: unknown[]): LadderSet => {
	const ladders: LadderSet = {};
	for (const row of rows) {
		if (!Array.isArray(row)) continue;
		const [kind, rank, points] = row as [unknown, unknown, unknown];
		if (!KINDS.includes(kind as LadderKind)) continue;
		if (typeof rank != 'number' || rank <= 0) continue;
		if (typeof points != 'number') continue;
		ladders[kind as LadderKind] = { rank, points };
	}
	return ladders;
};

export type LadderQueryOptions = {
	baseUrl?: string;
	timeoutMs?: number;
	cacheTtlMs?: number;
	failureCooldownMs?: number;
	/** 测试用 */
	fetch?: typeof globalThis.fetch;
	now?: () => number;
};

export type LadderQuery = {
	/**
	 * 查一个玩家在 variant 下的全部榜单。
	 * @returns 榜名次对象(可能为空 = 一个榜都没上);服务不可用 / 快照里没这个玩家时返回 null
	 */
	query(player: string, variant: string): Promise<LadderSet | null>;
};

export const createLadderQuery = (options: LadderQueryOptions = {}): LadderQuery => {
	const baseUrl = (options.baseUrl ?? BASE_URL).replace(/\/+$/, '');
	const timeoutMs = options.timeoutMs ?? QUERY_TIMEOUT;
	const cacheTtlMs = options.cacheTtlMs ?? CACHE_TTL;
	const failureCooldownMs = options.failureCooldownMs ?? FAILURE_COOLDOWN;
	const doFetch = options.fetch ?? globalThis.fetch;
	const now = options.now ?? Date.now;

	const cache = new Map<string, { time: number; value: LadderSet | null }>();
	let cooldownUntil = 0;

	const readCache = (key: string) => {
		const entry = cache.get(key);
		if (!entry) return undefined;
		if (now() - entry.time >= cacheTtlMs) {
			cache.delete(key);
			return undefined;
		}
		return entry;
	};

	const writeCache = (key: string, value: LadderSet | null) => {
		// 重新插入一次,让它排到 Map 末尾(超上限时从最旧的开始丢)
		cache.delete(key);
		cache.set(key, { time: now(), value });
		while (cache.size > MAX_CACHE_ENTRIES) {
			const oldest = cache.keys().next().value;
			if (oldest === undefined) break;
			cache.delete(oldest);
		}
	};

	const query = async (player: string, variant: string): Promise<LadderSet | null> => {
		const name = player.trim();
		const slug = variant.trim().toLowerCase();
		if (!name || !VARIANTS.has(slug)) return null;

		const key = `${slug}:${name}`;
		const cached = readCache(key);
		if (cached) return cached.value;

		// 熔断中:服务刚出过问题,直接当作不可用,别再让每个页面都等一个超时
		if (now() < cooldownUntil) return null;

		try {
			const response = await doFetch(`${baseUrl}/sql?format=json`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ sql: buildSql(name, slug) }),
				signal: AbortSignal.timeout(timeoutMs)
			});
			if (!response.ok) throw new Error(`HTTP ${response.status}`);

			const body = (await response.json()) as { ok?: unknown; rows?: unknown };
			if (body?.ok !== true || !Array.isArray(body.rows)) throw new Error('unexpected response');

			// 一行都没有 = 快照里还没有这个玩家,不知道就只能回退
			const value = body.rows.length ? parseRows(body.rows) : null;
			writeCache(key, value);
			return value;
		} catch (error) {
			cooldownUntil = now() + failureCooldownMs;
			console.warn(
				`[ddquery] 查询失败,${Math.round(failureCooldownMs / 1000)} 秒内不再尝试,先按没有处理`,
				error
			);
			return null;
		}
	};

	return { query };
};

/** 进程内共用的查询器 */
export const queryLadder = createLadderQuery().query;
