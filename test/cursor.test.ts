import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.ts';
import type { UsageRow, UsageSnapshot } from '../src/schema.ts';
import { createBigSpender } from '../src/server/index.ts';
import {
	harness,
	run,
	seedPricing,
	snapshot,
	withHttpServer,
	withIngest,
	withSandbox,
	type Sandbox
} from './helpers.ts';

const COLLECTOR = fileURLToPath(new URL('../src/collector.mjs', import.meta.url));
const API_KEY = 'key_live_abc';
const ACCESS_TOKEN = 'access-xyz';
const DAY_MS = 86_400_000;

type CursorEvent = Record<string, unknown>;
type UsageRequest = { startDate: number; endDate: number; pageSize: number; returned: number };

function event(
	ts: number,
	model: string,
	tokens: Record<string, number> | null,
	extra: CursorEvent = {}
): CursorEvent {
	return {
		timestamp: String(ts),
		model,
		kind: 'USAGE_EVENT_KIND_INCLUDED_IN_PRO',
		owningUser: '12345',
		...(tokens ? { tokenUsage: tokens } : {}),
		...extra
	};
}

/**
 * How the fake Cursor API misbehaves: the key it accepts, the token it hands out, how many events
 * each page leaves out, how many extra events the next request counts, and which events request
 * from now on loses its connection halfway through the answer (0 for none).
 */
type FakeCursor = {
	apiKey: string;
	accessToken: string;
	shortBy: number;
	countBonus: number;
	dropAfter: number;
	/** Status and body for requests that only ask for the count. */
	countReply: [number, unknown] | null;
	errorOnce: Record<string, string> | null;
};

/** Cursor's API as the collector sees it: a key exchange and one page of up to 1000 events. */
async function withCursor(
	events: CursorEvent[],
	fn: (url: string, requests: UsageRequest[], api: FakeCursor) => Promise<void>
) {
	const requests: UsageRequest[] = [];
	const api: FakeCursor = {
		errorOnce: null,
		apiKey: API_KEY,
		accessToken: ACCESS_TOKEN,
		shortBy: 0,
		countBonus: 0,
		dropAfter: 0,
		countReply: null
	};
	const server = createServer(async (req, res) => {
		let text = '';
		for await (const chunk of req) text += chunk;
		const reply = (status: number, body: unknown) => {
			res.writeHead(status, { 'content-type': 'application/json' });
			res.end(JSON.stringify(body));
		};
		if (req.url === '/auth/exchange_user_api_key') {
			if (req.headers.authorization !== `Bearer ${api.apiKey}`) return reply(401, { error: 'no' });
			return reply(200, { accessToken: api.accessToken });
		}
		if (req.url === '/aiserver.v1.DashboardService/GetFilteredUsageEvents') {
			if (
				req.headers.authorization !== `Bearer ${ACCESS_TOKEN}` ||
				req.headers['connect-protocol-version'] !== '1'
			) {
				return reply(401, { error: 'no' });
			}
			const body = JSON.parse(text);
			// These two faults are for a read; a request that only counts passes them by.
			if (api.errorOnce && body.pageSize > 1) {
				const error = api.errorOnce;
				api.errorOnce = null;
				return reply(200, error);
			}
			const startDate = Number(body.startDate);
			const endDate = Number(body.endDate);
			const inside = events
				// A malformed timestamp is listed in every window, as a broken record would be.
				.filter((e) => {
					const ts = Number(e.timestamp);
					return Number.isNaN(ts) || (ts >= startDate && ts <= endDate);
				})
				.sort((a, b) => Number(b.timestamp) - Number(a.timestamp));
			const page = inside.slice(0, body.pageSize).slice(api.shortBy);
			const bonus = body.pageSize > 1 ? api.countBonus : 0;
			api.countBonus -= bonus;
			requests.push({ startDate, endDate, pageSize: body.pageSize, returned: page.length });
			if (body.pageSize === 1 && api.countReply) return reply(...api.countReply);
			if (api.dropAfter && --api.dropAfter === 0) {
				res.writeHead(200, { 'content-type': 'application/json' });
				return res.write('{"totalUsageEventsCount":', () => res.destroy());
			}
			// Connect leaves out empty fields.
			return reply(
				200,
				inside.length
					? { totalUsageEventsCount: inside.length + bonus, usageEventsDisplay: page }
					: {}
			);
		}
		reply(404, {});
	});
	await withHttpServer(server, async (base) => {
		await fn(base, requests, api);
	});
}

const stored = async (dataDir: string, id: string): Promise<UsageSnapshot> =>
	JSON.parse(await readFile(join(dataDir, `${id}.json`), 'utf8'));

const cost = (rows: UsageRow[]) =>
	rows.reduce(
		(sum, r) =>
			sum + r.costUsd.input + r.costUsd.cacheRead + r.costUsd.cacheWrite + r.costUsd.output,
		0
	);

function collectorEnv(box: Sandbox, ingestUrl: string, cursorUrl: string, apiKey = API_KEY) {
	return {
		...box.env,
		BIG_SPENDER_DEVICE_ID: 'laptop',
		BIG_SPENDER_INGEST_URL: ingestUrl,
		BIG_SPENDER_INGEST_TOKEN: 'tok',
		BIG_SPENDER_CURSOR_API_KEY: apiKey,
		BIG_SPENDER_CURSOR_API_URL: cursorUrl
	};
}

