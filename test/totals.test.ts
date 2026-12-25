import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DeviceConfig } from '../src/devices.ts';
import { summarizeLimits } from '../src/limits.ts';
import type { LimitWindow, UsageSnapshot } from '../src/schema.ts';
import { createBigSpender } from '../src/server/index.ts';
import { cachedTotals } from '../src/server/totals.ts';
import { fileStore, type SnapshotStore } from '../src/store.ts';
import { summarize } from '../src/summary.ts';
import { row, snapshot, withTempDir } from './helpers.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TTL = 5 * MINUTE;
const NOON = Date.parse('2026-11-14T12:00:00Z');
const MIDNIGHT = Date.parse('2026-11-15T00:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

/** A store that lists `held.snapshots`, and totals that count how often they are computed. */
function counted(...snapshots: UsageSnapshot[]) {
	const held = { snapshots, computed: 0, fail: false };
	const store: SnapshotStore = {
		list: async () => [...held.snapshots],
		save: async () => 'stored'
	};
	const totals = cachedTotals(store, (list, now) => {
		held.computed++;
		if (held.fail) throw new Error('compute failed');
		return { generatedAt: iso(now), devices: list.map((s) => s.deviceId) };
	});
	return { held, totals };
}

const ingest = (bs: ReturnType<typeof createBigSpender>, body: UsageSnapshot) =>
	bs.ingest(
		new Request('http://localhost/', {
			method: 'POST',
			headers: { authorization: 'Bearer t' },
			body: JSON.stringify(body)
		})
	);

test('one computation lasts the UTC day, in a new object with a new time every five minutes', async () => {
	const { held, totals } = counted(snapshot('mac'));
	const first = await totals.read(NOON);
	assert.equal(await totals.read(NOON + TTL - 1), first);
	let previous = first;
	for (let now = NOON + TTL; now < MIDNIGHT; now += TTL) {
		const next = await totals.read(now);
		assert.notEqual(next, previous);
		assert.deepEqual(next, { ...first, generatedAt: iso(now) });
		assert.deepEqual(Object.keys(next), Object.keys(first));
		assert.equal(await totals.read(now + TTL - 1), next);
		previous = next;
	}
	assert.equal(held.computed, 1);
	await totals.read(MIDNIGHT + TTL);
	assert.equal(held.computed, 2);
	await totals.read(MIDNIGHT + DAY + TTL);
	assert.equal(held.computed, 3);
});

test('totals are computed again after a drop, or for another list of snapshots', async () => {
	const { held, totals } = counted(snapshot('mac'), snapshot('pi'));
	let now = NOON;
	const computes = async (expected: number) => {
		const before = held.computed;
		await totals.read((now += TTL));
		assert.equal(held.computed - before, expected);
	};
	await computes(1);
	await computes(0);
	totals.drop();
	await computes(1);
	// Nothing tells the cache about these, as with a store that others write to.
	held.snapshots[0] = { ...held.snapshots[0] };
	await computes(1);
	held.snapshots.push(snapshot('laptop'));
	await computes(1);
	held.snapshots.pop();
	await computes(1);
	held.snapshots.reverse();
	await computes(1);
	await computes(0);
});

test('callers that wait together after five minutes share one new object', async () => {
	const { held, totals } = counted(snapshot('mac'));
	await totals.read(NOON);
	const readers = await Promise.all(Array.from({ length: 50 }, () => totals.read(NOON + TTL)));
	assert.equal(new Set(readers).size, 1);
	assert.equal(held.computed, 1);
});

test('a failed computation reaches its caller and is not reused', async () => {
	const { held, totals } = counted(snapshot('mac'));
	const first = await totals.read(NOON);
	held.snapshots = [snapshot('pi')];
	held.fail = true;
	for (const now of [NOON + TTL, NOON + TTL + 1]) {
		await assert.rejects(totals.read(now), /compute failed/);
	}
	held.fail = false;
	assert.deepEqual((await totals.read(NOON + TTL + 2)).devices, ['pi']);
	assert.deepEqual(first.devices, ['mac']);
	assert.equal(held.computed, 4);
});

test('a caller that edits a result spoils it for five minutes at most', async () => {
	await withTempDir(async (dir) => {
		const store = fileStore(dir);
		await store.save(snapshot('mac'));
		const bs = createBigSpender({ dataDir: dir, ingestToken: 't', devices: { devices: {} } });
		for (const now of [NOON, NOON + TTL, NOON + 2 * TTL]) {
			const value = await bs.summary(now);
			assert.deepEqual(value, summarize(await store.list(), now, { devices: {} }));
			value.ranges['7d'].devices.length = 0;
			value.ranges['7d'].series[0].cost = 99;
			value.ranges['7d'].tokens.output = -1;
		}
	});
});

test('device names edited in place show after five minutes', async () => {
	await withTempDir(async (dir) => {
		const devices: DeviceConfig = { devices: { mac: { name: 'Mac', color: '#111111' } } };
		const bs = createBigSpender({ dataDir: dir, ingestToken: 't', devices });
		await ingest(bs, snapshot('mac'));
		await ingest(bs, snapshot('pi'));
		const names = async (now: number) =>
			(await bs.summary(now)).ranges['7d'].devices.map((d) => d.name);
		assert.deepEqual(await names(NOON), ['Mac', 'pi']);
		devices.devices.mac.name = 'Laptop';
		assert.deepEqual(await names(NOON + TTL), ['Laptop', 'pi']);
		devices.unknownDevices = 'other';
		assert.deepEqual(await names(NOON + 2 * TTL), ['Laptop', 'Other']);
	});
});

// The totals may only outlive the five minutes because the store reads its files once.
test('files changed by others show after a restart, not after five minutes', async () => {
	await withTempDir(async (dir) => {
		const open = () =>
			createBigSpender({ dataDir: dir, ingestToken: 't', devices: { devices: {} } });
		const bs = open();
		await ingest(bs, snapshot('mac'));
		const costs = async (from: ReturnType<typeof open>, now: number) =>
			(await from.summary(now)).ranges['7d'].devices.map((d) => [d.name, d.cost]);
		assert.deepEqual(await costs(bs, NOON), [['mac', 4]]);

		await writeFile(join(dir, 'mac.json'), JSON.stringify(snapshot('mac', undefined, 9)));
		await fileStore(dir).save(snapshot('pi'));
		assert.deepEqual(await costs(bs, NOON + TTL), [['mac', 4]]);
		assert.deepEqual(await costs(bs, MIDNIGHT), [['mac', 4]]);
		assert.deepEqual(await costs(open(), NOON), [
			['mac', 9],
			['pi', 4]
		]);
		await rm(join(dir, 'mac.json'));
		assert.deepEqual(await costs(open(), NOON), [['pi', 4]]);
	});
});

test('a limit window that resets between two calls reads as if computed anew', async () => {
	await withTempDir(async (dir) => {
		const limit = (resetsAt: number, extra: Partial<LimitWindow> = {}): LimitWindow => ({
			provider: 'claude',
			window: 'five_hour',
			resetsAt: iso(resetsAt),
			peakPercent: 40,
			...extra
		});
		const bs = createBigSpender({ dataDir: dir, ingestToken: 't', devices: { devices: {} } });
		await ingest(bs, {
			...snapshot('mac'),
			limits: [
				limit(NOON + 7 * MINUTE),
				limit(MIDNIGHT - 1),
				limit(MIDNIGHT + 3 * HOUR, { peakPercent: 70 }),
				limit(MIDNIGHT + 3 * DAY, {
					window: 'seven_day',
					peakPercent: 100,
					hitAt: iso(NOON + 20 * MINUTE)
				})
			]
		});
		const stored = await fileStore(dir).list();
		for (let now = NOON; now < MIDNIGHT + 5 * DAY; now += TTL) {
			assert.deepEqual(await bs.limits(now), summarizeLimits(stored, now));
		}
		// The window that resets tomorrow is still open, so it counts today until the day turns.
		const again = createBigSpender({ dataDir: dir, ingestToken: 't', devices: { devices: {} } });
		const lastDays = async (now: number) =>
			(await again.limits(now)).providers[0].windows[0].series.peakPercent.slice(-2);
		assert.deepEqual(await lastDays(NOON), [null, 70]);
		assert.deepEqual(await lastDays(MIDNIGHT - 1), [null, 70]);
		assert.deepEqual(await lastDays(MIDNIGHT + TTL), [40, 70]);
	});
});

/** Small seeded generator, so a failure repeats. */
function random(seed: number) {
	let s = seed;
	const next = () => (s = (s * 48_271) % 2_147_483_647) / 2_147_483_647;
	return {
		int: (max: number) => Math.floor(next() * max),
		pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]
	};
}

