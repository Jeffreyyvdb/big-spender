import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { mergeSnapshots } from '../src/history.ts';
import { limitHits, mergeLimits, summarizeLimits } from '../src/limits.ts';
import {
	MAX_LIMIT_WINDOWS,
	usageSnapshotSchema,
	type LimitWindow,
	type UsageSnapshot
} from '../src/schema.ts';
import { createHttpServer } from '../src/serve.ts';
import { createBigSpender } from '../src/server/index.ts';
import { snapshot, withTempDir } from './helpers.ts';

const TOKEN = 'secret-token';
const DEVICES = { devices: {}, unknownDevices: 'by-id' as const };

const win = (extra: Partial<LimitWindow> = {}): LimitWindow => ({
	provider: 'claude',
	window: 'five_hour',
	resetsAt: '2026-11-14T20:00:00.000Z',
	peakPercent: 100,
	hitAt: '2026-11-14T17:30:00.000Z',
	...extra
});

const withLimits = (
	deviceId: string,
	limits: LimitWindow[],
	generatedAt?: string
): UsageSnapshot => ({
	...snapshot(deviceId, generatedAt),
	limits
});

const ingest = (bs: ReturnType<typeof createBigSpender>, body: unknown) =>
	bs.ingest(
		new Request('http://localhost/api/usage/ingest', {
			method: 'POST',
			headers: { authorization: `Bearer ${TOKEN}` },
			body: JSON.stringify(body)
		})
	);

test('a snapshot without limits still validates and stores no limits key', () => {
	assert.ok(usageSnapshotSchema.safeParse(snapshot('mac')).success);
	const { snapshot: merged } = mergeSnapshots(undefined, snapshot('mac'));
	assert.equal('limits' in merged, false);
});

test('merging keeps the highest peak and earliest hit, and is idempotent', () => {
	const a = win({ peakPercent: 80, hitAt: undefined, resetsAt: '2026-11-14T20:00:10.000Z' });
	const b = win({ resetsAt: '2026-11-14T20:00:40.000Z' });
	const c = win({ peakPercent: 100, hitAt: '2026-11-14T17:10:00.000Z' });
	const merged = mergeLimits([a], [b], [c]);
	assert.deepEqual(merged, [win({ hitAt: '2026-11-14T17:10:00.000Z' })]);
	assert.deepEqual(mergeLimits(merged, merged, [a, b, c]), merged);
});

test('windows with different providers, names or resets more than two minutes apart stay apart', () => {
	const merged = mergeLimits([
		win(),
		win({ provider: 'codex' }),
		win({ window: 'seven_day' }),
		win({ resetsAt: '2026-11-14T20:03:00.000Z' })
	]);
	assert.equal(merged.length, 4);
});

test('reports of one window whose reset crosses a minute boundary merge into the earlier reset', () => {
	const early = win({ resetsAt: '2026-11-14T19:59:59.000Z', hitAt: '2026-11-14T17:40:00.000Z' });
	const late = win({ resetsAt: '2026-11-14T20:00:01.000Z' });
	const expected = [win({ resetsAt: '2026-11-14T19:59:00.000Z' })];
	assert.deepEqual(mergeLimits([late], [early]), expected);
	assert.deepEqual(mergeLimits(expected, [early, late]), expected);
});

test('the stored history keeps windows the new snapshot no longer reports', () => {
	const old = win({ resetsAt: '2026-10-01T10:00:00.000Z', hitAt: '2026-10-01T08:00:00.000Z' });
	const current = win();
	const { snapshot: merged } = mergeSnapshots(
		withLimits('mac', [old]),
		withLimits('mac', [current])
	);
	assert.deepEqual(merged.limits, [old, current]);
	const { snapshot: plain } = mergeSnapshots(withLimits('mac', [old]), snapshot('mac'));
	assert.deepEqual(plain.limits, [old]);
});

test('past the cap the oldest windows are dropped', () => {
	const many = Array.from({ length: MAX_LIMIT_WINDOWS + 3 }, (_, i) =>
		win({ resetsAt: new Date(Date.parse('2026-01-01T00:00:00Z') + i * 600_000).toISOString() })
	);
	const merged = mergeLimits(many);
	assert.equal(merged.length, MAX_LIMIT_WINDOWS);
	assert.equal(merged[0].resetsAt, many[3].resetsAt);
});

