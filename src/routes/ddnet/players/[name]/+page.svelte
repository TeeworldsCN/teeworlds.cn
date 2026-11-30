<script lang="ts">
	import { afterNavigate, goto } from '$app/navigation';
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import Breadcrumbs from '$lib/components/Breadcrumbs.svelte';
	import Link from '$lib/components/Link.svelte';
	import MapLink from '$lib/components/ddnet/MapLink.svelte';
	import PlayerLink from '$lib/components/ddnet/PlayerLink.svelte';
	import FlagSpan from '$lib/components/FlagSpan.svelte';
	import Modal from '$lib/components/Modal.svelte';
	import PointCalculation from '$lib/components/PointCalculation.svelte';
	import TeeRender from '$lib/components/TeeRender.svelte';
	import { secondsToDate } from '$lib/date';
	import { KNOWN_REGIONS, mapType, watchLink } from '$lib/ddnet/helpers';
	import { checkMapName } from '$lib/ddnet/searches.js';
	import { secondsToTime } from '$lib/helpers';
	import { decodeAsciiURIComponent, encodeAsciiURIComponent } from '$lib/link.js';
	import { share } from '$lib/share';
	import { tippy } from '$lib/tippy';
	import { transformPlayerData } from '$lib/ddnet/transform-player';
	import {
		faCoins,
		faMap,
		faQuestionCircle,
		faSpinner,
		faVideo
	} from '@fortawesome/free-solid-svg-icons';
	import { Chart } from 'chart.js/auto';
	import Fa from 'svelte-fa';
	import VirtualScroll from '$lib/components/virtual-scroll';

	type PlayerData = ReturnType<typeof transformPlayerData>;

	let { data: pageProps } = $props();
	const playerName = $derived(decodeAsciiURIComponent(pageProps.name));

	// Safe placeholder to avoid NPE in derived stores
	let data = $state<PlayerData>({
		player: {
			player: '...',
			first_finish: 0,
			hours_played_past_365_days: 0,
			data_update_time: 0,
			favorite_server: null,
			favorite_partners: [],
			last_finishes: [],
			pending_unknown: false,
			pending_points: 0,
			points: { points: 0 }
		},
		skin: { n: '', b: 0, f: 0 },
		top_ranks: [],
		maps: [],
		ranks: [{ rank: { points: 0, rank: 0 }, icon: '', name: '' }],
		statsCols: [],
		endOfDay: 0,
		growth: [] as number[],
		last_finish: { timestamp: 0 },
		activity: [],
		deleted_ranks: [],
		deletedStats: {
			deleted_ranks: 0,
			map_finishes: 0,
			deleted_points: 0,
			points: 0
		}
	});
	/**
	 * 排位记录卡片:名次 1/2/3 的记录高亮,三级都用金色、只改强度 ——
	 * 第一名特别亮(带一点外发光),第二名中等,第三名只是淡淡一层。
	 * (原来 2/3 用银色/铜色,银灰和卡片底色几乎分不出来,不如同一色系的梯度清楚。)
	 */
	const podiumRow = (rank: number) =>
		rank === 1
			? 'bg-amber-400/30 ring-1 ring-inset ring-amber-300/70 shadow-[0_0_16px_-6px] shadow-amber-300/80'
			: rank === 2
				? 'bg-amber-400/16 ring-1 ring-inset ring-amber-300/35'
				: rank === 3
					? 'bg-amber-400/8'
					: 'bg-slate-600';
	const podiumText = (rank: number) =>
		rank === 1
			? 'text-amber-200'
			: rank === 2
				? 'text-amber-300'
				: rank === 3
					? 'text-amber-300/70'
					: '';

	let loading = $state(true);
	let loadError = $state<string | null>(null);
	let loadAttempt = $state(0);

	const API_TIMEOUT = 15000;
	const MAX_RETRIES = 3;
	const RETRY_BASE_DELAY = 2000;

	/**
	 * Fetch with timeout + retry with exponential backoff.
	 * Returns the parsed JSON on success, throws on final failure.
	 */
	async function fetchWithRetry(url: string): Promise<any> {
		let lastError: Error | null = null;

		for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
			try {
				const res = await fetch(url, { signal: AbortSignal.timeout(API_TIMEOUT) });
				const body = await res.json();

				if (res.ok) return body;

				// 4xx errors are not retryable (e.g. 404)
				if (res.status >= 400 && res.status < 500) {
					return body;
				}

				// 5xx — retryable
				lastError = new Error(body.error || `API error ${res.status}`);
			} catch (e: any) {
				if (e.name === 'TimeoutError' || e.name === 'AbortError') {
					lastError = new Error('请求超时，正在重试...');
				} else {
					lastError = e;
				}
			}

			if (attempt < MAX_RETRIES - 1) {
				loadAttempt = attempt + 1;
				await new Promise((r) => setTimeout(r, RETRY_BASE_DELAY * Math.pow(2, attempt)));
			}
		}

		throw lastError || new Error('获取数据失败');
	}

	async function loadPlayerData(name: string) {
		loading = true;
		loadError = null;
		loadAttempt = 0;
		try {
			const result = await fetchWithRetry(`/api/player-detail/${encodeAsciiURIComponent(name)}`);
			if (result.error && !result.player) {
				throw new Error(result.error);
			}
			data = transformPlayerData(result);
		} catch (e: any) {
			loadError = e.message || '获取数据失败';
		} finally {
			loading = false;
		}
	}

	let explaination = $state(false);
	let pointModal = $state(false);
	let mapModal = $state(false);
	let deletedModal = $state(false);
	let searchMap = $state('');
	let filterType = $state('all');
	let sortType = $state('finish');
	let copiedSkin = $state<string | null>(null);

	// 地区服的三张卡片可以切「常玩服 / 国服」:常玩地区不是国服的人也能看国服名次。
	// 选择存在浏览器里,下次打开还是这个。
	const REGION_STORAGE_KEY = 'ddnet:player:region';
	let showChn = $state(false);
	// 常玩地区就是国服、或者自己就是国服玩家时,没有可切的东西
	const hasChnToggle = $derived(data.ranks.some((rank) => !!rank.chn));

	onMount(() => {
		try {
			if (window.localStorage.getItem(REGION_STORAGE_KEY) == 'chn') showChn = true;
		} catch {
			// 隐私模式 / 禁用存储时忽略
		}
	});

	const switchRegion = (next: 'favorite' | 'chn') => {
		showChn = next == 'chn';
		try {
			window.localStorage.setItem(REGION_STORAGE_KEY, next);
		} catch {
			// 隐私模式 / 禁用存储时忽略
		}
	};

	// April fools
	let toolPoints = $state(0);
	let pendingToolPoints = $state(0);
	let toolVersion = $derived(() => {
		const param = page.url.searchParams.get('tool');
		if (param == 'true') return 2025;
		return param ? parseInt(param) : 0;
	});
	let toolEntry = $state(page.url.hash === '#entry');

	let toolButton = $derived(() => {
		const date = new Date();
		if (date.getMonth() == 3 && date.getDate() == 1) {
			switch (date.getFullYear()) {
				case 2025:
					return ['恰分工具', 'qia'];
				case 2026:
					return ['领取里程红包', 'zhuli'];
			}
		}

		return null;
	});

	// Copy skin name to clipboard
	async function copySkinName(skinName: string) {
		try {
			await navigator.clipboard.writeText(skinName);
			copiedSkin = skinName;

			// Reset copied state after 2 seconds
			setTimeout(() => {
				if (copiedSkin === skinName) {
					copiedSkin = null;
				}
			}, 2000);

			return true;
		} catch (err) {
			console.error('Failed to copy skin name:', err);
			return false;
		}
	}

	// Get tooltip content based on copy state
	function getSkinTooltipContent(skinName: string) {
		return copiedSkin === skinName
			? `皮肤：${skinName} 已复制！`
			: `皮肤：${skinName}` || 'default';
	}

	// Update tippy content when copy state changes
	$effect(() => {
		const skinButton = document.querySelector('button[data-skin-name]');
		if (skinButton && (skinButton as any)._tippy) {
			(skinButton as any)._tippy.setContent(getSkinTooltipContent(data.skin.n || ''));
		}
	});

	let filteredMaps = $derived(() => {
		const maps = data.maps;
		if (!searchMap) {
			let maps = [...data.maps];
			if (filterType != 'all') {
				maps = maps.filter((map) => map.type.toLowerCase().startsWith(filterType));
			}
			if (sortType == 'unfinished') {
				maps = maps.filter((map) => !map.map.first_finish);
			}
			if (sortType == 'rank') {
				maps.sort((a, b) => {
					const aRank = Math.min(a.map.team_rank || Infinity, a.map.rank || Infinity);
					const bRank = Math.min(b.map.team_rank || Infinity, b.map.rank || Infinity);
					if (aRank == bRank) {
						if (a.map.first_finish == b.map.first_finish) {
							return a.name.localeCompare(b.name);
						}
						return (b.map.first_finish || 0) - (a.map.first_finish || 0);
					}
					return aRank - bRank;
				});
			} else if (sortType == 'point') {
				maps.sort((a, b) => {
					const aPoint = a.map.first_finish ? a.map.points : 0;
					const bPoint = b.map.first_finish ? b.map.points : 0;
					if (aPoint == bPoint) {
						if (a.map.first_finish == b.map.first_finish) {
							return a.name.localeCompare(b.name);
						}
						return (b.map.first_finish || 0) - (a.map.first_finish || 0);
					}
					return bPoint - aPoint;
				});
			} else if (sortType == 'name') {
				maps.sort((a, b) => a.name.localeCompare(b.name));
			} else if (sortType == 'finish') {
				maps.sort((a, b) => {
					if (a.map.first_finish == b.map.first_finish) {
						return a.name.localeCompare(b.name);
					}
					return (b.map.first_finish || 0) - (a.map.first_finish || 0);
				});
			}
			return maps;
		}
		return maps.filter((map) => checkMapName(map.name, searchMap));
	});

	const hoursToColor = (value: number) => {
		const weight = value / 24;
		const h = Math.round((1.0 - weight) * 200);
		const s = Math.round(70 + weight * 30);
		const l = Math.round(40 + weight * 10);
		const a = Math.min(weight / 0.2, 1);
		return `hsl(${h}deg, ${s}%, ${l}%, ${a})`;
	};

	const playerDescription = $derived(`玩家信息：${data.player.points.points}pts`);

	let mapHeaderEl = $state<HTMLDivElement | null>(null);

	// keep the fixed header in sync when the map list scrolls horizontally
	function syncMapHeaderScroll(event: Event) {
		const target = event.target as HTMLElement;
		if (mapHeaderEl && target.scrollLeft !== mapHeaderEl.scrollLeft) {
			mapHeaderEl.scrollLeft = target.scrollLeft;
		}
	}

	const deletedStats = $derived(() => {
		const deletedRanks = data.deletedStats.deleted_ranks;
		const totalFinishes = data.deletedStats.map_finishes + deletedRanks;
		const deletedPoints = data.deletedStats.deleted_points;
		const totalPoints = data.deletedStats.points + deletedPoints;
		return {
			totalFinishes,
			totalPoints,
			rankPercent: totalFinishes ? ((deletedRanks / totalFinishes) * 100).toFixed(2) : '0.00',
			pointPercent: totalPoints ? ((deletedPoints / totalPoints) * 100).toFixed(2) : '0.00'
		};
	});

	afterNavigate(() => {
		share({
			icon: `${window.location.origin}/shareicon.png`,
			link: `https://teeworlds.cn/goto#p${encodeAsciiURIComponent(data.player.player)}`,
			title: data.player.player,
			desc: playerDescription
		});

		filterType = 'all';
		sortType = 'finish';
		searchMap = '';
	});

	let chart: Chart | null = null;

	function initChart() {
		const canvas = document.getElementById('growth-chart') as HTMLCanvasElement | null;
		if (!canvas) return;

		if (chart) chart.destroy();
		chart = new Chart(canvas, {
			type: 'line',
			options: {
				maintainAspectRatio: false,
				interaction: {
					mode: 'index',
					axis: 'x',
					intersect: false
				},
				plugins: {
					legend: {
						display: false
					}
				},
				scales: {
					x: {
						ticks: {
							maxTicksLimit: 4,
							color: '#CBD5E1'
						}
					},
					y: {
						ticks: {
							color: '#CBD5E1'
						}
					}
				}
			},
			data: {
				labels: data.growth.map((_, index) => {
					return new Date((data.endOfDay - (364 - index) * 24 * 60 * 60) * 1000).toLocaleDateString(
						'zh-CN',
						{ dateStyle: 'short' }
					);
				}),
				datasets: [
					{
						data: data.growth.map((point, index) => [index, point]),
						segment: {
							borderDash: (ctx) => (ctx.p1.parsed.y == 0 ? [5, 5] : undefined)
						},
						borderColor: '#FB923C',
						fill: false,
						pointRadius: 0,
						tension: 0.5,
						borderWidth: 2
					}
				]
			}
		});
	}

	// Watch for player name changes (e.g. clicking a teammate link)
	let currentName = $state<string | null>(null);
	$effect(() => {
		const newName = playerName;
		if (!newName || newName === currentName) return;

		currentName = newName;
		if (chart) {
			chart.destroy();
			chart = null;
		}
		loadPlayerData(newName).then(() => {
			if (!loadError) initChart();
		});
	});

	const fakePoints = $derived(Math.floor((data.ranks[0].rank.points || 0) + toolPoints));
	const fakeRank = $derived(() => {
		const currentPoints = data.ranks[0].rank.points || 0;
		const totalPoints = data.player.points.total || currentPoints;
		const points = currentPoints + toolPoints;

		// Linear interpolation: rank = 1 + (maxRank - 1) * (1 - (points - minPoints) / (maxPoints - minPoints))
		const maxRank = data.ranks[0].rank.rank || 1;
		return Math.max(
			1,
			Math.round(1 + (maxRank - 1) * (1 - (points - currentPoints) / (totalPoints - currentPoints)))
		);
	});
