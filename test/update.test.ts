import { execFile } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, constants, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.ts';
import { harness, run, withSandbox, type Sandbox } from './helpers.ts';

const UPDATER = fileURLToPath(new URL('../src/update.mjs', import.meta.url));
const DAY = 24 * 60 * 60 * 1000;

type Release = { version: string; ageDays: number; deprecated?: boolean };

async function withRegistry<T>(
	respond: () => { status: number; body: unknown },
	fn: (url: string) => Promise<T>
): Promise<T> {
	const server = createServer((req, res) => {
		const { status, body } = respond();
		res.writeHead(status, { 'content-type': 'application/json' });
		res.end(JSON.stringify(body));
		assert.equal(req.url, '/big-spender');
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	try {
		const { port } = server.address() as { port: number };
		return await fn(`http://127.0.0.1:${port}`);
	} finally {
		server.close();
	}
}

const packument = (releases: Release[]) => ({
	versions: Object.fromEntries(
		releases.map((r) => [r.version, r.deprecated ? { deprecated: 'broken' } : {}])
	),
	time: Object.fromEntries(
		releases.map((r) => [r.version, new Date(Date.now() - r.ageDays * DAY).toISOString()])
	)
});

/** A fake npx that appends its argv, one JSON line per call, to a file next to it. */
async function fakeNpx(box: Sandbox, exitCode = 0) {
	const calls = join(box.home, 'npx-calls');
	const npx = join(box.home, 'fake-npx');
	await rm(calls, { force: true });
	await writeFile(
		npx,
		`#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nprocess.exitCode = ${exitCode};\n`
	);
	await chmod(npx, 0o755);
	const read = async () =>
		(await readFile(calls, 'utf8').catch(() => ''))
			.split('\n')
			.filter(Boolean)
			.map((line) => JSON.parse(line) as string[]);
	return { npx, read };
}

async function update(box: Sandbox, installed: string | null, releases: Release[], exitCode = 0) {
	const share = join(box.home, '.local', 'share', 'big-spender');
	await mkdir(share, { recursive: true });
	if (installed !== null) await writeFile(join(share, 'version'), `${installed}\n`);
	const { npx, read } = await fakeNpx(box, exitCode);
	return withRegistry(
		() => ({ status: 200, body: packument(releases) }),
		async (registry) => {
			const result = await run(UPDATER, [], {
				...box.env,
				PATH: process.env.PATH ?? '',
				BIG_SPENDER_REGISTRY: registry,
				BIG_SPENDER_NPX: npx
			});
			const calls = await read();
			for (const c of calls)
				assert.equal(c[1], `--registry=${registry}/`, 'npx uses the checked registry');
			return { ...result, calls: calls.map((c) => c.filter((_, i) => i !== 1)) };
		}
	);
}

test('installs the highest release past the cooldown and skips too-new, deprecated and prerelease ones', async () => {
	await withSandbox(async (box) => {
		const r = await update(box, '0.1.0', [
			{ version: '0.1.0', ageDays: 30 },
			{ version: '0.2.0', ageDays: 10 },
			{ version: '0.3.0', ageDays: 4, deprecated: true },
			{ version: '0.4.0-beta.1', ageDays: 9 },
			{ version: '0.5.0', ageDays: 1 },
			{ version: '0.2.1', ageDays: 3.5 }
		]);
		assert.equal(r.code, 0, r.stderr);
		assert.deepEqual(r.calls, [['-y', 'big-spender@0.2.1', 'install']]);
	});
});

test('compares versions numerically, not as text', async () => {
	await withSandbox(async (box) => {
		const r = await update(box, '0.9.0', [
			{ version: '0.9.0', ageDays: 40 },
			{ version: '0.10.0', ageDays: 5 }
		]);
		assert.deepEqual(r.calls, [['-y', 'big-spender@0.10.0', 'install']]);
	});
});

test('does nothing when current, and never downgrades', async () => {
	await withSandbox(async (box) => {
		const releases = [
			{ version: '0.2.0', ageDays: 10 },
			{ version: '0.3.0', ageDays: 1 }
		];
		const current = await update(box, '0.2.0', releases);
		assert.equal(current.code, 0);
		assert.deepEqual(current.calls, []);
		assert.match(current.stdout, /0\.2\.0 is current .*: 0\.2\.0\)/);

		const ahead = await update(box, '0.3.0', releases);
		assert.equal(ahead.code, 0);
		assert.deepEqual(ahead.calls, []);
	});
});

test('an installed prerelease is never downgraded, and its stable release replaces it', async () => {
	await withSandbox(async (box) => {
		const older = await update(box, '2.0.0-beta.1', [{ version: '1.9.9', ageDays: 5 }]);
		assert.deepEqual(older.calls, []);

		const stable = await update(box, '2.0.0-beta.1', [{ version: '2.0.0', ageDays: 5 }]);
		assert.deepEqual(stable.calls, [['-y', 'big-spender@2.0.0', 'install']]);
	});
});

test('a missing or unreadable version file counts as older than any release', async () => {
	await withSandbox(async (box) => {
		const missing = await update(box, null, [{ version: '0.1.0', ageDays: 5 }]);
		assert.deepEqual(missing.calls, [['-y', 'big-spender@0.1.0', 'install']]);

		const garbage = await update(box, 'not a version', [{ version: '0.1.0', ageDays: 5 }]);
		assert.deepEqual(garbage.calls, [['-y', 'big-spender@0.1.0', 'install']]);
	});
});

test('exits with the install exit code', async () => {
	await withSandbox(async (box) => {
		const r = await update(box, '0.1.0', [{ version: '0.2.0', ageDays: 5 }], 3);
		assert.equal(r.code, 3);
	});
});

test('a registry error exits 1 with one line and runs nothing', async () => {
	await withSandbox(async (box) => {
		const { npx, read } = await fakeNpx(box);
		await withRegistry(
			() => ({ status: 500, body: {} }),
			async (registry) => {
				const r = await run(UPDATER, [], {
					...box.env,
					PATH: process.env.PATH ?? '',
					BIG_SPENDER_REGISTRY: registry,
					BIG_SPENDER_NPX: npx
				});
				assert.equal(r.code, 1);
				assert.match(r.stderr, /^big-spender update: .*HTTP 500\n$/);
				assert.deepEqual(await read(), []);
			}
		);
	});
});

test('big-spender update runs the bundled updater and returns its exit code', async () => {
	await withSandbox(async (box) => {
		await withRegistry(
			() => ({ status: 500, body: {} }),
			async (registry) => {
				const { ctx } = harness(box, {
					env: { BIG_SPENDER_REGISTRY: registry, PATH: process.env.PATH ?? '' }
				});
				assert.equal(await main(['update'], ctx), 1);
			}
		);
	});
});

test('status and update reject unknown arguments without running anything', async () => {
	await withSandbox(async (box) => {
		const ran = join(box.home, 'ran');
		const script = join(box.home, 'script.mjs');
		await writeFile(
			script,
			`import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(ran)}, '');\n`
		);
		for (const name of ['status', 'update']) {
			for (const arg of ['--dry-run', 'extra']) {
				const { ctx, err } = harness(box);
				const code = await main([name, arg], { ...ctx, collector: script, updater: script });
				assert.equal(code, 2, `${name} ${arg}`);
				assert.ok(err.join('\n').includes(`Usage: big-spender ${name}`));
				assert.equal(existsSync(ran), false, `${name} ${arg} ran its script`);
			}
		}
	});
});

test('the install it starts is marked as the update job only when the job started the updater', async () => {
	await withSandbox(async (box) => {
		const seen = join(box.home, 'seen');
		const npx = join(box.home, 'env-npx');
		await writeFile(
			npx,
			`#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(seen)}, (process.env.BIG_SPENDER_UPDATING ?? 'unset') + '\\n');\n`
		);
		await chmod(npx, 0o755);
		await withRegistry(
			() => ({ status: 200, body: packument([{ version: '9.0.0', ageDays: 5 }]) }),
			async (registry) => {
				const env = {
					...box.env,
					PATH: process.env.PATH ?? '',
					BIG_SPENDER_REGISTRY: registry,
					BIG_SPENDER_NPX: npx
				};
				assert.equal((await run(UPDATER, [], env)).code, 0);
				assert.equal((await run(UPDATER, [], { ...env, BIG_SPENDER_UPDATING: '1' })).code, 0);
			}
		);
		assert.equal(await readFile(seen, 'utf8'), 'unset\n1\n');
	});
});

/** Runs the updater with a node that has no npx beside it, and an empty PATH. */
async function updateWithoutNpx(box: Sandbox, bunx?: string) {
	const bin = join(box.home, 'node-only');
	await mkdir(bin, { recursive: true });
	const node = join(bin, 'node');
	await copyFile(process.execPath, node, constants.COPYFILE_FICLONE);
	const seen = join(box.home, 'bunx-seen');
	if (bunx) {
		await mkdir(join(box.home, bunx, '..'), { recursive: true });
		await writeFile(
			join(box.home, bunx),
			`#!${node}\nrequire('node:fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify([process.argv.slice(2), process.env.NPM_CONFIG_REGISTRY, process.env.npm_config_registry]));\n`
		);
		await chmod(join(box.home, bunx), 0o755);
	}
	return withRegistry(
		() => ({ status: 200, body: packument([{ version: '0.2.0', ageDays: 5 }]) }),
		async (registry) => {
			const env = { ...box.env, PATH: '', BIG_SPENDER_REGISTRY: registry };
			const result = await new Promise<{ code: unknown; stderr: string }>((resolve) =>
				execFile(node, [UPDATER], { env }, (err, _stdout, stderr) =>
					resolve({ code: err ? err.code : 0, stderr })
				)
			);
			const call = await readFile(seen, 'utf8').then(JSON.parse, () => null);
			return { ...result, call, registry };
		}
	);
}

for (const bunx of ['.bun/bin/bunx', '.local/share/mise/shims/bunx', 'node-only/bunx']) {
	test(`without npx, the update runs ${bunx} against the checked registry`, async () => {
		await withSandbox(async (box) => {
			const r = await updateWithoutNpx(box, bunx);
			assert.equal(r.code, 0, r.stderr);
			assert.deepEqual(r.call, [
				['big-spender@0.2.0', 'install'],
				`${r.registry}/`,
				`${r.registry}/`
			]);
		});
	});
}

const systemBunx = ['/opt/homebrew/bin/bunx', '/usr/local/bin/bunx'].some((p) => existsSync(p));

test(
	'with neither npx nor bunx, the update says so and exits 1',
	{ skip: systemBunx },
	async () => {
		await withSandbox(async (box) => {
			const r = await updateWithoutNpx(box);
			assert.equal(r.code, 1);
			assert.match(r.stderr, /found neither npx nor bunx/);
		});
	}
);
