import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupAgents, insights, limitWindowLabel, type Sentence } from '../src/insights.ts';
import { summarizeLimits } from '../src/limits.ts';
import { renderPage } from '../src/page.ts';
import type { LimitWindow, UsageProvider, UsageSnapshot } from '../src/schema.ts';
import { summarize } from '../src/summary.ts';
import { row, snapshot } from './helpers.ts';

const NOW = Date.parse('2026-11-14T22:30:00Z');
const CONFIG = {
	devices: {
		mac: { name: 'MacBook', color: '#7fa034' },
		home: { name: 'Home agent', color: '#d77343' }
	},
	unknownDevices: 'other' as const
};

type Use = [day: string, provider: UsageProvider, cost: number];

function snap(deviceId: string, uses: Use[], limits: LimitWindow[] = []): UsageSnapshot {
	const hourly = uses.map(([day, provider, cost]) => ({
		...row(`${day}T10:00:00Z`, 'some-model', cost),
		provider
	}));
	return { ...snapshot(deviceId), hourly, limits };
}

const hit = (provider: UsageProvider, hitAt: string, window = 'five_hour'): LimitWindow => ({
	provider,
	window,
	hitAt,
	resetsAt: new Date(Date.parse(hitAt) + 3_600_000).toISOString(),
	peakPercent: 100
});

const text = (s: Sentence | null) => s && s.before + s.figure + s.after;

function read(snaps: UsageSnapshot[], range: '7d' | 'all' = '7d', voice?: 'I' | 'you') {
	const result = insights(
		summarize(snaps, NOW, CONFIG).ranges[range],
		summarizeLimits(snaps, NOW),
		{ voice }
	);
	const s = result.sentences;
	return {
		...result,
		text: {
			total: text(s.total),
			agent: text(s.agent),
			machine: text(s.machine),
			limits: text(s.limits)
		}
	};
}

test('says the total, the peak day, the leaders and the days a limit was hit', () => {
	const home = snap(
		'home',
		[
			['2026-11-13', 'claude', 60],
			['2026-11-14', 'claude', 20]
		],
		[
			hit('claude', '2026-11-13T09:00:00Z'),
			hit('claude', '2026-11-13T15:00:00Z'),
			hit('codex', '2026-11-13T12:00:00Z', 'seven_day'),
			hit('codex', '2026-11-10T12:00:00Z')
		]
	);
	const r = read([home, snap('mac', [['2026-11-14', 'codex', 20]])], '7d', 'I');
	assert.deepEqual(r.text, {
		total: 'I used $100 of AI tokens in 7 days, peaking at $60 on Nov 13.',
		agent: '80% of it was Claude Code.',
		machine: '80% of it ran on my Home agent.',
		limits: 'I hit a usage limit on 2 of 7 days.'
	});
	assert.equal(r.peak, 5);
	assert.deepEqual(r.limits, [[], [], ['Codex'], [], [], ['Claude Code', 'Codex'], []]);
	assert.deepEqual(JSON.parse(JSON.stringify(r)), r);
});

test('speaks to the reader unless told otherwise', () => {
	const r = read([snap('home', [['2026-11-14', 'claude', 5]])]);
	assert.deepEqual(r.text, {
		total: 'You used $5.00 of AI tokens in 7 days, peaking at $5.00 on Nov 14.',
		agent: 'All of it was a mix of small agents.',
		machine: 'All of it ran on your Home agent.',
		limits: 'You hit a usage limit on none of the 7 days.'
	});
});

test('a leader below half is named as the largest share', () => {
	const r = read([
		snap('home', [
			['2026-11-14', 'claude', 40],
			['2026-11-14', 'codex', 35],
			['2026-11-14', 'antigravity', 25]
		])
	]);
	assert.equal(r.text.agent, 'The largest share, 40%, was Claude Code.');
});

test('a tiny second part keeps the leader below 100%', () => {
	const r = read([
		snap('home', [['2026-11-14', 'claude', 9990]]),
		snap('mac', [['2026-11-14', 'claude', 1]])
	]);
	assert.equal(r.text.machine, '99% of it ran on your Home agent.');
	assert.equal(r.text.agent, 'All of it was Claude Code.');
});

test('Other comes last and never leads while a named part exists', () => {
	const r = read([
		snap('home', [
			['2026-11-14', 'claude', 11],
			['2026-11-14', 'codex', 9],
			['2026-11-14', 'grok', 8]
		])
	]);
	assert.deepEqual(
		r.agents.map((a) => [a.name, a.cost, a.members?.map((m) => m.provider)]),
		[
			['Claude Code', 11, undefined],
			['Other', 17, ['codex', 'grok']]
		]
	);
	assert.equal(r.text.agent, 'The largest named share, 39%, was Claude Code.');
});

test("Cursor's account is not called a machine", () => {
	const cursor = { ...snap('cursor', [['2026-11-14', 'cursor', 20]]), pricingSource: 'cursor' };
	const range = summarize([cursor], NOW, { devices: {} }).ranges['7d'];
	assert.equal(text(insights(range).sentences.machine), 'All of it came from your Cursor account.');
});

test('all time is told in weeks, without a limits sentence', () => {
	const r = read(
		[snap('home', [['2026-11-11', 'claude', 50]], [hit('claude', '2026-11-11T09:00:00Z')])],
		'all'
	);
	assert.equal(
		r.text.total,
		'You used $50 of AI tokens in total, peaking at $50 in the week of Nov 9.'
	);
	assert.equal(r.limits, null);
	assert.equal(r.text.limits, null);
});