test('random posts and times read exactly as with a computation every five minutes', async () => {
	for (let seed = 1; seed <= 15; seed++) {
		await withTempDir(async (dir) => {
			const { int, pick } = random(seed);
			const devices: DeviceConfig = {
				devices: { mac: { name: 'Mac', color: '#111111' }, pi: { name: 'Mac', color: '#222222' } },
				unknownDevices: pick(['by-id', 'other'])
			};
			const bs = createBigSpender({ dataDir: dir, ingestToken: 't', devices });
			const store = fileStore(dir);
			// What `summary` and `limits` did before they reused totals.
			const reference = <T>(compute: (list: UsageSnapshot[], now: number) => T) => {
				let cache: { value: T; computedAt: number } | null = null;
				return {
					drop: () => (cache = null),
					async read(now: number) {
						if (!cache || now - cache.computedAt >= TTL) {
							cache = { value: compute(await store.list(), now), computedAt: now };
						}
						return cache.value;
					}
				};
			};
			const summary = reference((list, now) => summarize(list, now, devices));
			const limits = reference(summarizeLimits);

			let now = NOON + int(DAY);
			for (let step = 0; step < 150; step++) {
				now += pick([1, MINUTE, TTL - 1, TTL, 7 * MINUTE, HOUR, 5 * HOUR, -MINUTE, -HOUR]);
				if (step % 40 === 39) now += int(100) * DAY;
				if (int(6) === 0) {
					const body: UsageSnapshot = {
						...snapshot(pick(['mac', 'pi', 'laptop', 'tower']), iso(now)),
						hourly: Array.from({ length: int(8) }, () =>
							row(iso(now - int(120 * 24) * HOUR), pick(['a', 'b', 'c']), int(500) / 7)
						),
						limits: Array.from({ length: int(8) }, (): LimitWindow => {
							const resetsAt = now + (int(200) - 100) * pick([MINUTE, HOUR, DAY]);
							return {
								provider: pick(['claude', 'codex']),
								...(int(2) ? { account: pick(['a', 'b']).repeat(16) } : {}),
								window: pick(['five_hour', 'seven_day', '60m']),
								resetsAt: iso(resetsAt),
								peakPercent: int(101),
								...(int(3) ? {} : { hitAt: iso(resetsAt - int(300) * MINUTE) })
							};
						})
					};
					const response = await ingest(bs, body);
					assert.equal(response.status, 200);
					if (((await response.json()) as { result: string }).result === 'stored') {
						assert.equal(await store.save(body), 'stored');
						summary.drop();
						limits.drop();
					}
				}
				if (int(25) === 0) devices.devices.mac.name = pick(['Mac', 'Laptop', 'Desk']);
				if (int(4)) assert.deepEqual(await bs.summary(now), await summary.read(now));
				if (int(4)) assert.deepEqual(await bs.limits(now), await limits.read(now));
			}
		});
	}
});
