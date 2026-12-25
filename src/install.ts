import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import {
	access,
	chmod,
	copyFile,
	mkdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile
} from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { UsageError, type Context } from './context.ts';
import { parseEnv, removeEnv, renameLegacyKeys, setting, upsertEnv } from './envfile.ts';
import { CURSOR_DEVICE_ID, DEVICE_ID } from './schema.ts';
import { pickScheduler, type Scheduler } from './scheduler.ts';

// The collector removes its lock when it finishes, so one this young belongs to a live run.
const LOCK_FRESH_MS = 30 * 60 * 1000;

// Written into the old cache before its schedule is removed, so a rerun after a crash still knows
// the old collector was scheduled. Not the old share dir: old uninstalls left that behind.
const WAS_SCHEDULED = '.big-spender-was-scheduled';

const exists = (path: string) =>
	access(path).then(
		() => true,
		() => false
	);

const readText = (path: string) => readFile(path, 'utf8').catch(() => undefined);

async function writePrivate(path: string, text: string) {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	await writeFile(tmp, text, { mode: 0o600 });
	await rename(tmp, path);
	await chmod(path, 0o600);
}

/** A scheduled run that starts mid-copy would otherwise load a half-written script. */
async function copyAtomic(from: string, to: string) {
	const tmp = `${to}.${process.pid}.tmp`;
	await copyFile(from, tmp);
	await rename(tmp, to);
}

/** Whether the daily update will find npx or bunx. Same places as findRunner in src/update.mjs. */
async function hasUpdateRunner(node: string, home: string): Promise<boolean> {
	const candidates = [
		join(dirname(node), 'npx'),
		join(dirname(node), 'bunx'),
		join(home, '.bun', 'bin', 'bunx'),
		join(home, '.local', 'share', 'mise', 'shims', 'bunx'),
		'/opt/homebrew/bin/bunx',
		'/usr/local/bin/bunx'
	];
	return (await Promise.all(candidates.map(exists))).includes(true);
}

/** The `node` on PATH if it is new enough (stable across upgrades), else the one running us. */
function nodeForSchedule(ctx: Context): string {
	for (const dir of (ctx.env.PATH ?? '').split(delimiter).filter(Boolean)) {
		const candidate = join(dir, 'node');
		try {
			const major = Number(
				execFileSync(candidate, ['-p', 'process.versions.node.split(".")[0]'], {
					encoding: 'utf8',
					timeout: 10_000
				})
			);
			if (major < 20) return process.execPath;
			// fnm puts a link made for this one shell on PATH, in a directory a reboot can clear.
			return dir.includes('fnm_multishells') ? join(realpathSync(dir), 'node') : candidate;
		} catch {
			continue;
		}
	}
	return process.execPath;
}

async function lockIsFresh(lock: string): Promise<boolean> {
	const st = await stat(lock).catch(() => null);
	return st !== null && Date.now() - st.mtimeMs < LOCK_FRESH_MS;
}

async function migrateConfig(ctx: Context, log: string[]) {
	const { paths } = ctx;
	if (!(await exists(paths.configDir)) && (await exists(paths.legacy.configDir))) {
		await rename(paths.legacy.configDir, paths.configDir);
		log.push(`moved ${paths.legacy.configDir} to ${paths.configDir}`);
	}
	const text = await readText(paths.envFile);
	if (text === undefined) return;
	const renamed = renameLegacyKeys(text);
	if (renamed !== text) {
		await writePrivate(paths.envFile, renamed);
		log.push(`renamed USAGE_* keys in ${paths.envFile}`);
	} else {
		await chmod(paths.envFile, 0o600);
	}
}

type CachePlan = 'none' | 'move' | 'replace' | 'keep' | 'keep-older';

type CacheFacts = {
	legacyCache: boolean;
	newCache: boolean;
	installed: boolean;
	legacyScheduled: boolean;
	legacyStateNewer: boolean;
};

/**
 * What to do with the old collector's cache. `status` and `push` create a cache of their own
 * from the logs still on disk, which lacks the days only the old state.json kept, so while the
 * old collector is still scheduled, or wrote its state last, the old cache wins and the new one
 * is set aside. Otherwise the new cache is the current one and the old one is left alone.
 */
function planCache(f: CacheFacts): CachePlan {
	if (!f.legacyCache) return 'none';
	if (!f.newCache) return 'move';
	if (f.installed) return 'keep';
	return f.legacyScheduled || f.legacyStateNewer ? 'replace' : 'keep-older';
}

