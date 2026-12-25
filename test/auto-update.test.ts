import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { main } from '../src/cli.ts';
import { parseEnv } from '../src/envfile.ts';
import type { Ctl } from '../src/scheduler.ts';
import { harness, withSandbox, type Sandbox } from './helpers.ts';

const URL_ = 'https://example.com/api/usage/ingest';

function recordingCtl() {
	const calls: string[] = [];
	const ctl: Ctl = async (cmd, args) => {
		calls.push(`${cmd} ${args.join(' ')}`);
	};
	return { calls, ctl };
}

const paths = (box: Sandbox) => ({
	env: join(box.env.XDG_CONFIG_HOME, 'big-spender', 'env'),
	units: join(box.env.XDG_CONFIG_HOME, 'systemd', 'user'),
	share: join(box.home, '.local', 'share', 'big-spender'),
	agents: join(box.home, 'Library', 'LaunchAgents')
});

async function install(box: Sandbox, flags: string[], opts: Parameters<typeof harness>[1] = {}) {
	const h = harness(box, { answers: [URL_, 'tok'], ...opts });
	assert.equal(await main(['install', '--device', 'laptop', ...flags], h.ctx), 0, h.err.join('\n'));
	return h;
}

test('install records its version and copies the updater, with or without auto-update', async () => {
	await withSandbox(async (box) => {
		const { calls, ctl } = recordingCtl();
		await install(box, [], { ctl });
		const p = paths(box);
		assert.equal(await readFile(join(p.share, 'version'), 'utf8'), '1.2.3\n');
		assert.equal(existsSync(join(p.share, 'update.mjs')), true);
		assert.equal(existsSync(join(p.units, 'big-spender-update.timer')), false);
		assert.ok(calls.includes('systemctl --user disable --now big-spender-update.timer'));
	});
});

test('systemd: --auto-update sets the key and the update units, a plain rerun keeps them, --no-auto-update removes them', async () => {
	await withSandbox(async (box) => {
		const p = paths(box);
		const on = recordingCtl();
		await install(box, ['--auto-update'], { ctl: on.ctl });
		assert.equal(parseEnv(await readFile(p.env, 'utf8')).BIG_SPENDER_AUTO_UPDATE, 'on');
		const service = await readFile(join(p.units, 'big-spender-update.service'), 'utf8');
		assert.match(service, /ExecStart=\S+ %h\/\.local\/share\/big-spender\/update\.mjs/);
		assert.match(service, /^Environment="BIG_SPENDER_UPDATING=1"$/m);
		assert.doesNotMatch(
			await readFile(join(p.units, 'big-spender.service'), 'utf8'),
			/BIG_SPENDER_UPDATING/
		);
		assert.match(
			await readFile(join(p.units, 'big-spender-update.timer'), 'utf8'),
			/OnCalendar=daily/
		);
		assert.ok(on.calls.includes('systemctl --user enable --now big-spender-update.timer'));
		assert.ok(on.calls.includes('systemctl --user enable --now big-spender.timer'));
		assert.equal(
			on.calls.some((c) => /(start|restart) big-spender-update/.test(c)),
			false
		);

		const keep = recordingCtl();
		await install(box, [], { ctl: keep.ctl });
		assert.equal(parseEnv(await readFile(p.env, 'utf8')).BIG_SPENDER_AUTO_UPDATE, 'on');
		assert.ok(keep.calls.includes('systemctl --user enable --now big-spender-update.timer'));

		const off = recordingCtl();
		await install(box, ['--no-auto-update'], { ctl: off.ctl });
		assert.equal(parseEnv(await readFile(p.env, 'utf8')).BIG_SPENDER_AUTO_UPDATE, undefined);
		assert.ok(off.calls.includes('systemctl --user disable --now big-spender-update.timer'));
		assert.equal(existsSync(join(p.units, 'big-spender-update.service')), false);
		assert.equal(existsSync(join(p.units, 'big-spender-update.timer')), false);
		assert.equal(existsSync(join(p.units, 'big-spender.timer')), true);
	});
});

test('install refuses --auto-update together with --no-auto-update', async () => {
	await withSandbox(async (box) => {
		const h = harness(box, { answers: [URL_, 'tok'] });
		const args = ['install', '--device', 'laptop', '--auto-update', '--no-auto-update'];
		assert.equal(await main(args, h.ctx), 2);
	});
});

