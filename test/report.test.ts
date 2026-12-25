import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { main } from '../src/cli.ts';
import type { UsageSnapshot } from '../src/schema.ts';
import { harness, row, snapshot, withSandbox } from './helpers.ts';

async function writeInbox(dir: string, deviceId: string, date: string, snap: UsageSnapshot) {
	const folder = join(dir, 'inbox', deviceId);
	await mkdir(folder, { recursive: true });
	await writeFile(join(folder, `${date}.json.gz`), gzipSync(JSON.stringify(snap)));
}

const withRows = (snap: UsageSnapshot, hours: string[], coverageStart: string): UsageSnapshot => ({
	...snap,
	coverageStart,
	hourly: hours.map((h) => row(h, 'claude-opus-5-5', 4))
});

test('report merges inbox files in order, keeps history older than the newest window and keeps the newest file', async () => {
	await withSandbox(async (box) => {
		const dir = join(box.home, 'data');
		await writeInbox(
			dir,
			'laptop',
			'2026-06-20',
			withRows(
				snapshot('laptop', '2026-06-20T10:00:00Z'),
				['2026-06-10T09:00:00Z', '2026-06-20T09:00:00Z'],
				'2026-03-22T00:00:00Z'
			)
		);
		await writeInbox(
			dir,
			'laptop',
			'2026-09-01',
			withRows(
				snapshot('laptop', '2026-09-01T10:00:00Z'),
				['2026-08-30T09:00:00Z'],
				'2026-06-03T00:00:00Z'
			)
		);
		await writeInbox(
			dir,
			'laptop',
			'2026-11-14',
			withRows(
				snapshot('laptop', '2026-11-14T22:00:00Z'),
				['2026-11-14T21:00:00Z'],
				'2026-08-16T00:00:00Z'
			)
		);

		const { ctx, out, err } = harness(box);
		assert.equal(await main(['report', '--data', dir], ctx), 0, err.join('\n'));

		const stored = JSON.parse(await readFile(join(dir, 'laptop.json'), 'utf8')) as UsageSnapshot;
		assert.equal(stored.generatedAt, '2026-11-14T22:00:00Z');
		const days = new Set(stored.hourly.map((r) => r.hour.slice(0, 10)));
		for (const day of ['2026-06-10', '2026-06-20', '2026-08-30', '2026-11-14']) {
			assert.ok(days.has(day), `${day} survived the merge`);
		}

		assert.deepEqual(await readdir(join(dir, 'inbox', 'laptop')), ['2026-11-14.json.gz']);
		assert.match(await readFile(join(dir, 'report.html'), 'utf8'), /<html/i);
		assert.match(out.join('\n'), /Merged 3 snapshot files/);
		assert.match(out.join('\n'), /Last 7 days +\$/);
		assert.match(out.join('\n'), /Report: file:\/\/.*report\.html/);
	});
});

test('report sets an unreadable or foreign file aside, says why and carries on', async () => {
	await withSandbox(async (box) => {
		const dir = join(box.home, 'data');
		await writeInbox(dir, 'laptop', '2026-11-13', snapshot('laptop', '2026-11-13T22:00:00Z'));
		await writeInbox(dir, 'laptop', '2026-11-14', snapshot('desktop', '2026-11-14T22:00:00Z'));
		const bad = join(dir, 'inbox', 'laptop', '2026-11-12.json.gz');
		await writeFile(bad, 'not gzip');

		const { ctx, err } = harness(box);
		assert.equal(await main(['report', '--data', dir], ctx), 0);
		assert.match(err.join('\n'), /skipped .*2026-11-12\.json\.gz/);
		assert.match(err.join('\n'), /deviceId: "desktop" is not "laptop"/);
		assert.deepEqual((await readdir(join(dir, 'inbox', 'laptop'))).sort(), [
			'2026-11-12.json.gz.invalid',
			'2026-11-14.json.gz.invalid'
		]);
		assert.deepEqual(
			(await readdir(dir)).filter((n) => n.endsWith('.json')),
			['laptop.json']
		);
	});
});

