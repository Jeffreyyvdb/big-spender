#!/usr/bin/env node
// The daily auto-updater, installed beside the collector. Plain ESM with no dependencies, so it
// keeps working when the package it updates is broken.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

const COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000;
const STABLE = /^\d+\.\d+\.\d+$/;

const parse = (v) => (STABLE.test(v) ? v.split('.').map(Number) : null);

function newer(a, b) {
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
	return false;
}

/** A stable release is newer than an installed prerelease of the same version, never older. */
function newerThanInstalled(candidate, installed) {
	const m = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(installed ?? '');
	if (!m) return true;
	const have = m.slice(1, 4).map(Number);
	return newer(candidate, have) || (m[4] !== undefined && !newer(have, candidate));
}

/** The highest stable, non-deprecated release past the cooldown, and it only if it is newer than `installed`. */
function pickVersion(packument, installed, now) {
	let best = null;
	for (const [version, meta] of Object.entries(packument.versions ?? {})) {
		const parts = parse(version);
		const published = Date.parse(packument.time?.[version] ?? '');
		if (!parts || meta?.deprecated || !(now - published >= COOLDOWN_MS)) continue;
		if (best === null || newer(parts, parse(best))) best = version;
	}
	if (best === null) return { newest: null, target: null };
	return { newest: best, target: newerThanInstalled(parse(best), installed) ? best : null };
}

function installedVersion() {
	try {
		return readFileSync(
			join(homedir(), '.local', 'share', 'big-spender', 'version'),
			'utf8'
		).trim();
	} catch {
		return null;
	}
}

// npx or bunx is pointed at the same registry, so it installs the version whose age was checked.
const REGISTRY = (process.env.BIG_SPENDER_REGISTRY || 'https://registry.npmjs.org').replace(
	/\/$/,
	''
);

async function fetchPackument() {
	const res = await fetch(`${REGISTRY}/big-spender`, { signal: AbortSignal.timeout(30_000) });
	if (!res.ok) throw new Error(`registry answered HTTP ${res.status}`);
	return res.json();
}

/**
 * npx, or bunx on a machine that only has bun. The scheduler's PATH is short, so the usual bun dirs
 * are searched too; keep BUN_DIRS in step with the copy in src/install.ts.
 */
function findRunner() {
	if (process.env.BIG_SPENDER_NPX) return { bin: process.env.BIG_SPENDER_NPX, bun: false };
	const onPath = [
		dirname(process.execPath),
		...(process.env.PATH ?? '').split(delimiter).filter(Boolean)
	];
	const find = (name, dirs) => dirs.map((dir) => join(dir, name)).find((bin) => existsSync(bin));
	const npx = find('npx', onPath);
	if (npx) return { bin: npx, bun: false };
	const BUN_DIRS = ['.bun/bin', '.local/share/mise/shims'].map((dir) => join(homedir(), dir));
	const bunx = find('bunx', [...onPath, ...BUN_DIRS, '/opt/homebrew/bin', '/usr/local/bin']);
	return bunx ? { bin: bunx, bun: true } : null;
}

// Detached so a launchd bootout of this agent, which install does to rewrite it, cannot take the
// install down with it.
const runInstall = (version) =>
	new Promise((resolve) => {
		const runner = findRunner();
		if (!runner) {
			console.error('big-spender update: found neither npx nor bunx to run the install with');
			resolve(1);
			return;
		}
		const env = {
			...process.env,
			PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter)
		};
		const args = [`big-spender@${version}`, 'install'];
		if (runner.bun) {
			// Older bunx has no --registry flag. These win over .npmrc and bunfig.toml.
			env.NPM_CONFIG_REGISTRY = env.npm_config_registry = `${REGISTRY}/`;
		} else {
			args.unshift('-y', `--registry=${REGISTRY}/`);
		}
		const child = spawn(runner.bin, args, { env, stdio: 'inherit', detached: true });
		child.on('error', (err) => {
			console.error(`big-spender update: could not run ${runner.bin}: ${err.message}`);
			resolve(1);
		});
		child.on('close', (code) => resolve(code ?? 1));
	});

async function main() {
	const installed = installedVersion();
	let packument;
	try {
		packument = await fetchPackument();
	} catch (err) {
		console.error(`big-spender update: could not read the npm registry: ${err.message}`);
		return 1;
	}
	const { newest, target } = pickVersion(packument, installed, Date.now());
	if (!target) {
		console.log(
			`big-spender update: ${installed ?? 'unknown'} is current (newest release past the 3-day cooldown: ${newest ?? 'none'})`
		);
		return 0;
	}
	console.log(`big-spender update: installing ${target} (was ${installed ?? 'unknown'})`);
	return runInstall(target);
}

process.exitCode = await main();