test('ingest stores limits and merges a later report of the same window', async () => {
	await withTempDir(async (dir) => {
		const bs = createBigSpender({ dataDir: dir, ingestToken: TOKEN, devices: DEVICES });
		const first = await ingest(bs, withLimits('mac', [win({ peakPercent: 70, hitAt: undefined })]));
		assert.equal(first.status, 200);
		const second = await ingest(bs, withLimits('mac', [win()], '2026-11-14T23:00:00Z'));
		assert.equal(second.status, 200);
		const stored = JSON.parse(await readFile(join(dir, 'mac.json'), 'utf8')) as UsageSnapshot;
		assert.deepEqual(stored.limits, [win()]);
	});
});

test('a server rejects an unknown key inside a window', async () => {
	await withTempDir(async (dir) => {
		const bs = createBigSpender({ dataDir: dir, ingestToken: TOKEN, devices: DEVICES });
		const res = await ingest(bs, withLimits('mac', [{ ...win(), extra: 1 } as LimitWindow]));
		assert.equal(res.status, 422);
	});
});

const NOW = Date.parse('2026-11-14T22:30:00Z');
const DAY = 86_400_000;

async function limitsOf(windows: Record<string, LimitWindow[]>, now = NOW) {
	return withTempDir(async (dir) => {
		const bs = createBigSpender({ dataDir: dir, ingestToken: TOKEN, devices: DEVICES });
		for (const [device, limits] of Object.entries(windows)) {
			assert.equal((await ingest(bs, withLimits(device, limits))).status, 200);
		}
		return { limits: await bs.limits(now), summary: await bs.summary(now) };
	});
}

test('limits() counts a window reported by two devices once and attributes it to its day', async () => {
	const hit = win({ hitAt: '2026-11-14T17:30:00.000Z', resetsAt: '2026-11-14T20:00:00.000Z' });
	const { limits } = await limitsOf({
		mac: [hit, win({ resetsAt: '2026-11-13T12:00:00.000Z', hitAt: undefined, peakPercent: 40 })],
		pc: [{ ...hit, resetsAt: '2026-11-14T20:00:30.000Z' }]
	});
	assert.equal(limits.bucket, 'day');
	assert.equal(limits.to, '2026-11-15T00:00:00.000Z');
	assert.equal(Date.parse(limits.to) - Date.parse(limits.from), 90 * DAY);
	assert.deepEqual(
		limits.providers.map((p) => p.provider),
		['claude']
	);
	const [w] = limits.providers[0].windows;
	assert.equal(w.window, 'five_hour');
	assert.equal(w.observed, 2);
	assert.equal(w.hit, 1);
	assert.equal(w.lockedHours, 2.5);
	assert.equal(w.lastHit, '2026-11-14');
	assert.equal(w.series.hits.length, 90);
	assert.deepEqual(w.series.hits.slice(-3), [0, 0, 1]);
	assert.deepEqual(w.series.lockedHours.slice(-3), [0, 0, 2.5]);
	assert.deepEqual(w.series.peakPercent.slice(-3), [null, 40, 100]);
	assert.ok(w.series.peakPercent.slice(0, -2).every((p) => p === null));
});

test('limits() shows a window that resets after today on today, with its peak so far', async () => {
	const { limits } = await limitsOf({
		mac: [
			win({
				window: 'seven_day',
				resetsAt: '2026-11-19T07:16:00.000Z',
				hitAt: undefined,
				peakPercent: 66
			})
		]
	});
	const [w] = limits.providers[0].windows;
	assert.equal(w.observed, 1);
	assert.equal(w.hit, 0);
	assert.deepEqual(w.series.peakPercent.slice(-2), [null, 66]);
});