const mtime = async (path: string) => (await stat(path).catch(() => null))?.mtimeMs ?? -Infinity;

async function cacheFacts(ctx: Context, legacyScheduled: boolean): Promise<CacheFacts> {
	const { paths } = ctx;
	return {
		legacyCache: await exists(paths.legacy.cacheDir),
		newCache: await exists(paths.cacheDir),
		installed: await exists(paths.collector),
		legacyScheduled,
		legacyStateNewer:
			(await mtime(join(paths.legacy.cacheDir, 'state.json'))) >
			(await mtime(join(paths.cacheDir, 'state.json')))
	};
}

async function migrateCache(ctx: Context, plan: CachePlan, log: string[]) {
	const { paths } = ctx;
	if (plan === 'keep') {
		log.push(
			`left ${paths.legacy.cacheDir} in place: ${paths.cacheDir} already exists, so the old state was not moved`
		);
	}
	if (plan === 'keep-older') {
		log.push(
			`left ${paths.legacy.cacheDir} in place: it has no newer state than ${paths.cacheDir}, which stays the current cache`
		);
	}
	if (plan === 'replace') {
		const aside = `${paths.cacheDir}.pre-install-${new Date().toISOString().replace(/[:.]/g, '-')}`;
		await rename(paths.cacheDir, aside);
		log.push(
			`moved ${paths.cacheDir} to ${aside}: it was built before install, without the old state`
		);
	}
	if (plan === 'move' || plan === 'replace') {
		await rename(paths.legacy.cacheDir, paths.cacheDir);
		log.push(`moved ${paths.legacy.cacheDir} to ${paths.cacheDir}`);
		// The old units are stopped by now, so a lock that came along belongs to a dead run.
		await rm(paths.lock, { force: true });
		await rm(join(paths.cacheDir, WAS_SCHEDULED), { force: true });
	}
}

// Each mode removes the other's keys so a machine in one mode can never act on the other's.
const SERVER_KEYS = [
	'BIG_SPENDER_INGEST_URL',
	'BIG_SPENDER_INGEST_TOKEN',
	'USAGE_INGEST_URL',
	'USAGE_INGEST_TOKEN'
];
const AUTO_UPDATE_KEY = 'BIG_SPENDER_AUTO_UPDATE';
const LOCAL_KEYS = ['BIG_SPENDER_LOCAL_DIR', 'BIG_SPENDER_ACCOUNT_KEY'];

type Existing = {
	deviceId: string;
	url: string;
	token: string;
	localDir: string;
	accountKey: string;
};

