import { execFile } from 'node:child_process';
import { readdir, readFile, rm, copyFile, mkdir, writeFile, access } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { Paths } from './paths.ts';

const execFileAsync = promisify(execFile);

const LEGACY_SCRIPT = '.local/share/usage-collector/collector.mjs';

export type Scheduler = {
	/** Fails with a clear message if the schedule cannot be managed from here. Changes nothing. */
	check(): Promise<void>;
	/** The schedule files the site's usage-collector installed that are still here. Changes nothing. */
	findLegacy(): Promise<string[]>;
	/** Removes schedules the site's usage-collector installed. Returns what it removed. */
	removeLegacy(): Promise<string[]>;
	/** Converges the schedule on the templates: the collector always, the daily updater iff `autoUpdate`. */
	install(node: string, autoUpdate: boolean): Promise<void>;
	uninstall(): Promise<void>;
	/** Whether the daily update job is installed. */
	hasUpdater(): Promise<boolean>;
	/** Runs the collector once now. Some schedulers already do that when enabled. */
	runNow(): Promise<void>;
	describe(autoUpdate: boolean): string;
};

export type Ctl = (cmd: string, args: string[], opts?: { tolerate?: boolean }) => Promise<void>;

/**
 * The only place that talks to systemctl and launchctl. BIG_SPENDER_SCHEDULER=none turns every
 * call into a no-op so tests can run `install` against a throwaway HOME.
 */
export function makeCtl(env: NodeJS.ProcessEnv): Ctl {
	if (env.BIG_SPENDER_SCHEDULER === 'none') return async () => {};
	return async (cmd, args, opts) => {
		try {
			await execFileAsync(cmd, args);
		} catch (err) {
			if (!opts?.tolerate) throw err;
		}
	};
}

const exists = (path: string) =>
	access(path).then(
		() => true,
		() => false
	);

async function render(templatesDir: string, name: string, vars: Record<string, string>) {
	let text = await readFile(join(templatesDir, name), 'utf8');
	for (const [key, value] of Object.entries(vars)) text = text.replaceAll(key, value);
	return text;
}

/**
 * Without a user manager (no login session, no lingering) disable and stop fail quietly, and
 * deleting the unit files afterwards would leave a timer nobody can stop and no way to retry.
 */
async function requireManager(ctl: Ctl) {
	try {
		await ctl('systemctl', ['--user', 'show-environment']);
	} catch {
		throw new Error(
			'cannot reach the systemd user manager (systemctl --user failed). Run this from a login session, or enable lingering with `loginctl enable-linger $USER`, then try again. Nothing was changed.'
		);
	}
}

/** XDG dirs set at install time, which the scheduled collector must see to use the same files. */
type Xdg = [name: string, value: string][];

type Job = { name: string; env: Xdg };

/**
 * The two scheduled jobs: the hourly collector, and the daily updater that `--auto-update` adds.
 * The updater's environment marks the install it starts, which a hand-run `big-spender update` does not.
 */
const JOBS: Record<'collector' | 'updater', Job> = {
	collector: { name: 'big-spender', env: [] },
	updater: { name: 'big-spender-update', env: [['BIG_SPENDER_UPDATING', '1']] }
};

function systemd(paths: Paths, templatesDir: string, ctl: Ctl, xdg: Xdg): Scheduler {
	const user = ['--user'];
	const legacyFiles = ['usage-collector.service', 'usage-collector.timer'].map((f) =>
		join(paths.systemdDir, f)
	);
	const findLegacy = async () =>
		(await Promise.all(legacyFiles.map(async (f) => ((await exists(f)) ? f : null)))).filter(
			(f): f is string => f !== null
		);
	const unitFiles = (name: string) => [`${name}.service`, `${name}.timer`];
	const disable = (name: string) =>
		ctl('systemctl', [...user, 'disable', '--now', `${name}.timer`], { tolerate: true });
	const remove = async (name: string) => {
		await disable(name);
		for (const f of unitFiles(name)) await rm(join(paths.systemdDir, f), { force: true });
	};
	return {
		describe: (autoUpdate) =>
			`systemd user timer (hourly${autoUpdate ? ', plus a daily update timer, big-spender-update' : ''}). Log: journalctl --user -u big-spender${autoUpdate ? ' -u big-spender-update' : ''}`,
		check: () => requireManager(ctl),
		findLegacy,
		async removeLegacy() {
			const present = await findLegacy();
			await ctl('systemctl', [...user, 'disable', '--now', 'usage-collector.timer'], {
				tolerate: true
			});
			await ctl('systemctl', [...user, 'stop', 'usage-collector.service'], { tolerate: true });
			if (!present.length) return [];
			await requireManager(ctl);
			for (const f of present) await rm(f, { force: true });
			await ctl('systemctl', [...user, 'daemon-reload']);
			return present;
		},
		async install(node, autoUpdate) {
			await mkdir(paths.systemdDir, { recursive: true });
			const wanted = autoUpdate ? [JOBS.collector, JOBS.updater] : [JOBS.collector];
			if (!autoUpdate) await remove(JOBS.updater.name);
			for (const { name, env } of wanted) {
				const [service, timer] = unitFiles(name);
				await writeFile(
					join(paths.systemdDir, service),
					await render(templatesDir, service, {
						__NODE__: node,
						__HOME__: paths.home,
						__ENV_FILE__: paths.envFile,
						'__ENVIRONMENT__\n': [...xdg, ...env]
							.map(([k, v]) => `Environment="${k}=${v}"\n`)
							.join('')
					})
				);
				await copyFile(join(templatesDir, timer), join(paths.systemdDir, timer));
			}
			await ctl('systemctl', [...user, 'daemon-reload']);
			// Never start the update service here: install may be running inside it.
			for (const { name } of wanted) {
				await ctl('systemctl', [...user, 'enable', '--now', `${name}.timer`]);
			}
		},
		hasUpdater: () => exists(join(paths.systemdDir, `${JOBS.updater.name}.timer`)),
		async uninstall() {
			await requireManager(ctl);
			for (const { name } of Object.values(JOBS)) await remove(name);
			await ctl('systemctl', [...user, 'daemon-reload']);
		},
		async runNow() {
			await ctl('systemctl', [...user, 'start', 'big-spender.service']);
		}
	};
}