test('limits() counts a block before the previous reset as one lockout that ran longer', async () => {
	// Claude moved the reset while blocked: 20:46 said 00:20, 22:23 said 01:40.
	const { limits } = await limitsOf(
		{
			mac: [
				win({ hitAt: '2026-11-13T20:46:00.000Z', resetsAt: '2026-11-14T00:20:00.000Z' }),
				win({ hitAt: '2026-11-13T22:23:00.000Z', resetsAt: '2026-11-14T01:40:00.000Z' }),
				win({ hitAt: '2026-11-14T02:05:00.000Z', resetsAt: '2026-11-14T06:40:00.000Z' })
			]
		},
		Date.parse('2026-11-14T22:30:00Z')
	);
	const [w] = limits.providers[0].windows;
	assert.equal(w.observed, 2);
	assert.equal(w.hit, 2);
	// 20:46 to 01:40 is 4.9 h, then 02:05 to 06:40 is 4.6 h (4.58).
	assert.equal(w.lockedHours, 9.5);
	assert.deepEqual(w.series.hits.slice(-2), [1, 1]);
	assert.deepEqual(w.series.lockedHours.slice(-2), [4.9, 4.6]);
});

test('limits() leaves out windows older than 90 days and the public summary is unchanged', async () => {
	const old = win({ resetsAt: '2026-06-01T00:00:00.000Z', hitAt: '2026-06-01T00:00:00.000Z' });
	const withWindows = await limitsOf({ mac: [old, win()] });
	assert.equal(withWindows.limits.providers[0].windows[0].observed, 1);
	const without = await limitsOf({ mac: [] });
	assert.deepEqual(without.limits.providers, []);
	assert.deepEqual(withWindows.summary, without.summary);
});