/** Settings already on this machine, from the new env file or the one the old collector made. */
async function existingSettings(ctx: Context): Promise<Existing> {
	const { paths } = ctx;
	const text =
		(await readText(paths.envFile)) ?? (await readText(join(paths.legacy.configDir, 'env'))) ?? '';
	const vars = parseEnv(text);
	return {
		deviceId: setting(vars, 'DEVICE_ID'),
		url: setting(vars, 'INGEST_URL'),
		token: setting(vars, 'INGEST_TOKEN'),
		localDir: setting(vars, 'LOCAL_DIR'),
		accountKey: setting(vars, 'ACCOUNT_KEY')
	};
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/;

/** Whether `a` is a newer release than `b`; false when either is not a version. */
function isNewer(a: string, b: string): boolean {
	const [x, y] = [VERSION.exec(a), VERSION.exec(b)];
	if (!x || !y) return false;
	for (let i = 1; i <= 3; i++) if (x[i] !== y[i]) return Number(x[i]) > Number(y[i]);
	return x[4] === undefined && y[4] !== undefined;
}

/**
 * An install the daily update started checks that the machine still wants it: a manual install,
 * uninstall or --no-auto-update may have run while the updater was reading the registry.
 */
async function checkUpdateStillWanted(ctx: Context, scheduler: Scheduler) {
	if (!(await scheduler.hasUpdater())) {
		throw new Error('auto-update was turned off while this update ran; nothing changed');
	}
	const installed = (await readText(ctx.paths.versionFile))?.trim() ?? '';
	if (isNewer(installed, ctx.version)) {
		throw new Error(
			`this machine already runs ${installed}, newer than ${ctx.version}; nothing changed`
		);
	}
}

export const INSTALL_USAGE = `Usage: big-spender install --device <id> [--url <ingest url> | --local] [--rename] [--cursor] [--auto-update]

Copies the collector to ~/.local/share/big-spender, schedules it hourly (systemd user timer on
Linux, launchd agent on macOS) and runs it once. The ingest token comes from the existing env
file, BIG_SPENDER_INGEST_TOKEN, or a hidden prompt. It is never taken from a flag.
--local keeps everything on this machine: the collector writes its snapshots to
~/.local/share/big-spender/data and sends nothing to a server, so there is no URL or token.
Read them with: big-spender report. A machine that was installed with --local stays local until
you pass --url. Switching either way replaces the other mode's settings in the env file.
Re-running is safe. A usage-collector install from before the rename is migrated in place.
A machine that already has a device id keeps it: --device with a different id needs --rename,
because the server would count the same history twice, under the old id and the new one.
--cursor also reads your Cursor account's usage from Cursor's API and sends it as the device
"cursor". The Cursor API key comes from BIG_SPENDER_CURSOR_API_KEY or a hidden prompt. Set it up
on one machine only. Re-running install without --cursor keeps a key that is already set.
--auto-update also installs a daily job (systemd timer or launchd agent) that runs
\`big-spender update\`: it installs the newest release that is at least 3 days old. The delay keeps a
bad release, or a collector newer than your server, from reaching every machine at once.
--no-auto-update removes that job. With neither flag, the setting already in the env file stays.`;

export async function install(args: string[], ctx: Context): Promise<number> {
	const { values } = parseArgs({
		args,
		options: {
			device: { type: 'string' },
			url: { type: 'string' },
			local: { type: 'boolean' },
			rename: { type: 'boolean' },
			cursor: { type: 'boolean' },
			'auto-update': { type: 'boolean' },
			'no-auto-update': { type: 'boolean' }
		},
		strict: true
	});
	const { paths } = ctx;
	if (values.local && values.url !== undefined) {
		throw new UsageError(
			'--local keeps usage on this machine, so it cannot be combined with --url'
		);
	}
	if (values['auto-update'] && values['no-auto-update']) {
		throw new UsageError('--auto-update and --no-auto-update cannot be combined');
	}
	const existing = await existingSettings(ctx);
	const local = values.local ?? (values.url === undefined && existing.localDir !== '');

	const deviceId = values.device ?? ctx.env.BIG_SPENDER_DEVICE_ID ?? existing.deviceId;
	if (!DEVICE_ID.test(deviceId)) {
		throw new UsageError('--device must be a lowercase slug such as laptop or desktop');
	}
	if (deviceId === CURSOR_DEVICE_ID) {
		throw new UsageError(`the device id "${CURSOR_DEVICE_ID}" is reserved for Cursor usage`);
	}

	if (existing.deviceId && deviceId !== existing.deviceId && !values.rename) {
		throw new UsageError(
			`this machine already reports as "${existing.deviceId}", not "${deviceId}". Under a new id the server would count the same usage twice, because ${existing.deviceId}.json stays on the server next to the new one. Keep "${existing.deviceId}", or pass --rename if you mean to change it and will remove the old device's data on the server`
		);
	}

	const scheduler = pickScheduler(ctx.env, ctx.platform, paths, ctx.templatesDir, ctx.ctl);
	await scheduler.check();
	if (ctx.env.BIG_SPENDER_UPDATING === '1') await checkUpdateStillWanted(ctx, scheduler);

	const legacySchedule = await scheduler.findLegacy();
	const wasScheduled = join(paths.legacy.cacheDir, WAS_SCHEDULED);
	const legacyScheduled = legacySchedule.length > 0 || (await exists(wasScheduled));
	const cachePlan = planCache(await cacheFacts(ctx, legacyScheduled));
	if ((cachePlan === 'move' || cachePlan === 'replace') && (await lockIsFresh(paths.legacy.lock))) {
		throw new UsageError(
			`the old collector is running (${paths.legacy.lock} is recent); wait for it to finish and run install again`
		);
	}
	if (cachePlan === 'replace' && (await lockIsFresh(paths.lock))) {
		throw new UsageError(
			`big-spender is running (${paths.lock} is recent), and install would move its cache aside; wait for it to finish and run install again`
		);
	}

	let url = '';
	let token = '';
	if (!local) {
		url = values.url ?? ctx.env.BIG_SPENDER_INGEST_URL ?? existing.url;
		token = ctx.env.BIG_SPENDER_INGEST_TOKEN || existing.token;
		if (!url) url = await ctx.prompter().ask('Ingest URL (https://…/api/usage/ingest): ');
		if (!token) token = await ctx.prompter().askHidden('Ingest token: ');
		if (!url || !token) throw new UsageError('an ingest URL and token are required');
	}
	let cursorKey = '';
	if (values.cursor) {
		cursorKey = (
			ctx.env.BIG_SPENDER_CURSOR_API_KEY || (await ctx.prompter().askHidden('Cursor API key: '))
		).trim();
		if (!cursorKey) throw new UsageError('--cursor needs a Cursor API key');
		// A newline would end the env file line and start another setting.
		if (!/^[\x21-\x7e]+$/.test(cursorKey)) {
			throw new UsageError(
				'the Cursor API key contains spaces, line breaks or other characters it cannot have'
			);
		}
	}

	const log: string[] = [];

	if (legacySchedule.length > 0 && (cachePlan === 'move' || cachePlan === 'replace')) {
		await writeFile(wasScheduled, '');
	}
	for (const removed of await scheduler.removeLegacy()) log.push(`removed old schedule ${removed}`);
	await migrateConfig(ctx, log);
	await migrateCache(ctx, cachePlan, log);
	if (await exists(paths.legacy.shareDir)) {
		await rm(paths.legacy.shareDir, { recursive: true, force: true });
		log.push(`removed ${paths.legacy.shareDir}`);
	}

	// Again before the env file and scripts are written, so an uninstall meanwhile is not undone.
	if (ctx.env.BIG_SPENDER_UPDATING === '1') await checkUpdateStillWanted(ctx, scheduler);
	const base =
		(await readText(paths.envFile)) ??
		(await readText(join(ctx.templatesDir, 'env.example'))) ??
		'';
	const cursorSetting: Record<string, string> = cursorKey
		? { BIG_SPENDER_CURSOR_API_KEY: cursorKey }
		: {};
	const envText = local
		? upsertEnv(removeEnv(base, SERVER_KEYS), {
				BIG_SPENDER_DEVICE_ID: deviceId,
				BIG_SPENDER_LOCAL_DIR: existing.localDir || paths.localDir,
				BIG_SPENDER_ACCOUNT_KEY: existing.accountKey || randomBytes(32).toString('hex'),
				...cursorSetting
			})
		: upsertEnv(removeEnv(base, LOCAL_KEYS), {
				BIG_SPENDER_DEVICE_ID: deviceId,
				BIG_SPENDER_INGEST_URL: url,
				BIG_SPENDER_INGEST_TOKEN: token,
				...cursorSetting
			});
	const autoUpdateText = values['auto-update']
		? upsertEnv(envText, { [AUTO_UPDATE_KEY]: 'on' })
		: values['no-auto-update']
			? removeEnv(envText, [AUTO_UPDATE_KEY])
			: envText;
	const autoUpdate = parseEnv(autoUpdateText)[AUTO_UPDATE_KEY] === 'on';
	await writePrivate(paths.envFile, autoUpdateText);

	await mkdir(paths.shareDir, { recursive: true });
	await copyAtomic(ctx.collector, paths.collector);
	await copyAtomic(ctx.updater, paths.updater);
	const node = nodeForSchedule(ctx);
	await scheduler.install(node, autoUpdate);
	// Last, so a failed schedule leaves the old version on record and the next update retries.
	const versionTmp = `${paths.versionFile}.${process.pid}.tmp`;
	await writeFile(versionTmp, `${ctx.version}\n`);
	await rename(versionTmp, paths.versionFile);
	if (autoUpdate && !(await hasUpdateRunner(node, paths.home))) {
		ctx.err(
			`warning: found neither npx nor bunx next to ${node}, and no bunx in the usual bun folders. The daily update runs one of them, so it will fail unless one is on the scheduler's PATH. Install npm or bun.`
		);
	}

	for (const line of log) ctx.out(line);
	ctx.out(`Scheduled with ${scheduler.describe(autoUpdate)}`);
	try {
		await scheduler.runNow();
	} catch (err) {
		ctx.err(
			`The schedule is installed, but the first run failed: ${err instanceof Error ? err.message : err}`
		);
		return 1;
	}
	return 0;
}

export const UNINSTALL_USAGE =
	'Usage: big-spender uninstall\n\nRemoves the schedule. The env file and state are kept.';

export async function uninstall(args: string[], ctx: Context): Promise<number> {
	parseArgs({ args, options: {}, strict: true });
	const scheduler = pickScheduler(ctx.env, ctx.platform, ctx.paths, ctx.templatesDir, ctx.ctl);
	await scheduler.removeLegacy();
	await scheduler.uninstall();
	ctx.out(
		`Schedule removed. Env (${ctx.paths.envFile}) and state (${ctx.paths.cacheDir}) were kept.`
	);
	return 0;
}
