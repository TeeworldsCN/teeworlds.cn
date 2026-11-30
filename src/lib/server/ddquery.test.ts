import { describe, expect, test } from 'bun:test';
import { createLadderQuery } from './ddquery';

type FetchCall = { url: string; body: any };

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});

const rows = (list: unknown[]) =>
	json({ ok: true, columns: ['kind', 'rank', 'points'], rows: list, row_count: list.length });

/** 记录请求的假 fetch,时钟也自己控制 */
const setup = (
	handler: (call: FetchCall) => Response | Promise<Response>,
	options: { timeoutMs?: number; cacheTtlMs?: number; failureCooldownMs?: number } = {}
) => {
	const calls: FetchCall[] = [];
	const clock = { time: 1_000_000 };
	const client = createLadderQuery({
		fetch: (async (url: string, init: RequestInit) => {
			const call = { url: String(url), body: JSON.parse(String(init.body)) };
			calls.push(call);
			return await handler(call);
		}) as unknown as typeof globalThis.fetch,
		now: () => clock.time,
		timeoutMs: 50,
		failureCooldownMs: 60_000,
		...options
	});
	return { calls, clock, client };
};

describe('queryLadder', () => {
	test('把 kind/rank/points 行转成各榜名次', async () => {
		const { client } = setup(() =>
			rows([
				['points', 21299, 816],
				['rank', 1096, 25],
				['teamrank', 1507, 25]
			])
		);

		expect(await client.query('TsFreddie', 'chn')).toEqual({
			points: { rank: 21299, points: 816 },
			rank: { rank: 1096, points: 25 },
			teamrank: { rank: 1507, points: 25 }
		});
	});

	test('没上榜的榜不出现,坏行直接跳过', async () => {
		const { client } = setup(() =>
			rows([
				['points', 139306, 25],
				['rank', null, null], // 玩家在快照里,但这个榜上没他
				['teamrank', 0, 0], // 名次 0 不算
				['weekly', 1, 1],
				['nonsense', 1, 1], // 不认识的榜
				'not a row'
			])
		);

		expect(await client.query('Nameless Tee', 'chn')).toEqual({
			points: { rank: 139306, points: 25 },
			weekly: { rank: 1, points: 1 }
		});
	});

	test('玩家还不在快照里(一行都没有)返回 null', async () => {
		const { client } = setup(() => rows([]));
		expect(await client.query('Brand New', 'chn')).toBeNull();
	});

	test('名字里的单引号按 SQLite 规则转义,地区名统一小写', async () => {
		const { calls, client } = setup(() => rows([]));
		await client.query("Ts'Freddie", 'CHN');

		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe('https://ddquery.teeworlds.cn/sql?format=json');
		expect(calls[0].body.sql).toContain("p.name = 'Ts''Freddie'");
		expect(calls[0].body.sql).toContain("l.variant = 'chn'");
	});

	test('同一个玩家第二次走缓存', async () => {
		const { calls, clock, client } = setup(() => rows([['points', 2, 30]]));

		await client.query('Whoever', 'chn');
		await client.query('Whoever', 'chn');
		expect(calls).toHaveLength(1);

		// 过期之后重新查
		clock.time += 5 * 60 * 1000;
		await client.query('Whoever', 'chn');
		expect(calls).toHaveLength(2);
	});

	test('HTTP 出错只当作不可用,并熔断一段时间', async () => {
		const { calls, clock, client } = setup(() => json({ ok: false, error: 'boom' }, 500));

		expect(await client.query('Someone', 'chn')).toBeNull();
		expect(calls).toHaveLength(1);

		// 熔断期间换个人也不查,直接当作没有
		expect(await client.query('Someone Else', 'chn')).toBeNull();
		expect(calls).toHaveLength(1);

		// 冷却结束后恢复
		clock.time += 60_000;
		expect(await client.query('Someone', 'chn')).toBeNull();
		expect(calls).toHaveLength(2);
	});

	test('网络错误 / 超时同样只当作不可用', async () => {
		const { client } = setup(() => {
			throw new Error('fetch failed');
		});
		expect(await client.query('Someone', 'chn')).toBeNull();
	});

	test('返回 ok:false 的 200 也当作不可用', async () => {
		const { client } = setup(() => json({ ok: false, error: 'invalid query' }));
		expect(await client.query('Someone', 'chn')).toBeNull();
	});

	test('没预计算的地区、空名字都不发请求', async () => {
		const { calls, client } = setup(() => rows([]));

		expect(await client.query('Someone', 'rus')).toBeNull();
		expect(await client.query('  ', 'chn')).toBeNull();
		expect(calls).toHaveLength(0);
	});
});