</script>

<svelte:head>
	<meta property="og:title" content="{data.player.player} - DDNet 玩家" />
	<meta property="og:type" content="website" />
	<meta
		property="og:url"
		content="https://teeworlds.cn/ddnet/players/{encodeAsciiURIComponent(data.player.player)}"
	/>
	<meta property="og:description" content={playerDescription} />
	<meta property="og:image" content="https://teeworlds.cn/shareicon.png" />
	<meta name="title" content="{data.player.player} - DDNet 玩家" />
	<meta name="description" content={playerDescription} />
</svelte:head>

<Breadcrumbs
	breadcrumbs={[
		{ href: '/', text: '首页', title: 'TeeworldsCN' },
		{ href: '/ddnet', text: 'DDNet' },
		{ href: '/ddnet/players', text: '排名', title: 'DDNet 排名' },
		{ text: playerName, title: playerName }
	]}
/>

{#if loading}
	<div class="flex flex-col items-center justify-center py-32">
		<div class="mb-4">
			<Fa class="animate-spin text-4xl text-blue-400" icon={faSpinner} />
		</div>
		<p class="text-lg text-slate-300">正在获取玩家数据，请耐心等待...</p>
		{#if loadAttempt > 0}
			<p class="mt-2 text-sm text-slate-400">正在第 {loadAttempt} 次重试中...</p>
		{/if}
	</div>
{:else if loadError}
	<div class="flex flex-col items-center justify-center py-32">
		<div class="mb-4 text-4xl">😞</div>
		<p class="text-lg text-red-400">获取数据失败</p>
		<p class="mt-2 text-sm text-slate-400">{loadError}</p>
		<button
			class="mt-6 cursor-pointer rounded bg-blue-500 px-6 py-2 font-semibold text-white hover:bg-blue-600 active:bg-blue-500"
			onclick={() => loadPlayerData(playerName)}
		>
			重试
		</button>
	</div>
{/if}

{#if !loading && !loadError}
	<div class="mb-4">
		<div class="flex h-auto w-full flex-col items-center justify-between gap-2 sm:h-24 sm:flex-row">
			<div>
				<div class="flex flex-row items-center">
					<button
						class="-mt-1 mr-2 -mb-1 h-16 w-16 cursor-pointer"
						data-skin-name={data.skin.n}
						use:tippy={{
							content: getSkinTooltipContent(data.skin.n || ''),
							placement: 'right',
							hideOnClick: false
						}}
						onclick={() => copySkinName(data.skin.n || 'default')}
					>
						<TeeRender
							name={data.skin.n}
							body={data.skin.b}
							feet={data.skin.f}
							useDefault
							className="w-full h-full"
						></TeeRender>
					</button>
					<div class="text-2xl font-bold">{data.player.player}</div>
				</div>
				<div class="text-md font-bold">
					<span>最近活跃：{secondsToDate(data.last_finish.timestamp)}</span>
				</div>
			</div>
			<div class="flex flex-col-reverse items-center justify-center gap-5">
				{#key 'tool'}
					{@const button = toolButton()}
					{#if button}
						<button
							class="motion-preset-seesaw motion-duration-500 cursor-pointer rounded bg-red-600 px-3 py-1.25 text-sm font-semibold text-nowrap text-white shadow-[0_0_15px_rgba(220,38,38,0.7)] hover:bg-red-700 active:bg-red-600"
							onclick={() => {
								toolEntry = true;
								goto(`/ddnet/tool/${button[1]}`);
							}}><Fa class="inline" icon={faCoins}></Fa> {button[0]}</button
						>
					{/if}
				{/key}
				<div>
					<button
						class="cursor-pointer rounded bg-blue-500 px-4 py-2 font-semibold text-nowrap hover:bg-blue-600 active:bg-blue-500"
						onclick={() => {
							mapModal = !mapModal;
						}}><Fa class="inline" icon={faMap}></Fa> 过图数据</button
					>
					<button
						class="cursor-pointer rounded bg-slate-700 px-4 py-2 font-semibold text-nowrap hover:bg-slate-600 active:bg-slate-700"
						onclick={() => {
							pointModal = !pointModal;
						}}><Fa class="inline" icon={faQuestionCircle}></Fa> 积分说明</button
					>
				</div>
			</div>
		</div>
	</div>

	<div class="grid grid-cols-1 gap-4 md:grid-cols-1">
		<div class="rounded-lg bg-slate-700 p-2 shadow-md md:p-4">
			<h2 class="mb-3 text-xl font-bold">
				玩家信息 <FlagSpan
					flag={data.player.favorite_server.server}
					tooltip="常玩地区：{data.player.favorite_server.server}"
				/>
				{#if hasChnToggle}
					<span
						class="ml-2 inline-flex rounded-md bg-slate-800 p-0.5 align-middle text-xs font-semibold"
					>
						<button
							type="button"
							class="cursor-pointer rounded px-2 py-1 transition-colors {showChn
								? 'text-slate-400 hover:text-slate-200'
								: 'bg-slate-600 text-white'}"
							aria-pressed={!showChn}
							title="看常玩地区的名次"
							onclick={() => switchRegion('favorite')}>常玩服</button
						>
						<button
							type="button"
							class="cursor-pointer rounded px-2 py-1 transition-colors {showChn
								? 'bg-slate-600 text-white'
								: 'text-slate-400 hover:text-slate-200'}"
							aria-pressed={showChn}
							title="看国服的名次"
							onclick={() => switchRegion('chn')}>国服</button
						>
					</span>
				{/if}
				{#if data.player.pending_unknown || data.player.pending_points}
					<button
						class="cursor-pointer text-sm font-semibold text-blue-300 hover:text-blue-400"
						onclick={() => {
							explaination = !explaination;
						}}>ⓘ 数据不对？</button
					>
				{/if}
				{#if explaination}
					<span
						class="mt-2 block rounded-lg bg-slate-800 px-3 py-1 text-sm font-normal shadow-md md:float-right md:mt-0 md:inline-block"
						>里程与分数统计结算有一天的延迟，部分数据可能需要48小时后才会出现</span
					>
				{/if}
			</h2>

			<div class="grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-3">
				{#each data.ranks as rank, i}
					{@const shown = showChn && rank.chn ? rank.chn : rank}
					{@const flag = shown.region || data.player.favorite_server.server}
					<div
						class="rounded-lg bg-slate-600 px-3 py-1 shadow-md sm:py-3"
						class:opacity-50={!shown.rank.rank}
						class:pulse-red={i == 0 && pendingToolPoints > 0}
					>
						<h3 class="mb-1 text-base font-bold">
							{#if rank.icon == 'SV'}
								<FlagSpan class="text-sm" {flag} />
								{KNOWN_REGIONS[flag] || '地区'}{rank.name}
							{:else}
								{rank.icon}
								{rank.name}
							{/if}
						</h3>
						{#if i == 0 && shown.rank.rank}
							<p class="text-md">
								<span class="text-sm">No.</span>{fakeRank()} - {fakePoints}pts
								{#if shown.rank.pending || data.player.pending_unknown || pendingToolPoints}
									<span class="font-semibold text-blue-300"
										>{' '}+{(shown.rank.pending || 0) + pendingToolPoints}</span
									>
								{/if}
							</p>
						{:else if shown.rank.rank}
							<p class="text-md">
								<span class="text-sm">No.</span>{shown.rank.rank} - {shown.rank.points}pts
							</p>
						{:else if rank.icon == 'SV' && !shown.complete}
							<p class="text-md">未进前 500 名</p>
						{:else}
							<p class="text-md">未获得</p>
						{/if}
					</div>
				{/each}
			</div>

			<div class="grid grid-cols-1 gap-2 md:grid-cols-2">
				<div class="mt-2 rounded-lg bg-slate-600 px-3 py-1 shadow-md sm:py-3">
					<h3 class="mb-1 text-base font-bold">🏁 最近完成</h3>
					{#each data.player.last_finishes as finish}
						<p class="text-md">
							<span class="text-sm">{secondsToDate(finish.timestamp)}</span>
							<FlagSpan flag={finish.country} />
							<MapLink map={finish.map} className="font-semibold"
								>[{mapType(finish.type)}] {finish.map}</MapLink
							> - {secondsToTime(finish.time)}
						</p>
					{/each}
				</div>

				<div
					class="mt-2 rounded-lg bg-slate-600 px-3 py-1 shadow-md sm:py-3"
					class:opacity-50={!data.player.favorite_partners.length}
				>
					<h3 class="mb-1 text-base font-bold">👍 常玩队友</h3>
					{#each data.player.favorite_partners as partner}
						<p class="text-md">
							<PlayerLink player={partner.name} className="font-semibold">{partner.name}</PlayerLink
							> - 组队 {partner.finishes} 次
						</p>
					{/each}
					{#if !data.player.favorite_partners.length}
						<p class="text-md">暂无团队记录</p>
					{/if}
				</div>
			</div>
			{#if data.player.data_update_time}
				<div class="mt-2">
					上次数据更新于 {new Date(data.player.data_update_time * 1000).toLocaleString('zh-CN', {
						dateStyle: 'short',
						timeStyle: 'short'
					})}
				</div>
			{/if}
		</div>
		<div class="rounded-lg bg-slate-700 p-2 shadow-md md:p-4">
			<h2 class="mb-3 text-xl font-bold">🏆 排位记录</h2>
			{#if data.top_ranks.length}
				<div class="grid grid-cols-1 gap-1 md:grid-cols-2">
					{#each data.top_ranks as record}
						<div
							class="flex items-center gap-2 rounded-lg px-2 py-1 {podiumRow(record.rank)}"
							title={record.kind === 'team'
								? `团队第 ${record.rank} 名`
								: `个人第 ${record.rank} 名`}
						>
							<!-- 普通玩家的名次可能有四五位数(No.222034),所以字号压小、列宽留够 -->
							<span
								class="w-16 shrink-0 text-right text-xs font-bold tabular-nums {podiumText(
									record.rank
								)}">No.{record.rank}</span
							>
							<span
								class="shrink-0 rounded px-1 text-xs {record.kind === 'team'
									? 'bg-sky-500/20 text-sky-300'
									: 'bg-emerald-500/20 text-emerald-300'}"
							>
								{record.kind === 'team' ? '团队' : '个人'}
							</span>
							<MapLink map={record.map} className="min-w-0 flex-1 truncate font-semibold"
								>[{mapType(record.type)}] {record.map}</MapLink
							>
							<!-- 显示用时而不是分值(分值只在排序里用) -->
							<span class="w-14 shrink-0 text-right text-sm text-slate-300 tabular-nums">
								{record.time ? secondsToTime(record.time) : ''}
							</span>
							{#if record.demo}
								<a
									href={watchLink(record.demo)}
									class="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded bg-slate-700/70 text-slate-300 transition-colors hover:bg-orange-500 hover:text-white"
									use:tippy={{ content: `观看回放（${secondsToTime(record.demo.time)}）` }}
									aria-label={`观看 ${record.map} 的回放`}
								>
									<Fa icon={faVideo} size="xs" />
								</a>
							{/if}
						</div>
					{/each}
				</div>
			{:else}
				<p class="text-slate-400">暂无排位记录</p>
			{/if}
		</div>
		<div class="rounded-lg bg-slate-700 p-2 shadow-md md:p-4">
			<h2 class="mb-3 text-xl font-bold">玩家数据</h2>
			<div class="grid grid-cols-1 md:grid-cols-2 md:gap-2">
				{#each data.statsCols as col, i}
					<div>
						<div
							class="{i != 0 ? 'hidden md:grid' : ''} grid grid-cols-2 gap-2 text-center font-bold"
						>
							<div class="overflow-hidden text-center">里程</div>
							<div class="overflow-hidden text-center">完成度</div>
						</div>
						{#each col as stat}
							<div class="mt-1 rounded-lg bg-slate-600 px-1 py-0 md:mt-2 md:px-2 md:py-1">
								<div class="grid grid-cols-2 gap-2 px-2 text-sm md:text-base">
									<div class="overflow-hidden text-left">
										{stat.type == 'points' ? '总计' : mapType(stat.type)}
									</div>
									<div class="overflow-hidden text-right">
										{#if stat.rank}<span class="text-xs">NO.</span>{stat.rank}{/if}
									</div>
								</div>

								<div class="grid grid-cols-2 pb-1">
									<div
										class="h-full overflow-hidden rounded-l border-r-2 border-emerald-800 bg-emerald-900"
									>
										{#if stat.total_points}
											<p class="z-10 float-right mr-2 text-xs text-emerald-200 md:text-base">
												{Math.floor((stat.points / stat.total_points) * 100)}%
											</p>
											<p
												class="z-10 float-left mt-0 ml-2 text-right text-xs text-emerald-200 md:mt-1"
											>
												{#if stat.total_points}{stat.points}/{stat.total_points}{/if}
											</p>
											<div
												class="h-full {stat.points == stat.total_points
													? 'rounded-l'
													: 'rounded'} bg-emerald-600"
												style="width: {(stat.points / stat.total_points) * 100}%;"
											></div>
										{:else}
											<p class="z-10 float-right mr-2 text-xs text-emerald-200 md:text-base"></p>
											<p
												class="z-10 float-left mt-0 ml-2 text-right text-xs text-emerald-200 md:mt-1"
											></p>
											<div
												class="h-full {stat.finishes == stat.total_map
													? 'rounded-l'
													: 'rounded'} bg-emerald-600"
												style="width: {(stat.finishes / stat.total_map) * 100}%;"
											></div>
										{/if}
									</div>
									<div
										class="h-full border-collapse rounded-r border-l-2 border-teal-800 bg-teal-900"
									>
										<p class="z-10 float-left ml-2 text-right text-xs text-teal-200 md:text-base">
											{Math.floor((stat.finishes / stat.total_map) * 100)}%
										</p>
										<p class="z-10 float-right mt-0 mr-2 text-left text-xs text-teal-200 md:mt-1">
											{stat.finishes}/{stat.total_map}
										</p>
										<div
											class="h-full {stat.finishes == stat.total_map
												? 'rounded-r'
												: 'rounded'} bg-teal-600"
											style="margin-left: auto; width: {(stat.finishes / stat.total_map) * 100}%"
										></div>
									</div>
								</div>
							</div>
						{/each}
					</div>
				{/each}
			</div>
		</div>
		<div class="rounded-lg bg-slate-700 p-2 shadow-md md:p-4">
			<h2 class="mb-3 text-xl font-bold">玩家活跃</h2>
			<div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
				<div class="rounded-lg bg-slate-600 px-3 py-1 shadow-md sm:py-3">
					<h3 class="mb-1 text-base font-bold">首次记录</h3>
					<p>
						<MapLink map={data.player.first_finish.map} className="font-semibold"
							>{data.player.first_finish.map}</MapLink
						> ({secondsToTime(data.player.first_finish.time)})
					</p>
					<p>于 {secondsToDate(data.player.first_finish.timestamp)} 完成</p>
				</div>
				<div
					class="rounded-lg bg-slate-600 px-3 py-1 shadow-md sm:py-3"
					class:opacity-50={!data.player.hours_played_past_365_days}
				>
					<h3 class="mb-1 text-base font-bold">活跃时间</h3>
					{#if data.player.hours_played_past_365_days}
						<p>
							<span class="font-semibold">365天内游玩：</span>{data.player
								.hours_played_past_365_days}
							小时
						</p>
					{:else}
						<p>过去 365 天未游玩</p>
					{/if}
				</div>
			</div>
			<div class="mt-2 rounded-lg bg-slate-600 px-3 py-1 shadow-md sm:py-3">
				<h3 class="mb-1 text-base font-bold">活跃记录</h3>
				<div class="mx-auto max-w-fit rounded bg-slate-700 p-1 sm:p-2 md:p-3">
					<div class="flex flex-row flex-nowrap gap-2">
						<div class="hidden flex-col text-xs sm:flex">
							<p class="-mt-1 grow text-nowrap">周一</p>
							<p class="text-nowrap">周日</p>
						</div>
						<div class="flex flex-col flex-nowrap lg:gap-0.5">
							{#each data.activity as row}
								<div
									class="flex flex-row flex-nowrap border-slate-800 first:border-t lg:gap-0.5 lg:border-none"
								>
									{#each row as col}
										{#if col.date}
											<div
												use:tippy={{ content: `${col.date} - ${col.hours} 小时` }}
												class="h-[calc((100svw-5rem)/54)] w-[calc((100svw-5rem)/54)] border-r border-b border-slate-800 first:border-l sm:h-[0.6rem] sm:w-[0.6rem] md:h-3 md:w-3 lg:border-t lg:border-l"
												style="background-color: {hoursToColor(col.hours)}"
											></div>
										{:else}
											<div
												class="h-[calc((100svw-5rem)/54)] w-[calc((100svw-5rem)/54)] sm:h-[0.6rem] sm:w-[0.6rem] md:h-3 md:w-3"
											></div>
										{/if}
									{/each}
								</div>
							{/each}
						</div>
					</div>
				</div>
			</div>
			<div class="mt-2 rounded-lg bg-slate-600 px-3 py-1 shadow-md sm:py-3">
				<h3 class="mb-1 text-base font-bold">增长趋势</h3>
				<div class="mx-auto h-48 w-full rounded bg-slate-700 p-3">
					<canvas id="growth-chart" class="h-full w-full"></canvas>
				</div>
			</div>
		</div>
	</div>

	{#if data.deleted_ranks.length}
		<div class="mt-4 mb-4 pr-2 text-right text-sm sm:pr-0">
			<Link
				href="#"
				type="subtle"
				onclick={(e: MouseEvent) => {
					e.preventDefault();
					deletedModal = true;
				}}>{data.deleted_ranks.length} 条被删除的记录</Link
			>
		</div>
	{/if}

	{#if toolVersion() == 2025}
		{#await import('$lib/components/tools/DDIdle.svelte') then { default: DDIdle }}
			<DDIdle
				skin={data.skin.n}
				body={data.skin.b}
				feet={data.skin.f}
				bind:points={toolPoints}
				name={data.player.player}
			></DDIdle>
		{/await}
	{:else if toolVersion() == 2026}
		{#await import('$lib/components/tools/DDShare.svelte') then { default: DDShare }}
			<DDShare name={data.player.player} {toolEntry} bind:toolPoints bind:pendingToolPoints
			></DDShare>
		{/await}
	{/if}

	<Modal bind:show={pointModal}>
		<PointCalculation></PointCalculation>
	</Modal>

	<Modal bind:show={mapModal}>
		<div class="container max-w-svw rounded-l-lg rounded-br-lg bg-slate-700 p-2 shadow-md md:p-4">
			<h2 class="mb-3 text-xl font-bold">过图数据</h2>
			<div class="rounded-lg bg-slate-600 p-2">
				<div class="mb-4 flex-col space-y-2 md:flex md:flex-row md:space-y-0 md:space-x-2">
					<input
						type="text"
						placeholder="搜索地图名"
						class="w-full cursor-text rounded border border-slate-600 bg-slate-700 px-4 py-2 text-slate-300 md:mb-0 md:flex-1"
						bind:value={searchMap}
					/>
					<select
						class="rounded border border-slate-600 bg-slate-700 px-4 py-2 text-slate-300 disabled:opacity-50"
						disabled={!!searchMap}
						bind:value={sortType}
					>
						<option value="finish">最近完成</option>
						<option value="rank">最高排名</option>
						<option value="point">最高里程</option>
						<option value="name">首字母排序</option>
						<option value="unfinished">仅未完成</option>
					</select>
					<select
						class="rounded border border-slate-600 bg-slate-700 px-4 py-2 text-slate-300 disabled:opacity-50"
						disabled={!!searchMap}
						bind:value={filterType}
					>
						<option value="all">全部</option>
						<option value="novice">新手</option>
						<option value="moderate">中阶</option>
						<option value="brutal">高阶</option>
						<option value="insane">疯狂</option>
						<option value="ddmax">古典</option>
						<option value="oldschool">传统</option>
						<option value="dummy">分身</option>
						<option value="solo">单人</option>
						<option value="race">竞速</option>
						<option value="fun">娱乐</option>
					</select>
				</div>
				<div
					class="scrollbar-subtle h-[calc(100svh-15rem)] overflow-hidden md:h-[calc(100svh-13rem)]"
				>
					<div class="h-6 overflow-hidden" bind:this={mapHeaderEl}>
						<div
							class="flex min-w-fit cursor-default justify-center rounded-t bg-slate-700 text-center text-nowrap"
						>
							<span
								class="sticky left-0 z-10 w-36 shrink-0 overflow-hidden border-r border-slate-500/40 bg-slate-700 pl-2 text-left shadow-[2px_0_4px_rgba(0,0,0,0.25)] sm:w-48 sm:border-r-0 sm:shadow-none"
								>地图</span
							>
							<span
								class="order-5 w-20 shrink-0 overflow-hidden pl-2 text-left sm:order-none sm:w-24"
								>类型</span
							>
							<span class="order-2 w-12 shrink-0 overflow-hidden sm:order-none sm:w-16">里程</span>
							<span class="order-6 w-20 shrink-0 overflow-hidden text-right sm:order-none"
								>团队排名</span
							>
							<span class="order-7 w-20 shrink-0 overflow-hidden text-right sm:order-none"
								>个人排名</span
							>
							<span class="order-3 w-20 shrink-0 overflow-hidden text-right sm:order-none"
								>最短记录</span
							>
							<span class="order-8 w-16 shrink-0 overflow-hidden sm:order-none">次数</span>
							<span class="order-4 w-36 shrink-0 overflow-hidden sm:order-none">首次完成</span>
						</div>
					</div>
					<div class="h-[calc(100%-1.5rem)]" onscrollcapture={syncMapHeaderScroll}>
						<VirtualScroll overflow={25} data={filteredMaps()} key="name" estimateSize={30}>
							{#snippet children({ data, index })}
								{@const isTeamTop10 = data.map.team_rank && data.map.team_rank <= 10}
								{@const isRankTop10 = data.map.rank && data.map.rank <= 10}
								<div
									class="flex min-w-fit cursor-default justify-center text-center text-nowrap"
									class:bg-slate-700={index % 2 == 1}
									class:bg-slate-600={index % 2 == 0}
								>
									<span
										class="sticky left-0 z-10 w-36 shrink-0 overflow-hidden border-r border-slate-500/40 bg-inherit pl-2 text-left shadow-[2px_0_4px_rgba(0,0,0,0.25)] sm:w-48 sm:border-r-0 sm:shadow-none"
										><MapLink className="font-semibold" map={data.name}>{data.name}</MapLink></span
									>
									<span
										class="order-5 w-20 shrink-0 overflow-hidden pl-2 text-left text-xs leading-6 sm:order-none sm:w-24 sm:text-base"
										>{mapType(data.type)}</span
									>
									<span class="order-2 w-12 shrink-0 overflow-hidden sm:order-none sm:w-16"
										>{data.map.points}</span
									>
									{#if data.map.pending}
										<span
											class="order-6 w-20 shrink-0 overflow-hidden text-right sm:order-none"
											class:text-blue-300={data.map.pending}>......</span
										>
										<span
											class="order-7 w-20 shrink-0 overflow-hidden text-right sm:order-none"
											class:text-blue-300={data.map.pending}>......</span
										>
									{:else}
										<span
											class="order-6 w-20 shrink-0 overflow-hidden text-right sm:order-none"
											class:text-orange-500={isTeamTop10}
											>{data.map.team_rank ? data.map.team_rank + '.' : ''}</span
										>
										<span
											class="order-7 w-20 shrink-0 overflow-hidden text-right sm:order-none"
											class:text-orange-500={isRankTop10}
											>{data.map.rank ? data.map.rank + '.' : ''}</span
										>
									{/if}
									<span class="order-3 w-20 shrink-0 overflow-hidden text-right sm:order-none"
										>{data.map.time ? secondsToTime(data.map.time) : ''}</span
									>
									<span class="order-8 w-16 shrink-0 overflow-hidden sm:order-none"
										>{data.map.finishes}</span
									>
									<span
										class="order-4 w-36 shrink-0 overflow-hidden text-xs leading-6 sm:order-none sm:text-base"
										class:text-blue-300={data.map.pending}
										>{data.map.first_finish
											? new Date(data.map.first_finish * 1000).toLocaleString('zh-CN', {
													dateStyle: 'short',
													timeStyle: 'short'
												})
											: ''}</span
									>
								</div>
							{/snippet}
							{#snippet footer()}
								<div class="rounded-lg bg-slate-800 text-center">到底了</div>
							{/snippet}
						</VirtualScroll>
					</div>
				</div>
			</div>
		</div>
	</Modal>

	<Modal bind:show={deletedModal}>
		<div
			class="container min-w-[min(22rem,calc(100svw-2rem))] rounded-l-lg rounded-br-lg bg-slate-700 p-2 shadow-md md:p-4"
		>
			<h2 class="mb-3 text-xl font-bold">被删除的记录</h2>
			<div class="mb-3 rounded-lg bg-slate-600 px-3 py-2 shadow-md">
				<div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
					<div class="rounded bg-slate-700 px-3 py-1">
						<div class="text-sm text-slate-400">记录删除占比</div>
						<div class="text-lg font-bold">
							{data.deletedStats.deleted_ranks} / {deletedStats().totalFinishes}
							<span class="text-sm font-normal">({deletedStats().rankPercent}%)</span>
						</div>
					</div>
					<div class="rounded bg-slate-700 px-3 py-1">
						<div class="text-sm text-slate-400">里程删除占比</div>
						<div class="text-lg font-bold">
							{data.deletedStats.deleted_points} / {deletedStats().totalPoints}
							<span class="text-sm font-normal">({deletedStats().pointPercent}%)</span>
						</div>
					</div>
				</div>
			</div>
			<div class="rounded-lg bg-slate-600 p-2">
				<div class="scrollbar-subtle max-h-[60svh] overflow-y-auto px-2">
					{#each data.deleted_ranks as rank, i}
						<div
							class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 rounded px-2 py-1 text-sm sm:grid-cols-[minmax(0,1fr)_5rem_11rem_11rem] sm:text-base"
							class:bg-slate-700={i % 2 == 0}
						>
							<span class="min-w-0 truncate">
								<MapLink map={rank.map} className="font-semibold" title={rank.map}
									>{rank.map}</MapLink
								>
							</span>
							<span class="justify-self-end font-mono text-slate-200 sm:justify-self-center"
								>{secondsToTime(rank.time)}</span
							>
							<span
								class="col-span-2 flex items-center gap-1 text-xs text-slate-300 sm:col-span-1 sm:text-sm"
							>
								<FlagSpan flag={rank.country} />
								<span class="sm:hidden">完成于</span>{secondsToDate(rank.timestamp)}
							</span>
							<span class="col-span-2 text-xs text-slate-400 sm:col-span-1 sm:text-sm">
								<span class="sm:hidden">删除于</span>{secondsToDate(rank.deleted_at)}
							</span>
						</div>
					{/each}
				</div>
			</div>
		</div>
	</Modal>
{/if}

<style>
	.pulse-red {
		animation: pulseRed 2s ease-in-out infinite;
	}

	@keyframes pulseRed {
		0%,
		100% {
			box-shadow: 0 0 15px rgba(220, 38, 38, 0.5);
		}
		50% {
			box-shadow: 0 0 30px rgba(220, 38, 38, 0.9);
		}
	}
</style>