test('uninstall removes both jobs on systemd and launchd', async () => {
	await withSandbox(async (box) => {
		const p = paths(box);
		await install(box, ['--auto-update']);
		assert.equal(await main(['uninstall'], harness(box).ctx), 0);
		for (const f of ['service', 'timer']) {
			assert.equal(existsSync(join(p.units, `big-spender-update.${f}`)), false);
			assert.equal(existsSync(join(p.units, `big-spender.${f}`)), false);
		}

		await install(box, ['--auto-update'], { platform: 'darwin' });
		const { calls, ctl } = recordingCtl();
		assert.equal(await main(['uninstall'], harness(box, { platform: 'darwin', ctl }).ctx), 0);
		assert.equal(existsSync(join(p.agents, 'local.big-spender-update.plist')), false);
		assert.equal(existsSync(join(p.agents, 'local.big-spender.plist')), false);
		assert.ok(calls.some((c) => c.endsWith('/local.big-spender-update')));
	});
});

test('launchd: the update agent is reloaded only when its plist changes', async () => {
	await withSandbox(async (box) => {
		const p = paths(box);
		const plist = join(p.agents, 'local.big-spender-update.plist');
		const mac = { platform: 'darwin' as const };
		const first = recordingCtl();
		await install(box, ['--auto-update'], { ...mac, ctl: first.ctl });
		const text = await readFile(plist, 'utf8');
		assert.match(text, /<string>local\.big-spender-update<\/string>/);
		assert.match(
			text,
			/<key>Hour<\/key>\s*<integer>12<\/integer>\s*<key>Minute<\/key>\s*<integer>30<\/integer>/
		);
		assert.match(text, /<key>AbandonProcessGroup<\/key>\s*<true\/>/);
		assert.doesNotMatch(text, /RunAtLoad/);
		assert.match(text, /<key>BIG_SPENDER_UPDATING<\/key>\s*<string>1<\/string>/);
		assert.equal(first.calls.filter((c) => c.endsWith('/local.big-spender-update')).length, 1);
		assert.equal(first.calls.filter((c) => c.endsWith(plist)).length, 1);

		const manual = recordingCtl();
		await install(box, [], { ...mac, ctl: manual.ctl });
		assert.equal(manual.calls.filter((c) => c.endsWith('/local.big-spender-update')).length, 1);

		const same = recordingCtl();
		await install(box, [], { ...mac, ctl: same.ctl, env: { BIG_SPENDER_UPDATING: '1' } });
		assert.equal(
			same.calls.some((c) => c.includes('local.big-spender-update')),
			false,
			same.calls.join('\n')
		);
		assert.ok(same.calls.some((c) => c.endsWith('/local.big-spender')));

		await writeFile(plist, `${text}<!-- stale -->\n`);
		const changed = recordingCtl();
		await install(box, [], { ...mac, ctl: changed.ctl, env: { BIG_SPENDER_UPDATING: '1' } });
		assert.equal(await readFile(plist, 'utf8'), text);
		assert.equal(changed.calls.filter((c) => c.endsWith('/local.big-spender-update')).length, 1);
		assert.equal(changed.calls.filter((c) => c.endsWith(plist)).length, 1);

		const off = recordingCtl();
		await install(box, ['--no-auto-update'], { ...mac, ctl: off.ctl });
		assert.equal(existsSync(plist), false);
		assert.ok(off.calls.some((c) => c.endsWith('/local.big-spender-update')));
	});
});

test('an install the updater started stops when auto-update was turned off meanwhile', async () => {
	await withSandbox(async (box) => {
		const p = paths(box);
		await install(box, ['--auto-update']);
		assert.equal(await main(['uninstall'], harness(box).ctx), 0);
		const h = harness(box, { env: { BIG_SPENDER_UPDATING: '1' } });
		assert.equal(await main(['install'], h.ctx), 1);
		assert.match(h.err.join('\n'), /auto-update was turned off/);
		assert.equal(existsSync(join(p.units, 'big-spender.timer')), false);
		assert.equal(existsSync(join(p.units, 'big-spender-update.timer')), false);
	});
});