test('no usage gives one sentence and no leaders', () => {
	const r = read([]);
	assert.equal(r.text.total, 'You used no AI tokens in 7 days.');
	assert.equal(r.peak, null);
	assert.equal(r.text.agent, null);
	assert.equal(r.text.machine, null);
});

test('agent groups add up to the range total', () => {
	const range = summarize(
		[
			snap('home', [
				['2026-11-14', 'codex', 40],
				['2026-11-14', 'claude', 20],
				['2026-11-13', 'grok', 2],
				['2026-11-14', 'pi', 3]
			])
		],
		NOW,
		CONFIG
	).ranges['7d'];
	const groups = groupAgents(range.providers);
	assert.deepEqual(
		groups.map((g) => [g.key, g.cost]),
		[
			['claude', 20],
			['codex', 40],
			['other', 5]
		]
	);
	assert.deepEqual(groups[2].series.cost.slice(-2), [2, 3]);
	assert.equal(
		groups.reduce((n, g) => n + g.tokens, 0),
		range.tokens.processed
	);
});

test('limit window names read as a length and the model they are scoped to', () => {
	assert.deepEqual(
		['five_hour', 'seven_day', 'seven_day_opus', 'five_hour_3p', 'monthly_credits'].map(
			limitWindowLabel
		),
		['5-hour', 'weekly', 'weekly Opus', '5-hour Claude/GPT', 'monthly credits']
	);
});

test('the page opens with the 30-day sentences, and escapes machine names', () => {
	const snaps = [
		snap('home', [['2026-11-14', 'claude', 80]], [hit('claude', '2026-11-14T09:00:00Z')])
	];
	const summary = summarize(snaps, NOW, {
		devices: { home: { name: 'A<i>', color: 'red;x' } }
	});
	const html = renderPage(summary, summarizeLimits(snaps, NOW));
	assert.match(html, /You used <strong>\$80<\/strong> of AI tokens in 30 days/);
	assert.match(html, /ran on your A&#60;i&#62;\./);
	assert.match(html, /<strong>1 of 30<\/strong> days/);
	assert.match(html, /title="Nov 14: Claude Code"/);
	assert.doesNotMatch(html, /<i>|red;x|<script/);
	// Without limits, or without usage, the page leaves those parts out.
	assert.doesNotMatch(renderPage(summary), /usage limit/i);
	assert.doesNotMatch(renderPage(summarize([], NOW, CONFIG)), /peaking/);
});

const TRICKY_COSTS = [
	0, -0, 1e-9, -1e-9, 0.004, 0.005, 0.045, 1.005, 9.994, 9.995, 9.999, 10, 10.5, 11.5, 99.995,
	999.5, 999.994, 999.995, 999.999, 1000, 1234.5, 999_999.995, 1e6, 1e9, 1_234_567_890.125, 1e15,
	-0.004, -5, -1234.567
];

test('money and dates read exactly as toLocaleString writes them', () => {
	const usd = (n: number, digits: number) =>
		`$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
	const date = (iso: string) =>
		new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

	// One point per day of a leap year, so every date and every cost shows up in a title.
	const series = Array.from({ length: 366 }, (_, i) => ({
		start: new Date(Date.UTC(2028, 0, 1 + i)).toISOString(),
		cost: TRICKY_COSTS[i] ?? i * 7.919,
		tokens: 0
	}));
	const summary = summarize([snap('mac', [['2026-11-14', 'claude', 1]])], NOW, CONFIG);
	const base = summary.ranges['30d'];
	summary.ranges['30d'] = { ...base, series, sessions: 1_234_567 };
	const html = renderPage(summary);
	assert.deepEqual(
		[...html.matchAll(/title="([^"]*)"/g)].map((m) => m[1]),
		series.map((p) => `${date(p.start)}: ${usd(p.cost, 2)}`)
	);
	assert.ok(html.includes(`<p>${(1_234_567).toLocaleString('en-US')} sessions`));

	for (const totalCost of TRICKY_COSTS) {
		for (const point of [series[59], series[365]]) {
			const range = { ...base, totalCost, series: [{ ...point, cost: Math.abs(totalCost) || 1 }] };
			const { total } = insights(range).sentences;
			const peak = range.series[0].cost;
			assert.equal(total.figure, usd(totalCost, totalCost < 10 ? 2 : 0));
			assert.ok(
				total.after.endsWith(`at ${usd(peak, peak < 10 ? 2 : 0)} on ${date(point.start)}.`)
			);
		}
	}
});

test('rendering a page again builds no formatters', (t) => {
	const summary = summarize([snap('mac', [['2026-11-14', 'claude', 80]])], NOW, CONFIG);
	renderPage(summary);
	const calls = [
		t.mock.method(Number.prototype, 'toLocaleString'),
		t.mock.method(Date.prototype, 'toLocaleDateString'),
		t.mock.method(Intl, 'NumberFormat'),
		t.mock.method(Intl, 'DateTimeFormat')
	];
	assert.match(renderPage(summary), /Nov 14: \$80\.00/);
	assert.deepEqual(
		calls.map((c) => c.mock.callCount()),
		[0, 0, 0, 0]
	);
});
