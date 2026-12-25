import { execFile } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Context } from '../src/context.ts';
import { resolvePaths } from '../src/paths.ts';
import type { Prompter } from '../src/prompt.ts';
import type { Ctl } from '../src/scheduler.ts';
import { usageSnapshotSchema, type UsageRow, type UsageSnapshot } from '../src/schema.ts';
import { createHttpServer } from '../src/serve.ts';
import { createBigSpender } from '../src/server/index.ts';

const COLLECTOR = fileURLToPath(new URL('../src/collector.mjs', import.meta.url));

export function row(
	hour: string,
	model: string,
	cost: number,
	extra: Partial<UsageRow> = {}
): UsageRow {
	return {
		hour,
		provider: 'claude',
		model,
		sessions: 1,
		inputTokens: 10,
		cacheReadTokens: 1000,
		cacheWrite5mTokens: 0,
		cacheWrite1hTokens: 100,
		outputTokens: 50,
		costUsd: { input: 0, cacheRead: cost / 2, cacheWrite: cost / 4, output: cost / 4 },
		cacheSavingsUsd: 1,
		...extra
	};
}

export function snapshot(
	deviceId: string,
	generatedAt = '2026-11-14T22:00:00Z',
	cost = 4
): UsageSnapshot {
	const c = { claude: 1, codex: 0, all: 1 };
	return {
		schemaVersion: 1,
		deviceId,
		generatedAt,
		coverageStart: '2026-08-16T00:00:00Z',
		pricingSource: 'litellm@2026-11-14',
		hourly: [row('2026-11-14T21:00:00Z', 'claude-opus-5-5', cost)],
		sessionsTotal: 1,
		sessionCounts: { '7d': c, '30d': c, '90d': c }
	};
}