function launchd(
	paths: Paths,
	templatesDir: string,
	ctl: Ctl,
	xdg: Xdg,
	fromUpdater: boolean
): Scheduler {
	const label = (job: { name: string }) => `local.${job.name}`;
	const plistPath = (job: { name: string }) => join(paths.launchAgentsDir, `${label(job)}.plist`);
	const domain = `gui/${process.getuid?.() ?? 0}`;
	const bootout = (name: string) =>
		ctl('launchctl', ['bootout', `${domain}/${name}`], { tolerate: true });
	const renderPlist = (job: Job, node: string) => {
		const env = [...xdg, ...job.env];
		return render(templatesDir, `${label(job)}.plist`, {
			__NODE__: node,
			__HOME__: paths.home,
			'__ENVIRONMENT__\n': env.length
				? `\t<key>EnvironmentVariables</key>\n\t<dict>\n${env
						.map(([k, v]) => `\t\t<key>${k}</key>\n\t\t<string>${v}</string>\n`)
						.join('')}\t</dict>\n`
				: ''
		});
	};
	const remove = async (job: { name: string }) => {
		await bootout(label(job));
		await rm(plistPath(job), { force: true });
	};
	const findLegacy = async () => {
		const found: string[] = [];
		const names = await readdir(paths.launchAgentsDir).catch(() => [] as string[]);
		for (const name of names.filter((n) => n.endsWith('.usage-collector.plist'))) {
			const file = join(paths.launchAgentsDir, name);
			const isOurs =
				name === 'local.usage-collector.plist' ||
				(await readFile(file, 'utf8').catch(() => '')).includes(LEGACY_SCRIPT);
			if (isOurs) found.push(file);
		}
		return found;
	};
	return {
		check: async () => {},
		describe: (autoUpdate) =>
			`launchd agent (hourly + at login${autoUpdate ? ', plus a daily update at 12:30' : ''}). Log: ${join(paths.logsDir, 'big-spender.log')}`,
		findLegacy,
		async removeLegacy() {
			const found = await findLegacy();
			for (const file of found) {
				await bootout(basename(file, '.plist'));
				await rm(file, { force: true });
			}
			return found;
		},
		async install(node, autoUpdate) {
			await mkdir(paths.launchAgentsDir, { recursive: true });
			await mkdir(paths.logsDir, { recursive: true });
			const collector = await renderPlist(JOBS.collector, node);
			await writeFile(plistPath(JOBS.collector), collector);
			await bootout(label(JOBS.collector));
			await ctl('launchctl', ['bootstrap', domain, plistPath(JOBS.collector)]);

			if (!autoUpdate) return remove(JOBS.updater);
			// An install the update agent started leaves that agent alone unless its file changed:
			// nothing would change, and the reload would end the run that started it.
			const updater = await renderPlist(JOBS.updater, node);
			const file = plistPath(JOBS.updater);
			const current = await readFile(file, 'utf8').catch(() => undefined);
			if (fromUpdater && current === updater) return;
			await writeFile(file, updater);
			await bootout(label(JOBS.updater));
			await ctl('launchctl', ['bootstrap', domain, file]);
		},
		hasUpdater: () => exists(plistPath(JOBS.updater)),
		async uninstall() {
			for (const job of Object.values(JOBS)) await remove(job);
		},
		async runNow() {
			// RunAtLoad already ran it when the agent was bootstrapped.
		}
	};
}

export function pickScheduler(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	paths: Paths,
	templatesDir: string,
	ctl: Ctl = makeCtl(env)
): Scheduler {
	const xdg: Xdg = ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME'].flatMap((k) =>
		env[k] ? [[k, env[k]]] : []
	);
	const table: Partial<Record<NodeJS.Platform, () => Scheduler>> = {
		linux: () => systemd(paths, templatesDir, ctl, xdg),
		darwin: () => launchd(paths, templatesDir, ctl, xdg, env.BIG_SPENDER_UPDATING === '1')
	};
	const make = table[platform] ?? (env.BIG_SPENDER_SCHEDULER === 'none' ? table.linux : undefined);
	if (!make)
		throw new Error(`scheduling is not supported on ${platform}; run \`big-spender push\` instead`);
	return make();
}
