import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { UsageError, type Context } from './context.ts';
import { parseEnv, setting } from './envfile.ts';
import { summarizeLimits } from './limits.ts';
import { renderPage } from './page.ts';
import { RANGES, parseSnapshot, type ParsedSnapshot, type UsageRange } from './schema.ts';
import { fileStore, type SnapshotStore } from './store.ts';
import { summarize } from './summary.ts';

export const REPORT_USAGE = `Usage: big-spender report [--data <dir>]

Merges the snapshots that a --local collector wrote to its inbox into the history in the data
directory, then writes report.html there and prints the cost of each range. Sends nothing.
The data directory is --data, else BIG_SPENDER_LOCAL_DIR from the env file, else
~/.local/share/big-spender/data. Merged snapshot files are deleted, except the newest one of
each device, which the collector may still be rewriting.`;

const gunzipAsync = promisify(gunzip);

const LABELS: Record<UsageRange, string> = {
	'7d': 'Last 7 days',
	'30d': 'Last 30 days',
	'90d': 'Last 90 days',
	all: 'All time'
};

const usd = (n: number) =>
	`$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const names = (dir: string) => readdir(dir).catch(() => undefined);

async function readEnv(ctx: Context): Promise<Record<string, string>> {
	return parseEnv(await readFile(ctx.paths.collectorEnvFile, 'utf8').catch(() => ''));
}

/** What to do when there is no usage. `install --local` would disconnect a server-mode machine. */
function noUsageHint(vars: Record<string, string>): string {
	const url = setting(vars, 'INGEST_URL');
	if (!url || setting(vars, 'LOCAL_DIR')) {
		return 'Run big-spender install --device <id> --local first, and give the collector an hour or run it once by hand';
	}
	const server = URL.canParse(url) ? new URL(url).host : 'a server';
	return `This machine sends its usage to ${server} and keeps no local history. See its usage there, or run big-spender status for the last 24 hours`;
}

async function readSnapshot(file: string, deviceId: string): Promise<ParsedSnapshot> {
	const raw = await gunzipAsync(await readFile(file));
	const parsed = parseSnapshot(JSON.parse(raw.toString('utf8')));
	if (parsed.ok && parsed.snapshot.deviceId !== deviceId) {
		return {
			ok: false,
			issues: [`deviceId: "${parsed.snapshot.deviceId}" is not "${deviceId}"`]
		};
	}
	return parsed;
}

/** Merges every inbox file into the store. Returns how many files were merged. */
async function drain(dir: string, store: SnapshotStore, ctx: Context): Promise<number> {
	const inbox = join(dir, 'inbox');
	let merged = 0;
	for (const deviceId of ((await names(inbox)) ?? []).sort()) {
		const folder = join(inbox, deviceId);
		const files = ((await names(folder)) ?? []).filter((n) => n.endsWith('.json.gz')).sort();
		// The newest file is the one the collector rewrites each hour, so it stays.
		const newest = files.at(-1);
		for (const name of files) {
			const file = join(folder, name);
			let parsed: ParsedSnapshot;
			try {
				parsed = await readSnapshot(file, deviceId);
			} catch (err) {
				if ((err as { code?: string }).code === 'ENOENT') continue;
				parsed = { ok: false, issues: [err instanceof Error ? err.message : String(err)] };
			}
			if (!parsed.ok) {
				ctx.err(`skipped ${file}: ${parsed.issues.join('; ')}`);
				await rename(file, `${file}.invalid`);
				continue;
			}
			// A failed save says nothing about the file, so it ends the report and the file stays.
			await store.save(parsed.snapshot);
			merged++;
			if (name !== newest) await rm(file, { force: true });
		}
	}
	return merged;
}

export async function report(args: string[], ctx: Context): Promise<number> {
	const { values } = parseArgs({ args, options: { data: { type: 'string' } }, strict: true });
	const vars = await readEnv(ctx);
	const dir = resolve(values.data || setting(vars, 'LOCAL_DIR') || ctx.paths.localDir);

	const inbox = await names(join(dir, 'inbox'));
	const stored = ((await names(dir)) ?? []).some((n) => n.endsWith('.json'));
	if (!inbox && !stored) {
		throw new UsageError(`no usage found in ${dir}. ${noUsageHint(vars)}`);
	}

	const store = fileStore(dir);
	const merged = await drain(dir, store, ctx);
	const snapshots = await store.list();
	if (snapshots.length === 0) {
		throw new UsageError(`${dir} has no usable snapshots yet`);
	}

	const now = Date.now();
	const summary = summarize(snapshots, now, { devices: {}, unknownDevices: 'by-id' });
	const page = join(dir, 'report.html');
	await writeFile(page, renderPage(summary, summarizeLimits(snapshots, now)));

	ctx.out(`Merged ${merged} snapshot file${merged === 1 ? '' : 's'} from ${join(dir, 'inbox')}`);
	const width = Math.max(...RANGES.map((r) => LABELS[r].length));
	for (const range of RANGES) {
		ctx.out(`${LABELS[range].padEnd(width)}  ${usd(summary.ranges[range].totalCost)}`);
	}
	ctx.out(`Report: ${pathToFileURL(page).href}`);
	return 0;
}