test('an install the updater started never replaces a newer version', async () => {
	await withSandbox(async (box) => {
		const p = paths(box);
		await install(box, ['--auto-update']);
		await writeFile(join(p.share, 'version'), '1.3.0\n');
		const files = [join(p.share, 'collector.mjs'), join(p.share, 'update.mjs')];
		for (const f of files) await writeFile(f, `// 1.3.0 copy of ${f}\n`);
		const env = (await readFile(p.env, 'utf8')).replace('BIG_SPENDER_AUTO_UPDATE=on\n', '');
		await writeFile(p.env, env);
		const h = harness(box, { env: { BIG_SPENDER_UPDATING: '1' } });
		assert.equal(await main(['install'], h.ctx), 1);
		assert.match(h.err.join('\n'), /already runs 1\.3\.0, newer than 1\.2\.3/);
		assert.equal(await readFile(join(p.share, 'version'), 'utf8'), '1.3.0\n');
		for (const f of files) assert.equal(await readFile(f, 'utf8'), `// 1.3.0 copy of ${f}\n`);
		assert.equal(await readFile(p.env, 'utf8'), env);

		await writeFile(join(p.share, 'version'), '1.2.3-beta.1\n');
		const ok = harness(box, { env: { BIG_SPENDER_UPDATING: '1' } });
		assert.equal(await main(['install'], ok.ctx), 0, ok.err.join('\n'));
		assert.equal(await readFile(join(p.share, 'version'), 'utf8'), '1.2.3\n');
	});
});

test('a schedule that fails to install keeps the old version on record, so the next update retries', async () => {
	await withSandbox(async (box) => {
		const p = paths(box);
		await install(box, ['--auto-update']);
		await writeFile(join(p.share, 'version'), '1.0.0\n');
		const failing: Ctl = async (_cmd, args) => {
			if (args.includes('enable')) throw new Error('Failed to enable unit');
		};
		assert.equal(await main(['install'], harness(box, { ctl: failing }).ctx), 1);
		assert.equal(await readFile(join(p.share, 'version'), 'utf8'), '1.0.0\n');
	});
});

test('an uninstall that lands while the updater install runs is not undone', async () => {
	await withSandbox(async (box) => {
		const p = paths(box);
		await install(box, ['--auto-update']);
		const units = [
			'big-spender.service',
			'big-spender.timer',
			'big-spender-update.service',
			'big-spender-update.timer'
		];
		// Legacy cleanup runs after the first check, so an uninstall is simulated there.
		const uninstallMidway: Ctl = async (_cmd, args) => {
			if (args.includes('usage-collector.service')) {
				for (const u of units) await rm(join(p.units, u), { force: true });
			}
		};
		const scripts = [join(p.share, 'collector.mjs'), join(p.share, 'update.mjs')];
		for (const f of scripts) await writeFile(f, '// newer copy\n');
		const h = harness(box, { ctl: uninstallMidway, env: { BIG_SPENDER_UPDATING: '1' } });
		assert.equal(await main(['install'], h.ctx), 1);
		assert.match(h.err.join('\n'), /auto-update was turned off/);
		for (const u of units) assert.equal(existsSync(join(p.units, u)), false, u);
		for (const f of scripts) assert.equal(await readFile(f, 'utf8'), '// newer copy\n');
	});
});

const systemBunx = ['/opt/homebrew/bin/bunx', '/usr/local/bin/bunx'].some((p) => existsSync(p));

test(
	'--auto-update warns when neither npx nor bunx is found, and not once bun is installed',
	{ skip: systemBunx },
	async () => {
		await withSandbox(async (box) => {
			// The node install picks has no npx beside it.
			const nodeOnly = join(box.home, 'node-only');
			await mkdir(nodeOnly);
			await writeFile(join(nodeOnly, 'node'), '#!/bin/sh\necho 22\n', { mode: 0o755 });
			const env = { PATH: nodeOnly };
			const without = await install(box, ['--auto-update'], { env });
			assert.match(without.err.join('\n'), /neither npx nor bunx/);

			const bin = join(box.home, '.bun', 'bin');
			await mkdir(bin, { recursive: true });
			await writeFile(join(bin, 'bunx'), '');
			const withBun = await install(box, ['--auto-update'], { env });
			assert.doesNotMatch(withBun.err.join('\n'), /neither npx nor bunx/);
		});
	}
);
