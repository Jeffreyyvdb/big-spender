import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { basename, join } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createBigSpender } from '../src/server/index.ts';
import { usageSnapshotSchema } from '../src/schema.ts';
import { createHttpServer } from '../src/serve.ts';
import { run, seedPricing, withSandbox, withTempDir, type Sandbox } from './helpers.ts';

const COLLECTOR = fileURLToPath(new URL('../src/collector.mjs', import.meta.url));

test('the device id is read from the new name, then the legacy one', async () => {
	await withSandbox(async ({ env }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		const deviceOf = async (extra: Record<string, string>) => {
			const res = await run(COLLECTOR, ['--dry-run'], { ...env, ...extra });
			assert.equal(res.code, 0, res.stderr);
			return JSON.parse(res.stdout).deviceId;
		};

		assert.equal(await deviceOf({ USAGE_DEVICE_ID: 'legacy' }), 'legacy');
		assert.equal(await deviceOf({ BIG_SPENDER_DEVICE_ID: 'fresh' }), 'fresh');
		assert.equal(
			await deviceOf({ BIG_SPENDER_DEVICE_ID: 'fresh', USAGE_DEVICE_ID: 'legacy' }),
			'fresh'
		);
		assert.equal(
			await deviceOf({ BIG_SPENDER_DEVICE_ID: '', USAGE_DEVICE_ID: 'legacy' }),
			'legacy'
		);
		assert.ok(existsSync(join(env.XDG_CACHE_HOME, 'big-spender', 'state.json')));
		assert.ok(!existsSync(join(env.XDG_CACHE_HOME, 'usage-collector')));
	});
});

