import { homedir } from 'node:os';
import { join } from 'node:path';

/** Where everything lives on one machine, resolved once from the environment. */
export type Paths = {
	home: string;
	tmpDir: string;
	envFile: string;
	/** The env file the collector reads: envFile, unless BIG_SPENDER_ENV_FILE or USAGE_ENV_FILE names another. */
	collectorEnvFile: string;
	configDir: string;
	cacheDir: string;
	lock: string;
	shareDir: string;
	/** Where `install --local` collects snapshots and `report` keeps its history. */
	localDir: string;
	collector: string;
	updater: string;
	/** The package version `install` last copied here, read by the updater. */
	versionFile: string;
	systemdDir: string;
	launchAgentsDir: string;
	logsDir: string;
	legacy: { configDir: string; cacheDir: string; shareDir: string; lock: string };
};

export function resolvePaths(env: NodeJS.ProcessEnv = process.env, home = homedir()): Paths {
	const config = env.XDG_CONFIG_HOME || join(home, '.config');
	const cache = env.XDG_CACHE_HOME || join(home, '.cache');
	const share = join(home, '.local', 'share');
	const configDir = join(config, 'big-spender');
	const shareDir = join(share, 'big-spender');
	const legacyCacheDir = join(cache, 'usage-collector');
	const envFile = join(configDir, 'env');
	return {
		home,
		tmpDir: env.TMPDIR || env.TEMP || '/tmp',
		envFile,
		collectorEnvFile: env.BIG_SPENDER_ENV_FILE || env.USAGE_ENV_FILE || envFile,
		configDir,
		cacheDir: join(cache, 'big-spender'),
		lock: join(cache, 'big-spender', 'run.lock'),
		shareDir,
		localDir: join(shareDir, 'data'),
		collector: join(shareDir, 'collector.mjs'),
		updater: join(shareDir, 'update.mjs'),
		versionFile: join(shareDir, 'version'),
		systemdDir: join(config, 'systemd', 'user'),
		launchAgentsDir: join(home, 'Library', 'LaunchAgents'),
		logsDir: join(home, 'Library', 'Logs'),
		legacy: {
			configDir: join(config, 'usage-collector'),
			cacheDir: legacyCacheDir,
			shareDir: join(share, 'usage-collector'),
			lock: join(legacyCacheDir, 'run.lock')
		}
	};
}