test('report leaves valid inbox files in place when the history cannot be saved', async (t) => {
	await withSandbox(async (box) => {
		t.mock.method(console, 'warn', () => {});
		const dir = join(box.home, 'data');
		const inbox = join(dir, 'inbox', 'laptop');
		await writeInbox(dir, 'laptop', '2026-11-13', snapshot('laptop', '2026-11-13T22:00:00Z'));
		await writeInbox(dir, 'laptop', '2026-11-14', snapshot('laptop', '2026-11-14T22:00:00Z'));
		// A folder where the history file goes fails every save, also for root.
		await mkdir(join(dir, 'laptop.json'));

		const failed = harness(box);
		assert.equal(await main(['report', '--data', dir], failed.ctx), 1);
		assert.match(failed.err.join('\n'), /big-spender report: EISDIR/);
		assert.deepEqual((await readdir(inbox)).sort(), ['2026-11-13.json.gz', '2026-11-14.json.gz']);

		await rm(join(dir, 'laptop.json'), { recursive: true });
		const retried = harness(box);
		assert.equal(await main(['report', '--data', dir], retried.ctx), 0, retried.err.join('\n'));
		assert.match(retried.out.join('\n'), /Merged 2 snapshot files/);
	});
});

test('report on a folder with no usage says how to start, and an env file sets the folder', async () => {
	await withSandbox(async (box) => {
		const empty = harness(box);
		assert.equal(await main(['report', '--data', join(box.home, 'nothing')], empty.ctx), 2);
		assert.match(empty.err.join('\n'), /install --device <id> --local/);

		const dir = join(box.home, 'elsewhere');
		await writeInbox(dir, 'laptop', '2026-11-14', snapshot('laptop'));
		await mkdir(join(box.env.XDG_CONFIG_HOME, 'big-spender'), { recursive: true });
		await writeFile(
			join(box.env.XDG_CONFIG_HOME, 'big-spender', 'env'),
			`BIG_SPENDER_LOCAL_DIR=${dir}\n`
		);
		const fromEnv = harness(box);
		assert.equal(await main(['report'], fromEnv.ctx), 0, fromEnv.err.join('\n'));
		assert.ok((await readdir(dir)).includes('report.html'));
	});
});

test('report reads the env file the collector reads, wherever it points', async () => {
	await withSandbox(async (box) => {
		const custom = join(box.home, 'custom.env');
		for (const name of ['BIG_SPENDER_ENV_FILE', 'USAGE_ENV_FILE']) {
			const dir = join(box.home, name);
			await writeInbox(dir, 'laptop', '2026-11-14', snapshot('laptop'));
			await writeFile(custom, `BIG_SPENDER_LOCAL_DIR=${dir}\n`);
			const { ctx, err } = harness(box, { env: { [name]: custom } });
			assert.equal(await main(['report'], ctx), 0, `${name}: ${err.join('\n')}`);
			assert.ok((await readdir(dir)).includes('report.html'));
		}
	});
});

test('report on a machine that sends to a server does not suggest switching it to local mode', async () => {
	await withSandbox(async (box) => {
		await mkdir(join(box.env.XDG_CONFIG_HOME, 'big-spender'), { recursive: true });
		await writeFile(
			join(box.env.XDG_CONFIG_HOME, 'big-spender', 'env'),
			'BIG_SPENDER_INGEST_URL=https://usage.example.com/api/usage/ingest\nBIG_SPENDER_INGEST_TOKEN=secret\n'
		);
		const { ctx, err } = harness(box);
		assert.equal(await main(['report'], ctx), 2);
		const text = err.join('\n');
		assert.match(text, /sends its usage to usage\.example\.com/);
		assert.match(text, /big-spender status/);
		assert.doesNotMatch(text, /install --device/);
	});
});

test('report works on a plain server data dir that has no inbox', async () => {
	await withSandbox(async (box) => {
		const dir = join(box.home, 'data');
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, 'laptop.json'), JSON.stringify(snapshot('laptop')));
		const { ctx, err } = harness(box);
		assert.equal(await main(['report', '--data', dir], ctx), 0, err.join('\n'));
	});
});