test('GET /api/usage/limits answers JSON', async () => {
	await withTempDir(async (dir) => {
		const bs = createBigSpender({ dataDir: dir, ingestToken: TOKEN, devices: DEVICES });
		// No hit: an unhit window counts on its reset day, so this one stays in range whenever it runs.
		await ingest(
			bs,
			withLimits('mac', [win({ resetsAt: new Date().toISOString(), hitAt: undefined })])
		);
		const server = createHttpServer(bs);
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
			const res = await fetch(`${base}/api/usage/limits`);
			assert.equal(res.status, 200);
			assert.match(res.headers.get('cache-control') ?? '', /max-age=300/);
			const body = (await res.json()) as { providers: { windows: { window: string }[] }[] };
			assert.equal(body.providers[0].windows[0].window, 'five_hour');
			assert.equal(JSON.stringify(body).includes('"mac"'), false);
			const page = await (await fetch(base)).text();
			assert.match(page, /Usage limits/);
			assert.match(page, /Claude Code · 5-hour/);
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

test('limitHits lists the devices that hit one window instance, earliest first', () => {
	const mac = withLimits('mac', [
		win({
			resetsAt: '2026-11-14T20:00:00.000Z',
			hitAt: '2026-11-14T17:30:00.000Z',
			peakPercent: 100
		})
	]);
	const pi = withLimits('pi', [
		win({
			resetsAt: '2026-11-14T20:01:00.000Z',
			hitAt: '2026-11-14T17:20:00.000Z',
			peakPercent: 99
		})
	]);
	const quiet = withLimits('nas', [
		win({ resetsAt: '2026-11-14T20:00:30.000Z', hitAt: undefined, peakPercent: 70 })
	]);
	const report = limitHits([mac, pi, quiet], Date.parse('2026-11-15T00:00:00Z'));
	assert.equal(report.generatedAt, '2026-11-15T00:00:00.000Z');
	assert.deepEqual(report.hits, [
		{
			provider: 'claude',
			window: 'five_hour',
			resetsAt: '2026-11-14T20:00:00.000Z',
			hitAt: '2026-11-14T17:20:00.000Z',
			devices: [
				{ deviceId: 'pi', hitAt: '2026-11-14T17:20:00.000Z', peakPercent: 99 },
				{ deviceId: 'mac', hitAt: '2026-11-14T17:30:00.000Z', peakPercent: 100 }
			]
		}
	]);
});

test('limitHits skips windows nobody hit and sorts hits by time', () => {
	const snap = withLimits('mac', [
		win({
			window: 'seven_day',
			resetsAt: '2026-11-20T00:00:00.000Z',
			hitAt: '2026-11-14T10:00:00.000Z'
		}),
		win({ hitAt: undefined, peakPercent: 50, resetsAt: '2026-11-14T15:00:00.000Z' }),
		win({ resetsAt: '2026-11-14T20:00:00.000Z', hitAt: '2026-11-14T09:00:00.000Z' })
	]);
	const { hits } = limitHits([snap], 0);
	assert.deepEqual(
		hits.map((h) => [h.window, h.hitAt]),
		[
			['five_hour', '2026-11-14T09:00:00.000Z'],
			['seven_day', '2026-11-14T10:00:00.000Z']
		]
	);
});

test('limitHits keeps the earliest hit and highest peak when one device reports an instance twice', () => {
	const snap = withLimits('mac', [
		win({
			resetsAt: '2026-11-14T20:00:10.000Z',
			hitAt: '2026-11-14T17:40:00.000Z',
			peakPercent: 90
		}),
		win({
			resetsAt: '2026-11-14T20:00:50.000Z',
			hitAt: '2026-11-14T17:30:00.000Z',
			peakPercent: 100
		})
	]);
	assert.deepEqual(limitHits([snap], 0).hits[0].devices, [
		{ deviceId: 'mac', hitAt: '2026-11-14T17:30:00.000Z', peakPercent: 100 }
	]);
});

// Accounts

const A = 'accountAAAAAAAAA';
const B = 'accountBBBBBBBBB';

test('two accounts whose windows reset in the same minute stay two instances', () => {
	const merged = mergeLimits([win({ account: A })], [win({ account: B, peakPercent: 30 })]);
	assert.deepEqual(
		merged.map((w) => [w.account, w.peakPercent]),
		[
			[A, 100],
			[B, 30]
		]
	);
	assert.deepEqual(mergeLimits(merged, merged), merged);
});

test('a window without an account joins the account whose reset is nearest', () => {
	const log = win({ hitAt: '2026-11-14T17:00:00.000Z', resetsAt: '2026-11-14T20:02:00.000Z' });
	const a = win({
		account: A,
		hitAt: undefined,
		peakPercent: 60,
		resetsAt: '2026-11-14T20:00:00.000Z'
	});
	const b = win({
		account: B,
		hitAt: undefined,
		peakPercent: 20,
		resetsAt: '2026-11-14T20:02:00.000Z'
	});
	const merged = mergeLimits([a, b], [log]);
	assert.deepEqual(
		merged.map((w) => [w.account, w.peakPercent, w.hitAt]),
		[
			[A, 60, undefined],
			[B, 100, '2026-11-14T17:00:00.000Z']
		]
	);
	assert.deepEqual(mergeLimits(merged, [log]), merged);
});

test('windows without an account from an older collector join the accounted one, so the upgrade counts once', async () => {
	const { limits } = await limitsOf({
		mac: [win()],
		pc: [win({ account: A, hitAt: '2026-11-14T17:31:00.000Z' })]
	});
	const [w] = limits.providers[0].windows;
	assert.equal(w.observed, 1);
	assert.equal(w.hit, 1);
});

test("limits() counts a second account blocked during the first one's lockout as its own hit", async () => {
	const { limits } = await limitsOf({
		mac: [
			win({ account: A, hitAt: '2026-11-14T17:00:00.000Z', resetsAt: '2026-11-14T20:00:00.000Z' }),
			win({ account: B, hitAt: '2026-11-14T18:00:00.000Z', resetsAt: '2026-11-14T21:00:00.000Z' })
		]
	});
	const [w] = limits.providers[0].windows;
	assert.equal(w.observed, 2);
	assert.equal(w.hit, 2);
	assert.equal(w.lockedHours, 6);
});

test('limits() lets a refusal without an account extend the one lockout running then', async () => {
	// The poll saw A blocked until 00:20; a later refusal says the reset moved to 01:40.
	const { limits } = await limitsOf(
		{
			mac: [
				win({
					account: A,
					hitAt: '2026-11-13T20:46:00.000Z',
					resetsAt: '2026-11-14T00:20:00.000Z'
				}),
				win({ hitAt: '2026-11-13T22:23:00.000Z', resetsAt: '2026-11-14T01:40:00.000Z' })
			]
		},
		Date.parse('2026-11-14T22:30:00Z')
	);
	const [w] = limits.providers[0].windows;
	assert.equal(w.hit, 1);
	assert.equal(w.lockedHours, 4.9);
});

test('limitHits names the account of each instance and the schema takes only a hash', () => {
	const report = limitHits(
		[withLimits('mac', [win({ account: A })]), withLimits('pc', [win({ account: B })])],
		Date.parse('2026-11-15T00:00:00Z')
	);
	assert.deepEqual(
		report.hits.map((h) => h.account),
		[A, B]
	);
	const bad = { ...snapshot('mac'), limits: [win({ account: 'someone@example.com' })] };
	assert.equal(usageSnapshotSchema.safeParse(bad).success, false);
});

test('the public limits summary names no account', async () => {
	const { limits } = await limitsOf({ mac: [win({ account: A })] });
	assert.ok(!JSON.stringify(limits).includes(A));
});

test('limits() does not count windows that were never used, as older collectors stored them', async () => {
	const idle = (resetsAt: string) =>
		win({ window: 'five_hour', resetsAt, peakPercent: 0, hitAt: undefined });
	const { limits } = await limitsOf({
		mac: [
			idle('2026-11-14T10:01:00.000Z'),
			idle('2026-11-14T11:02:00.000Z'),
			win({ resetsAt: '2026-11-14T20:00:00.000Z' })
		]
	});
	const [w] = limits.providers[0].windows;
	assert.equal(w.observed, 1);
	assert.equal(w.hit, 1);
});

test("one account's drifting reports are never split by another account's nearby window", () => {
	const a = win({
		account: A,
		hitAt: undefined,
		peakPercent: 40,
		resetsAt: '2026-11-14T20:00:00.000Z'
	});
	const b1 = win({
		account: B,
		hitAt: undefined,
		peakPercent: 50,
		resetsAt: '2026-11-14T20:02:00.000Z'
	});
	const b2 = win({ account: B, resetsAt: '2026-11-14T20:03:00.000Z' });
	const expected = [
		[A, '2026-11-14T20:00:00.000Z', 40],
		[B, '2026-11-14T20:02:00.000Z', 100]
	];
	const shape = (list: LimitWindow[]) => list.map((w) => [w.account, w.resetsAt, w.peakPercent]);
	assert.deepEqual(shape(mergeLimits([a, b1], [b2])), expected);
	assert.deepEqual(shape(mergeLimits([b2], [a], [b1])), expected);
	const log = win({ resetsAt: '2026-11-14T20:03:00.000Z' });
	assert.deepEqual(shape(mergeLimits([a, b1], [log])), expected);
});

test('windows without an account attach by distance to accounted reports only, in any order', () => {
	const at = (t: string, extra: Partial<LimitWindow> = {}) =>
		win({ hitAt: undefined, peakPercent: 10, resetsAt: `2026-11-14T${t}:00.000Z`, ...extra });
	const shape = (list: LimitWindow[]) =>
		list.map((w) => [w.account ?? null, w.resetsAt, w.peakPercent]);
	const a = at('20:00', { account: A, peakPercent: 40 });
	const b = at('20:04', { account: B, peakPercent: 50 });
	const u1 = at('20:02', { peakPercent: 60 });
	const u2 = at('20:03', { peakPercent: 70 });
	assert.deepEqual(shape(mergeLimits([a, b, u1, u2])), shape(mergeLimits([a, b, u2, u1])));
	assert.deepEqual(shape(mergeLimits([a, b, u1, u2])), [
		[A, '2026-11-14T20:00:00.000Z', 60],
		[B, '2026-11-14T20:04:00.000Z', 70]
	]);

	const chain = [
		a,
		at('20:02', { peakPercent: 80 }),
		at('20:04', { peakPercent: 90 }),
		at('20:06', { peakPercent: 95 })
	];
	const expected = [
		[A, '2026-11-14T20:00:00.000Z', 80],
		[null, '2026-11-14T20:04:00.000Z', 95]
	];
	assert.deepEqual(shape(mergeLimits(chain)), expected);
	assert.deepEqual(shape(mergeLimits([...chain].reverse())), expected);
	assert.deepEqual(shape(mergeLimits(mergeLimits(chain), [chain[3]])), expected);
});

test('merging again with reports already merged changes nothing, and one refusal hits one account', () => {
	const at = (t: string, extra: Partial<LimitWindow> = {}) =>
		win({ hitAt: undefined, peakPercent: 10, resetsAt: `2026-11-14T${t}:00.000Z`, ...extra });
	const shape = (list: LimitWindow[]) =>
		list.map((w) => [w.account ?? null, w.resetsAt, w.peakPercent, w.hitAt ?? null]);
	const a1 = at('20:00', { account: A, peakPercent: 40 });
	const a2 = at('20:02', { account: A, peakPercent: 50 });
	const b = at('20:05', { account: B, peakPercent: 30 });
	const u = at('20:03', { peakPercent: 100, hitAt: '2026-11-14T17:00:00.000Z' });
	for (const reports of [
		[a1, a2, u],
		[a1, a2, b, u]
	]) {
		const once = mergeLimits(reports);
		assert.deepEqual(shape(mergeLimits(once, [u])), shape(once));
		assert.deepEqual(
			shape(mergeLimits(mergeLimits(reports.filter((r) => r !== u)), [u])),
			shape(once)
		);
		assert.equal(once.filter((w) => w.hitAt).length, 1);
	}
});

test('a window without an account at equal distance joins the first account in sort order', () => {
	const at = (t: string, extra: Partial<LimitWindow> = {}) =>
		win({ hitAt: undefined, peakPercent: 10, resetsAt: `2026-11-14T${t}.000Z`, ...extra });
	const joined = (reports: LimitWindow[]) => {
		const merged = mergeLimits(reports);
		assert.deepEqual(mergeLimits([...reports].reverse()), merged);
		return merged.filter((w) => w.peakPercent === 90).map((w) => w.account ?? null);
	};
	const log = at('20:02:00', { peakPercent: 90 });
	// Two accounts reset in the same minute, at different seconds.
	assert.deepEqual(joined([at('20:02:05', { account: B }), at('20:02:50', { account: A }), log]), [
		A
	]);
	// One before and one after: the account decides, not which side it is on.
	assert.deepEqual(joined([at('20:01:00', { account: B }), at('20:03:00', { account: A }), log]), [
		A
	]);
	assert.deepEqual(joined([at('20:00:00', { account: A }), at('20:04:00', { account: B }), log]), [
		A
	]);
	// A nearer reset beats the first account.
	assert.deepEqual(joined([at('20:00:00', { account: A }), at('20:03:00', { account: B }), log]), [
		B
	]);
	// The slack is exactly two minutes, seconds aside.
	assert.deepEqual(joined([at('20:04:59', { account: A }), log]), [A]);
	assert.deepEqual(joined([at('20:05:00', { account: A }), log]), [null]);
});

test('merging and summarizing do work in proportion to the number of windows', () => {
	// Counted, not timed: dates parsed plus array elements iterated (which includes spreads).
	const workFor = (n: number) => {
		const limits = Array.from({ length: n }, (_, i) =>
			win({
				...(i % 2 ? { account: A } : {}),
				resetsAt: new Date(NOW - i * 600_000).toISOString(),
				hitAt: undefined
			})
		);
		const snapshots = [withLimits('mac', limits)];
		const { parse } = Date;
		const iterate = Array.prototype[Symbol.iterator];
		let work = 0;
		Date.parse = (s) => {
			work++;
			return parse(s);
		};
		Array.prototype[Symbol.iterator] = function* (this: unknown[]) {
			for (let i = 0; i < this.length; i++) {
				work++;
				yield this[i];
			}
		} as typeof iterate;
		try {
			summarizeLimits(snapshots, NOW);
		} finally {
			Date.parse = parse;
			Array.prototype[Symbol.iterator] = iterate;
		}
		return work;
	};
	const small = workFor(500);
	const large = workFor(2_000);
	// Four times the windows: 4x, a little more for sorting, 16x when quadratic.
	assert.ok(large < small * 6, `${small} steps for 500 windows, ${large} for 2,000`);
});