// These tests mostly wait for collectors they start, each with its own HOME and server.
describe('cursor', { concurrency: Math.min(4, availableParallelism()) }, () => {
	test('the first run backfills the Cursor history as its own device, later runs send 90 days', async () => {
		const now = Date.now();
		const old = Date.parse('2025-08-10T15:30:00Z');
		const recent = now - 2 * DAY_MS;
		const events = [
			event(Date.parse('2025-03-01T10:00:00Z'), 'claude-3.7-sonnet', null, { requestsCosts: 1 }),
			event(old, 'claude-4-sonnet', { inputTokens: 1000, outputTokens: 200, totalCents: 150 }),
			event(
				recent,
				'Premium (Codex 5.3)',
				{
					inputTokens: 400,
					cacheReadTokens: 6000,
					cacheWriteTokens: 100,
					outputTokens: 50,
					totalCents: 30
				},
				{ conversationId: 'conv-1' }
			),
			event(
				recent + 1000,
				'Premium (Codex 5.3)',
				{ inputTokens: 100, outputTokens: 10, totalCents: 5 },
				{ conversationId: 'conv-1' }
			),
			event(recent, 'grok-bot-automation', {}, { kind: 'USAGE_EVENT_KIND_FREE_CREDIT' })
		];

		await withSandbox(async (box) => {
			await seedPricing(join(box.env.XDG_CACHE_HOME, 'big-spender'));
			await withIngest(box, async (ingestUrl, dataDir) => {
				await withCursor(events, async (cursorUrl, requests) => {
					const env = collectorEnv(box, ingestUrl, cursorUrl);
					const first = await run(COLLECTOR, [], env);
					assert.equal(first.code, 0, first.stderr);
					assert.match(first.stderr, /posted \d+ rows for "laptop"/);
					assert.match(first.stderr, /posted \d+ rows for "cursor"/);
					assert.doesNotMatch(first.stderr, new RegExp(`${API_KEY}|${ACCESS_TOKEN}`));

					assert.ok((await stored(dataDir, 'laptop')).hourly.every((r) => r.provider !== 'cursor'));
					const cursor = await stored(dataDir, 'cursor');
					assert.equal(cursor.pricingSource, 'cursor');
					assert.equal(cursor.coverageStart, '2025-08-10T00:00:00.000Z');
					assert.ok(cursor.hourly.every((r) => r.provider === 'cursor'));
					assert.deepEqual([...new Set(cursor.hourly.map((r) => r.model))].sort(), [
						'claude-4-sonnet',
						'premium-codex-5.3'
					]);
					assert.ok(Math.abs(cost(cursor.hourly) - 1.85) < 1e-6, `cost ${cost(cursor.hourly)}`);
					const premium = cursor.hourly.filter((r) => r.model === 'premium-codex-5.3');
					assert.equal(
						premium.reduce((n, r) => n + r.inputTokens, 0),
						500
					);
					assert.equal(
						premium.reduce((n, r) => n + r.cacheReadTokens, 0),
						6000
					);
					assert.equal(
						premium.reduce((n, r) => n + r.cacheWrite5mTokens, 0),
						100
					);
					assert.equal(
						premium.reduce((n, r) => n + r.outputTokens, 0),
						60
					);
					assert.equal(cursor.sessionCounts?.['7d'].cursor, 1);
					assert.equal(cursor.sessionCounts?.['7d'].all, 1);
					assert.equal(requests[0].startDate, Date.parse('2020-01-01T00:00:00Z'));

					requests.length = 0;
					const second = await run(COLLECTOR, [], env);
					assert.equal(second.code, 0, second.stderr);
					assert.equal(requests.length, 1);
					assert.ok(requests[0].startDate > now - 91 * DAY_MS, 'only the last 90 days are read');
					const kept = await stored(dataDir, 'cursor');
					assert.equal(kept.coverageStart, '2025-08-10T00:00:00.000Z');
					assert.ok(Math.abs(cost(kept.hourly) - 1.85) < 1e-6, 'the backfilled day is kept');
				});
			});
		});
	});

	test('a window holding more than one page is split, and every event counts once', async () => {
		const start = Date.now() - 20 * DAY_MS;
		const events = Array.from({ length: 2500 }, (_, i) =>
			event(start + i * 600_000, 'gpt-5.3-codex-high', { inputTokens: 1, totalCents: 1 })
		);
		await withSandbox(async (box) => {
			await seedPricing(join(box.env.XDG_CACHE_HOME, 'big-spender'));
			await withIngest(box, async (ingestUrl, dataDir) => {
				await withCursor(events, async (cursorUrl, requests, api) => {
					const res = await run(COLLECTOR, [], collectorEnv(box, ingestUrl, cursorUrl));
					assert.equal(res.code, 0, res.stderr);
					assert.ok(requests.length > 3);
					assert.ok(requests.every((r) => r.returned <= 1000));
					const cursor = await stored(dataDir, 'cursor');
					assert.equal(
						cursor.hourly.reduce((n, r) => n + r.inputTokens, 0),
						2500
					);
					assert.ok(Math.abs(cost(cursor.hourly) - 25) < 1e-6, `cost ${cost(cursor.hourly)}`);

					// A run that already read these days would not ask for them again.
					const full = ['--dry-run', '--reset'];
					api.countBonus = 1;
					const short = await run(COLLECTOR, full, collectorEnv(box, ingestUrl, cursorUrl));
					assert.equal(short.code, 1);
					assert.match(
						short.stderr,
						/Cursor counted 2501 usage events in a window but returned 2500 inside it/,
						'halves that add up to less than the whole fail the read'
					);

					api.countBonus = -1;
					const grew = await run(COLLECTOR, full, collectorEnv(box, ingestUrl, cursorUrl));
					assert.equal(grew.code, 0, 'events that arrive between the reads are kept');
					const grown: UsageSnapshot = JSON.parse(
						grew.stdout.slice(grew.stdout.lastIndexOf('{\n  "schemaVersion"'))
					);
					assert.equal(grown.deviceId, 'cursor');
					assert.equal(
						grown.hourly.reduce((n, r) => n + r.inputTokens, 0),
						2500
					);
				});
			});
		});
	});

	test('a rejected Cursor key still posts the device, fails the run, and backfills once fixed', async () => {
		const events = [
			event(Date.parse('2025-09-01T12:00:00Z'), 'composer-2', { inputTokens: 10, totalCents: 2 })
		];
		await withSandbox(async (box) => {
			await seedPricing(join(box.env.XDG_CACHE_HOME, 'big-spender'));
			await withIngest(box, async (ingestUrl, dataDir) => {
				await withCursor(events, async (cursorUrl) => {
					const wrong = await run(
						COLLECTOR,
						[],
						collectorEnv(box, ingestUrl, cursorUrl, 'key_wrong_123')
					);
					assert.equal(wrong.code, 1);
					assert.match(wrong.stderr, /Cursor: .*HTTP 401; check BIG_SPENDER_CURSOR_API_KEY/);
					assert.doesNotMatch(wrong.stderr, /key_wrong_123/);
					assert.ok(existsSync(join(dataDir, 'laptop.json')));
					assert.ok(!existsSync(join(dataDir, 'cursor.json')));

					const env = collectorEnv(box, ingestUrl, cursorUrl);
					const dry = await run(COLLECTOR, ['--dry-run'], env);
					assert.equal(dry.code, 0, dry.stderr);
					assert.match(dry.stdout, /"deviceId": "cursor"/);
					assert.ok(!existsSync(join(dataDir, 'cursor.json')), 'a dry run sends nothing');

					const fixed = await run(COLLECTOR, [], env);
					assert.equal(fixed.code, 0, fixed.stderr);
					assert.equal((await stored(dataDir, 'cursor')).coverageStart, '2025-09-01T00:00:00.000Z');
				});
			});
		});
	});

	test('push never reads Cursor, and install --cursor takes the key from the environment', async () => {
		await withSandbox(async (box) => {
			await seedPricing(join(box.env.XDG_CACHE_HOME, 'big-spender'));
			const pushed = harness(box, {
				env: {
					BIG_SPENDER_CURSOR_API_KEY: API_KEY,
					BIG_SPENDER_CURSOR_API_URL: 'http://127.0.0.1:9'
				}
			});
			assert.equal(
				await main(['push', 'laptop', '--dry-run'], pushed.ctx),
				0,
				pushed.err.join('\n')
			);

			const url = 'https://example.com/api/usage/ingest';
			const installed = harness(box, {
				env: { BIG_SPENDER_INGEST_TOKEN: 'tok', BIG_SPENDER_CURSOR_API_KEY: API_KEY }
			});
			const code = await main(
				['install', '--device', 'desk', '--url', url, '--cursor'],
				installed.ctx
			);
			assert.equal(code, 0, installed.err.join('\n'));
			assert.deepEqual(installed.asked, []);
			assert.doesNotMatch([...installed.out, ...installed.err].join('\n'), new RegExp(API_KEY));
			const envFile = join(box.env.XDG_CONFIG_HOME, 'big-spender', 'env');
			assert.match(
				await readFile(envFile, 'utf8'),
				new RegExp(`^BIG_SPENDER_CURSOR_API_KEY=${API_KEY}$`, 'm')
			);

			const again = harness(box, { env: { BIG_SPENDER_INGEST_TOKEN: 'tok' } });
			assert.equal(await main(['install', '--device', 'desk', '--url', url], again.ctx), 0);
			assert.match(
				await readFile(envFile, 'utf8'),
				new RegExp(`^BIG_SPENDER_CURSOR_API_KEY=${API_KEY}$`, 'm')
			);
		});
	});

	/** An ingest endpoint that records what it gets and answers Cursor snapshots with `result`. */
	async function withFakeIngest(
		fn: (
			url: string,
			received: UsageSnapshot[],
			reply: { result: string; status: number }
		) => Promise<void>
	) {
		const received: UsageSnapshot[] = [];
		const reply = { result: 'stored', status: 200 };
		const server = createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk);
			const snap = JSON.parse(gunzipSync(Buffer.concat(chunks)).toString('utf8'));
			if (reply.status !== 200) {
				res.writeHead(reply.status);
				return res.end('no');
			}
			received.push(snap);
			const result = snap.deviceId === 'cursor' ? reply.result : 'stored';
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					ok: true,
					deviceId: snap.deviceId,
					rows: snap.hourly.length,
					note: 'x'.repeat(400),
					result
				})
			);
		});
		await withHttpServer(server, async (base) => {
			await fn(`${base}/ingest?key=gateway-secret`, received, reply);
		});
	}

	test('a page short of its count, a stale reply or an unsafe token never completes the backfill', async () => {
		const oldDay = '2025-09-01T00:00:00.000Z';
		const events = [
			event(Date.parse('2025-09-01T12:00:00Z'), 'composer-2', { inputTokens: 10, totalCents: 2 }),
			event(Date.now() - DAY_MS, 'composer-2', { inputTokens: 5, totalCents: 1 })
		];
		const cursorCoverage = (received: UsageSnapshot[]) =>
			received.filter((r) => r.deviceId === 'cursor').map((r) => r.coverageStart);
		await withSandbox(async (box) => {
			await seedPricing(join(box.env.XDG_CACHE_HOME, 'big-spender'));
			await withCursor(events, async (cursorUrl, _requests, api) => {
				await withFakeIngest(async (ingestUrl, received, reply) => {
					const env = collectorEnv(box, ingestUrl, cursorUrl);

					api.countBonus = 1;
					const counted = await run(COLLECTOR, [], env);
					assert.equal(counted.code, 1);
					assert.match(counted.stderr, /Cursor counted 3 usage events in a window but returned 2/);

					events.push(event(Number.NaN, 'composer-2', { inputTokens: 1, totalCents: 1 }));
					const invalid = await run(COLLECTOR, [], env);
					assert.equal(invalid.code, 1);
					assert.match(invalid.stderr, /Cursor counted 3 usage events in a window but returned 2/);
					events.pop();

					const errors: Record<string, string>[] = [
						{ error: 'x' },
						{ code: 'unavailable' },
						{ message: 'upstream' }
					];
					for (const error of errors) {
						api.errorOnce = error;
						const errored = await run(COLLECTOR, [], env);
						assert.equal(errored.code, 1, JSON.stringify(error));
						assert.match(errored.stderr, /Cursor answered with an error instead of usage events/);
					}

					api.accessToken = 'tok\nsecret-part';
					const unsafe = await run(COLLECTOR, [], env);
					assert.equal(unsafe.code, 1);
					assert.match(unsafe.stderr, /Cursor's access token contains characters/);
					assert.doesNotMatch(unsafe.stderr, /secret-part/);
					api.accessToken = ACCESS_TOKEN;
					assert.deepEqual(cursorCoverage(received), [], 'nothing partial was sent');

					reply.result = 'stale';
					const stale = await run(COLLECTOR, [], env);
					assert.equal(stale.code, 0, stale.stderr);
					assert.match(stale.stderr, /server kept a newer "cursor" snapshot \(stale\)/);
					reply.result = 'stored';

					for (let i = 0; i < 2; i++) {
						const ok = await run(COLLECTOR, [], env);
						assert.equal(ok.code, 0, ok.stderr);
					}
					const [staleRun, backfill, incremental] = cursorCoverage(received);
					assert.equal(staleRun, oldDay);
					assert.equal(backfill, oldDay, 'a stale reply leaves the backfill to do');
					assert.notEqual(incremental, oldDay, 'once stored, later runs send 90 days');
					const state = await readFile(
						join(box.env.XDG_CACHE_HOME, 'big-spender', 'state.json'),
						'utf8'
					);
					assert.doesNotMatch(state, /gateway-secret|key_/, 'the marker keeps no URL or key');

					api.apiKey = 'key_other_account';
					const switched = await run(
						COLLECTOR,
						[],
						collectorEnv(box, ingestUrl, cursorUrl, api.apiKey)
					);
					assert.equal(switched.code, 0, switched.stderr);
					assert.equal(cursorCoverage(received).at(-1), oldDay, 'another key backfills again');
					api.apiKey = API_KEY;
				});

				await withFakeIngest(async (otherUrl, received) => {
					const moved = await run(COLLECTOR, [], collectorEnv(box, otherUrl, cursorUrl));
					assert.equal(moved.code, 0, moved.stderr);
					assert.deepEqual(
						cursorCoverage(received),
						[oldDay],
						'a new server gets the full history'
					);
				});
			});
		});
	});

	test('the cursor device id is reserved, the API URL stays on this machine, keys stay one line', async () => {
		await withSandbox(async (box) => {
			await seedPricing(join(box.env.XDG_CACHE_HOME, 'big-spender'));
			await withIngest(box, async (ingestUrl, dataDir) => {
				const named = await run(COLLECTOR, [], {
					...collectorEnv(box, ingestUrl, 'http://127.0.0.1:9'),
					BIG_SPENDER_DEVICE_ID: 'cursor'
				});
				assert.equal(named.code, 1);
				assert.match(named.stderr, /"cursor" is reserved for Cursor usage/);
				assert.ok(
					!existsSync(join(dataDir, 'cursor.json')),
					'a machine named cursor posts nothing'
				);

				const remote = await run(
					COLLECTOR,
					[],
					collectorEnv(box, ingestUrl, 'https://collector.example.com')
				);
				assert.equal(remote.code, 1);
				assert.match(remote.stderr, /may only point at this machine/);
				assert.ok(existsSync(join(dataDir, 'laptop.json')), 'the device snapshot is still posted');
			});
		});
	});

	test('install and push refuse the cursor device id, and install refuses a key with a line break', async () => {
		await withSandbox(async (box) => {
			const url = 'https://example.com/api/usage/ingest';
			const named = harness(box, { env: { BIG_SPENDER_INGEST_TOKEN: 'tok' } });
			assert.equal(await main(['install', '--device', 'cursor', '--url', url], named.ctx), 2);
			assert.match(named.err.join('\n'), /reserved for Cursor usage/);

			const pushed = harness(box);
			assert.equal(await main(['push', 'cursor', '--dry-run'], pushed.ctx), 2);

			const multiline = harness(box, {
				env: {
					BIG_SPENDER_INGEST_TOKEN: 'tok',
					BIG_SPENDER_CURSOR_API_KEY: 'key_a\nBIG_SPENDER_DEVICE_ID=other'
				}
			});
			assert.equal(
				await main(['install', '--device', 'desk', '--url', url, '--cursor'], multiline.ctx),
				2
			);
			assert.ok(!existsSync(join(box.env.XDG_CONFIG_HOME, 'big-spender', 'env')));
		});
	});

	test('the server takes only Cursor usage under the cursor device id, and keeps older files', async () => {
		await withSandbox(async (box) => {
			const dataDir = join(box.home, 'data');
			await mkdir(dataDir, { recursive: true });
			// What a machine named "cursor" stored before the id was reserved.
			await writeFile(join(dataDir, 'cursor.json'), JSON.stringify(snapshot('cursor')));
			const bs = createBigSpender({ dataDir, ingestToken: 'tok', devices: { devices: {} } });
			const ingest = (snap: UsageSnapshot) =>
				bs.ingest(
					new Request('http://localhost/api/usage/ingest', {
						method: 'POST',
						headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
						body: JSON.stringify(snap)
					})
				);
			const cursorRows = snapshot('cursor').hourly.map((r) => ({
				...r,
				provider: 'cursor' as const
			}));

			const legacy = (await bs.summary()).ranges.all.devices.map((d) => d.name);
			assert.deepEqual(legacy, ['cursor'], 'a stored file from before the reservation still loads');

			assert.equal(
				(await ingest(snapshot('cursor'))).status,
				422,
				'an older collector named cursor'
			);
			assert.equal(
				(await ingest({ ...snapshot('cursor'), hourly: cursorRows })).status,
				422,
				'Cursor rows with LiteLLM prices'
			);
			assert.equal(
				(await ingest({ ...snapshot('cursor'), pricingSource: 'cursor' })).status,
				422,
				'Claude rows from the Cursor reader'
			);
			const accepted = await ingest({
				...snapshot('cursor', '2026-11-15T00:00:00Z'),
				pricingSource: 'cursor',
				hourly: cursorRows
			});
			assert.equal(accepted.status, 200);
		});
	});

	const HOUR_MS = 3_600_000;
	const T0 = Date.parse('2026-11-14T09:20:00Z');
	const dayStart = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;

	type Hourly = {
		box: Sandbox;
		events: CursorEvent[];
		requests: UsageRequest[];
		api: FakeCursor;
		env: Record<string, string>;
		/** Runs the collector with its clock at `now`; `requests` then holds only this run's. */
		runAt: (
			now: number,
			opts?: { args?: string[]; env?: Record<string, string> }
		) => ReturnType<typeof run>;
		/** The Cursor snapshot a full read at `now` gives, from a cache of its own. */
		fullAt: (now: number) => Promise<UsageSnapshot>;
		posted: (now: number, dir?: string) => Promise<UsageSnapshot>;
		readState: () => Promise<any>;
		writeState: (state: unknown) => Promise<void>;
	};

	/**
	 * A Cursor account read by a collector whose clock the test sets. Its 1100 events are more than
	 * one page holds, and sit close together on each of 60 days so that every run is cheap.
	 */
	async function withHourly(fn: (h: Hourly) => Promise<void>, count = 1100) {
		const events = Array.from({ length: count }, (_, i) =>
			event(
				T0 - 60_000 - Math.floor((i * 60) / count) * DAY_MS - i,
				['composer-2', 'gpt-6.1-sol'][i % 2],
				{
					inputTokens: 100 + i,
					cacheReadTokens: 7 * i,
					outputTokens: 3,
					totalCents: 0.25 * (i % 9)
				},
				// A conversation comes back days later, so ranges must count it once.
				{ conversationId: `conv-${i % 400}` }
			)
		);
		await withSandbox(async (box) => {
			const cacheDir = join(box.env.XDG_CACHE_HOME, 'big-spender');
			const freshPrices = async (dir: string) => {
				await mkdir(dir, { recursive: true });
				await writeFile(
					join(dir, 'litellm-prices.json'),
					JSON.stringify({ fetchedAt: T0 + 365 * DAY_MS, models: {} })
				);
			};
			await freshPrices(cacheDir);
			await withCursor(events, async (cursorUrl, requests, api) => {
				const env = {
					...box.env,
					BIG_SPENDER_DEVICE_ID: 'laptop',
					BIG_SPENDER_LOCAL_DIR: join(box.home, 'data'),
					BIG_SPENDER_POLL_LIMITS: 'off',
					BIG_SPENDER_CURSOR_API_KEY: API_KEY,
					BIG_SPENDER_CURSOR_API_URL: cursorUrl
				};
				const clock = (now: number) => ({
					NODE_OPTIONS: `--import=data:text/javascript,Date.now=()=>${now}`
				});
				const posted = async (
					now: number,
					dir = join(box.home, 'data')
				): Promise<UsageSnapshot> => {
					const day = join(dir, 'inbox', 'cursor', new Date(now).toISOString().slice(0, 10));
					// Until a later run writes the day's own file, the first run's backfill is the newest.
					const file = existsSync(`${day}.json.gz`) ? `${day}.json.gz` : `${day}-backfill.json.gz`;
					return JSON.parse(gunzipSync(await readFile(file)).toString('utf8'));
				};
				const statePath = join(cacheDir, 'state.json');
				let cold = 0;
				await fn({
					box,
					events,
					requests,
					api,
					env,
					posted,
					runAt: (now, opts = {}) => {
						requests.length = 0;
						return run(COLLECTOR, opts.args ?? [], { ...env, ...clock(now), ...opts.env });
					},
					fullAt: async (now) => {
						const cache = join(box.home, `cold-${cold++}`);
						await freshPrices(join(cache, 'big-spender'));
						const before = [...requests];
						const res = await run(COLLECTOR, [], {
							...env,
							...clock(now),
							XDG_CACHE_HOME: cache,
							BIG_SPENDER_LOCAL_DIR: cache
						});
						requests.splice(0, requests.length, ...before);
						assert.equal(res.code, 0, res.stderr);
						return posted(now, cache);
					},
					readState: async () => JSON.parse(await readFile(statePath, 'utf8')),
					writeState: (state) => writeFile(statePath, JSON.stringify(state))
				});
			});
		});
	}

	const ok = (res: { code: number; stderr: string }) => assert.equal(res.code, 0, res.stderr);
	const lateEvent = (ts: number) =>
		event(ts, 'late-model', { inputTokens: 5, totalCents: 1 }, { conversationId: `late-${ts}` });
	/** The windows a run read events from, without the request that only counts. */
	const reads = (requests: UsageRequest[]) => requests.filter((r) => r.pageSize > 1);
	const readFrom = (requests: UsageRequest[]) =>
		Math.min(...reads(requests).map((r) => r.startDate));
	/** Kept days as the collector would have written them. */
	const sealed = (kept: any) => {
		const { id, fullAt, readAt, days, buckets } = kept;
		const text = JSON.stringify([id, fullAt, readAt, days, buckets]);
		return { ...kept, sum: createHash('sha256').update(text).digest('base64url').slice(0, 16) };
	};

	test('an hourly run reads only the last days again and sends what a full read would', async () => {
		await withHourly(async ({ events, requests, runAt, fullAt, posted }) => {
			ok(await runAt(T0));
			assert.equal(requests[0].startDate, Date.parse('2020-01-01T00:00:00Z'));

			const now = T0 + HOUR_MS;
			const older = dayStart(now) - 2 * DAY_MS - 1;
			events.push(lateEvent(now - 1000), lateEvent(dayStart(now) - 2 * DAY_MS));
			ok(await runAt(now));
			assert.deepEqual(
				requests.map(({ startDate, endDate, pageSize }) => [startDate, endDate, pageSize]),
				[
					[dayStart(now) - 90 * DAY_MS, older, 1],
					[dayStart(now) - 2 * DAY_MS, now, 1000]
				],
				'a count of the kept days, then one read from the start of a UTC day'
			);
			const sent = await posted(now);
			assert.deepEqual(sent, await fullAt(now));
			assert.equal(sent.coverageStart, new Date(dayStart(now) - 90 * DAY_MS).toISOString());
			assert.equal(sent.hourly.filter((r) => r.model === 'late-model').length, 2);
			assert.equal(sent.sessionCounts?.['90d'].cursor, 402);

			// A corrected price leaves the count the same, so it waits for the daily full read.
			const corrected = events.find((e) => Number(e.timestamp) <= older)!;
			corrected.tokenUsage = { inputTokens: 1, totalCents: 900 };
			ok(await runAt(now + HOUR_MS));
			assert.equal(requests.length, 2);
			assert.notDeepEqual(await posted(now + HOUR_MS), await fullAt(now + HOUR_MS));
			const nextDay = T0 + 22 * HOUR_MS;
			ok(await runAt(nextDay));
			assert.equal(requests[0].startDate, dayStart(nextDay) - 90 * DAY_MS);
			assert.deepEqual(await posted(nextDay), await fullAt(nextDay));
		});
	});

	test('in local mode a report after a later run on the same day still gets the backfilled history', async () => {
		await withHourly(async ({ box, events, runAt }) => {
			const old = T0 - 200 * DAY_MS;
			events.push(event(old, 'old-model', { inputTokens: 5, totalCents: 100 }));
			ok(await runAt(T0));
			ok(await runAt(T0 + HOUR_MS));

			const dir = join(box.home, 'data');
			const { ctx, err } = harness(box);
			assert.equal(await main(['report', '--data', dir], ctx), 0, err.join('\n'));
			const merged = await stored(dir, 'cursor');
			assert.equal(merged.generatedAt, new Date(T0 + HOUR_MS).toISOString());
			assert.equal(merged.coverageStart, new Date(dayStart(old)).toISOString());
			assert.equal(cost(merged.hourly.filter((r) => r.model === 'old-model')), 1);
			assert.deepEqual(await readdir(join(dir, 'inbox', 'cursor')), [
				`${new Date(T0).toISOString().slice(0, 10)}.json.gz`
			]);
		});
	});

	test('the first run after midnight reads the day that just closed once more', async () => {
		await withHourly(async ({ events, requests, runAt, fullAt, posted }) => {
			const evening = dayStart(T0) + DAY_MS - 10 * 60_000;
			ok(await runAt(evening));
			const closing = dayStart(evening) - 2 * DAY_MS;
			// Under two days old when it shows up, just before midnight.
			events.push(lateEvent(closing + DAY_MS - 1000));
			const night = evening + 20 * 60_000;
			ok(await runAt(night));
			assert.equal(readFrom(requests), closing);
			assert.deepEqual(await posted(night), await fullAt(night));
			ok(await runAt(night + HOUR_MS));
			assert.equal(readFrom(requests), closing + DAY_MS);
			assert.deepEqual(await posted(night + HOUR_MS), await fullAt(night + HOUR_MS));
		});
	});

	test('kept Cursor days that cannot be trusted lead to a full read', async () => {
		await withHourly(
			async ({ box, api, requests, runAt, fullAt, posted, readState, writeState }) => {
				ok(await runAt(T0));
				const good = await readState();
				assert.ok(Object.keys(good.cursorKept.buckets).length > 0);
				assert.doesNotMatch(JSON.stringify(good), /key_live|conv-/);
				const now = T0 + HOUR_MS;
				const ninety = dayStart(now) - 90 * DAY_MS;

				await writeState(good);
				ok(await runAt(now));
				assert.equal(readFrom(requests), dayStart(now) - 2 * DAY_MS, 'intact kept days are used');
				const expected = await fullAt(now);

				const [key, bucket] = Object.entries<any>(good.cursorKept.buckets)[0];
				const withBucket = (k: string, b: unknown) => ({
					...good.cursorKept,
					buckets: { ...good.cursorKept.buckets, [k]: b }
				});
				const day = Object.keys(good.cursorKept.days)[0];
				const { [key]: _, ...oneLess } = good.cursorKept.buckets;
				assert.deepEqual(sealed(good.cursorKept), good.cursorKept);
				const bad: Record<string, unknown> = {
					missing: undefined,
					'not an object': [],
					'no buckets': { ...good.cursorKept, buckets: null },
					'no sum': { ...good.cursorKept, sum: undefined },
					// Well formed, but not what was read.
					'a changed count': withBucket(key, { ...bucket, input: bucket.input + 1 }),
					'a changed cost': withBucket(key, { ...bucket, cost: { ...bucket.cost, output: 9 } }),
					'a changed session': withBucket(key, { ...bucket, sessions: ['x'] }),
					'a lost bucket': { ...good.cursorKept, buckets: oneLess },
					'a changed read time': { ...good.cursorKept, readAt: T0 - 1 },
					// Intact, but not for this run.
					'another id': sealed({ ...good.cursorKept, id: 'x' }),
					'a read later than now': sealed({ ...good.cursorKept, readAt: now + 1 }),
					'an old full read': sealed({ ...good.cursorKept, fullAt: now - 22 * HOUR_MS }),
					'another number of events': sealed({
						...good.cursorKept,
						days: { ...good.cursorKept.days, [day]: good.cursorKept.days[day] + 1 }
					})
				};
				for (const [name, cursorKept] of Object.entries(bad)) {
					await writeState({ ...good, cursorKept });
					ok(await runAt(now));
					assert.equal(readFrom(requests), ninety, name);
					assert.deepEqual(await posted(now), expected, name);
					assert.equal((await readState()).cursorKept.fullAt, now, name);
				}

				// The state as it is after runs, with the change made from outside.
				const backTo = T0 - HOUR_MS;
				await writeState(good);
				ok(await runAt(backTo));
				assert.equal(requests[0].startDate, dayStart(backTo) - 90 * DAY_MS, 'the clock went back');

				await writeState(good);
				const later = T0 + 5 * DAY_MS;
				ok(await runAt(later));
				assert.equal(
					requests[0].startDate,
					dayStart(later) - 90 * DAY_MS,
					'a machine that was off'
				);

				await writeState(good);
				ok(await runAt(now, { args: ['--reset'] }));
				assert.equal(requests[0].startDate, Date.parse('2020-01-01T00:00:00Z'), '--reset');

				// Already backfilled, so only the kept days' own id can tell these apart.
				const moved = { BIG_SPENDER_LOCAL_DIR: join(box.home, 'elsewhere') };
				api.apiKey = 'key_other';
				const other = { BIG_SPENDER_CURSOR_API_KEY: api.apiKey };
				await writeState(good);
				ok(await runAt(now, { env: other }));
				assert.equal(
					requests[0].startDate,
					Date.parse('2020-01-01T00:00:00Z'),
					'a new key backfills'
				);
				api.apiKey = API_KEY;
				ok(await runAt(now + 1));
				assert.equal(requests[0].startDate, ninety, 'back to the first key');
				ok(await runAt(now + 2, { env: moved }));
				assert.equal(requests[0].startDate, Date.parse('2020-01-01T00:00:00Z'), 'a new target');
				ok(await runAt(now + 3));
				assert.equal(requests[0].startDate, ninety, 'back to the first target');

				// An older collector passes on what it does not know, and may have run in between.
				await writeState({ ...good, buckets: {}, seen: {} });
				ok(await runAt(now));
				assert.equal(reads(requests).length, 1);
				assert.deepEqual(await posted(now), expected);
			}
		);
	});

	test('an event added to or removed from an old day is sent on the next run', async () => {
		await withHourly(async ({ events, requests, runAt, fullAt, posted }) => {
			let now = T0;
			ok(await runAt(now));
			const old = dayStart(T0) - 10 * DAY_MS;
			const noTokens = event(old + 5, 'free', null);
			const oldest = dayStart(T0) - 90 * DAY_MS;
			const lastKept = dayStart(T0) - 2 * DAY_MS - 1;
			const changes: [string, () => unknown][] = [
				['added', () => events.push(lateEvent(old))],
				[
					'removed',
					() =>
						events.splice(
							events.findIndex((e) => Number(e.timestamp) === old),
							1
						)
				],
				['added without tokens', () => events.push(noTokens)],
				['added in the first kept ms', () => events.push(lateEvent(oldest))],
				['added in the last kept ms', () => events.push(lateEvent(lastKept))],
				[
					'moved into the days read again',
					() => (events.find((e) => Number(e.timestamp) === lastKept)!.timestamp = `${T0 - 5}`)
				],
				[
					'moved into the kept days',
					() => (events.find((e) => Number(e.timestamp) === T0 - 5)!.timestamp = `${lastKept}`)
				]
			];
			for (const [name, change] of changes) {
				change();
				now += HOUR_MS;
				const res = await runAt(now);
				ok(res);
				assert.match(res.stderr, /older Cursor usage changed or could not be checked/, name);
				assert.equal(readFrom(requests), oldest, name);
				assert.deepEqual(await posted(now), await fullAt(now), name);
				now += HOUR_MS;
				ok(await runAt(now));
				assert.equal(reads(requests).length, 1, `${name}: the next run is short again`);
			}
			assert.deepEqual(await posted(now), await fullAt(now), 'the short run after every change');
		});
	});

	test('days that leave the 90 days are dropped, and like days that join do not change the count', async () => {
		await withHourly(async ({ events, requests, runAt, fullAt, posted, readState }) => {
			/** The first day with a kept event count, and the first with a kept bucket. */
			const firstKept = async () => {
				const { days, buckets } = (await readState()).cursorKept;
				return [days, buckets].map((record) =>
					dayStart(Math.min(...Object.keys(record).map((key) => Number(key.split('|')[0]))))
				);
			};
			const evening = dayStart(T0) + DAY_MS - 10 * 60_000;
			events.push(
				event(dayStart(T0) - 90 * DAY_MS + 1, 'free', null),
				lateEvent(dayStart(T0) - 90 * DAY_MS + 2),
				event(dayStart(T0) - 2 * DAY_MS, 'free', null)
			);
			// The first day inside the 90 days once midnight has passed.
			const firstDay = dayStart(T0) - 89 * DAY_MS;
			events.push(lateEvent(firstDay));
			ok(await runAt(evening));
			assert.deepEqual(await firstKept(), [firstDay - DAY_MS, firstDay - DAY_MS]);
			for (const minutes of [20, 80, 140]) {
				const now = evening + minutes * 60_000;
				ok(await runAt(now));
				assert.equal(readFrom(requests), dayStart(T0) - (minutes === 20 ? 2 : 1) * DAY_MS);
				assert.deepEqual(await firstKept(), [firstDay, firstDay]);
				// fullAt is a first run, which also sends what left the 90 days.
				events.splice(0, events.length, ...events.filter((e) => Number(e.timestamp) >= firstDay));
				assert.deepEqual(await posted(now), await fullAt(now));
			}
		});
	});

	test('a count that is missing, odd or refused leads to a full read', async () => {
		await withHourly(async ({ api, requests, runAt, fullAt, posted, readState, writeState }) => {
			ok(await runAt(T0));
			const good = await readState();
			const now = T0 + HOUR_MS;
			const expected = await fullAt(now);
			const n = Object.values<number>(good.cursorKept.days).reduce((a, b) => a + b, 0);
			const event = { timestamp: '1' };
			const replies: [number, unknown, boolean][] = [
				[200, { totalUsageEventsCount: n, usageEventsDisplay: [event] }, true],
				[200, { totalUsageEventsCount: String(n), usageEventsDisplay: [event] }, true],
				[200, {}, false],
				[200, { usageEventsDisplay: [event] }, false],
				[200, { totalUsageEventsCount: null }, false],
				[200, { totalUsageEventsCount: -n }, false],
				[200, { totalUsageEventsCount: n + 0.5 }, false],
				[200, { totalUsageEventsCount: n, code: 'unavailable' }, false],
				[200, [], false],
				[500, {}, false]
			];
			for (const [status, body, trusted] of replies) {
				await writeState(good);
				api.countReply = [status, body];
				ok(await runAt(now));
				const from = dayStart(now) - (trusted ? 2 : 90) * DAY_MS;
				assert.equal(readFrom(requests), from, JSON.stringify([status, body]));
				assert.deepEqual(await posted(now), expected);
			}
		});
	});

	test('events listed without a count are not read as none when no kept day has events', async () => {
		await withHourly(async ({ events, api, requests, runAt, readState }) => {
			// More than one page, all of it in the days that are read again.
			events.length = 0;
			for (let i = 0; i < 1100; i++) events.push(lateEvent(T0 - 60_000 - i));
			ok(await runAt(T0));
			assert.deepEqual((await readState()).cursorKept.days, {});

			const now = T0 + HOUR_MS;
			ok(await runAt(now));
			assert.equal(readFrom(requests), dayStart(now) - 2 * DAY_MS, 'an empty reply means none');
			api.countReply = [200, { usageEventsDisplay: [{ timestamp: '1' }] }];
			ok(await runAt(now + HOUR_MS));
			assert.equal(readFrom(requests), dayStart(now) - 90 * DAY_MS);
		});
	});

	test('a failed read sends nothing and leaves the kept Cursor days alone', async () => {
		await withHourly(async ({ events, api, requests, runAt, fullAt, posted, readState }) => {
			ok(await runAt(T0));
			const { cursorKept } = await readState();
			const before = await posted(T0);
			const breakers = [
				() => (api.shortBy = 1),
				() => (api.countBonus = 1),
				() => (api.errorOnce = { code: 'unavailable' }),
				() => (api.dropAfter = 2)
			];
			// Enough new events that the read is split, so it can also fail between two halves.
			const now = T0 + HOUR_MS;
			for (let i = 0; i < 1200; i++) events.push(lateEvent(T0 + i * 1000));
			for (const [i, breakIt] of [...breakers, () => (api.dropAfter = 3)].entries()) {
				breakIt();
				const failed = await runAt(now);
				assert.equal(failed.code, 1, `failure ${i}`);
				assert.match(failed.stderr, /error: Cursor: /);
				assert.match(failed.stderr, /rows for "laptop"/);
				assert.deepEqual(await posted(now), before);
				assert.deepEqual((await readState()).cursorKept, cursorKept);
				Object.assign(api, { shortBy: 0, countBonus: 0, errorOnce: null, dropAfter: 0 });
			}
			ok(await runAt(now));
			assert.equal(readFrom(requests), dayStart(now) - 2 * DAY_MS);
			assert.deepEqual(await posted(now), await fullAt(now));
		});
	});

	test('a failed post keeps what was read, and the next run sends all 90 days', async () => {
		await withHourly(async ({ env, events, requests, runAt, fullAt, readState }) => {
			await withFakeIngest(async (ingestUrl, received, reply) => {
				const server = {
					...env,
					BIG_SPENDER_LOCAL_DIR: '',
					BIG_SPENDER_INGEST_URL: ingestUrl,
					BIG_SPENDER_INGEST_TOKEN: 'tok'
				};
				const cursorSnaps = () => received.filter((r) => r.deviceId === 'cursor');
				reply.status = 400;
				assert.equal((await runAt(T0, { env: server })).code, 1);
				reply.status = 200;
				ok(await runAt(T0 + 1000, { env: server }));
				assert.equal(
					requests[0].startDate,
					Date.parse('2020-01-01T00:00:00Z'),
					'a backfill that was not stored is read again'
				);

				events.push(lateEvent(T0 + 60_000));
				const now = T0 + HOUR_MS;
				reply.status = 400;
				assert.equal((await runAt(now, { env: server })).code, 1);
				assert.equal((await readState()).cursorKept.readAt, now);
				reply.status = 200;
				ok(await runAt(now + HOUR_MS, { env: server }));
				assert.equal(readFrom(requests), dayStart(now) - 2 * DAY_MS);
				assert.deepEqual(cursorSnaps().at(-1), await fullAt(now + HOUR_MS));
			});
		});
	});

	test('an account that fits in one page keeps nothing and is read in full every run', async () => {
		await withHourly(async ({ events, requests, runAt, readState }) => {
			for (const now of [T0, T0 + HOUR_MS]) {
				ok(await runAt(now));
				assert.equal(requests.length, 1);
				assert.equal((await readState()).cursorKept, undefined);
			}
			assert.equal(requests[0].startDate, dayStart(T0) - 90 * DAY_MS);

			// Over the page size it starts to keep days, and stops when it fits again.
			events.push(lateEvent(T0));
			ok(await runAt(T0 + 2 * HOUR_MS));
			assert.ok((await readState()).cursorKept);
			events.pop();
			ok(await runAt(T0 + 25 * HOUR_MS));
			assert.equal((await readState()).cursorKept, undefined);
		}, 1000);
	});
});