export async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(join(tmpdir(), 'big-spender-test-'));
	try {
		return await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

export type Sandbox = { home: string; env: Record<string, string> };

/**
 * A throwaway HOME with XDG dirs inside it. The returned env is the whole environment for a
 * child process, so nothing from the real HOME, config or cache can leak into a test.
 */
export async function withSandbox<T>(fn: (box: Sandbox) => Promise<T>): Promise<T> {
	return withTempDir(async (home) => {
		const env = {
			HOME: home,
			XDG_CONFIG_HOME: join(home, '.config'),
			XDG_CACHE_HOME: join(home, '.cache'),
			// A real agy on this machine would otherwise run; agy tests set their own.
			BIG_SPENDER_AGY: 'off'
		};
		return fn({ home, env });
	});
}

export async function seedPricing(
	cacheDir: string,
	models: Record<string, Record<string, number>> = {}
): Promise<void> {
	await mkdir(cacheDir, { recursive: true });
	await writeFile(
		join(cacheDir, 'litellm-prices.json'),
		JSON.stringify({ fetchedAt: Date.now(), models })
	);
}

const execFileAsync = promisify(execFile);

export async function run(file: string, args: string[], env: Record<string, string>, cwd?: string) {
	try {
		const { stdout, stderr } = await execFileAsync(process.execPath, [file, ...args], {
			env,
			cwd
		});
		return { code: 0, stdout, stderr };
	} catch (err) {
		const e = err as { code: number; stdout: string; stderr: string };
		return { code: e.code, stdout: e.stdout, stderr: e.stderr };
	}
}

/** A collector dry run that has to succeed, with the snapshot it printed. */
export async function collect(env: Record<string, string>, ...args: string[]) {
	const res = await run(COLLECTOR, ['--dry-run', ...args], {
		BIG_SPENDER_DEVICE_ID: 'laptop',
		...env
	});
	assert.equal(res.code, 0, res.stderr);
	return { ...res, snapshot: usageSnapshotSchema.parse(JSON.parse(res.stdout)) };
}

/** Runs `fn` against `server` on a free loopback port, then closes it. */
export async function withHttpServer<T>(
	server: Server,
	fn: (base: string) => Promise<T>
): Promise<T> {
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	try {
		return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
	} finally {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
}

/** A real server that takes the ingest token `tok` and stores under the sandbox home. */
export async function withIngest(
	{ home }: { home: string },
	fn: (url: string, dataDir: string) => Promise<void>
) {
	const dataDir = join(home, 'server-data');
	const bs = createBigSpender({ dataDir, ingestToken: 'tok', devices: { devices: {} } });
	await withHttpServer(createHttpServer(bs), (base) => fn(`${base}/api/usage/ingest`, dataDir));
}

type Day = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
export type ExpectedDay = Omit<Day, 'cacheWrite'> & { cacheWrite?: number };

export function byDayAndModel(snapshot: UsageSnapshot, provider: string): Record<string, Day> {
	const out: Record<string, Day> = {};
	for (const r of snapshot.hourly) {
		assert.equal(r.provider, provider);
		const d = (out[`${r.hour.slice(0, 10)} ${r.model}`] ??= {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 0
		});
		d.input += r.inputTokens;
		d.output += r.outputTokens;
		d.cacheRead += r.cacheReadTokens;
		d.cacheWrite += r.cacheWrite5mTokens + r.cacheWrite1hTokens;
		d.cost += r.costUsd.input + r.costUsd.cacheRead + r.costUsd.cacheWrite + r.costUsd.output;
	}
	return out;
}

// The collector rounds each hour's cost parts to $0.000001, so a day's sum can be off by a few.
const COST_TOLERANCE_USD = 1e-5;

/** An expected day without `cacheWrite` means zero. */
export function assertUsage(actual: Record<string, Day>, expected: Record<string, ExpectedDay>) {
	assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
	for (const [key, { cost: expectedCost, ...expectedTokens }] of Object.entries(expected)) {
		const { cost, ...tokens } = actual[key];
		assert.deepEqual(tokens, { cacheWrite: 0, ...expectedTokens }, key);
		assert.ok(
			Math.abs(cost - expectedCost) < COST_TOLERANCE_USD,
			`${key}: cost ${cost} vs ${expectedCost}`
		);
	}
}

export type Harness = { ctx: Context; out: string[]; err: string[]; asked: string[] };

/** A command context rooted in the sandbox. Scheduler calls are no-ops and prompts are scripted. */
export function harness(
	box: Sandbox,
	{
		answers = [],
		platform = 'linux',
		env = {},
		ctl
	}: {
		answers?: string[];
		platform?: NodeJS.Platform;
		env?: Record<string, string>;
		ctl?: Ctl;
	} = {}
): Harness {
	const out: string[] = [];
	const err: string[] = [];
	const asked: string[] = [];
	const next = async (question: string) => {
		asked.push(question);
		const answer = answers.shift();
		if (answer === undefined) throw new Error(`unexpected prompt: ${question}`);
		return answer;
	};
	const prompter: Prompter = { ask: next, askHidden: next, close() {} };
	const fullEnv = { ...box.env, BIG_SPENDER_SCHEDULER: 'none', TMPDIR: box.home, ...env };
	return {
		out,
		err,
		asked,
		ctx: {
			env: fullEnv,
			platform,
			paths: resolvePaths(fullEnv, box.home),
			collector: COLLECTOR,
			updater: fileURLToPath(new URL('../src/update.mjs', import.meta.url)),
			version: '1.2.3',
			templatesDir: fileURLToPath(new URL('../templates', import.meta.url)),
			prompter: () => prompter,
			ctl,
			dispose() {},
			out: (line) => out.push(line),
			err: (line) => err.push(line)
		}
	};
}

/** Every file under `dir` as relative path to "mode:content", for before/after comparisons. */
export async function tree(dir: string, base = dir): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) Object.assign(out, await tree(path, base));
		else {
			const mode = ((await stat(path)).mode & 0o777).toString(8);
			out[path.slice(base.length)] = `${mode}:${await readFile(path, 'utf8')}`;
		}
	}
	return out;
}