test('a legacy env file still posts to a server', async () => {
	await withSandbox(async ({ env }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		const dataDir = join(env.HOME, 'data');
		const bs = createBigSpender({ dataDir, ingestToken: 'tok', devices: { devices: {} } });
		const server = createHttpServer(bs);
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/usage/ingest`;
			const configDir = join(env.XDG_CONFIG_HOME, 'big-spender');
			await mkdir(configDir, { recursive: true });
			const envFile = (prefix: string) =>
				[
					`${prefix}_DEVICE_ID=laptop`,
					`${prefix}_INGEST_URL=${url}`,
					`${prefix}_INGEST_TOKEN='tok'`,
					''
				].join('\n');

			for (const prefix of ['USAGE', 'BIG_SPENDER']) {
				await writeFile(join(configDir, 'env'), envFile(prefix), { mode: 0o600 });
				const res = await run(COLLECTOR, [], env);
				assert.equal(res.code, 0, res.stderr);
				assert.match(res.stderr, /posted 0 rows/);
				const stored = JSON.parse(await readFile(join(dataDir, 'laptop.json'), 'utf8'));
				assert.equal(stored.deviceId, 'laptop');
			}

			await writeFile(join(configDir, 'env'), envFile('BIG_SPENDER').replace(`'tok'`, 'wrong'));
			const refused = await run(COLLECTOR, [], env);
			assert.equal(refused.code, 1);
			assert.match(refused.stderr, /HTTP 401/);
			assert.doesNotMatch(refused.stderr, /wrong/);
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

test('the last line of a repeated env file key wins, and the environment wins over the file', async () => {
	await withSandbox(async ({ env }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		const sent: (string | undefined)[] = [];
		const server = createServer((req, res) => {
			sent.push(req.headers.authorization);
			req.resume();
			req.on('end', () => res.end('{"result":"stored"}'));
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			const configDir = join(env.XDG_CONFIG_HOME, 'big-spender');
			await mkdir(configDir, { recursive: true });
			const tokenSent = async (tokens: string[], extra: Record<string, string> = {}) => {
				const lines = [
					'BIG_SPENDER_DEVICE_ID=laptop',
					`BIG_SPENDER_INGEST_URL=http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
					...tokens.map((token) => `BIG_SPENDER_INGEST_TOKEN=${token}`),
					''
				];
				await writeFile(join(configDir, 'env'), lines.join('\n'), { mode: 0o600 });
				const res = await run(COLLECTOR, [], { ...env, BIG_SPENDER_POLL_LIMITS: 'off', ...extra });
				assert.equal(res.code, 0, res.stderr);
				return sent.pop();
			};

			assert.equal(await tokenSent(['', 'filled']), 'Bearer filled');
			assert.equal(await tokenSent(['old', 'new']), 'Bearer new');
			assert.equal(
				await tokenSent(['old', 'new'], { BIG_SPENDER_INGEST_TOKEN: 'from-env' }),
				'Bearer from-env'
			);
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

test('a real device id is required to post', async () => {
	await withSandbox(async ({ env }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		const res = await run(COLLECTOR, [], env);
		assert.equal(res.code, 1);
		assert.match(res.stderr, /BIG_SPENDER_DEVICE_ID must be a lowercase slug/);
	});
});

test('help and unknown arguments stop before any state is written or anything is posted', async () => {
	await withSandbox(async ({ env }) => {
		const cacheDir = join(env.XDG_CACHE_HOME, 'big-spender');
		await seedPricing(cacheDir);
		let posts = 0;
		const server = createServer((req, res) => {
			posts++;
			req.resume();
			req.on('end', () => res.end('{"result":"stored"}'));
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			const ready = {
				...env,
				BIG_SPENDER_DEVICE_ID: 'laptop',
				BIG_SPENDER_INGEST_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
				BIG_SPENDER_INGEST_TOKEN: 'tok',
				BIG_SPENDER_POLL_LIMITS: 'off'
			};
			for (const flag of ['--help', '-h']) {
				const res = await run(COLLECTOR, [flag], ready);
				assert.equal(res.code, 0, `${flag}: ${res.stderr}`);
				assert.match(res.stdout, /Usage:.*--dry-run/s, flag);
			}
			for (const args of [['--dryrun'], ['--dry-run', '--bogus'], ['laptop']]) {
				const res = await run(COLLECTOR, args, ready);
				assert.equal(res.code, 2, `${args.join(' ')} exits 2`);
				assert.match(res.stderr, new RegExp(`unknown argument: ${args.at(-1)}`));
				assert.match(res.stderr, /Usage:/);
			}
			assert.equal(posts, 0, 'nothing was posted');
			assert.ok(!existsSync(join(cacheDir, 'state.json')), 'no state was written');
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

test('a token that cannot go in an HTTP header fails at once and is never printed', async () => {
	await withSandbox(async ({ env }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		const dataDir = join(env.HOME, 'data');
		const bs = createBigSpender({ dataDir, ingestToken: 'tok', devices: { devices: {} } });
		const server = createHttpServer(bs);
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/usage/ingest`;
			const configDir = join(env.XDG_CONFIG_HOME, 'big-spender');
			await mkdir(configDir, { recursive: true });
			const base = { ...env, BIG_SPENDER_DEVICE_ID: 'laptop', BIG_SPENDER_INGEST_URL: url };

			await writeFile(join(configDir, 'env'), 'BIG_SPENDER_INGEST_TOKEN=sekrit-1\x01sekrit-2\n', {
				mode: 0o600
			});
			const fromFile = await run(COLLECTOR, [], base);
			const fromEnv = await run(COLLECTOR, [], {
				...base,
				BIG_SPENDER_INGEST_TOKEN: 'sekrit-1\rsekrit-2'
			});
			for (const res of [fromEnv, fromFile]) {
				assert.equal(res.code, 1);
				const printed = res.stdout + res.stderr;
				assert.doesNotMatch(printed, /sekrit/);
				assert.doesNotMatch(printed, /retrying/);
				assert.match(printed, /not allowed in an HTTP header/);
			}
			assert.equal(existsSync(join(dataDir, 'laptop.json')), false);

			// fetch used to trim surrounding whitespace, so a token exported with a newline worked.
			const padded = await run(COLLECTOR, [], { ...base, BIG_SPENDER_INGEST_TOKEN: ' tok\n' });
			assert.equal(padded.code, 0, padded.stderr);
			assert.equal(existsSync(join(dataDir, 'laptop.json')), true);
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

const HOUR_MS = 3_600_000;

async function writeClaudeMessage(home: string, ts: number, outputs: number[]) {
	const dir = join(home, '.claude', 'projects', 'p');
	await mkdir(dir, { recursive: true });
	const path = join(dir, 'session.jsonl');
	const lines = outputs.map((output) => ({
		type: 'assistant',
		timestamp: new Date(ts).toISOString(),
		requestId: 'req-1',
		sessionId: 'session-1',
		message: {
			id: 'msg-1',
			model: 'claude-test',
			usage: { input_tokens: 1000, output_tokens: output }
		}
	}));
	await writeFile(path, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
	return path;
}

test('state from before the output fix re-reads the Claude logs once and adds the missed output', async () => {
	await withSandbox(async ({ env, home }) => {
		const cache = join(env.XDG_CACHE_HOME, 'big-spender');
		await seedPricing(cache);
		const ts = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - HOUR_MS;
		const path = await writeClaudeMessage(home, ts, [10, 500]);
		const st = await stat(path);
		const dedupe = `c:${createHash('sha256').update('msg-1:req-1').digest('base64url').slice(0, 16)}`;
		await writeFile(
			join(cache, 'state.json'),
			JSON.stringify({
				version: 1,
				files: { [path]: { size: st.size, mtimeMs: st.mtimeMs, offset: st.size } },
				seen: { [dedupe]: ts },
				buckets: {
					[`${ts}|claude|claude-test|0`]: {
						input: 1000,
						cacheRead: 0,
						cacheWrite5m: 0,
						cacheWrite1h: 0,
						output: 10,
						sessions: ['s']
					}
				}
			})
		);

		for (const pass of ['fixing run', 'next run']) {
			const res = await run(COLLECTOR, ['--dry-run'], env);
			assert.equal(res.code, 0, res.stderr);
			const [row] = JSON.parse(res.stdout).hourly;
			assert.deepEqual([row.inputTokens, row.outputTokens], [1000, 500], pass);
		}
	});
});

test('a device that used only Claude sends claude and codex session counts and no others', async () => {
	await withSandbox(async ({ env, home }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		await writeClaudeMessage(home, Date.now() - HOUR_MS, [500]);
		const res = await run(COLLECTOR, ['--dry-run'], { ...env, BIG_SPENDER_DEVICE_ID: 'laptop' });
		assert.equal(res.code, 0, res.stderr);
		const snapshot = usageSnapshotSchema.parse(JSON.parse(res.stdout));
		assert.deepEqual(snapshot.sessionCounts?.['7d'], { claude: 1, codex: 0, all: 1 });
	});
});

test('a file that a default path and an override both reach goes to the provider it is a default of', async () => {
	await withSandbox(async ({ env, home }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		// $CLAUDE_CONFIG_DIR/projects is HOME, so it also reaches HOME/.codex/sessions.
		const projects = join(home, 'projects');
		const dir = join(projects, '.codex', 'sessions', '2026', '11', '19');
		await mkdir(dir, { recursive: true });
		const ts = new Date(Date.now() - HOUR_MS).toISOString();
		const lines = [
			{ timestamp: ts, type: 'session_meta', payload: { id: 'codex-session' } },
			{ timestamp: ts, type: 'turn_context', payload: { model: 'gpt-test' } },
			{
				timestamp: ts,
				type: 'event_msg',
				payload: {
					type: 'token_count',
					info: {
						total_token_usage: { total_tokens: 250 },
						last_token_usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 50 }
					}
				}
			}
		];
		await writeFile(
			join(dir, 'rollout-2026-11-19T00-00-00-00000000-0000-0000-0000-000000000001.jsonl'),
			lines.map((l) => `${JSON.stringify(l)}\n`).join('')
		);
		const res = await run(COLLECTOR, ['--dry-run'], {
			...env,
			HOME: projects,
			CLAUDE_CONFIG_DIR: home
		});
		assert.equal(res.code, 0, res.stderr);
		const rows = JSON.parse(res.stdout).hourly.map((r: { provider: string; model: string }) => [
			r.provider,
			r.model
		]);
		assert.deepEqual(rows, [['codex', 'gpt-test']]);
	});
});

test('T3 Code Claude instance homes are read, and a projects folder linked to another once', async () => {
	await withSandbox(async ({ env, home }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		const ts = new Date(Date.now() - HOUR_MS).toISOString();
		const writeSession = async (projects: string, id: string, input: number) => {
			const dir = join(projects, 'p');
			await mkdir(dir, { recursive: true });
			const line = {
				type: 'assistant',
				timestamp: ts,
				requestId: `req-${id}`,
				sessionId: `session-${id}`,
				message: { id: `msg-${id}`, model: 'claude-test', usage: { input_tokens: input } }
			};
			await writeFile(join(dir, `${id}.jsonl`), `${JSON.stringify(line)}\n`);
		};
		await writeSession(join(home, '.claude', 'projects'), 'default', 100);
		await writeSession(join(home, 'claude-personal', 'projects'), 'personal', 20);
		// Shares the default home's sessions, as an instance on the same account often does.
		await mkdir(join(home, 'claude-shared'), { recursive: true });
		await symlink(join(home, '.claude', 'projects'), join(home, 'claude-shared', 'projects'));
		await mkdir(join(home, '.t3', 'userdata'), { recursive: true });
		await writeFile(
			join(home, '.t3', 'userdata', 'settings.json'),
			JSON.stringify({
				providerInstances: {
					personal: { driver: 'claudeAgent', config: { homePath: '~/claude-personal' } },
					shared: { driver: 'claudeAgent', config: { homePath: '~/claude-shared' } }
				}
			})
		);
		const res = await run(COLLECTOR, ['--dry-run'], { ...env, BIG_SPENDER_DEVICE_ID: 'laptop' });
		assert.equal(res.code, 0, res.stderr);
		const snap = JSON.parse(res.stdout);
		assert.equal(
			snap.hourly.reduce((sum: number, r: { inputTokens: number }) => sum + r.inputTokens, 0),
			120
		);
		assert.equal(snap.sessionCounts['7d'].claude, 2);
		assert.match(res.stderr, /read 2 changed file\(s\)/);
	});
});

async function writeCodexRollout(dir: string, inputTokens: number) {
	await mkdir(dir, { recursive: true });
	const ts = new Date(Date.now() - HOUR_MS).toISOString();
	const lines = [
		{ timestamp: ts, type: 'session_meta', payload: { id: 'archived-session' } },
		{ timestamp: ts, type: 'turn_context', payload: { model: 'gpt-test' } },
		{
			timestamp: ts,
			type: 'event_msg',
			payload: {
				type: 'token_count',
				info: {
					total_token_usage: { total_tokens: inputTokens + 50 },
					last_token_usage: { input_tokens: inputTokens, cached_input_tokens: 0, output_tokens: 50 }
				}
			}
		}
	];
	const path = join(dir, 'rollout-2026-11-19T00-00-00-00000000-0000-0000-0000-000000000002.jsonl');
	await writeFile(path, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
	return path;
}

const codexInput = (snap: { hourly: Array<{ provider: string; inputTokens: number }> }) =>
	snap.hourly.filter((r) => r.provider === 'codex').reduce((sum, r) => sum + r.inputTokens, 0);

test('archived Codex sessions are counted, under HOME and under CODEX_HOME', async () => {
	await withSandbox(async ({ env, home }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		await writeCodexRollout(join(home, '.codex', 'archived_sessions'), 200);
		assert.equal(codexInput(await dryRun(env)), 200);
	});
	await withSandbox(async ({ env, home }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		const codexHome = join(home, 'codex-home');
		await writeCodexRollout(join(codexHome, 'archived_sessions'), 300);
		assert.equal(codexInput(await dryRun({ ...env, CODEX_HOME: codexHome })), 300);
	});
});

test('a leading ~ in CLAUDE_CONFIG_DIR and CODEX_HOME from the env file is HOME', async () => {
	await withSandbox(async ({ env, home }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		await writeClaudeMessage(join(home, 'work'), Date.now() - HOUR_MS, [500]);
		await writeCodexRollout(join(home, '.codex-work', 'sessions'), 300);
		const configDir = join(env.XDG_CONFIG_HOME, 'big-spender');
		await mkdir(configDir, { recursive: true });
		await writeFile(
			join(configDir, 'env'),
			'CLAUDE_CONFIG_DIR=~/work/.claude\nCODEX_HOME=~/.codex-work\n',
			{ mode: 0o600 }
		);
		const rows = (await dryRun(env)).hourly.map((r: { provider: string; inputTokens: number }) => [
			r.provider,
			r.inputTokens
		]);
		assert.deepEqual(rows.sort(), [
			['claude', 1000],
			['codex', 300]
		]);
	});
});

test('a leading ~ in T3CODE_HOME is HOME when T3 Code instance homes are looked up', async () => {
	await withSandbox(async ({ env, home }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		await writeClaudeMessage(join(home, 'work'), Date.now() - HOUR_MS, [500]);
		await mkdir(join(home, 'custom-t3', 'userdata'), { recursive: true });
		await writeFile(
			join(home, 'custom-t3', 'userdata', 'settings.json'),
			JSON.stringify({
				providerInstances: {
					work: { driver: 'claudeAgent', config: { homePath: '~/work/.claude' } }
				}
			})
		);
		const { hourly } = await dryRun({ ...env, T3CODE_HOME: '~/custom-t3' });
		assert.deepEqual(
			hourly.map((r: { inputTokens: number }) => r.inputTokens),
			[1000]
		);
	});
});

test('a Codex session archived after it was counted is not counted again', async () => {
	await withSandbox(async ({ env, home }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		const live = await writeCodexRollout(join(home, '.codex', 'sessions', '2026', '11', '19'), 200);
		assert.equal(codexInput(await dryRun(env)), 200);
		const archived = join(home, '.codex', 'archived_sessions');
		await mkdir(archived, { recursive: true });
		await rename(live, join(archived, basename(live)));
		assert.equal(codexInput(await dryRun(env)), 200);
	});
});

const iso = (ms: number) => new Date(ms).toISOString();
const HOUR = 3_600_000;

type Fixture = { claude: string; codex: string; resets: Record<string, number> };

/** Logs with limit lines. Times are relative to now so they stay inside the 90-day window. */
async function writeLimitLogs(home: string): Promise<Fixture> {
	const hourStart = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
	const t = (hoursAgo: number, extraMs = 0) => hourStart - hoursAgo * HOUR_MS + extraMs;
	const fiveHourReset = t(-2);
	const weeklyReset = t(-30);
	const codexWeekly = t(-70, 50_000);
	const reject = (ms: number, type: string, resetsAt: number) =>
		JSON.stringify({
			type: 'assistant',
			timestamp: iso(ms),
			isApiErrorMessage: true,
			error: 'rate_limit',
			apiErrorStatus: 429,
			message: { model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } },
			quotaLimits: { status: 'rejected', resetsAt: resetsAt / 1000, rateLimitType: type }
		});
	const claudeLines = [
		// A reset in milliseconds where seconds belong: skipped, and the usage after it still counts.
		reject(t(6), 'five_hour', fiveHourReset * 1000),
		JSON.stringify({
			type: 'assistant',
			timestamp: iso(t(5)),
			requestId: 'r1',
			sessionId: 's1',
			message: {
				id: 'm1',
				model: 'claude-test',
				usage: { input_tokens: 100, output_tokens: 20 }
			}
		}),
		reject(t(1, 60_000), 'five_hour', fiveHourReset),
		reject(t(1, 90_000), 'five_hour', fiveHourReset),
		reject(t(1, 30_000), 'five_hour', fiveHourReset),
		reject(t(3), 'seven_day', weeklyReset)
	];
	const rate = (primary: unknown, secondary: unknown, reached: unknown = null) => ({
		limit_id: 'codex',
		primary,
		secondary,
		rate_limit_reached_type: reached
	});
	const tokenCount = (ms: number, rateLimits: unknown, withInfo = false) =>
		JSON.stringify({
			type: 'event_msg',
			timestamp: iso(ms),
			payload: {
				type: 'token_count',
				...(withInfo
					? {
							info: {
								total_token_usage: { total_tokens: 500 },
								last_token_usage: { input_tokens: 400, output_tokens: 100 }
							}
						}
					: { info: null }),
				rate_limits: rateLimits
			}
		});
	const codexLines = [
		JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-test' } }),
		tokenCount(t(8), rate(null, null)),
		tokenCount(
			t(7),
			rate(
				{ used_percent: 32, window_minutes: 300, resets_at: t(-1) / 1000 },
				{ used_percent: 66, window_minutes: 10080, resets_at: codexWeekly / 1000 }
			),
			true
		),
		tokenCount(
			t(6),
			rate(
				{ used_percent: 100, window_minutes: 300, resets_at: t(-1) / 1000 + 20 },
				// 15 s later: past the minute boundary, still the same window.
				{ used_percent: 66.5, window_minutes: 10080, resets_at: codexWeekly / 1000 + 15 }
			)
		)
	];
	await mkdir(join(home, '.claude', 'projects', 'p'), { recursive: true });
	await mkdir(join(home, '.codex', 'sessions', '2026', '11'), { recursive: true });
	await writeFile(
		join(home, '.claude', 'projects', 'p', 's1.jsonl'),
		claudeLines.join('\n') + '\n'
	);
	await writeFile(
		join(home, '.codex', 'sessions', '2026', '11', 'rollout-a.jsonl'),
		codexLines.join('\n') + '\n'
	);
	return {
		claude: '',
		codex: '',
		resets: {
			fiveHour: fiveHourReset,
			weekly: weeklyReset,
			codexFive: Math.floor(t(-1) / 60_000) * 60_000,
			codexWeekly: Math.floor(codexWeekly / 60_000) * 60_000
		}
	};
}

const dryRun = async (env: Record<string, string>) => {
	const res = await run(COLLECTOR, ['--dry-run'], { ...env, BIG_SPENDER_DEVICE_ID: 'laptop' });
	assert.equal(res.code, 0, res.stderr);
	return JSON.parse(res.stdout);
};

const usageOf = (snap: { hourly: unknown[]; sessionsTotal: number }) => ({
	hourly: snap.hourly,
	sessionsTotal: snap.sessionsTotal
});

test('limit windows are collected from Claude rejections and Codex rate limits', async () => {
	await withSandbox(async ({ home, env }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		const f = await writeLimitLogs(home);
		const snap = await dryRun(env);

		const summary = (snap.limits as Array<Record<string, unknown>>).map((w) => ({
			provider: w.provider,
			window: w.window,
			resetsAt: w.resetsAt,
			peakPercent: w.peakPercent,
			hit: w.hitAt !== undefined
		}));
		assert.deepEqual(summary, [
			{
				provider: 'codex',
				window: 'five_hour',
				resetsAt: iso(f.resets.codexFive),
				peakPercent: 100,
				hit: true
			},
			{
				provider: 'claude',
				window: 'five_hour',
				resetsAt: iso(f.resets.fiveHour),
				peakPercent: 100,
				hit: true
			},
			{
				provider: 'claude',
				window: 'seven_day',
				resetsAt: iso(f.resets.weekly),
				peakPercent: 100,
				hit: true
			},
			{
				provider: 'codex',
				window: 'seven_day',
				resetsAt: iso(f.resets.codexWeekly),
				peakPercent: 66.5,
				hit: false
			}
		]);
		// Retries of one window collapse to the earliest rejection.
		const fiveHour = snap.limits.find(
			(w: { provider: string; window: string }) =>
				w.provider === 'claude' && w.window === 'five_hour'
		);
		assert.equal(Date.parse(fiveHour.hitAt) % 3_600_000, 30_000);
		assert.equal(snap.sessionsTotal, 2);

		const again = await dryRun(env);
		assert.deepEqual(again.limits, snap.limits);
		assert.deepEqual(usageOf(again), usageOf(snap));
	});
});

type StoredLimit = {
	provider: string;
	account?: string;
	window: string;
	resetsAt: string;
	peakPercent: number;
	hitAt?: string;
};
const limitKey = (l: StoredLimit) =>
	`${l.provider}|${l.window}|${Date.parse(l.resetsAt)}${l.account ? `|${l.account}` : ''}`;

// Runs the collector over one Codex log on top of stored windows; returns the windows then stored.
async function limitsAfter(
	{ home, env }: Sandbox,
	stored: StoredLimit[],
	reports: { resetMs: number; percent: number; limit?: Record<string, unknown> }[],
	extraEnv: Record<string, string> = {}
) {
	const cache = join(env.XDG_CACHE_HOME, 'big-spender');
	const sessions = join(home, '.codex', 'sessions');
	await seedPricing(cache);
	await mkdir(sessions, { recursive: true });
	await writeFile(
		join(cache, 'state.json'),
		JSON.stringify({
			version: 1,
			files: {},
			seen: {},
			buckets: {},
			limits: Object.fromEntries(stored.map((l) => [limitKey(l), l])),
			fixes: ['claude-final-output', 'usage-limits', 'codex-refusals']
		})
	);
	const lines = reports.map(({ resetMs, percent, limit }) =>
		JSON.stringify({
			type: 'event_msg',
			timestamp: iso(Date.now()),
			payload: {
				type: 'token_count',
				info: null,
				rate_limits: {
					...limit,
					primary: { used_percent: percent, window_minutes: 300, resets_at: resetMs / 1000 }
				}
			}
		})
	);
	await writeFile(join(sessions, 'rollout-a.jsonl'), lines.join('\n') + '\n');
	await dryRun({ ...env, ...extraEnv });
	const state = JSON.parse(await readFile(join(cache, 'state.json'), 'utf8'));
	return Object.entries<StoredLimit>(state.limits);
}

test('a Codex limit line finds its stored window by reset time', async () => {
	const MIN = 60_000;
	// A multiple of six hours, where the index starts a new slot: the resets below lie on both sides.
	const base = Math.floor(Date.now() / (6 * HOUR)) * 6 * HOUR;
	const at = (minutes: number, peakPercent: number, account?: string): StoredLimit => ({
		provider: 'codex',
		...(account ? { account } : {}),
		window: 'five_hour',
		resetsAt: iso(base + minutes * MIN),
		peakPercent
	});
	const cases: [string, StoredLimit[], [number, number][], StoredLimit[]][] = [
		['two minutes later is the same window', [at(-1, 10)], [[1, 20]], [at(-1, 20)]],
		['three minutes later is another', [at(-1, 10)], [[2, 20]], [at(-1, 10), at(2, 20)]],
		['an earlier reset is kept', [at(1, 10)], [[-1, 5]], [at(-1, 10)]],
		[
			'an account goes before a nearer record without one, and keeps its reset',
			[at(0, 10), at(2, 20, 'a')],
			[[0, 30]],
			[at(0, 10), at(2, 30, 'a')]
		],
		[
			'accounts at the same distance: the first in sort order',
			[at(1, 10, 'b'), at(-1, 20, 'a')],
			[[0, 30]],
			[at(1, 10, 'b'), at(-1, 30, 'a')]
		],
		[
			'one account at the same distance: the first on file, which then goes last',
			[at(2, 10, 'a'), at(-2, 20, 'a')],
			[
				[0, 30],
				[0, 40]
			],
			[at(2, 30, 'a'), at(-2, 40, 'a')]
		],
		[
			'a moved window is found again at its new reset',
			[at(1, 10)],
			[
				[-1, 20],
				[-3, 30],
				[-1, 40]
			],
			[at(-3, 40)]
		]
	];
	for (const [name, stored, reports, expected] of cases) {
		await withSandbox(async (box) => {
			const limits = await limitsAfter(
				box,
				stored,
				reports.map(([minutes, percent]) => ({ resetMs: base + minutes * MIN, percent }))
			);
			assert.deepEqual(
				limits,
				expected.map((l) => [limitKey(l), l]),
				name
			);
		});
	}
});

test('a Codex limit line of an additional limit stays out of the main window', async () => {
	await withSandbox(async (box) => {
		const resetMs = Math.floor(Date.now() / HOUR) * HOUR + 2 * HOUR;
		const report = (percent: number, limit_id: string, limit_name: string | null) => ({
			resetMs,
			percent,
			limit: { limit_id, limit_name }
		});
		const limits = await limitsAfter(
			box,
			[],
			[
				report(20, 'codex', null),
				report(100, 'codex_bengalfox', 'GPT-5.3-Codex-Spark'),
				// Without a name there is no window to put it in; the poll skips it too.
				report(100, 'codex_unnamed', null)
			]
		);
		assert.deepEqual(
			limits.map(([, l]) => [l.window, l.peakPercent, l.hitAt !== undefined]),
			[
				['five_hour', 20, false],
				['five_hour_gpt_5_3_codex_spark', 100, true]
			]
		);
	});
});

test('a Codex limit line does not walk every stored window', async () => {
	await withSandbox(async (box) => {
		// Counts the dates parsed in the whole run; reading a stored window's reset takes one.
		const counter = join(box.home, 'counter.mjs');
		const out = join(box.home, 'parsed');
		await writeFile(
			counter,
			`import { writeFileSync } from 'node:fs';
			const parse = Date.parse;
			let n = 0;
			Date.parse = (s) => (n++, parse(s));
			process.on('exit', () => writeFileSync(${JSON.stringify(out)}, String(n)));`
		);
		const now = Math.floor(Date.now() / HOUR) * HOUR;
		const stored = Array.from({ length: 1000 }, (_, i) => ({
			provider: 'codex',
			window: 'five_hour',
			resetsAt: iso(now - i * HOUR),
			peakPercent: 10
		}));
		const reports = Array.from({ length: 500 }, (_, i) => ({
			resetMs: now - (i % 5) * HOUR,
			percent: 50
		}));
		const limits = await limitsAfter(box, stored, reports, {
			NODE_OPTIONS: `--import=${pathToFileURL(counter).href}`
		});
		assert.equal(limits.length, stored.length);
		assert.equal(limits.filter(([, l]) => l.peakPercent === 50).length, 5);
		// A few per stored window and per line. Walking them for each line takes 500,000.
		const parsed = Number(await readFile(out, 'utf8'));
		assert.ok(parsed > 0 && parsed < 10 * (stored.length + reports.length), `parsed ${parsed}`);
	});
});

test('--summary prints the latest hit of a window that two accounts share', async () => {
	await withSandbox(async ({ env }) => {
		const cache = join(env.XDG_CACHE_HOME, 'big-spender');
		await seedPricing(cache);
		const now = Date.now();
		const week = (account: string, resetDays: number, hitDaysAgo: number) => ({
			provider: 'claude',
			account,
			window: 'seven_day',
			resetsAt: iso(now + resetDays * 24 * HOUR),
			peakPercent: 100,
			hitAt: iso(now - hitDaysAgo * 24 * HOUR)
		});
		// The account whose window resets last was hit first.
		const stored = [week('a', 1, 2), week('b', 4, 4)];
		await writeFile(
			join(cache, 'state.json'),
			JSON.stringify({
				version: 1,
				files: {},
				seen: {},
				buckets: {},
				limits: Object.fromEntries(stored.map((l) => [limitKey(l), l])),
				fixes: ['claude-final-output', 'usage-limits', 'codex-refusals']
			})
		);
		const res = await run(COLLECTOR, ['--summary'], env);
		assert.equal(res.code, 0, res.stderr);
		const last = stored[0].hitAt.slice(0, 16).replace('T', ' ');
		assert.match(res.stderr, new RegExp(`claude seven_day +2x  last ${last}$`, 'm'));
	});
});

type LimitReport = {
	provider: string;
	account?: string;
	window: string;
	resetsAtMs: number;
	percent: number;
	hitMs?: number;
};
type LimitState = { limits?: Record<string, StoredLimit> };
type LimitCode = {
	addLimit(state: LimitState, w: LimitReport): unknown;
	codexLimits(state: LimitState, line: { timestamp: string }, rateLimits: unknown): void;
	codexRefusal(state: LimitState, ts: number, polled: LimitReport[]): void;
	antigravityRefusal(
		state: LimitState,
		refusal: { ts: number; resetsAtMs: number; account?: string }
	): void;
	pruneState(state: LimitState, cutoffMs: number): void;
	loadState(): Promise<LimitState>;
	saveState(state: LimitState): Promise<void>;
};

// Imports the collector's own functions, with its cache in `dir`. With `linear` its index is
// replaced by the walk over every stored window that it must give the same answers as.
async function importLimitCode(dir: string, linear: boolean): Promise<LimitCode> {
	let source = await readFile(COLLECTOR, 'utf8');
	const swap = (from: string, to: string, text: string) => {
		const [start, end] = [source.indexOf(from), source.indexOf(to)];
		assert.ok(start > 0 && end > start, `the collector no longer has ${from}`);
		source = source.slice(0, start) + text + source.slice(end);
	};
	if (linear) {
		swap(
			'const LIMIT_SLOT_MS',
			'/**\n * Returns the window name, reset time and account',
			`const limitIndex = (state) => ({ limits: (state.limits ??= {}) });
			const indexLimit = () => {};
			const limitsNear = ({ limits }, provider, window) =>
				Object.entries(limits)
					.filter(([, l]) => l.provider === provider && l.window === window)
					.map(([key, l]) => ({ key, l, ms: Date.parse(l.resetsAt) }));
			`
		);
	}
	source = source.replace(
		/\nmain\(\)\.catch\([\s\S]*$/,
		'\nexport { addLimit, codexLimits, codexRefusal, antigravityRefusal, pruneState, loadState, saveState };\n'
	);
	await mkdir(dir, { recursive: true });
	const file = join(dir, 'collector.mjs');
	await writeFile(file, source);
	const before = process.env.XDG_CACHE_HOME;
	process.env.XDG_CACHE_HOME = dir;
	try {
		return await import(pathToFileURL(file).href);
	} finally {
		if (before === undefined) delete process.env.XDG_CACHE_HOME;
		else process.env.XDG_CACHE_HOME = before;
	}
}

test('the limit index gives the same state as walking every stored window', async () => {
	await withTempDir(async (dir) => {
		const indexed = await importLimitCode(join(dir, 'indexed'), false);
		const linear = await importLimitCode(join(dir, 'linear'), true);
		const MIN = 60_000;
		const T0 = Date.parse('2026-10-01T00:00:00Z');
		let seed = 1;
		const random = () => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
		const pick = <T>(from: T[]) => from[Math.floor(random() * from.length)];

		for (let round = 0; round < 200; round++) {
			const accounts = pick([[undefined], ['a', undefined], ['b', 'a', 'B', undefined]]);
			const centres = Array.from(
				{ length: pick([1, 3, 12]) },
				() => T0 + pick([0, 1, 2, 9]) * HOUR
			);
			const step = pick([1, 1000, MIN]);
			// Up to seven minutes either side, so resets fall just inside and outside the slack.
			const reset = () => pick(centres) + Math.floor(((random() * 14 - 7) * MIN) / step) * step;
			const report = (): LimitReport => ({
				provider: pick(['codex', 'codex', 'antigravity']),
				account: pick(accounts),
				window: pick(['five_hour', 'five_hour', 'seven_day', 'Bad name']),
				resetsAtMs: random() < 0.02 ? pick([NaN, 0, T0 * 1000]) : reset(),
				percent: pick([0, 40, 100, 130, random() * 100]),
				...(random() < 0.2 ? { hitMs: pick([reset() - HOUR, NaN]) } : {})
			});
			const record = (): [string, StoredLimit] => {
				const account = pick(accounts);
				const l = {
					provider: 'codex',
					...(account ? { account } : {}),
					window: 'five_hour',
					resetsAt: random() < 0.05 ? 'damaged' : iso(reset()),
					peakPercent: 10
				};
				// Damaged: a key that names another reset than its record.
				return [random() < 0.3 ? limitKey({ ...l, resetsAt: iso(reset()) }) : limitKey(l), l];
			};
			const start = JSON.stringify({
				version: 1,
				seen: {},
				buckets: {},
				limits: Object.fromEntries(Array.from({ length: pick([0, 4, 30]) }, record)),
				fixes: ['claude-final-output', 'usage-limits', 'codex-refusals']
			});
			let state: LimitState = JSON.parse(start);
			let expected: LimitState = JSON.parse(start);
			let last = report();
			for (let i = 0; i < 120; i++) {
				const both = (change: (code: LimitCode, state: LimitState) => unknown) =>
					assert.deepEqual(change(indexed, state), change(linear, expected));
				const kind = random();
				if (kind < 0.6) {
					if (random() < 0.7) last = report();
					both((code, s) => code.addLimit(s, last));
				} else if (kind < 0.75) {
					const [ms, used_percent] = [reset(), random() * 110];
					const primary = { used_percent, window_minutes: 300, resets_at: ms / 1000 };
					both((code, s) => code.codexLimits(s, { timestamp: iso(ms - HOUR) }, { primary }));
				} else if (kind < 0.8) {
					const [ts, polled] = [reset() - HOUR, [report(), { ...report(), window: 'seven_day' }]];
					both((code, s) => code.codexRefusal(s, ts, polled));
				} else if (kind < 0.85) {
					const [resetsAtMs, account] = [reset(), pick(accounts)];
					const refusal = { ts: resetsAtMs - HOUR, resetsAtMs, account };
					both((code, s) => code.antigravityRefusal(s, refusal));
				} else if (kind < 0.87) {
					const cutoff = reset();
					both((code, s) => code.pruneState(s, cutoff));
				} else if (kind < 0.93) {
					// Written directly, not through addLimit.
					const [key, l] = record();
					both((_, s) => void ((s.limits ??= {})[key] = { ...l }));
				} else if (kind < 0.96) {
					const key = pick(Object.keys(expected.limits ?? {}));
					both((_, s) => void delete s.limits?.[key]);
				} else if (kind < 0.98) {
					const [key, l] = record();
					both((_, s) => void (s.limits = { ...s.limits, [key]: { ...l } }));
				} else {
					await indexed.saveState(state);
					await linear.saveState(expected);
					state = await indexed.loadState();
					expected = await linear.loadState();
				}
				assert.equal(JSON.stringify(state), JSON.stringify(expected), `round ${round}, step ${i}`);
			}
		}

		// The one change the index could not see: a stored record moved to another reset in place.
		const state: LimitState = {};
		indexed.addLimit(state, { provider: 'codex', window: 'a', resetsAtMs: T0, percent: 1 });
		assert.throws(() => (Object.values(state.limits ?? {})[0].resetsAt = iso(0)), TypeError);
	});
});

test('a snapshot without limit lines has no limits key', async () => {
	await withSandbox(async ({ env }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		const snap = await dryRun(env);
		assert.equal('limits' in snap, false);
	});
});

test('state from before limits existed picks up old limit lines once, without changing usage', async () => {
	await withSandbox(async ({ home, env }) => {
		const cache = join(env.XDG_CACHE_HOME, 'big-spender');
		await seedPricing(cache);
		await writeLimitLogs(home);
		const current = await dryRun(env);

		const statePath = join(cache, 'state.json');
		const state = JSON.parse(await readFile(statePath, 'utf8'));
		delete state.limits;
		state.fixes = state.fixes.filter((f: string) => f !== 'usage-limits');
		await writeFile(statePath, JSON.stringify(state));

		const upgraded = await dryRun(env);
		assert.deepEqual(upgraded.limits, current.limits);
		assert.deepEqual(usageOf(upgraded), usageOf(current));
		assert.ok(JSON.parse(await readFile(statePath, 'utf8')).fixes.includes('usage-limits'));
		assert.deepEqual((await dryRun(env)).limits, current.limits);
	});
});

test('a server too old for limits gets the snapshot again without them', async () => {
	await withSandbox(async ({ home, env }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		await writeLimitLogs(home);
		const bodies: Array<Record<string, unknown>> = [];
		const server = createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const c of req) chunks.push(c as Buffer);
			const body = JSON.parse(gunzipSync(Buffer.concat(chunks)).toString());
			bodies.push(body);
			res.setHeader('content-type', 'application/json');
			if ('limits' in body) {
				res.statusCode = 422;
				res.end(
					JSON.stringify({
						error: 'invalid snapshot',
						issues: ['(root): Unrecognized key: "limits"']
					})
				);
			} else res.end('{"ok":true}');
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
			const res = await run(COLLECTOR, [], {
				...env,
				BIG_SPENDER_DEVICE_ID: 'laptop',
				BIG_SPENDER_INGEST_URL: url,
				BIG_SPENDER_INGEST_TOKEN: 'tok'
			});
			assert.equal(res.code, 0, res.stderr);
			assert.match(res.stderr, /too old to store limit data/);
			assert.equal(bodies.length, 2);
			assert.equal('limits' in bodies[1], false);
			assert.deepEqual(usageOf(bodies[1] as never), usageOf(bodies[0] as never));
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

test('with BIG_SPENDER_LOCAL_DIR the snapshot is written to the inbox and nothing is sent', async () => {
	await withSandbox(async ({ env, home }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		const ts = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - HOUR_MS;
		await writeClaudeMessage(home, ts, [500]);
		let requests = 0;
		const server = createServer((req, res) => {
			requests++;
			req.resume();
			req.on('end', () => res.end('{}'));
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		try {
			const dir = join(home, 'data');
			const local = {
				...env,
				BIG_SPENDER_DEVICE_ID: 'laptop',
				BIG_SPENDER_LOCAL_DIR: dir,
				BIG_SPENDER_ACCOUNT_KEY: 'key',
				BIG_SPENDER_POLL_LIMITS: 'off'
			};
			const res = await run(COLLECTOR, [], local);
			assert.equal(res.code, 0, res.stderr);
			assert.match(res.stderr, /wrote \d+ rows for "laptop" to /);
			assert.doesNotMatch(res.stderr, /must be set/);

			const inbox = join(dir, 'inbox', 'laptop');
			const files = await readdir(inbox);
			assert.equal(files.length, 1);
			const snap = usageSnapshotSchema.parse(
				JSON.parse(gunzipSync(await readFile(join(inbox, files[0]))).toString())
			);
			assert.equal(snap.deviceId, 'laptop');
			assert.equal(files[0], `${snap.generatedAt.slice(0, 10)}.json.gz`);
			assert.ok(snap.hourly.length > 0);

			assert.equal((await run(COLLECTOR, [], local)).code, 0);
			assert.deepEqual(await readdir(inbox), files);
			assert.equal(requests, 0);
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});
});
