#!/usr/bin/env node
// big-spender collector.
//
// Reads the usage logs of the coding agents listed in SOURCES, works out hourly
// token and cost aggregates (LiteLLM API prices), and POSTs one full snapshot
// to your big-spender server's ingest endpoint. Only numbers, model names, timestamps and the
// device id leave the machine: no paths, prompts, session ids or branches.
// With BIG_SPENDER_LOCAL_DIR set it posts nothing: it writes each snapshot to
// <dir>/inbox/<device id>/<YYYY-MM-DD>.json.gz for `big-spender report` to merge
// (<YYYY-MM-DD>-backfill.json.gz for a Cursor account's full history).
// With BIG_SPENDER_CURSOR_API_KEY set it also reads the Cursor account's usage from Cursor's API
// and delivers it as a second snapshot under the device id "cursor".
//
// Zero dependencies, Node >= 20 (or Bun). `big-spender install` copies this single file to
// ~/.local/share/big-spender/collector.mjs and schedules it. See the package README and USAGE below.
//
// Env: BIG_SPENDER_DEVICE_ID and either BIG_SPENDER_INGEST_URL and BIG_SPENDER_INGEST_TOKEN
// (server mode) or BIG_SPENDER_LOCAL_DIR and BIG_SPENDER_ACCOUNT_KEY (local mode), and optionally
// BIG_SPENDER_CURSOR_API_KEY and BIG_SPENDER_POLL_LIMITS=off (see templates/env.example).
// The older USAGE_* names are still read when the new one is unset.

import { createHash, createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
	accessSync,
	constants as fsConstants,
	createReadStream,
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync
} from 'node:fs';
import {
	mkdir,
	open,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	writeFile
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';

const SCHEMA_VERSION = 1;
const STATE_VERSION = 1;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const RETENTION_DAYS = 90;
// Rows older than this are rolled up into daily rows to keep the payload small.
const HOURLY_DAYS = 7;
const PRICING_URL =
	'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const PRICING_TTL_MS = DAY_MS;
const POST_ATTEMPTS = 4;
const CURSOR_DEVICE_ID = 'cursor';
const CURSOR_PAGE_SIZE = 1000;
// Cursor days before the last read's own day that the next hourly read asks for again.
const CURSOR_REREAD_DAYS = 2;
// Two hours short of a day, so that hourly runs, which the timer starts up to 5 minutes late, read
// all 90 days at least every 24 hours.
const CURSOR_FULL_READ_MS = 22 * HOUR_MS;
// The server's date floor (EARLIEST_DATE in schema.ts); the backfill reads from here.
const CURSOR_EARLIEST_MS = Date.parse('2020-01-01T00:00:00Z');

const USAGE = `Usage: node collector.mjs [--dry-run | --summary] [--reset]

  (no flag)    read new log data and POST the snapshot (or write it to BIG_SPENDER_LOCAL_DIR)
  --dry-run    print the snapshot and a 24h summary; sends nothing
  --summary    print only the 24h summary; sends nothing
  --reset      forget local state and rescan everything
  -h, --help   print this help`;

// Checked before anything else runs: an ignored typo such as --dryrun would post a real snapshot.
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
	console.log(USAGE);
	process.exit(0);
}
const unknown = args.find((a) => !['--dry-run', '--summary', '--reset'].includes(a));
if (unknown !== undefined) {
	console.error(`[big-spender] unknown argument: ${unknown}\n\n${USAGE}`);
	process.exit(2);
}
const DRY_RUN = args.includes('--dry-run');
const SUMMARY_ONLY = args.includes('--summary');
const RESET = args.includes('--reset');

const HOME = homedir();
const CACHE_DIR = join(process.env.XDG_CACHE_HOME || join(HOME, '.cache'), 'big-spender');
const STATE_PATH = join(CACHE_DIR, 'state.json');
const PRICING_PATH = join(CACHE_DIR, 'litellm-prices.json');
const LOCK_PATH = join(CACHE_DIR, 'run.lock');
const LOCK_STALE_MS = 30 * 60 * 1000;
const ENV_FILE =
	process.env.BIG_SPENDER_ENV_FILE ||
	process.env.USAGE_ENV_FILE ||
	join(process.env.XDG_CONFIG_HOME || join(HOME, '.config'), 'big-spender', 'env');

const log = (...m) => console.error('[big-spender]', ...m);

// The overrides exist for tests. They only point at this machine, so keys and tokens can't be
// sent anywhere but the service they belong to.
function localOverride(name, defaultUrl) {
	const override = process.env[name];
	if (!override) return defaultUrl;
	const { hostname } = new URL(override);
	if (!['127.0.0.1', 'localhost', '[::1]'].includes(hostname)) {
		throw new Error(`${name} may only point at this machine`);
	}
	return override.replace(/\/$/, '');
}

// Collectors installed before the rename have USAGE_* in their env file and scheduler units.
const setting = (name) => process.env[`BIG_SPENDER_${name}`] || process.env[`USAGE_${name}`] || '';

// Where snapshots go. Local mode writes files and never touches the network for delivery.
function resolveDelivery() {
	const dir = setting('LOCAL_DIR').trim();
	if (dir) return { kind: 'local', dir: resolve(dir) };
	return { kind: 'server', url: setting('INGEST_URL'), token: setting('INGEST_TOKEN').trim() };
}

// Chosen by mode, not a fallback chain: a key left over from local mode must not change the
// hashes a server-mode device shares with the same account on other machines.
const accountKeyName = () => (setting('LOCAL_DIR').trim() ? 'ACCOUNT_KEY' : 'INGEST_TOKEN');
const accountKey = () => setting(accountKeyName()).trim();

// KEY=value lines (optionally quoted). The last line of a repeated key wins, as in install and
// systemd. Variables already set in the environment win over the file.
function loadEnvFile() {
	let text;
	try {
		const st = statSync(ENV_FILE);
		if (process.platform !== 'win32' && st.mode & 0o077) {
			log(`warning: ${ENV_FILE} is readable by other users; run: chmod 600 ${ENV_FILE}`);
		}
		text = readFileSync(ENV_FILE, 'utf8');
	} catch {
		return;
	}
	const vars = {};
	for (const raw of text.split('\n')) {
		const m = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
		if (m) vars[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
	}
	for (const [name, value] of Object.entries(vars)) process.env[name] ??= value;
}

// Hourly timers and RunAtLoad can overlap; only one run may touch the state file.
async function acquireLock() {
	await mkdir(CACHE_DIR, { recursive: true });
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const fh = await open(LOCK_PATH, 'wx');
			await fh.writeFile(String(process.pid));
			await fh.close();
			return () => rm(LOCK_PATH, { force: true });
		} catch (err) {
			if (err.code !== 'EEXIST') throw err;
			const st = await stat(LOCK_PATH).catch(() => null);
			if (st && Date.now() - st.mtimeMs < LOCK_STALE_MS) return null;
			await rm(LOCK_PATH, { force: true });
		}
	}
	return null;
}

// ---------------------------------------------------------------------------
// State

/**
 * @typedef {{ input: number, cacheRead: number, cacheWrite: number, output: number, savings: number }} Cost
 * @typedef {{ input: number, cacheRead: number, cacheWrite5m: number, cacheWrite1h: number, output: number, sessions: string[], cost?: Cost }} Bucket
 * A JSONL file's read position. Readers may keep their own fields on it (Codex: model, sessionId, lastTotal; pi: forkCalls; Copilot: models, callsSinceShutdown).
 * @typedef {{ size: number, mtimeMs: number, offset: number, model?: string, sessionId?: string, lastTotal?: number, forkCalls?: string[], models?: Record<string, { input: number, cacheRead: number, cacheWrite: number, output: number, requests?: number }>, callsSinceShutdown?: boolean }} FileState
 * A seen entry is the first timestamp, or for Claude [first timestamp, output tokens counted].
 * A bare number on a Claude key means the counted output is unknown (state from an older version).
 * Antigravity keeps a merged response under each of its ids: see agStoreGroup.
 * Gemini keeps a file's counts under `gm:` and its path: [latest hour, counts]; see readGemini.
 * For OpenCode it is [timestamp, tier, input, output, cache read, cache write, model, upstream,
 * session].
 * @typedef {number | [number, number] | [number, string] | [number, number, string, ...(number | string)[]] | [number, Record<string, any>] | (number | string)[]} Seen
 * One subscription usage window instance; see limitWindowSchema in src/schema.ts.
 * @typedef {{ provider: string, account?: string, window: string, resetsAt: string, peakPercent: number, hitAt?: string }} Limit
 * vibe holds, per hashed Mistral Vibe session id, [latest update, uncached input, cached input,
 * output]: the running totals already counted; see readVibe.
 * cursorKept holds the closed days of the last Cursor read; see keepCursor.
 * @typedef {{ id: string, fullAt: number, readAt: number, days: Record<string, number>, buckets: Record<string, Bucket>, sum?: string }} CursorKept
 * agyReading is the last reading `agy usage` gave: when (ms), of which account (hashed), the
 * accounts signed in then, and a keyed hash of the binary's path.
 * @typedef {{ source: string, at: number, account: string, accounts: string[] }} AgyReading
 * @typedef {{ version: number, files: Record<string, FileState>, seen: Record<string, Seen>, buckets: Record<string, Bucket>, limits?: Record<string, Limit>, fixes?: string[], rescan?: string[], cursorBackfills?: string[], cursorKept?: CursorKept, vibe?: Record<string, number[]>, agyReading?: AgyReading }} State
 * cursorBackfills holds a hash of each ingest URL and Cursor API key pair whose server stored the
 * account's full history. Hashed, because an ingest URL can carry a credential.
 */

// One-time fixes to existing state. The state version stays the same so an older installed copy
// can still read the file instead of discarding it.
const FIX_CLAUDE_OUTPUT = 'claude-final-output';
// Limit windows are read from log lines older versions skipped, so those logs are re-read once.
const FIX_LIMITS = 'usage-limits';
// Codex refusals are read from the logs too, so those logs are re-read once.
const FIX_CODEX_REFUSALS = 'codex-refusals';

/** @returns {Promise<State>} */
async function loadState() {
	const empty = {
		version: STATE_VERSION,
		files: {},
		seen: {},
		buckets: {},
		limits: {},
		fixes: [FIX_CLAUDE_OUTPUT, FIX_LIMITS, FIX_CODEX_REFUSALS]
	};
	if (RESET) {
		// The server keeps the Vibe usage already sent, in the hours it was first seen. Recounting
		// it from running totals would book it again in a later hour, so --reset keeps state.vibe.
		const vibe = parseJson(await readFile(STATE_PATH, 'utf8').catch(() => ''))?.vibe;
		return isObject(vibe) ? { ...empty, vibe } : empty;
	}
	try {
		const s = JSON.parse(await readFile(STATE_PATH, 'utf8'));
		if (s?.version !== STATE_VERSION) return empty;
		s.fixes ??= [];
		s.limits ??= {};
		if (!s.fixes.includes(FIX_CLAUDE_OUTPUT)) {
			// Older versions kept the first log line of a Claude message, whose output count can be
			// partial. Re-read the Claude logs once so later lines add what was missed.
			s.fixes.push(FIX_CLAUDE_OUTPUT);
			s.rescan = ['claude'];
		}
		if (!s.fixes.includes(FIX_LIMITS)) {
			s.fixes.push(FIX_LIMITS);
			s.rescan = [...new Set([...(s.rescan ?? []), 'claude', 'codex'])];
		}
		if (!s.fixes.includes(FIX_CODEX_REFUSALS)) {
			s.fixes.push(FIX_CODEX_REFUSALS);
			s.rescan = [...new Set([...(s.rescan ?? []), 'codex'])];
		}
		return s;
	} catch {
		return empty;
	}
}

/** @param {State} state */
async function saveState(state) {
	await mkdir(CACHE_DIR, { recursive: true });
	const tmp = `${STATE_PATH}.${process.pid}.tmp`;
	await writeFile(tmp, JSON.stringify(state));
	await rename(tmp, STATE_PATH);
}

const shortHash = (s) => createHash('sha256').update(s).digest('base64url').slice(0, 16);

// Bucket key: hour start (ms) | provider | model | pricing tier (prompt-size threshold, 0 = base).
const bucketKey = (hourMs, provider, model, tier) => `${hourMs}|${provider}|${model}|${tier}`;

const BUCKET_COUNTS = ['input', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'output'];
const recordBucketKey = (r) =>
	bucketKey(Math.floor(r.ts / HOUR_MS) * HOUR_MS, r.provider, r.model, r.tier);

/**
 * @param {State} state
 * @param {{ ts: number, provider: string, model: string, tier: number, session: string, input: number, cacheRead: number, cacheWrite5m: number, cacheWrite1h: number, output: number }} r
 */
function addRecord(state, r) {
	const b = (state.buckets[recordBucketKey(r)] ??= {
		input: 0,
		cacheRead: 0,
		cacheWrite5m: 0,
		cacheWrite1h: 0,
		output: 0,
		sessions: []
	});
	for (const k of BUCKET_COUNTS) b[k] += r[k];
	if (!b.sessions.includes(r.session)) b.sessions.push(r.session);
}

/**
 * Takes back what addRecord added for `r`. Its session stays listed, since a bucket does not
 * know which of its records named it, unless nothing is left of the bucket. An emptied bucket
 * stays as a zero row until it ages out: the server keeps a day and model that a snapshot stops
 * reporting, so only a zero row takes back what an earlier snapshot sent.
 * @type {typeof addRecord}
 */
function removeRecord(state, r) {
	const b = state.buckets[recordBucketKey(r)];
	if (!b) return;
	for (const k of BUCKET_COUNTS) b[k] = Math.max(0, b[k] - r[k]);
	if (BUCKET_COUNTS.every((k) => b[k] === 0)) b.sessions = [];
}

/** @param {State} state @param {number} cutoffMs */
function pruneState(state, cutoffMs) {
	for (const key of Object.keys(state.buckets)) {
		if (Number(key.split('|')[0]) < cutoffMs) delete state.buckets[key];
	}
	for (const [key, v] of Object.entries(state.seen)) {
		if ((Array.isArray(v) ? v[0] : v) < cutoffMs) delete state.seen[key];
	}
	for (const [key, w] of Object.entries(state.limits ?? {})) {
		if (Date.parse(w.resetsAt) < cutoffMs) delete state.limits[key];
	}
	// Left behind when the Cursor key was removed.
	if (!(state.cursorKept?.readAt >= cutoffMs)) delete state.cursorKept;
}

// Same rule as mergeLimits in src/limits.ts (this file ships alone, so it cannot import it): one
// record per window instance and account, highest peak, earliest hit. Reports of one window can
// put its reset seconds apart, across a minute boundary, so a reset within RESET_SLACK_MS of a
// known one of the same window is that one, and the record keeps the earlier reset (of the
// account's own reports, when it has an account). Log lines name
// no account: a record without one joins the nearest record of any account, and a record with an
// account takes in the records without one.
const MINUTE_MS = 60_000;
const RESET_SLACK_MS = 2 * MINUTE_MS;
// Times outside this range are malformed (milliseconds read as seconds, say) and are skipped,
// never thrown, so a bad limit line cannot stop the usage on the lines after it.
// The server rejects a push with more limit records than this (MAX_LIMIT_WINDOWS in src/schema.ts),
// and it keeps the newest, so a push sends the newest.
const MAX_LIMIT_WINDOWS = 5_000;
const LIMIT_TIMES_FROM = Date.parse('2020-01-01T00:00:00Z');
const LIMIT_TIMES_TO = Date.parse('2100-01-01T00:00:00Z');
const plausibleTime = (ms) => ms >= LIMIT_TIMES_FROM && ms < LIMIT_TIMES_TO;

// Codex reports its limits on every token_count line, so addLimit must not walk every stored
// window. This index, never saved, groups the records of state.limits by provider, window and a
// LIMIT_SLOT_MS stretch of reset time. A record more than three slacks from a reported reset cannot
// change what addLimit does: the account's own record is within one slack of the report and can put
// the kept reset up to one slack earlier, a record without an account joins within one slack of
// that, and another account's record only competes for it from nearer still. So the report's slot
// and the two beside it hold everything that matters.
//
// Code that changes state.limits directly cannot leave the index stale. limitIndex puts a proxy in
// place of state.limits, and a record written through it drops the index, which the next call
// rebuilds; a new object in state.limits gets its own index. Only addLimit writes around the proxy.
// Records are frozen, so none can move to another reset in place.
const LIMIT_SLOT_MS = 3 * RESET_SLACK_MS;
const limitIndexes = new WeakMap();
const limitSlot = (provider, window, ms) =>
	`${provider}|${window}|${Math.floor(ms / LIMIT_SLOT_MS)}`;

function indexLimit(slots, key, l, order) {
	const ms = Date.parse(l.resetsAt);
	const slot = limitSlot(l.provider, l.window, ms);
	if (!slots.has(slot)) slots.set(slot, new Map());
	slots.get(slot).set(key, { key, l: Object.freeze(l), ms, order });
}

function limitIndex(state) {
	let index = limitIndexes.get(state.limits);
	if (!index) {
		const limits = state.limits ?? {};
		index = { limits, slots: null, next: 0 };
		// An assignment reaches this trap too. A deleted record needs none: limitsNear skips it.
		state.limits = new Proxy(limits, {
			defineProperty(...args) {
				index.slots = null;
				return Reflect.defineProperty(...args);
			}
		});
		limitIndexes.set(state.limits, index);
	}
	if (!index.slots) {
		const slots = new Map();
		for (const [key, l] of Object.entries(index.limits)) indexLimit(slots, key, l, index.next++);
		index.slots = slots;
	}
	return index;
}

// In the order of state.limits, which settles a tie between two records of one account. An entry
// whose record has since been deleted or replaced is skipped, so nothing has to remove entries.
function limitsNear({ limits, slots }, provider, window, ms) {
	return [ms - LIMIT_SLOT_MS, ms, ms + LIMIT_SLOT_MS]
		.flatMap((at) => [...(slots.get(limitSlot(provider, window, at))?.values() ?? [])])
		.filter(({ key, l }) => limits[key] === l)
		.sort((a, b) => a.order - b.order);
}

/**
 * Returns the window name, reset time and account the record ended up with, or nothing when it
 * was rejected.
 * @param {State} state
 * @param {{ provider: string, account?: string, window: string, resetsAtMs: number, percent: number, hitMs?: number }} w
 */
function addLimit(state, w) {
	const { window } = w;
	let resetsAtMs = Math.floor(w.resetsAtMs / MINUTE_MS) * MINUTE_MS;
	if (!plausibleTime(resetsAtMs) || !/^[a-z0-9_]{1,40}$/.test(window)) return;
	if (w.hitMs !== undefined && !plausibleTime(w.hitMs)) return;
	const index = limitIndex(state);
	const { limits } = index;
	const sameWindow = limitsNear(index, w.provider, window, resetsAtMs);
	const near = sameWindow
		.map((r) => ({ ...r, gap: Math.abs(r.ms - resetsAtMs) }))
		.filter((r) => r.gap <= RESET_SLACK_MS)
		.sort((a, b) => a.gap - b.gap || (a.l.account ?? '').localeCompare(b.l.account ?? ''));
	let same;
	if (w.account) {
		const host = near.find(({ l }) => l.account === w.account);
		const kept = Math.min(resetsAtMs, host?.ms ?? Infinity);
		// A record without an account joins this one unless another account's is nearer to it
		// (a tie goes to the account first in sort order), as groupWindows on the server decides.
		const others = sameWindow.filter(({ l }) => l.account && l.account !== w.account);
		const ours = (r) => {
			const gap = Math.abs(r.ms - kept);
			return (
				gap <= RESET_SLACK_MS &&
				!others.some((o) => {
					const other = Math.abs(o.ms - r.ms);
					return other < gap || (other === gap && o.l.account < w.account);
				})
			);
		};
		same = [...(host ? [host] : []), ...sameWindow.filter((r) => !r.l.account && ours(r))];
	} else {
		// One host: the nearest accounted record, else the nearest record without an account.
		const host = near.find(({ l }) => l.account) ?? near[0];
		same = host ? [host] : [];
	}
	const account = w.account ?? same[0]?.l.account;
	for (const { key } of same) delete limits[key];
	// A record without an account never moves the reset of the account it joins.
	const resets = [
		{ account: w.account, ms: resetsAtMs },
		...same.map(({ l, ms }) => ({ account: l.account, ms }))
	];
	const accounted = resets.filter((r) => r.account);
	resetsAtMs = Math.min(...(accounted.length ? accounted : resets).map((r) => r.ms));
	const hits = [...same.map(({ l }) => l.hitAt && Date.parse(l.hitAt)), w.hitMs].filter(
		Number.isFinite
	);
	const percent = Math.min(100, Math.max(0, w.percent));
	const key = `${w.provider}|${window}|${resetsAtMs}${account ? `|${account}` : ''}`;
	// Only in a damaged state is there still a record here. It keeps its place in the order, so the
	// index has to be rebuilt.
	const taken = key in limits;
	limits[key] = {
		provider: w.provider,
		...(account ? { account } : {}),
		window,
		resetsAt: new Date(resetsAtMs).toISOString(),
		peakPercent: Math.max(percent, ...same.map(({ l }) => l.peakPercent)),
		...(hits.length ? { hitAt: new Date(Math.min(...hits)).toISOString() } : {})
	};
	if (taken) index.slots = null;
	else indexLimit(index.slots, key, limits[key], index.next++);
	return { window, resetsAtMs, account };
}

// Claude Code logs Fable's weekly as seven_day_overage_included and labels it "Fable limit". The
// usage endpoint calls the same limit seven_day_fable, and the server merges pushes by name, so the
// name has to be right when the record is created or the limit would show as two rows.
const CLAUDE_LOG_WINDOWS = { seven_day_overage_included: 'seven_day_fable' };

// Claude Code logs a refused request as a synthetic assistant line carrying quotaLimits.
// One blocked window repeats on every retry; the key makes the repeats one record.
function claudeLimit(state, o) {
	const q = o.quotaLimits;
	if (q?.status !== 'rejected' || typeof q.rateLimitType !== 'string') return;
	const ts = Date.parse(o.timestamp);
	if (!Number.isFinite(ts) || !(q.resetsAt > 0)) return;
	const raw = q.rateLimitType
		.toLowerCase()
		.replace(/[^a-z0-9_]/g, '_')
		.slice(0, 40);
	addLimit(state, {
		provider: 'claude',
		window: CLAUDE_LOG_WINDOWS[raw] ?? raw,
		resetsAtMs: q.resetsAt * 1000,
		percent: 100,
		hitMs: ts
	});
}

const CODEX_WINDOW_NAMES = { 300: 'five_hour', 10080: 'seven_day' };

// Codex token_count lines carry the account's rate limits; a window is null until it is in use.
// A line whose limit_id is not `codex` is about an additional limit: its windows get the names
// codexWindows gives them, and like there it is skipped without a limit_name.
function codexLimits(state, o, rateLimits) {
	const ts = Date.parse(o.timestamp);
	if (!Number.isFinite(ts) || !rateLimits) return;
	const extra = rateLimits.limit_id && rateLimits.limit_id !== 'codex';
	const name =
		extra && typeof rateLimits.limit_name === 'string' ? slug(rateLimits.limit_name) : '';
	if (extra && !name) return;
	for (const slot of ['primary', 'secondary']) {
		const w = rateLimits[slot];
		if (!w || typeof w.used_percent !== 'number') continue;
		const minutes = Number(w.window_minutes);
		const base = CODEX_WINDOW_NAMES[minutes] ?? `${minutes}m`;
		const window = (name ? `${base}_${name}` : base).slice(0, 40);
		const resetsAtMs =
			typeof w.resets_at === 'number'
				? w.resets_at * 1000
				: typeof w.resets_in_seconds === 'number'
					? ts + w.resets_in_seconds * 1000
					: NaN;
		const hit = w.used_percent >= 100;
		addLimit(state, {
			provider: 'codex',
			window,
			resetsAtMs,
			percent: hit ? 100 : w.used_percent,
			...(hit ? { hitMs: ts } : {})
		});
	}
}

// A window's length in ms from its name: a CODEX_WINDOW_NAMES base or `<N>m`, then an optional
// `_<suffix>` for an additional limit.
function codexWindowMs(window) {
	for (const [minutes, base] of Object.entries(CODEX_WINDOW_NAMES)) {
		if (window === base || window.startsWith(`${base}_`)) return Number(minutes) * MINUTE_MS;
	}
	const m = /^(\d+)m(_|$)/.exec(window);
	return m ? Number(m[1]) * MINUTE_MS : NaN;
}

// Codex refuses a turn before the window that blocks it reads 100%: on 2026-11-25 a refusal came
// with the five_hour at 98%.
const CODEX_REFUSES_AT = 95;

// A refused Codex turn names no window and no reset, so it starts the lockout of every window
// already seen full that was open at the time. With none seen full, it falls to elimination.
// Usage within an instance only rises until its reset, so this run's poll reading below
// CODEX_REFUSES_AT (taken after the refusal) proves the instance was not blocking at ts. That
// only settles it when the poll read both Codex windows, every limit it reports had an instance
// on file at ts, and exactly one is not ruled out. polled holds this run's Codex poll readings; it
// is empty when the poll was off or failed. Runs after the whole scan, once every log reading is
// on file. A refusal names no account either, so with two Codex accounts open or polled it
// changes nothing.
function codexRefusal(state, ts, polled) {
	const open = Object.values(state.limits ?? {}).filter((l) => {
		const resetsAtMs = Date.parse(l.resetsAt);
		return l.provider === 'codex' && ts > resetsAtMs - codexWindowMs(l.window) && ts <= resetsAtMs;
	});
	const accounts = new Set([...open, ...polled].map((l) => l.account).filter(Boolean));
	if (accounts.size > 1) return;
	const full = open.filter((l) => l.peakPercent >= 100);
	const ruledOutByPoll = (l) =>
		polled.some(
			(r) =>
				r.percent < CODEX_REFUSES_AT &&
				r.window === l.window &&
				Math.abs(r.resetsAtMs - Date.parse(l.resetsAt)) <= RESET_SLACK_MS
		);
	// A window the poll reports as null (not in use now) may have blocked and reset since, so
	// elimination needs a reading of both Codex windows.
	const polledNames = new Set(polled.map((r) => r.window));
	const accountedFor =
		Object.values(CODEX_WINDOW_NAMES).every((n) => polledNames.has(n)) &&
		[...polledNames].every((n) => open.some((l) => l.window === n));
	const left = accountedFor ? open.filter((l) => !ruledOutByPoll(l)) : [];
	const blockers = full.length ? full : left.length === 1 ? left : [];
	for (const l of blockers) {
		addLimit(state, {
			provider: 'codex',
			account: l.account,
			window: l.window,
			resetsAtMs: Date.parse(l.resetsAt),
			percent: 100,
			hitMs: ts
		});
	}
}

const isCodexRefusal = (p) => {
	const err = p.type === 'task_complete' ? p.error : p.type === 'error' ? p : null;
	if (!err || typeof err !== 'object') return false;
	return (
		err.codex_error_info === 'usage_limit_exceeded' ||
		(typeof err.message === 'string' && /usage limit/i.test(err.message))
	);
};

// Antigravity's server log says when a refused request's quota resets, not which bucket it was. It
// is the one Antigravity window on file of the refusal's account with that reset that was open at
// the refusal; with none or several, nothing changes. A log with no login beside it names no
// account, so it only counts while the windows on file belong to one account. Runs after the poll
// and the whole scan, so this run's readings are on file.
function antigravityRefusal(state, { ts, resetsAtMs, account }) {
	const windows = Object.values(state.limits ?? {}).filter((l) => l.provider === 'antigravity');
	if (!account && new Set(windows.map((l) => l.account).filter(Boolean)).size > 1) return;
	const matches = windows.filter((l) => {
		const reset = Date.parse(l.resetsAt);
		return (
			(!account || l.account === account) &&
			Math.abs(reset - resetsAtMs) <= RESET_SLACK_MS &&
			ts > reset - agWindowMs(l.window) - RESET_SLACK_MS &&
			ts <= reset + RESET_SLACK_MS
		);
	});
	if (matches.length !== 1) return;
	const [l] = matches;
	addLimit(state, {
		provider: 'antigravity',
		account: l.account,
		window: l.window,
		resetsAtMs: Date.parse(l.resetsAt),
		percent: 100,
		hitMs: ts
	});
}

// ---------------------------------------------------------------------------
// Limit polling
//
// Logs only show a limit when a request is refused. Each provider's own usage endpoint also
// reports how full every window is right now, so polling it sees the unused part too. The login
// files the agents keep are opened read-only and never refreshed; the token goes to the
// provider's own host and nowhere else.

const slug = (s) =>
	s
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '');

const claudeResetMs = (resetsAt) => (typeof resetsAt === 'string' ? Date.parse(resetsAt) : NaN);
const claudeWindowMs = (window) => (window.startsWith('five_hour') ? 300 : 10080) * MINUTE_MS;

// A window nobody has used yet is reported at 0% with its reset one window length from now, on
// every poll, so each hourly run would record a new instance. It has no instance until it is used.
const isIdle = (w, nowMs) =>
	w.percent <= 0 && Math.abs(w.resetsAtMs - nowMs - w.windowMs) <= RESET_SLACK_MS;

function claudeWindows(body) {
	const out = [];
	const add = (window, percent, resetsAtMs) => {
		if (Number.isFinite(percent) && Number.isFinite(resetsAtMs)) {
			out.push({
				window: window.slice(0, 40),
				percent,
				resetsAtMs,
				windowMs: claudeWindowMs(window)
			});
		}
	};
	for (const [key, w] of Object.entries(body)) {
		if (/^(five_hour|seven_day)(_[a-z0-9_]+)?$/.test(key) && w && typeof w === 'object') {
			add(key, w.utilization, claudeResetMs(w.resets_at));
		}
	}
	for (const l of Array.isArray(body.limits) ? body.limits : []) {
		const model = l?.scope?.model?.display_name;
		if (l?.kind === 'weekly_scoped' && typeof model === 'string' && slug(model)) {
			add(`seven_day_${slug(model)}`, l.percent, claudeResetMs(l.resets_at));
		}
	}
	return out;
}

const CODEX_SLOTS = ['primary_window', 'secondary_window'];

function codexWindows(body, nowMs) {
	const out = [];
	const add = (rateLimit, suffix) => {
		for (const slot of CODEX_SLOTS) {
			const w = rateLimit?.[slot];
			if (!w || typeof w.used_percent !== 'number') continue;
			const minutes = w.limit_window_seconds / 60;
			const resetsAtMs =
				w.reset_at > 0 ? w.reset_at * 1000 : nowMs + Number(w.reset_after_seconds) * 1000;
			if (!Number.isFinite(minutes) || !Number.isFinite(resetsAtMs)) continue;
			const base = CODEX_WINDOW_NAMES[minutes] ?? `${minutes}m`;
			out.push({
				window: (suffix ? `${base}_${suffix}` : base).slice(0, 40),
				percent: w.used_percent,
				resetsAtMs,
				windowMs: minutes * MINUTE_MS
			});
		}
	};
	add(body.rate_limit, '');
	for (const extra of Array.isArray(body.additional_rate_limits)
		? body.additional_rate_limits
		: []) {
		const name = typeof extra?.limit_name === 'string' ? slug(extra.limit_name) : '';
		if (name) add(extra.rate_limit, name);
	}
	return out;
}

function jwtClaims(token) {
	try {
		return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
	} catch {
		return undefined;
	}
}

// The access token is a JWT; its payload says when it expires. One that can't be decoded is sent
// anyway and the endpoint decides.
function jwtExpiresMs(token) {
	const exp = jwtClaims(token)?.exp;
	return typeof exp === 'number' ? exp * 1000 : NaN;
}

// A login file that is missing is no login; one that can't be parsed is an error. JSON.parse quotes
// part of the text in its error, which here would be a token, so its message is dropped.
function readLogin(path) {
	let text;
	try {
		text = readFileSync(path, 'utf8');
	} catch {
		return undefined;
	}
	try {
		return JSON.parse(text);
	} catch {
		throw new Error('could not read the login file');
	}
}

function readJsonQuiet(path) {
	try {
		return JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		return undefined;
	}
}

// T3 Code can give a Claude or Codex provider instance its own home (CLAUDE_CONFIG_DIR or
// CODEX_HOME), set as a setting or as an environment variable of the instance, and a Codex
// instance a shadow home that holds only its login. Each may be signed in to another account.
// They are in its settings, under the state dir of its home.
const T3_HOME_VARIABLES = { claudeAgent: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };

function t3InstanceHomes(driver) {
	const t3Homes = [join(HOME, '.t3'), envHome('T3CODE_HOME')].filter(Boolean);
	return t3Homes.flatMap((t3Home) =>
		['userdata', 'dev'].flatMap((stateDir) => {
			const settings = readJsonQuiet(join(t3Home, stateDir, 'settings.json'));
			const instances = Object.values(settings?.providerInstances ?? {});
			return instances
				.filter((i) => i?.driver === driver)
				.flatMap((i) => [
					i.config?.homePath,
					i.config?.shadowHomePath,
					...(Array.isArray(i.environment) ? i.environment : [])
						.filter((v) => v?.name === T3_HOME_VARIABLES[driver])
						.map((v) => v.value)
				])
				.filter((p) => typeof p === 'string' && p.trim())
				.map((p) => resolve(HOME, expandHome(p.trim())));
		})
	);
}

const DEFAULT_CLAUDE_HOME = join(HOME, '.claude');
const envHome = (name) =>
	process.env[name]?.trim() ? resolve(HOME, expandHome(process.env[name].trim())) : undefined;

// Claude Code keeps the signed-in account in .claude.json: inside CLAUDE_CONFIG_DIR, or next to
// ~/.claude for the default home. Limits belong to the organization's plan, so both ids count.
function claudeAccount(home) {
	const files = [join(home, '.claude.json')];
	if (realPath(home) === realPath(DEFAULT_CLAUDE_HOME)) files.push(join(HOME, '.claude.json'));
	for (const file of files) {
		const a = readJsonQuiet(file)?.oauthAccount;
		if (typeof a?.accountUuid === 'string' && a.accountUuid) {
			return `${a.accountUuid}/${a.organizationUuid ?? ''}`;
		}
	}
	return undefined;
}

// The ChatGPT access token names the user within the workspace; limits are per seat.
function codexAccount(tokens) {
	const auth =
		typeof tokens?.access_token === 'string'
			? jwtClaims(tokens.access_token)?.['https://api.openai.com/auth']
			: undefined;
	if (typeof auth?.chatgpt_account_user_id === 'string') return auth.chatgpt_account_user_id;
	if (typeof auth?.chatgpt_account_id === 'string' && typeof auth.chatgpt_user_id === 'string') {
		return `${auth.chatgpt_account_id}/${auth.chatgpt_user_id}`;
	}
	return typeof tokens?.account_id === 'string' && tokens.account_id
		? tokens.account_id
		: undefined;
}

// The Antigravity CLI keeps its Google login as JSON in antigravity-oauth-token in its data dir,
// or, when that file is absent, in the system keyring (go-keyring: service "gemini", user
// "antigravity"). T3 Code keeps one per profile.
const ANTIGRAVITY_TOKEN_FILE = 'antigravity-oauth-token';

function antigravityLogin(text) {
	let login;
	try {
		login = JSON.parse(decodeGoKeyring(text));
	} catch {
		throw new Error('could not read the login');
	}
	const email = login?.id_token_email;
	return {
		creds: login,
		account: typeof email === 'string' && email ? email.trim().toLowerCase() : undefined
	};
}

// go-keyring stores UTF-8 as is on Linux, and prefixed and encoded on macOS.
function decodeGoKeyring(text) {
	if (text.startsWith('go-keyring-base64:'))
		return Buffer.from(text.slice(18), 'base64').toString();
	if (text.startsWith('go-keyring-encoded:')) return Buffer.from(text.slice(19), 'hex').toString();
	return text;
}

// Only on Linux: macOS would show a keychain prompt on every hourly run.
function antigravityKeyring() {
	if (process.platform !== 'linux') return undefined;
	const res = spawnSync('secret-tool', ['lookup', 'service', 'gemini', 'username', 'antigravity'], {
		encoding: 'utf8',
		timeout: 5_000,
		stdio: ['ignore', 'pipe', 'ignore']
	});
	return res.status === 0 && res.stdout.trim() ? res.stdout.trim() : undefined;
}

const antigravityTokenFiles = () =>
	[
		...ANTIGRAVITY_ROOTS.map((root) => join(HOME, root)),
		...envDirs('ANTIGRAVITY_DATA_DIR').map((root) =>
			// The conversations folder itself: the login is beside it. A data dir may have that name too.
			basename(root) === 'conversations' && !isDir(join(root, 'conversations'))
				? dirname(root)
				: root
		),
		...[join(HOME, '.t3'), ...fromEnv('T3CODE_HOME')].flatMap(t3AntigravityProfiles)
	].map((dir) => join(dir, ANTIGRAVITY_TOKEN_FILE));

const OFF_WORDS = ['off', '0', 'false', 'no'];

const isExecutable = (path) => {
	try {
		accessSync(path, fsConstants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
};

// The collector's own PATH is short under systemd, which leaves out mise and Homebrew.
function agyBinary() {
	const configured = setting('AGY');
	if (OFF_WORDS.includes(configured.toLowerCase())) return undefined;
	// Resolved here because agy runs in a temp dir.
	if (configured) return resolve(configured);
	const onPath = (process.env.PATH ?? '')
		.split(delimiter)
		.filter(Boolean)
		.map((dir) => resolve(dir, 'agy'));
	return [
		...onPath,
		join(HOME, '.local/bin/agy'),
		join(HOME, '.local/share/mise/shims/agy'),
		'/opt/homebrew/bin/agy',
		'/usr/local/bin/agy'
	].find(isExecutable);
}

// `agy usage --json` is the CLI's own quota check. It renews its login, which the token files
// this module reads can't. Its log, which holds the signed-in email, is the only place the
// account shows, so it goes to a file we read and delete.
function agyLogin(binary) {
	const dir = mkdtempSync(join(tmpdir(), 'big-spender-agy-'));
	try {
		const logFile = join(dir, 'agy.log');
		const res = spawnSync(binary, ['--log-file', logFile, 'usage', '--json'], {
			cwd: dir,
			encoding: 'utf8',
			timeout: 30_000,
			// spawnSync waits for the child to exit, and SIGTERM can be caught.
			killSignal: 'SIGKILL',
			stdio: ['ignore', 'pipe', 'ignore']
		});
		if (res.status !== 0) {
			throw new Error(
				res.error || res.signal
					? 'agy usage did not finish in time'
					: `agy usage failed (exit ${res.status})`
			);
		}
		let groups;
		try {
			const body = JSON.parse(res.stdout);
			if (body?.status === 'SUCCESS') groups = body.command?.data?.groups;
		} catch {
			/* not JSON */
		}
		const buckets = Array.isArray(groups)
			? groups.flatMap((g) => (Array.isArray(g?.buckets) ? g.buckets : []))
			: [];
		if (!buckets.length) throw new Error('agy usage gave no quota');
		let log = '';
		try {
			log = readFileSync(logFile, 'utf8');
		} catch {
			/* no log, no account */
		}
		const email = (/applyAuthResult: email=(\S+?),/.exec(log) ??
			/authenticated successfully as (\S+)/.exec(log))?.[1];
		// Without an account its reading could be merged into another account's record of the same
		// window and reset, so the token logins are polled instead.
		const account = email?.trim().toLowerCase();
		if (!account) throw new Error('agy usage did not say which account is signed in');
		const apiBuckets = buckets.map((b) => ({
			bucketId: b?.id,
			window: b?.window,
			disabled: b?.disabled,
			remainingFraction: b?.remaining_fraction,
			resetTime: b?.reset_time
		}));
		return { account, read: (nowMs) => antigravityWindows([{ buckets: apiBuckets }], nowMs) };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const ANTIGRAVITY_WINDOWS = { '5h': ['five_hour', 300], weekly: ['seven_day', 10080] };

// A window's length in ms from its name (`five_hour_gemini`), or NaN for a name it can't be.
function agWindowMs(window) {
	const known = Object.values(ANTIGRAVITY_WINDOWS).find(([base]) => window.startsWith(`${base}_`));
	return known ? known[1] * MINUTE_MS : NaN;
}

// Buckets are grouped by model family (gemini, 3p for Claude and GPT), each with a 5-hour and a
// weekly window. The first endpoint that reports a bucket in use wins.
function antigravityWindows(bodies, nowMs) {
	const out = new Map();
	for (const body of bodies) {
		const groups = Array.isArray(body.groups) ? body.groups : [];
		const buckets = [
			...groups.flatMap((g) => (Array.isArray(g?.buckets) ? g.buckets : [])),
			...(Array.isArray(body.buckets) ? body.buckets : [])
		];
		for (const b of buckets) {
			const known = ANTIGRAVITY_WINDOWS[b?.window];
			if (!known || b.disabled || typeof b.bucketId !== 'string') continue;
			const [base, minutes] = known;
			const family = slug(b.bucketId.replace(/[-_](5h|weekly)$/, ''));
			const window = `${base}_${family}`.slice(0, 40);
			const resetsAtMs = Date.parse(b.resetTime);
			// agy reports an unused bucket as reset at 1970-01-01.
			if (!family || out.has(window) || !(resetsAtMs > 0)) continue;
			// Protobuf's JSON leaves out a zero, so a bucket without remainingFraction is used up.
			const remaining = typeof b.remainingFraction === 'number' ? b.remainingFraction : 0;
			const reading = {
				window,
				percent: Math.round((1 - Math.min(1, Math.max(0, remaining))) * 1e6) / 1e4,
				resetsAtMs,
				windowMs: minutes * MINUTE_MS
			};
			// Skipped here, not only in pollLimits, so the other endpoint's live reading can win.
			if (!isIdle(reading, nowMs)) out.set(window, reading);
		}
	}
	return [...out.values()];
}

// Without this agent string the endpoint answers 403, and without its version and aidev_client
// part it leaves out the Gemini buckets.
const ANTIGRAVITY_USER_AGENT = `antigravity/hub/2.24.0 (aidev_client; os_type=${process.platform}; arch=${process.arch})`;
const ANTIGRAVITY_QUOTA = 'v1internal:retrieveUserQuotaSummary';

// Starting agy costs far more than the rest of a run, so its last reading is kept while it can't
// have changed; see antigravityGroups. A reading older than this is always taken again, for use of
// the account on another machine, which leaves no trace here. With an hourly timer this means every
// third run, so a 5-hour window opened elsewhere is on file well before its last hour.
const AGY_MAX_AGE_MS = 2.5 * HOUR_MS;
// The longest time to the next run: the timer is hourly with up to five minutes of delay, plus some
// slack. A window that resets sooner gets its last reading now, so its peak is never an old one.
const NEXT_RUN_MS = 70 * MINUTE_MS;
// Use this shortly before a reading counts as after it: the quota may not have included it yet.
const AGY_SETTLE_MS = 5 * MINUTE_MS;

const AG_CONVERSATION = /\.(?:db|db-wal|pb)$/;

/**
 * Whether Antigravity left a trace of use at or after sinceMs: a conversation written to, or a
 * server log written to that holds a refusal. Its other files don't count, since `agy usage`
 * itself writes a log, a cache and its login. Nor does an empty -wal, which reading a database
 * can leave behind.
 */
async function antigravityUsedSince(sinceMs) {
	const { paths, envPaths } = SOURCES.antigravity;
	const dirs = [...paths, ...envPaths()];
	const written = async (path) => {
		const st = await stat(path).catch(() => null);
		return st !== null && st.size > 0 && st.mtimeMs >= sinceMs;
	};
	for (const dir of new Set(dirs)) {
		for await (const path of walk(dir, (name) => AG_CONVERSATION.test(name))) {
			if (await written(path)) return true;
		}
	}
	for (const dir of new Set(agLogDirs(dirs))) {
		for await (const path of walk(dir, (name) => AG_SERVER_LOG.test(name))) {
			if (!(await written(path))) continue;
			let refused = false;
			await readLinesFrom(path, 0, (line) => {
				refused ||= AG_EXHAUSTED.test(line);
			}).catch(() => {
				refused = true;
			});
			if (refused) return true;
		}
	}
	return false;
}

/**
 * Antigravity's logins by account, starting agy only when needed. Its last reading is kept, as a
 * login marked `kept` that is not polled, when all of this holds:
 * - it is of the same binary and account key, and younger than AGY_MAX_AGE_MS;
 * - no window on file of its account resets before the next run;
 * - Antigravity was not used on this machine since;
 * - no login file or keyring entry names an account that was not there then, as after signing in
 *   to another one.
 */
async function antigravityGroups(state, key, nowMs) {
	const provider = 'antigravity';
	const tokenLogins = LIMIT_POLLERS.antigravity.logins();
	const binary = agyBinary();
	if (!binary) return loginsByAccount(provider, tokenLogins, key);
	const agy = (load) => [{ source: binary, load }, ...tokenLogins];
	// Keyed, so that a changed key, which changes every account hash, also ends the reading.
	const source = accountHash('agy-binary', binary, key);
	const last = isObject(state.agyReading) ? state.agyReading : {};
	const age = nowMs - last.at;
	if (
		last.source === source &&
		typeof last.account === 'string' &&
		Array.isArray(last.accounts) &&
		Number.isFinite(last.at) &&
		age >= 0 &&
		age < AGY_MAX_AGE_MS &&
		!Object.values(state.limits ?? {}).some((l) => {
			const left = Date.parse(l.resetsAt) - nowMs;
			return (
				l.provider === provider &&
				l.account === last.account &&
				left > -RESET_SLACK_MS &&
				left <= NEXT_RUN_MS
			);
		}) &&
		!(await antigravityUsedSince(last.at - AGY_SETTLE_MS))
	) {
		const kept = { accountHash: last.account, kept: true };
		const groups = loginsByAccount(
			provider,
			agy(() => kept),
			key
		);
		if (groups.every(([l]) => !l.account || last.accounts.includes(l.account))) {
			const at = new Date(last.at).toISOString().slice(0, 16).replace('T', ' ');
			log(`antigravity usage was read at ${at} UTC and Antigravity was not used since`);
			return groups;
		}
	}
	// Gone until agy answers, so after a failure the next run tries it again.
	delete state.agyReading;
	const groups = loginsByAccount(
		provider,
		agy(() => agyLogin(binary)),
		key
	);
	const accounts = groups.flatMap(([l]) => l.account ?? []);
	const read = groups.flat().find((l) => l.read);
	// The time is that of the run's start, so use during the run counts as after the reading.
	if (read) state.agyReading = { source, at: nowMs, account: read.account, accounts };
	return groups;
}

/**
 * One entry per provider. logins() lists every login on this machine as { source, load }, where
 * load() returns { creds, account? } or nothing when there is no login there. A login may carry
 * read(nowMs) instead of creds, for a source that answers with windows directly: that is agy, which
 * antigravityGroups puts before these logins. The same account is polled once, through the first of
 * its logins that works. headers() returns the request headers, or a string saying why the login is
 * skipped. windows() reads the answers of the endpoints that replied, in endpoint order.
 */
const LIMIT_POLLERS = {
	claude: {
		logins: () =>
			[envHome('CLAUDE_CONFIG_DIR'), DEFAULT_CLAUDE_HOME, ...t3InstanceHomes('claudeAgent')]
				.filter(Boolean)
				.map((home) => ({
					source: join(home, '.credentials.json'),
					load: () => {
						const creds = readLogin(join(home, '.credentials.json'));
						return creds && { creds, account: claudeAccount(home) };
					}
				})),
		endpoints: [
			{
				url: 'https://api.anthropic.com/api/oauth/usage?skip_spend=1',
				urlEnv: 'BIG_SPENDER_CLAUDE_USAGE_URL'
			}
		],
		headers: (creds, nowMs) => {
			const oauth = creds?.claudeAiOauth;
			if (typeof oauth?.accessToken !== 'string' || !oauth.accessToken) {
				return 'not signed in with a Claude subscription';
			}
			if (typeof oauth.expiresAt === 'number' && oauth.expiresAt <= nowMs) {
				return 'the login token expired; run Claude Code once to refresh it';
			}
			return {
				authorization: `Bearer ${oauth.accessToken}`,
				'anthropic-beta': 'oauth-2025-04-20',
				'user-agent': 'big-spender'
			};
		},
		windows: ([body]) => claudeWindows(body)
	},
	codex: {
		logins: () =>
			[envHome('CODEX_HOME'), join(HOME, '.codex'), ...t3InstanceHomes('codex')]
				.filter(Boolean)
				.map((home) => ({
					source: join(home, 'auth.json'),
					load: () => {
						const creds = readLogin(join(home, 'auth.json'));
						return creds && { creds, account: codexAccount(creds.tokens) };
					}
				})),
		endpoints: [
			{ url: 'https://chatgpt.com/backend-api/wham/usage', urlEnv: 'BIG_SPENDER_CODEX_USAGE_URL' }
		],
		headers: (creds, nowMs) => {
			const { access_token: token, account_id: accountId } = creds?.tokens ?? {};
			if (typeof token !== 'string' || !token) return 'not signed in with ChatGPT';
			if (typeof accountId !== 'string' || !accountId) return 'no ChatGPT account id in the login';
			if (jwtExpiresMs(token) <= nowMs) {
				return 'the login token expired; run Codex once to refresh it';
			}
			return {
				authorization: `Bearer ${token}`,
				'chatgpt-account-id': accountId,
				'user-agent': 'big-spender'
			};
		},
		windows: ([body], nowMs) => codexWindows(body, nowMs)
	},
	antigravity: {
		logins: () => [
			...antigravityTokenFiles().map((path) => ({
				source: path,
				load: () => {
					let text;
					try {
						text = readFileSync(path, 'utf8');
					} catch {
						return undefined;
					}
					return antigravityLogin(text);
				}
			})),
			{
				source: 'keyring',
				load: () => {
					const text = antigravityKeyring();
					return text && antigravityLogin(text);
				}
			}
		],
		// The daily endpoint has the live numbers for personal accounts; prod for business ones.
		endpoints: [
			{
				url: `https://daily-cloudcode-pa.googleapis.com/${ANTIGRAVITY_QUOTA}`,
				urlEnv: 'BIG_SPENDER_ANTIGRAVITY_DAILY_URL',
				method: 'POST'
			},
			{
				url: `https://cloudcode-pa.googleapis.com/${ANTIGRAVITY_QUOTA}`,
				urlEnv: 'BIG_SPENDER_ANTIGRAVITY_USAGE_URL',
				method: 'POST'
			}
		],
		headers: (creds, nowMs) => {
			const token = creds?.token?.access_token;
			if (typeof token !== 'string' || !token) return 'not signed in with Google';
			// The agent refreshes this token while it runs; it lasts an hour.
			if (!(Date.parse(creds.token.expiry ?? '') > nowMs)) {
				return 'the login token expired; it is renewed when Antigravity next runs';
			}
			return {
				authorization: `Bearer ${token}`,
				'content-type': 'application/json',
				'user-agent': ANTIGRAVITY_USER_AGENT
			};
		},
		windows: antigravityWindows
	}
};

const SECRET_HEADERS = ['authorization', 'chatgpt-account-id'];

async function fetchUsage(endpoint, headers) {
	let res;
	try {
		res = await fetch(localOverride(endpoint.urlEnv, endpoint.url), {
			method: endpoint.method ?? 'GET',
			headers,
			...(endpoint.method === 'POST' ? { body: '{}' } : {}),
			redirect: 'error',
			signal: AbortSignal.timeout(10_000)
		});
	} catch (err) {
		throw new Error(`request failed (${err?.name ?? 'error'})`);
	}
	if (!res.ok) {
		const hint =
			res.status === 401 || res.status === 403
				? '; the login token was refused, run the agent once to refresh it'
				: '';
		throw new Error(`HTTP ${res.status}${hint}`);
	}
	let body;
	try {
		body = await res.json();
	} catch {
		body = null;
	}
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		throw new Error('the answer was not a JSON object');
	}
	return body;
}

/** Polls one login and returns what it read; throws when it read nothing. */
async function pollLogin(poller, creds, nowMs) {
	const headers = poller.headers(creds, nowMs);
	if (typeof headers === 'string') throw new Error(headers);
	for (const name of SECRET_HEADERS) {
		if (headers[name] !== undefined) {
			assertHeaderSafe(headers[name].replace(/^Bearer /, ''), 'the login token');
		}
	}
	const bodies = [];
	let firstError;
	for (const endpoint of poller.endpoints) {
		try {
			bodies.push(await fetchUsage(endpoint, headers));
		} catch (err) {
			firstError ??= err;
		}
	}
	if (!bodies.length) throw firstError;
	return poller.windows(bodies, nowMs);
}

const realPath = (path) => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};

/**
 * Every login of one provider, grouped by account: a login whose account is unknown is a group
 * of its own. A login listed twice (CLAUDE_CONFIG_DIR set to ~/.claude, say) is read once.
 * The account id leaves the machine only as an HMAC keyed with the ingest token, which every
 * collector of one server shares: a leaked data file can't be matched against known ids or
 * emails without the token, nor against another tool's plain hash of the same id.
 */
const accountHash = (provider, account, accountKey) =>
	createHmac('sha256', accountKey)
		.update(`${provider}-account\0${account}`)
		.digest('base64url')
		.slice(0, 16);

function loginsByAccount(provider, logins, accountKey) {
	const groups = new Map();
	const sources = new Set();
	for (const { source, load } of logins) {
		const path = realPath(source);
		if (sources.has(path)) continue;
		sources.add(path);
		let login;
		try {
			login = load();
		} catch (err) {
			login = { error: err };
		}
		if (!login) continue;
		const account =
			login.accountHash ??
			(login.account ? accountHash(provider, login.account, accountKey) : undefined);
		const key = account ?? `login:${path}`;
		groups.set(key, [...(groups.get(key) ?? []), { ...login, account }]);
	}
	return [...groups.values()];
}

/**
 * A failed poll only costs a warning: it never fails the run or the push. Returns this run's
 * Codex readings.
 */
async function pollLimits(state, nowMs) {
	/** @type {{ window: string, resetsAtMs: number, account?: string, percent: number }[]} */
	const polled = [];
	if (OFF_WORDS.includes(setting('POLL_LIMITS').toLowerCase())) return polled;
	// Without the key, a reading could only be stored under no account or an unkeyed hash, and
	// either would later mix with the keyed records in state. So there is no poll.
	const key = accountKey();
	if (!key) {
		log(
			`warning: limits not polled: BIG_SPENDER_${accountKeyName()} is not set, and it keys the account hash`
		);
		return polled;
	}
	for (const [provider, poller] of Object.entries(LIMIT_POLLERS)) {
		const groups =
			provider === 'antigravity'
				? await antigravityGroups(state, key, nowMs)
				: loginsByAccount(provider, poller.logins(), key);
		for (const logins of groups) {
			if (logins[0].kept) continue;
			const { account } = logins[0];
			const label = groups.length > 1 && account ? ` (account ${account.slice(0, 6)})` : '';
			let error;
			for (const login of logins) {
				try {
					if (login.error) throw login.error;
					const windows = login.read
						? login.read(nowMs)
						: await pollLogin(poller, login.creds, nowMs);
					const seen = [];
					for (const w of windows) {
						// An idle window gets no record, but codexRefusal still needs to know it was read.
						if (isIdle(w, nowMs)) {
							if (provider === 'codex') {
								polled.push({ window: w.window, resetsAtMs: w.resetsAtMs, account, percent: 0 });
							}
							seen.push(`${w.window} idle`);
							continue;
						}
						const stored = addLimit(state, {
							provider,
							account,
							window: w.window,
							// The Claude endpoint's reset time jitters by a fraction of a second
							// (14:59:59.7 for a 15:00 reset), and addLimit floors and keeps the earliest,
							// so round to the real minute.
							resetsAtMs: Math.round(w.resetsAtMs / MINUTE_MS) * MINUTE_MS,
							percent: w.percent,
							...(w.percent >= 100 ? { hitMs: nowMs } : {})
						});
						if (stored && provider === 'codex') polled.push({ ...stored, percent: w.percent });
						seen.push(`${w.window} ${Math.round(w.percent)}%`);
					}
					log(`polled ${provider} usage${label}: ${seen.join(', ') || 'no windows in use'}`);
					error = undefined;
					break;
				} catch (err) {
					// An answer that could not be used is no reading either.
					if (login.read) delete state.agyReading;
					error ??= err;
				}
			}
			if (error)
				log(`warning: ${provider} usage${label} not polled: ${error?.message ?? 'failed'}`);
		}
	}
	return polled;
}

// ---------------------------------------------------------------------------
// Pricing

async function loadPricing() {
	let cached = null;
	try {
		cached = JSON.parse(await readFile(PRICING_PATH, 'utf8'));
	} catch {
		/* no cache yet */
	}
	if (cached && Date.now() - cached.fetchedAt < PRICING_TTL_MS) return cached;
	try {
		const res = await fetch(PRICING_URL, { signal: AbortSignal.timeout(30_000) });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const models = await res.json();
		const fresh = { fetchedAt: Date.now(), models };
		await mkdir(CACHE_DIR, { recursive: true });
		await writeFile(PRICING_PATH, JSON.stringify(fresh));
		return fresh;
	} catch (err) {
		if (cached) {
			log(`pricing fetch failed (${err.message}); using cached copy`);
			return cached;
		}
		throw new Error(`could not load LiteLLM pricing: ${err.message}`, { cause: err });
	}
}

const litellmKeys = (prefix) => (model) =>
	[model, model.replace(/-\d{8}$/, ''), model.replace(/@.*$/, '')].flatMap((base) => [
		base,
		`${prefix}/${base}`
	]);

function makePriceResolver(models) {
	const memo = new Map();
	const warned = new Set();
	const usable = (e) => e && typeof e.input_cost_per_token === 'number';
	return (provider, model) => {
		const memoKey = `${provider}|${model}`;
		if (memo.has(memoKey)) return memo.get(memoKey);
		const key = SOURCES[provider]?.priceKeys(model).find((k) => usable(models[k]));
		const entry = key ? models[key] : null;
		if (!entry && !warned.has(memoKey)) {
			warned.add(memoKey);
			log(`warning: no LiteLLM price for ${provider} model "${model}"; counting its cost as 0`);
		}
		memo.set(memoKey, entry);
		return entry;
	};
}

/** Prompt-size thresholds (in tokens) at which a model's price changes. */
function tierThresholds(entry) {
	if (!entry) return [];
	const out = [];
	for (const key of Object.keys(entry)) {
		const m = /^input_cost_per_token_above_(\d+)k_tokens$/.exec(key);
		if (m) out.push(Number(m[1]) * 1000);
	}
	return out.sort((a, b) => b - a);
}

function tierFor(entry, promptTokens) {
	for (const t of tierThresholds(entry)) if (promptTokens > t) return t;
	return 0;
}

function price(entry, base, tier) {
	if (!entry) return 0;
	if (tier) {
		const v = entry[`${base}_above_${tier / 1000}k_tokens`];
		if (typeof v === 'number') return v;
	}
	const v = entry[base];
	return typeof v === 'number' ? v : undefined;
}

/** Cost breakdown in USD for a bucket's tokens. @returns {Cost} */
function costOf(entry, tier, t) {
	if (!entry) return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, savings: 0 };
	const inP = price(entry, 'input_cost_per_token', tier) ?? 0;
	const outP = price(entry, 'output_cost_per_token', tier) ?? 0;
	// A missing cache rate derives from the base input rate, also above a tier, as in ccusage.
	const baseInP = price(entry, 'input_cost_per_token', 0) ?? 0;
	const readP = price(entry, 'cache_read_input_token_cost', tier) ?? baseInP * 0.1;
	const write5mP = price(entry, 'cache_creation_input_token_cost', tier) ?? baseInP * 1.25;
	const write1hP = tier
		? (entry[`cache_creation_input_token_cost_above_1hr_above_${tier / 1000}k_tokens`] ??
			entry.cache_creation_input_token_cost_above_1hr ??
			inP * 2)
		: (entry.cache_creation_input_token_cost_above_1hr ?? inP * 2);
	return {
		input: t.input * inP,
		cacheRead: t.cacheRead * readP,
		cacheWrite: t.cacheWrite5m * write5mP + t.cacheWrite1h * write1hP,
		output: t.output * outP,
		savings: t.cacheRead * Math.max(0, inP - readP)
	};
}

// ---------------------------------------------------------------------------
// Log discovery + incremental reading

async function* walk(dir, keep) {
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const e of entries) {
		const p = join(dir, e.name);
		if (e.isDirectory()) yield* walk(p, keep);
		else if (e.isFile() && keep(e.name)) yield p;
	}
}

/**
 * Streams complete lines from `offset`. Returns the byte offset just past the
 * last complete line, so a half-written trailing line is re-read next run.
 */
async function readLinesFrom(path, offset, onLine) {
	let pos = offset;
	let pending = Buffer.alloc(0);
	for await (const chunk of createReadStream(path, { start: offset })) {
		let buf = pending.length ? Buffer.concat([pending, chunk]) : chunk;
		let start = 0;
		let nl;
		while ((nl = buf.indexOf(10, start)) !== -1) {
			const line = buf.subarray(start, nl).toString('utf8');
			pos += nl - start + 1;
			start = nl + 1;
			if (line.length > 1) onLine(line);
		}
		pending = buf.subarray(start);
	}
	return pos;
}

function parseJson(line) {
	try {
		return JSON.parse(line);
	} catch {
		return null;
	}
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

// Claude Code: one assistant line per content block; the same API response is
// repeated, so de-duplicate by message.id + requestId (also across files, since
// resumed sessions copy earlier history). Some versions log a message's first
// line with a partial output count and a later line with the final one, so a
// repeat that reports more output adds the difference to the first line's hour.
function claudeLineHandler(state, resolvePrice, cutoffMs) {
	return (line) => {
		if (!line.includes('"assistant"')) return;
		const o = parseJson(line);
		if (!o || o.type !== 'assistant') return;
		if (o.quotaLimits) claudeLimit(state, o);
		const msg = o.message;
		const usage = msg?.usage;
		const model = msg?.model;
		if (!usage || !model || model === '<synthetic>') return;
		const ts = Date.parse(o.timestamp);
		if (!Number.isFinite(ts) || ts < cutoffMs) return;
		const dedupe = `c:${shortHash(`${msg.id ?? ''}:${o.requestId ?? ''}`)}`;
		if (!msg.id && !o.requestId) return;

		const input = num(usage.input_tokens);
		const cacheRead = num(usage.cache_read_input_tokens);
		const cc = usage.cache_creation;
		let cacheWrite5m = num(cc?.ephemeral_5m_input_tokens);
		const cacheWrite1h = num(cc?.ephemeral_1h_input_tokens);
		const ccTotal = num(usage.cache_creation_input_tokens);
		// Older logs only have the total; treat it as 5-minute writes.
		if (cacheWrite5m + cacheWrite1h < ccTotal) cacheWrite5m = ccTotal - cacheWrite1h;
		const output = num(usage.output_tokens);
		const tier = tierFor(
			resolvePrice('claude', model),
			input + cacheRead + cacheWrite5m + cacheWrite1h
		);
		const session = shortHash(`claude:${o.sessionId ?? 'unknown'}`);

		const prev = state.seen[dedupe];
		if (prev !== undefined) {
			const [firstTs, counted] = Array.isArray(prev) ? prev : [prev, undefined];
			// Unknown (counted by an older version, which kept the first line it read): the first line
			// read again is what it counted.
			if (counted === undefined) state.seen[dedupe] = [firstTs, output];
			else if (output > counted) {
				state.seen[dedupe] = [firstTs, output];
				addRecord(state, {
					ts: firstTs,
					provider: 'claude',
					model,
					tier,
					session,
					input: 0,
					cacheRead: 0,
					cacheWrite5m: 0,
					cacheWrite1h: 0,
					output: output - counted
				});
			}
			return;
		}
		state.seen[dedupe] = [ts, output];
		addRecord(state, {
			ts,
			provider: 'claude',
			model,
			tier,
			session,
			input,
			cacheRead,
			cacheWrite5m,
			cacheWrite1h,
			output
		});
	};
}

// Codex: token_count events carry per-request usage in info.last_token_usage.
// input_tokens includes cached_input_tokens. output_tokens includes reasoning.
function codexLineHandler(state, fileState, resolvePrice, cutoffMs, fallbackSession, refusals) {
	return (line) => {
		const o = parseJson(line);
		if (!o) return;
		const p = o.payload;
		if (o.type === 'session_meta' && p?.id) {
			fileState.sessionId = String(p.id);
			return;
		}
		if (o.type === 'turn_context' && typeof p?.model === 'string') {
			fileState.model = p.model;
			return;
		}
		if (o.type === 'event_msg' && p && isCodexRefusal(p)) {
			const ts = Date.parse(o.timestamp);
			if (Number.isFinite(ts)) refusals.push(ts);
			return;
		}
		if (o.type !== 'event_msg' || p?.type !== 'token_count') return;
		codexLimits(state, o, p.rate_limits);
		if (!p.info) return;
		const total = p.info.total_token_usage?.total_tokens;
		if (typeof total === 'number') {
			if (total === fileState.lastTotal) return;
			fileState.lastTotal = total;
		}
		const last = p.info.last_token_usage;
		if (!last) return;
		const ts = Date.parse(o.timestamp);
		if (!Number.isFinite(ts) || ts < cutoffMs) return;
		const session = fileState.sessionId ?? fallbackSession;
		const dedupe = `x:${shortHash(`${session}:${total}:${o.timestamp}`)}`;
		if (state.seen[dedupe] !== undefined) return;
		state.seen[dedupe] = ts;

		const model = fileState.model ?? 'unknown';
		const inputAll = num(last.input_tokens);
		const cached = Math.min(num(last.cached_input_tokens), inputAll);
		const entry = resolvePrice('codex', model);
		addRecord(state, {
			ts,
			provider: 'codex',
			model,
			tier: tierFor(entry, inputAll),
			session: shortHash(`codex:${session}`),
			input: inputAll - cached,
			cacheRead: cached,
			cacheWrite5m: num(last.cache_write_input_tokens),
			cacheWrite1h: 0,
			output: num(last.output_tokens)
		});
	};
}

const expandHome = (p) => (p === '~' || p.startsWith('~/') ? join(HOME, p.slice(1)) : p);

/** The dirs in a comma-separated variable. */
const envDirs = (name) =>
	(process.env[name] ?? '')
		.split(',')
		.map((p) => p.trim())
		.filter(Boolean)
		.map(expandHome);

// pi's own env vars, then ccusage's PI_AGENT_DIR (a comma-separated list of sessions dirs).
const piEnvPaths = () => [
	...(process.env.PI_CODING_AGENT_DIR
		? [join(expandHome(process.env.PI_CODING_AGENT_DIR), 'sessions')]
		: []),
	...(process.env.PI_CODING_AGENT_SESSION_DIR
		? [expandHome(process.env.PI_CODING_AGENT_SESSION_DIR)]
		: []),
	...envDirs('PI_AGENT_DIR')
];
const piPaths = () => [join(HOME, '.pi', 'agent', 'sessions'), ...piEnvPaths()];

// The pi-subagents extension writes debug copies of calls that a session file already has.
const isSubagentCopy = (path) => path.split(sep).includes('subagent-artifacts');

// pi's input excludes cached tokens and its output includes reasoning.
function piUsage(o) {
	const msg = o.message;
	if ((o.type !== undefined && o.type !== 'message') || msg?.role !== 'assistant') return null;
	const u = msg.usage;
	if (!u) return null;
	const ts = Date.parse(o.timestamp);
	if (!Number.isFinite(ts)) return null;
	// Token counts are integers; ccusage reads anything else as 0, and the schema rejects it.
	const count = (v) => (Number.isInteger(v) ? num(v) : 0);
	const input = count(u.input);
	const cacheRead = count(u.cacheRead);
	const cacheWrite = count(u.cacheWrite);
	// pi reports the part of cacheWrite written with 1-hour retention (Anthropic only).
	const cacheWrite1h = Math.min(count(u.cacheWrite1h), cacheWrite);
	let output = count(u.output);
	const parts = input + output + cacheRead + cacheWrite;
	const total = Math.max(parts, count(u.totalTokens));
	if (total === 0) return null;
	// When output is 0, tokens the total has beyond the parts count as output, as ccusage does.
	if (output === 0) output = total - parts;
	const model = typeof msg.model === 'string' && msg.model ? msg.model : 'unknown';
	const fingerprint = [
		ts,
		model,
		input,
		output,
		cacheRead,
		cacheWrite,
		total,
		num(u.cost?.total)
	].join('|');
	return { ts, model, input, output, cacheRead, cacheWrite, cacheWrite1h, fingerprint };
}

function piCallsIn(path, untilMs) {
	const calls = [];
	let text;
	try {
		text = readFileSync(path, 'utf8');
	} catch {
		return calls;
	}
	for (const line of text.split('\n')) {
		if (!line.includes('"usage"')) continue;
		const o = parseJson(line);
		const u = o && piUsage(o);
		if (u && u.ts <= untilMs) calls.push(shortHash(u.fingerprint));
	}
	return calls;
}

// LiteLLM's prefixes for the providers pi talks to.
const PI_PRICE_PREFIXES = [
	'anthropic',
	'openai',
	'gemini',
	'openrouter',
	'xai',
	'groq',
	'cerebras',
	'mistral',
	'deepseek',
	'fireworks_ai',
	'together_ai',
	'zai',
	'moonshot',
	'minimax'
];

// Local models can have a file path as their id; only the file name leaves the machine.
const localModelName = (model) => {
	const isPath =
		/^([/~.]|[A-Za-z]:)|\\|:\/|\/\//.test(model) ||
		/\.(gguf|ggml|bin|safetensors|pth?|onnx)$/i.test(model);
	const name = isPath ? (model.split(/[/\\]/).filter(Boolean).at(-1) ?? 'unknown') : model;
	return name.replace(/[^A-Za-z0-9._:/@-]/g, '-').slice(0, 100);
};

// A pi fork starts with a copy of its parent's calls up to the fork point. They are matched
// against every call in the parent up to then, not only its current branch, so the result does
// not depend on where the parent's leaf was when the fork was read.
function piLineHandler(state, file, path, resolvePrice, cutoffMs) {
	if (isSubagentCopy(path)) return () => {};
	/** @type {Set<string> | undefined} */
	let parentCalls;
	return (line) => {
		if (!line.includes('"usage"') && !line.includes('"session"')) return;
		const o = parseJson(line);
		if (!o) return;
		if (o.type === 'session') {
			if (typeof o.id === 'string' && o.id) file.sessionId = o.id;
			const forkMs = Date.parse(o.timestamp);
			if (typeof o.parentSession !== 'string' || !o.parentSession || !Number.isFinite(forkMs)) {
				return;
			}
			const parent = resolve(dirname(path), o.parentSession);
			const inStore = piPaths().some((root) => parent.startsWith(resolve(root) + sep));
			if (parent === path || !inStore || isSubagentCopy(parent)) return;
			// Kept in state, so a fork read across runs still matches if the parent changes or goes.
			const calls = piCallsIn(parent, forkMs);
			if (calls.length) file.forkCalls = calls;
			return;
		}
		const u = piUsage(o);
		if (!u) return;
		const session = file.sessionId ?? path;
		// No entry ids in the key: pi rewrites a file in place when it migrates an older version.
		const dedupe = `p:${shortHash(`${session}:${u.fingerprint}`)}`;
		if (file.forkCalls) {
			parentCalls ??= new Set(file.forkCalls);
			if (parentCalls.has(shortHash(u.fingerprint))) {
				// Seen, so a re-read after the fork is rewritten still skips it.
				state.seen[dedupe] = u.ts;
				return;
			}
			delete file.forkCalls;
		}
		if (u.ts < cutoffMs) return;
		if (state.seen[dedupe] !== undefined) return;
		state.seen[dedupe] = u.ts;
		const model = localModelName(u.model);
		addRecord(state, {
			ts: u.ts,
			provider: 'pi',
			model,
			tier: tierFor(resolvePrice('pi', model), u.input + u.cacheRead + u.cacheWrite),
			session: shortHash(`pi:${session}`),
			input: u.input,
			cacheRead: u.cacheRead,
			cacheWrite5m: u.cacheWrite - u.cacheWrite1h,
			cacheWrite1h: u.cacheWrite1h,
			output: u.output
		});
	};
}

/** A Grok model id as a snapshot model name: `[grok] ` dropped, a path reduced to its file name. */
const grokModelName = (raw) => localModelName(raw.replace(/^\[grok\] /, '').trim()) || 'unknown';

// Grok Build: a completed turn appends one `turn_completed` line whose usage sums the turn's API
// requests, split per model in `modelUsage` (top-level usage and the session's current model when
// that map is missing). inputTokens includes cache reads and cache writes; reasoningTokens is part
// of outputTokens. The same event can be exported into more than one session, so rows with an
// eventId are deduplicated by eventId and model, others by their full content within the file.
function grokLineHandler(state, cutoffMs, path) {
	const sessionDir = basename(dirname(path));
	let currentModel;
	const summaryModel = () => {
		if (currentModel === undefined) {
			try {
				const id = JSON.parse(
					readFileSync(join(dirname(path), 'summary.json'), 'utf8')
				)?.current_model_id;
				currentModel = typeof id === 'string' && id ? id : 'unknown';
			} catch {
				currentModel = 'unknown';
			}
		}
		return currentModel;
	};
	const str = (v) => (typeof v === 'string' && v ? v : undefined);
	// Token counts are integers; ccusage reads anything else as 0, and the schema rejects it.
	const count = (v) => (Number.isInteger(v) ? num(v) : 0);
	return (line) => {
		if (!line.includes('"turn_completed"')) return;
		const o = parseJson(line);
		const p = o?.params;
		const usage = p?.update?.sessionUpdate === 'turn_completed' ? p.update.usage : undefined;
		if (!usage || typeof usage !== 'object') return;
		// agentTimestampMs is milliseconds; the envelope timestamp is Unix seconds.
		const ts = num(p._meta?.agentTimestampMs) || num(o.timestamp) * 1000;
		if (!ts || ts < cutoffMs) return;
		const eventId = str(p._meta?.eventId);
		const session = str(p.sessionId) ?? sessionDir;
		const perModel =
			usage.modelUsage &&
			typeof usage.modelUsage === 'object' &&
			Object.keys(usage.modelUsage).length;
		// Top-level usage is keyed without its model: summary.json can appear or change between
		// runs, and the same event must not count again under the new name.
		const byModel = perModel
			? Object.entries(usage.modelUsage).map(([raw, u]) => [raw, raw, u])
			: [[summaryModel(), '', usage]];
		for (const [raw, keyModel, u] of byModel) {
			const inputAll = count(u?.inputTokens);
			const cacheRead = Math.min(count(u?.cachedReadTokens), inputAll);
			const cacheWrite = Math.min(count(u?.cacheCreationTokens), inputAll - cacheRead);
			const input = inputAll - cacheRead - cacheWrite;
			const output = count(u?.outputTokens);
			const reasoning = count(u?.reasoningTokens);
			if (!input && !cacheRead && !cacheWrite && !output && !reasoning) continue;
			// Without an eventId, identical rows count once per file, as in ccusage.
			const id = eventId
				? `${eventId}|${keyModel}`
				: `${path}|${ts}|${raw}|${input}|${output}|${cacheRead}|${cacheWrite}|${reasoning}`;
			const dedupe = `g:${shortHash(id)}`;
			if (state.seen[dedupe] !== undefined) continue;
			state.seen[dedupe] = ts;
			addRecord(state, {
				ts,
				provider: 'grok',
				model: grokModelName(raw),
				// xAI picks the long-context rate per request, and a turn sums several requests, so
				// its total cannot pick a tier. Grok's own costUsdTicks bill such turns at base rate.
				tier: 0,
				session: shortHash(`grok:${session}`),
				input,
				cacheRead,
				cacheWrite5m: cacheWrite,
				cacheWrite1h: 0,
				output
			});
		}
	};
}

// Copilot CLI versions without session.usage_record log usage only in session.shutdown. Like
// ccusage, a shutdown counts as cumulative per model since the session began, which older
// versions may not hold to (issue #11). inputTokens includes cache reads and writes.
// reasoningTokens is part of outputTokens.
// A bring-your-own-key model can be a cloud resource id or gateway URL, which may carry an
// account id, so only its last path segment leaves the machine.
const copilotModelName = (raw) => {
	const name = String(raw ?? '')
		.trim()
		.split(/[?#]/)[0]
		.split('/')
		.pop();
	return (/^arn:/i.test(name) ? name.split(':').pop() : name)
		.replace(/-1m(-internal)?$/, '')
		.replace(/[^A-Za-z0-9._:@-]/g, '-')
		.slice(0, 100);
};

function copilotLineHandler(state, file, resolvePrice, cutoffMs, sessionDir) {
	const session = shortHash(`copilot:${sessionDir}`);
	const count = (u, requests) => ({
		input: num(u?.inputTokens),
		cacheRead: num(u?.cacheReadTokens),
		cacheWrite: num(u?.cacheWriteTokens),
		output: num(u?.outputTokens),
		requests: num(requests)
	});
	const add = (ts, model, t, tier) =>
		addRecord(state, {
			ts,
			provider: 'copilot',
			model,
			tier,
			session,
			input: Math.max(0, t.input - t.cacheRead - t.cacheWrite),
			cacheRead: t.cacheRead,
			cacheWrite5m: t.cacheWrite,
			cacheWrite1h: 0,
			output: t.output
		});
	return (line) => {
		const isCall = line.includes('"session.usage_record"');
		if (!isCall && !line.includes('"session.shutdown"')) return;
		const o = parseJson(line);
		if (!o || o.type !== (isCall ? 'session.usage_record' : 'session.shutdown')) return;
		const ts = Date.parse(o.timestamp);
		if (!Number.isFinite(ts)) return;
		const id = o.id ?? o.timestamp;
		if (isCall) {
			file.callsSinceShutdown = true;
			const model = copilotModelName(o.data?.usage?.model);
			const key = `p:${shortHash(`${sessionDir}:${id}`)}`;
			if (!model || ts < cutoffMs || state.seen[key] !== undefined) return;
			state.seen[key] = ts;
			const t = count(o.data.usage);
			add(ts, model, t, tierFor(resolvePrice('copilot', model), t.input));
			return;
		}
		// Names that normalise to one model (`gpt-5.2` and `gpt-5.2-1m`) are added up before the
		// previous shutdown is subtracted.
		/** @type {Record<string, ReturnType<typeof count>>} */
		const totals = {};
		for (const [rawModel, metrics] of Object.entries(o.data?.modelMetrics ?? {})) {
			const model = copilotModelName(rawModel);
			if (!metrics?.usage || !model) continue;
			const t = count(metrics.usage, metrics.requests?.count);
			const sum = (totals[model] ??= count());
			for (const k of Object.keys(t)) sum[k] += t[k];
		}
		file.models ??= {};
		for (const [model, now] of Object.entries(totals)) {
			const was = file.models[model] ?? {};
			file.models[model] = now;
			const delta = count();
			for (const k of Object.keys(delta)) delta[k] = Math.max(0, now[k] - num(was[k]));
			const key = `p:${shortHash(`${sessionDir}:${id}:${model}`)}`;
			if (
				file.callsSinceShutdown ||
				ts < cutoffMs ||
				!(delta.input || delta.cacheRead || delta.cacheWrite || delta.output) ||
				state.seen[key] !== undefined
			) {
				continue;
			}
			state.seen[key] = ts;
			// An interval of one request is one prompt, so only then can it reach a long-context tier.
			const tier = delta.requests === 1 ? tierFor(resolvePrice('copilot', model), delta.input) : 0;
			add(ts, model, delta, tier);
		}
		file.callsSinceShutdown = false;
	};
}

const allJsonl = (dir) => walk(dir, (name) => name.endsWith('.jsonl'));

// Gemini CLI keeps each chat under ~/.gemini/tmp/<project hash>/chats, as a JSON file it rewrites
// after every message or as JSONL it appends to, and headless runs can save their stats there too.
// Every .json and .jsonl file under it is read with ccusage's rules for these shapes.

const GEMINI_TOKEN_KEYS = {
	input: ['input', 'prompt', 'input_tokens', 'prompt_tokens'],
	output: ['output', 'candidates', 'output_tokens', 'candidates_tokens'],
	cached: ['cached', 'cached_tokens'],
	thoughts: ['thoughts', 'reasoning', 'thoughts_tokens', 'reasoning_tokens'],
	tool: ['tool', 'tool_tokens']
};
const GEMINI_TIME =
	/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{3})?(Z|[+-]\d{2}:\d{2})$/;
// Gemini's context is a few million tokens, so a larger count is corrupt. Capping each record also
// keeps a bucket's sum under the snapshot schema's limit.
const GEMINI_MAX_TOKENS = 1e9;

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
// Date.parse would roll an hour of 24 or February 30 over to the next day; ccusage rejects them.
const geminiTime = (v) => {
	const m = typeof v === 'string' ? GEMINI_TIME.exec(v) : null;
	if (!m) return undefined;
	const [, y, mo, d, h, mi, sec] = m.map(Number);
	const day = new Date(Date.UTC(y, mo - 1, d));
	if (day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d || h > 23 || mi > 59 || sec > 59) {
		return undefined;
	}
	const ms = Date.parse(v);
	return plausibleTime(ms) ? ms : undefined;
};

/**
 * One request's tokens. Headless stats always count cached tokens inside `input`; a chat message
 * does when its total equals the parts without them, as Gemini's totalTokenCount does. Reasoning
 * and whatever the total has beyond the parts are billed as output.
 */
function geminiUsage(raw, cachedInInput) {
	if (!isObject(raw)) return null;
	const count = (v) => (typeof v === 'number' ? Math.trunc(Math.max(0, v)) : undefined);
	const tokenKeys = [...Object.values(GEMINI_TOKEN_KEYS).flat(), 'total', 'total_tokens'];
	if (tokenKeys.some((k) => typeof raw[k] === 'number' && !(raw[k] < GEMINI_MAX_TOKENS)))
		return null;
	const pick = (keys) => keys.map((k) => count(raw[k])).find((v) => v !== undefined) ?? 0;
	const { input, output, cached, thoughts, tool } = Object.fromEntries(
		Object.entries(GEMINI_TOKEN_KEYS).map(([name, keys]) => [name, pick(keys)])
	);
	const total = 'total' in raw ? count(raw.total) : count(raw.total_tokens);
	const overlap = cachedInInput || (cached > 0 && total === input + output + thoughts + tool);
	const prompt = (overlap ? input - Math.min(input, cached) : input) + tool;
	const known = prompt + output + cached + thoughts;
	const billedOutput = output + thoughts + Math.max(0, (total ?? known) - known);
	if (!prompt && !cached && !billedOutput) return null;
	return { input: prompt, cacheRead: cached, output: billedOutput };
}

/**
 * The usage events in one Gemini file, or null for a file that may be half written: JSON that
 * does not parse, or JSONL whose last line does not. `id` is the message id when the event has one. In JSONL a line's session id
 * and model carry over to the lines after it, and a message logged again with its id replaces
 * the earlier copy, as in ccusage.
 */
function geminiEvents(path, text, mtimeMs) {
	const events = [];
	let session = basename(path).replace(/\.jsonl?$/, '');
	const push = (raw, model, ts, cachedInInput, id) => {
		const u = model && geminiUsage(raw, cachedInInput);
		if (u) events.push({ ...u, model, ts, session, id });
	};
	const pushStats = (o, model, ts) => {
		const stats = o.stats ?? (isObject(o.result) ? o.result.stats : undefined);
		if (!isObject(stats)) return;
		const before = events.length;
		if (isObject(stats.models)) {
			for (const [name, m] of Object.entries(stats.models)) {
				if (isObject(m)) push(m.tokens, nonEmpty(name), ts, true);
			}
		}
		if (events.length === before) push(stats, model ?? 'unknown', ts, true);
	};
	const sessionOf = (o) => nonEmpty(o.sessionId) ?? nonEmpty(o.session_id) ?? session;
	const direct = (o, model, fallbackMs) =>
		push(
			o.tokens,
			model,
			geminiTime(o.timestamp) ?? geminiTime(o.created_at) ?? fallbackMs,
			false,
			nonEmpty(o.id)
		);

	if (path.endsWith('.jsonl')) {
		let model;
		const byId = new Map();
		const lines = text.split('\n');
		const last = lines.findLast((line) => line.trim());
		if (last !== undefined && parseJson(last) === null) return null;
		for (const line of lines) {
			const o = parseJson(line);
			if (!isObject(o)) continue;
			session = sessionOf(o);
			model = nonEmpty(o.model) ?? model;
			if (o.type !== 'gemini') {
				pushStats(o, model, geminiTime(o.timestamp) ?? mtimeMs);
				continue;
			}
			const n = events.length;
			direct(o, model, mtimeMs);
			const id = events[n]?.id;
			if (id === undefined) continue;
			if (byId.has(id)) events[byId.get(id)] = events.pop();
			else byId.set(id, n);
		}
		return events;
	}
	const o = parseJson(text);
	if (o === null) return null;
	if (!isObject(o)) return events;
	session = sessionOf(o);
	if (Array.isArray(o.messages)) {
		const start = geminiTime(o.startTime) ?? geminiTime(o.lastUpdated) ?? mtimeMs;
		for (const m of o.messages) {
			if (isObject(m) && m.type === 'gemini') direct(m, nonEmpty(m.model), start);
		}
	} else if (o.type === 'gemini') {
		direct(o, nonEmpty(o.model), mtimeMs);
	} else {
		pushStats(o, nonEmpty(o.model), geminiTime(o.timestamp) ?? mtimeMs);
	}
	return events;
}

/**
 * Gemini rewrites its files, so a changed file is read whole and what it counts now replaces
 * what it counted before, as ccusage counts each file as it is. `state.seen` keeps each file's
 * counts per hour, model, tier and session so they can be taken back. A message updated,
 * corrected or removed in the file changes the count with it, and an hour or model it leaves is
 * sent as a zero row.
 * @type {Source['read']}
 */
async function readGemini(paths, ctx, provider) {
	const { state, cutoffMs } = ctx;
	for (const dir of paths) {
		// A symlinked GEMINI_DATA_DIR reaches the same files as the default under another name.
		const root = await realpath(dir).catch(() => null);
		if (!root) continue;
		for await (const path of walk(root, (name) => /\.jsonl?$/.test(name))) {
			if (ctx.seenPaths.has(path)) continue;
			ctx.seenPaths.add(path);
			let st;
			let text;
			try {
				st = await stat(path);
				if (st.mtimeMs < cutoffMs) {
					delete state.files[path];
					continue;
				}
				const prev = state.files[path];
				const rescan = state.rescan?.includes(provider);
				if (!rescan && prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) continue;
				text = await readFile(path, 'utf8');
			} catch (err) {
				log(`skipping unreadable file: ${err.message}`);
				continue;
			}
			ctx.filesRead++;
			ctx.parsedBytes += st.size;
			const events = geminiEvents(path, text, st.mtimeMs);
			state.files[path] = { size: st.size, mtimeMs: st.mtimeMs, offset: st.size };
			// Half written: keep what it counted until the write completes and changes the file.
			if (!events) continue;
			/** @type {Record<string, ReturnType<typeof geminiRecord>>} */
			const counts = {};
			for (const e of events) {
				if (e.ts < cutoffMs) continue;
				const model = localModelName(e.model) || 'unknown';
				const tier = tierFor(ctx.resolvePrice(provider, model), e.input + e.cacheRead);
				const r = geminiRecord(e.ts, model, tier, shortHash(`gemini:${e.session}`));
				const c = (counts[`${recordBucketKey(r)}|${r.session}`] ??= r);
				c.input += e.input;
				c.cacheRead += e.cacheRead;
				c.output += e.output;
			}
			const seenKey = `gm:${shortHash(path)}`;
			const before = state.seen[seenKey];
			for (const r of Object.values(Array.isArray(before) ? before[1] : {})) removeRecord(state, r);
			for (const r of Object.values(counts)) addRecord(state, r);
			const latest = Math.max(...Object.values(counts).map((r) => r.ts));
			if (Number.isFinite(latest)) state.seen[seenKey] = [latest, counts];
			else delete state.seen[seenKey];
		}
	}
}

/** A Gemini count for one hour, model, tier and session, in the shape addRecord takes. */
const geminiRecord = (ts, model, tier, session) => ({
	ts: Math.floor(ts / HOUR_MS) * HOUR_MS,
	provider: 'gemini',
	model,
	tier,
	session,
	input: 0,
	cacheRead: 0,
	cacheWrite5m: 0,
	cacheWrite1h: 0,
	output: 0
});

/**
 * A reader for JSONL logs that only grow: reads the files `files` lists under each path (every
 * `*.jsonl` below it by default) and parses only the bytes added since the last run. `lines`
 * builds the line handler for one file.
 * @param {(ctx: ReadContext, file: FileState, path: string) => (line: string) => void} lines
 * @param {(dir: string) => AsyncIterable<string>} [files]
 */
const jsonlReader = (lines, files) => async (paths, ctx, provider) => {
	const { state } = ctx;
	for (const dir of paths) {
		if (!existsSync(dir)) continue;
		for await (const path of (files ?? allJsonl)(dir)) {
			if (ctx.seenPaths.has(path)) continue;
			ctx.seenPaths.add(path);
			let st;
			try {
				st = await stat(path);
			} catch {
				continue;
			}
			// Untouched for longer than the window: nothing in it can count.
			if (st.mtimeMs < ctx.cutoffMs) {
				delete state.files[path];
				continue;
			}
			const prev = state.rescan?.includes(provider) ? undefined : state.files[path];
			if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) continue;
			// File shrank (rewritten/truncated): start over. Dedupe keys stop double counting.
			/** @type {FileState} */
			const fs = prev && st.size >= prev.offset ? { ...prev } : { size: 0, mtimeMs: 0, offset: 0 };
			const start = fs.offset;
			try {
				fs.offset = await readLinesFrom(path, start, lines(ctx, fs, path));
			} catch (err) {
				log(`skipping unreadable file: ${err.message}`);
				continue;
			}
			ctx.parsedBytes += fs.offset - start;
			ctx.filesRead++;
			fs.size = st.size;
			fs.mtimeMs = st.mtimeMs;
			state.files[path] = fs;
		}
	}
};

/** @type {Promise<any> | undefined} */
let sqlite;

/**
 * Opens a SQLite file read-only, or returns null when this runtime has no `node:sqlite` (Node
 * 22.13+, or 22.5+ with --experimental-sqlite). Imported on first use, never at the top level,
 * so the other sources still run on Node 20; the warning is logged once per run.
 */
async function openSqlite(path) {
	sqlite ??= import('node:sqlite').catch(() => {
		log('warning: this runtime has no node:sqlite (Node 22.13 or newer); skipping SQLite sources');
		return null;
	});
	const mod = await sqlite;
	return mod && new mod.DatabaseSync(path, { readOnly: true });
}

/** Copilot keeps user files in other session subfolders, so only `<session>/events.jsonl` counts. */
async function* sessionEvents(dir) {
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const e of entries) {
		const p = join(dir, e.name, 'events.jsonl');
		if (e.isDirectory() && existsSync(p)) yield p;
	}
}

const fromEnv = (name, ...rest) => {
	const home = envHome(name);
	return home ? [join(home, ...rest)] : [];
};

// CLAUDE_CONFIG_DIR and each T3 Code Claude instance home keep their sessions in their own projects
// folder, often one per account. A folder that resolves to a default one or to one listed before
// it (an instance that links its projects to ~/.claude/projects) is left out, so it is walked once.
function claudeEnvPaths() {
	const seen = new Set(SOURCES.claude.paths.map(realPath));
	return [
		...fromEnv('CLAUDE_CONFIG_DIR', 'projects'),
		...t3InstanceHomes('claudeAgent').map((home) => join(home, 'projects'))
	].filter((dir) => {
		const real = realPath(dir);
		if (seen.has(real)) return false;
		seen.add(real);
		return true;
	});
}

// One SQLite database per conversation; its blobs are protobuf. `gen_metadata` rows (one per model
// call) and `steps` rows each carry a usage message plus the usage of earlier attempts. The same
// response is written to several rows and to several databases, sometimes with partial counts, so
// usage messages that share a response, provider or message id merge and keep the largest counts.
// This follows ccusage's antigravity adapter (v20.0.51) read for read: the order of reads decides
// which copy's timestamp and model win, and the numbers only match when it is the same.

const ANTIGRAVITY_ROOTS = [
	'.gemini/antigravity',
	'.gemini/antigravity-cli',
	'.gemini/antigravity-ide',
	'.gemini/antigravity-backup',
	'.gemini/antigravity-acp',
	'.config/antigravity'
];
const ANTIGRAVITY_DEFAULT_MODEL = 'gemini-internal-model';

/**
 * T3 Code runs Antigravity with a profile per provider instance, named by the instance id's
 * SHA-256, under the state dir of its home: `userdata`, or `dev` for a development build.
 */
function t3AntigravityProfiles(t3Home) {
	return ['userdata', 'dev'].flatMap((stateDir) => {
		const profiles = join(t3Home, stateDir, 'providers', 'antigravity');
		let names;
		try {
			names = readdirSync(profiles);
		} catch {
			return [];
		}
		return names.map((name) => join(profiles, name, 'antigravity-acp'));
	});
}

const t3AntigravityDirs = (t3Home) =>
	t3AntigravityProfiles(t3Home).map((profile) => join(profile, 'conversations'));

const isDir = (path) => {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
};

const antigravityEnvDirs = () => [
	...envDirs('ANTIGRAVITY_DATA_DIR').map((root) =>
		isDir(join(root, 'conversations')) ? join(root, 'conversations') : root
	),
	...fromEnv('T3CODE_HOME').flatMap(t3AntigravityDirs)
];

function byPathComponents(a, b) {
	const x = a.split(sep);
	const y = b.split(sep);
	for (let i = 0; i < Math.min(x.length, y.length); i++) {
		if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
	}
	return x.length - y.length;
}

/** @returns {Promise<{ path: string, real: string }[]>} */
async function antigravityDatabases(dirs) {
	const byRealPath = new Map();
	for (const dir of dirs) {
		for await (const path of walk(dir, (name) => name.endsWith('.db'))) {
			const real = await realpath(path).catch(() => path);
			if (!byRealPath.has(real)) byRealPath.set(real, { path, real });
		}
	}
	return [...byRealPath.values()].sort((a, b) => byPathComponents(a.path, b.path));
}

function pbVarint(buf, pos) {
	let value = 0;
	for (let i = 0; i < 10; i++) {
		if (pos.i >= buf.length) throw new Error('truncated protobuf varint');
		const byte = buf[pos.i++];
		const payload = byte & 0x7f;
		if (i === 9 && payload > 1) break;
		value += payload * 2 ** (7 * i);
		if (!(byte & 0x80)) return value;
	}
	throw new Error('protobuf varint overflow');
}

/** @returns {{ number: number, varint?: number, bytes?: Uint8Array }[]} */
function pbDecode(buf) {
	const fields = [];
	const pos = { i: 0 };
	while (pos.i < buf.length) {
		const tag = pbVarint(buf, pos);
		const number = Math.floor(tag / 8);
		if (number === 0) throw new Error('protobuf field number is zero');
		const wire = tag % 8;
		if (wire === 0) fields.push({ number, varint: pbVarint(buf, pos) });
		else if (wire === 1 || wire === 5 || wire === 2) {
			const length = wire === 1 ? 8 : wire === 5 ? 4 : pbVarint(buf, pos);
			if (buf.length - pos.i < length) throw new Error('truncated protobuf value');
			if (wire === 2) fields.push({ number, bytes: buf.subarray(pos.i, pos.i + length) });
			else fields.push({ number });
			pos.i += length;
		} else throw new Error('unsupported protobuf wire type');
	}
	return fields;
}

const pbLastVarint = (fields, n) =>
	fields.findLast((f) => f.number === n && f.varint !== undefined)?.varint;
const pbFirstBytes = (fields, n) => fields.find((f) => f.number === n && f.bytes)?.bytes;
const pbStrictUtf8 = new TextDecoder('utf-8', { fatal: true });
function pbLastText(fields, n) {
	const bytes = fields.findLast((f) => f.number === n && f.bytes)?.bytes;
	if (!bytes) return undefined;
	try {
		const text = pbStrictUtf8.decode(bytes);
		return text.trim() ? text : undefined;
	} catch {
		return undefined;
	}
}

const AG_COUNTS = ['input', 'totalOutput', 'cacheWrite', 'cacheRead', 'reasoning', 'visible'];

function agUsage(buf) {
	const f = pbDecode(buf);
	return {
		modelId: pbLastVarint(f, 1) || undefined,
		input: pbLastVarint(f, 2) ?? 0,
		totalOutput: pbLastVarint(f, 3) ?? 0,
		cacheWrite: pbLastVarint(f, 4) ?? 0,
		cacheRead: pbLastVarint(f, 5) ?? 0,
		reasoning: pbLastVarint(f, 9) ?? 0,
		visible: pbLastVarint(f, 10) ?? 0,
		messageId: pbLastText(f, 7),
		responseId: pbLastText(f, 11),
		providerMessageId: pbLastText(f, 12)
	};
}

const agIdentities = (u) =>
	[
		u.responseId && `response:${u.responseId}`,
		u.providerMessageId && `provider:${u.providerMessageId}`,
		u.messageId && `message:${u.messageId}`
	].filter(Boolean);

/**
 * The usage of a row's earlier attempts. The list also repeats the attempt already reported as
 * the row's primary usage, so one entry equal to the primary is dropped.
 */
function agRetries(fields, n, primary) {
	const retries = fields
		.filter((f) => f.number === n && f.bytes)
		.map((f) => pbFirstBytes(pbDecode(f.bytes), 2))
		.filter(Boolean)
		.map(agUsage);
	if (!primary) return retries;
	const keys = agIdentities(primary);
	const mirror = retries.findIndex(
		(r) =>
			r.modelId === primary.modelId &&
			AG_COUNTS.every((k) => r[k] === primary[k]) &&
			agIdentities(r).every((id) => keys.includes(id))
	);
	if (mirror >= 0) retries.splice(mirror, 1);
	return retries;
}

function agTimestamp(buf) {
	if (!buf) return undefined;
	const f = pbDecode(buf);
	const seconds = pbLastVarint(f, 1);
	if (!seconds || seconds > Number.MAX_SAFE_INTEGER / 1000) return undefined;
	const nanos = Math.min(pbLastVarint(f, 2) ?? 0, 999_999_999);
	const ms = seconds * 1000 + Math.floor(nanos / 1e6);
	// An implausible time falls through to the next source, so it cannot put a row in year 58854.
	return plausibleTime(ms) ? ms : undefined;
}

function agStepIndices(root) {
	const out = [];
	for (const f of root) {
		if (f.number !== 2) continue;
		if (f.varint !== undefined) {
			if (f.varint <= Number.MAX_SAFE_INTEGER) out.push(f.varint);
		} else if (f.bytes) {
			const pos = { i: 0 };
			while (pos.i < f.bytes.length) {
				try {
					out.push(pbVarint(f.bytes, pos));
				} catch {
					break;
				}
			}
		}
	}
	return out;
}

function agGeneration(buf) {
	const root = pbDecode(buf);
	const chatBytes = pbFirstBytes(root, 1);
	if (!chatBytes) throw new Error('missing chat model field 1');
	const chat = pbDecode(chatBytes);
	const usageBytes = pbFirstBytes(chat, 4);
	const usage = usageBytes && agUsage(usageBytes);
	const info = pbFirstBytes(chat, 9);
	return {
		model: pbLastText(chat, 19) ?? pbLastText(chat, 21),
		modelId: pbLastVarint(chat, 3) || undefined,
		usage,
		retries: agRetries(chat, 17, usage),
		ts: agTimestamp(info && pbFirstBytes(pbDecode(info), 4)),
		steps: agStepIndices(root)
	};
}

function agStep(buf) {
	const f = pbDecode(buf);
	const usageBytes = pbFirstBytes(f, 9);
	const usage = usageBytes && agUsage(usageBytes);
	const infoBytes = pbFirstBytes(f, 24);
	const info = infoBytes ? pbDecode(infoBytes) : [];
	return {
		model: pbLastText(info, 12) ?? pbLastText(info, 8),
		modelId: pbLastVarint(info, 1) || undefined,
		usage,
		retries: agRetries(f, 28, usage),
		ts: agTimestamp(pbFirstBytes(f, 8) ?? pbFirstBytes(f, 1))
	};
}

const AG_ID_MODELS = {
	246: 'gemini-2.5-pro',
	312: 'gemini-2.5-flash',
	313: 'gemini-2.5-flash-thinking',
	329: 'gemini-2.5-flash-thinking',
	330: 'gemini-2.5-flash-lite',
	281: 'claude-4-sonnet',
	282: 'claude-4-sonnet',
	290: 'claude-4-opus',
	291: 'claude-4-opus',
	333: 'claude-4.5-sonnet',
	334: 'claude-4.5-sonnet',
	340: 'claude-4.5-haiku',
	341: 'claude-4.5-haiku',
	342: 'model_openai_gpt_oss_120b_medium',
	1318: 'gemini-3.8-flash-high',
	1319: 'gemini-3.8-flash-medium',
	1320: 'gemini-3.8-flash-low',
	1298: 'gemini-3.7-flash-high',
	1299: 'gemini-3.7-flash-medium',
	1300: 'gemini-3.7-flash-low',
	1071: 'gemini-3.6-flash-high',
	1072: 'gemini-3.6-flash-medium',
	1073: 'gemini-3.6-flash-low',
	1417: 'gemini-4-argon',
	1418: 'gemini-4-argon',
	1419: 'gemini-4-argon',
	1402: 'claude-opus-5-5',
	1050: 'gemini-3.1-flash-lite'
};
const AG_PLACEHOLDER = 'model_placeholder_m';
const AG_UNRESOLVED_ID = 'antigravity-model-';
const AG_EFFORT_NAME = /^gemini (3\.[678]) flash \((high|medium|low)\)$/;
const AG_NAMES = {
	'gemini 3.8 flash': 'gemini-3.8-flash',
	'gemini 3.8 flash thinking': 'gemini-3.8-flash',
	'gemini 3.7 flash': 'gemini-3.7-flash',
	'gemini 3.7 flash thinking': 'gemini-3.7-flash',
	'gemini 3.7 pro': 'gemini-3.7-pro',
	'gemini 3.7 pro thinking': 'gemini-3.7-pro',
	'gemini 3.6 flash': 'gemini-3.6-flash',
	'gemini 3 flash': 'gemini-3.6-flash',
	'gemini 3.6 pro': 'gemini-3.6-pro',
	'gemini 3 pro': 'gemini-3-pro',
	'gemini 3 pro thinking': 'gemini-3-pro',
	'gemini 2.5 flash': 'gemini-2.5-flash',
	'gemini 2.5 pro': 'gemini-2.5-pro',
	'gemini 2.0 flash': 'gemini-2.0-flash',
	'gemini 2 flash': 'gemini-2.0-flash',
	'gemini 2.0 pro': 'gemini-2.0-pro',
	'gemini 1.5 flash': 'gemini-1.5-flash',
	'gemini 1.5 pro': 'gemini-1.5-pro',
	model_placeholder_m318: 'gemini-3.8-flash-high',
	model_placeholder_m319: 'gemini-3.8-flash-medium',
	model_placeholder_m320: 'gemini-3.8-flash-low',
	model_placeholder_m298: 'gemini-3.7-flash-high',
	model_placeholder_m299: 'gemini-3.7-flash-medium',
	model_placeholder_m300: 'gemini-3.7-flash-low',
	model_placeholder_m71: 'gemini-3.6-flash-high',
	model_placeholder_m72: 'gemini-3.6-flash-medium',
	model_placeholder_m73: 'gemini-3.6-flash-low',
	model_placeholder_m417: 'gemini-4-argon',
	model_placeholder_m418: 'gemini-4-argon',
	model_placeholder_m419: 'gemini-4-argon',
	model_placeholder_m402: 'claude-opus-5-5',
	model_placeholder_m50: 'gemini-3.1-flash-lite',
	model_placeholder_m26: 'claude-opus-4-6',
	model_placeholder_m35: 'claude-sonnet-4-6',
	model_placeholder_m36: 'gemini-3.1-pro',
	model_placeholder_m37: 'gemini-3.1-pro',
	model_placeholder_m16: 'gemini-3.1-pro',
	model_placeholder_m18: 'gemini-3-flash-preview',
	model_placeholder_m84: 'gemini-3-flash-preview',
	model_placeholder_m47: 'gemini-3-flash-preview',
	model_placeholder_m132: 'gemini-3.5-flash-high',
	model_placeholder_m133: 'gemini-3.5-flash-high',
	model_placeholder_m187: 'gemini-3.5-flash-extra-low',
	model_placeholder_m20: 'gemini-3.5-flash-medium',
	model_openai_gpt_oss_120b_medium: 'gpt-oss-120b-medium',
	'gemini-pro-default': 'gemini-3.1-pro',
	'gemini-pro-agent': 'gemini-3.1-pro',
	'gemini-3-flash-agent': 'gemini-3.5-flash-high',
	'gemini-3-flash-agent-a': 'gemini-3.5-flash-high',
	'gemini-3-flash-agent-b': 'gemini-3.5-flash-high',
	'gemini-3-flash-a': 'gemini-3.5-flash-high',
	'gemini-3-flash-b': 'gemini-3.5-flash-high',
	'gemini-3-flash-c': 'gemini-3-flash-preview',
	'gemini-3-flash': 'gemini-3-flash-preview',
	'gemini-3.5-flash-low': 'gemini-3.5-flash-medium',
	'gemini-3.1-pro-high': 'gemini-3.1-pro',
	'gemini-3.1-pro-low': 'gemini-3.1-pro',
	'gemini-3-pro-high': 'gemini-3-pro',
	'gemini-3-pro-low': 'gemini-3-pro',
	'claude 3.7 sonnet': 'claude-3-7-sonnet',
	'claude 3.7 sonnet thinking': 'claude-3-7-sonnet',
	'claude 3.5 sonnet': 'claude-3-5-sonnet',
	'claude 3.5 haiku': 'claude-3-5-haiku',
	'claude 3 opus': 'claude-3-opus'
};

function agModelName(raw) {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	const lower = trimmed.toLowerCase();
	const effort = AG_EFFORT_NAME.exec(lower);
	if (effort) return `gemini-${effort[1]}-flash-${effort[2]}`;
	const paren = lower.indexOf('(');
	const base = paren >= 0 ? lower.slice(0, paren).trim() : lower;
	if (Object.hasOwn(AG_NAMES, base)) return AG_NAMES[base];
	const dashed = base.replaceAll(' ', '-');
	return /^(gemini|claude|gpt)-/.test(dashed) ? dashed : trimmed;
}

const agModelFromId = (id) =>
	id
		? agModelName(
				AG_ID_MODELS[id] ??
					(id >= 1000 ? `${AG_PLACEHOLDER}${id - 1000}` : `${AG_UNRESOLVED_ID}${id}`)
			)
		: undefined;

const AG_MODEL = { DEFAULT: 0, PLACEHOLDER: 1, RESOLVED: 2 };
const agResolution = (model) =>
	model === ANTIGRAVITY_DEFAULT_MODEL
		? AG_MODEL.DEFAULT
		: model.startsWith(AG_PLACEHOLDER) || model.startsWith(AG_UNRESOLVED_ID)
			? AG_MODEL.PLACEHOLDER
			: AG_MODEL.RESOLVED;
const agResolved = (model) =>
	model !== undefined && agResolution(model) === AG_MODEL.RESOLVED ? model : undefined;

// Where an event's timestamp came from; a merge keeps the better source.
const AG_TS = { FILE_MTIME: 0, TRAJECTORY: 1, OWN_ROW: 3 };

/**
 * One response, or after a merge every copy of it. `mtimeOf` names the database whose modification
 * time is the timestamp (rank FILE_MTIME), and is empty for any other rank.
 * @typedef {{ ts: number, rank: number, mtimeOf: string, session: string, model: string, input: number, output: number, cacheWrite: number, cacheRead: number, reasoning: number, totalOutput: number, identities: string[], tier?: number }} AgEvent
 */

/**
 * @param {AgEvent[]} events
 * @param {Map<string, [number, number]>} idTimestamps
 */
function agAppendEvent(events, idTimestamps, usage, row) {
	if (!AG_COUNTS.some((k) => usage[k] > 0)) return;
	let identities = agIdentities(usage);
	if (!identities.length) identities = row.fallbackIdentities;
	const [ts, rank] =
		row.ts !== undefined
			? [row.ts, AG_TS.OWN_ROW]
			: (identities.map((id) => idTimestamps.get(id)).find(Boolean) ??
				(row.trajectoryTs !== undefined
					? [row.trajectoryTs, AG_TS.TRAJECTORY]
					: [row.fallbackTs, AG_TS.FILE_MTIME]));
	const totalOutput = Math.max(usage.totalOutput, usage.visible + usage.reasoning);
	const output = Math.max(usage.visible, totalOutput - usage.reasoning);
	const fromId = agModelFromId(usage.modelId);
	const rowModel = agModelName(row.model);
	const model =
		agResolved(fromId) ??
		(row.modelId === usage.modelId ? agResolved(rowModel) : undefined) ??
		fromId ??
		rowModel ??
		ANTIGRAVITY_DEFAULT_MODEL;
	for (const id of identities) {
		const old = idTimestamps.get(id);
		if (!old || rank > old[1] || (rank === old[1] && ts < old[0])) idTimestamps.set(id, [ts, rank]);
	}
	events.push({
		ts,
		rank,
		mtimeOf: '',
		session: row.session,
		model,
		input: usage.input,
		output,
		cacheWrite: usage.cacheWrite,
		cacheRead: usage.cacheRead,
		reasoning: Math.max(usage.reasoning, totalOutput - output),
		totalOutput,
		identities: [...identities]
	});
}

/** @returns {AgEvent[]} */
function agDatabaseEvents(db, path, fallbackTs) {
	const session = basename(path, extname(path));
	db.exec('BEGIN');
	if (db.prepare('PRAGMA page_count').get().page_count === 0) return [];
	const hasTable = (name) =>
		!!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(name);
	// CAST keeps a blob stored as TEXT byte for byte; read as a string, its invalid UTF-8 is lost.
	const blob = (v) => (v instanceof Uint8Array ? v : new Uint8Array());

	let trajectoryTs;
	if (hasTable('trajectory_metadata_blob')) {
		const rows = db
			.prepare('SELECT CAST(data AS BLOB) AS data FROM trajectory_metadata_blob ORDER BY rowid ASC')
			.all();
		for (const row of rows) {
			const ts = agTimestamp(pbFirstBytes(pbDecode(blob(row.data)), 2));
			trajectoryTs ??= ts;
		}
	}
	const generations = db
		.prepare('SELECT idx, CAST(data AS BLOB) AS data FROM gen_metadata ORDER BY idx ASC')
		.all()
		.map((row) => [row.idx, agGeneration(blob(row.data))]);
	const steps = hasTable('steps')
		? db
				.prepare(
					'SELECT idx, CAST(metadata AS BLOB) AS metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC'
				)
				.all()
				.map((row) => [row.idx, agStep(blob(row.metadata))])
		: [];
	const rowModel = (m) => agModelName(m.model) ?? agModelFromId(m.modelId);
	const lastGenerationModel = generations.map(([, m]) => rowModel(m)).findLast(Boolean);

	/** @type {AgEvent[]} */
	const events = [];
	const idTimestamps = new Map();
	const append = (usage, row) =>
		agAppendEvent(events, idTimestamps, usage, { trajectoryTs, fallbackTs, session, ...row });
	const appendRow = (kind, idx, m, row, fallbackIdentities) => {
		if (m.usage) append(m.usage, { ...row, fallbackIdentities });
		m.retries.forEach((retry, n) =>
			append(retry, {
				...row,
				// ccusage never merges a retry without ids, so each database counts its own. Naming the
				// file keeps the identity unique and lets a later run find the retry it counted.
				fallbackIdentities: [`retry:${path}:${kind}:${idx}:${n}`]
			})
		);
	};
	for (const [idx, m] of steps) {
		const row = { model: rowModel(m) ?? lastGenerationModel, modelId: m.modelId, ts: m.ts };
		appendRow('step', idx, m, row, [`step:${session}:${idx}`]);
	}
	let current;
	for (const [idx, m] of generations) {
		current = rowModel(m) ?? agModelFromId(m.usage?.modelId) ?? current;
		const row = { model: current, modelId: m.modelId, ts: m.ts };
		const linked = m.steps.map((step) => `step:${session}:${step}`);
		appendRow('gen', idx, m, row, linked.length ? linked : [`gen:${session}:${idx}`]);
	}
	return events;
}

function agMergeInto(target, copy) {
	for (const k of ['input', 'output', 'cacheWrite', 'cacheRead', 'reasoning']) {
		target[k] = Math.max(target[k], copy[k]);
	}
	target.totalOutput = Math.max(
		target.totalOutput,
		copy.totalOutput,
		target.output + target.reasoning
	);
	if (agResolution(copy.model) > agResolution(target.model)) target.model = copy.model;
	if (copy.rank > target.rank || (copy.rank === target.rank && copy.ts < target.ts)) {
		target.ts = copy.ts;
		target.rank = copy.rank;
		target.mtimeOf = copy.mtimeOf;
	}
	for (const id of copy.identities) {
		if (!target.identities.includes(id)) target.identities.push(id);
	}
}

function agMergeEvents(events) {
	const slots = [];
	const slotOf = new Map();
	for (const event of events) {
		const hits = [
			...new Set(event.identities.map((id) => slotOf.get(id)).filter((i) => i !== undefined))
		].sort((a, b) => a - b);
		if (!hits.length) {
			for (const id of event.identities) slotOf.set(id, slots.length);
			slots.push(event);
			continue;
		}
		const target = slots[hits[0]];
		for (const i of hits.slice(1)) {
			if (slots[i]) agMergeInto(target, slots[i]);
			slots[i] = null;
		}
		agMergeInto(target, event);
		for (const id of target.identities) slotOf.set(id, hits[0]);
	}
	return slots.filter(Boolean);
}

// No Antigravity model name has a slash, so one that does may be a file path, which must not leave
// the machine.
const agSchemaModel = (model) =>
	(!/[\\/]/.test(model) &&
		model
			.replace(/[^A-Za-z0-9._:@-]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 100)) ||
	ANTIGRAVITY_DEFAULT_MODEL;

const AG_STORED = [
	'ts',
	'rank',
	'model',
	'input',
	'output',
	'cacheWrite',
	'cacheRead',
	'reasoning',
	'totalOutput',
	'tier',
	'session',
	'mtimeOf'
];

/**
 * Keeps a counted group in `seen` so a later run can merge new copies into it and replace what it
 * added to its bucket. The first identity holds the AG_STORED fields followed by the group's other
 * identities, and each of those holds [ts, first identity]. Every entry starts with the group's
 * timestamp, which is what pruneState reads.
 * @param {State['seen']} seen @param {AgEvent} group
 */
function agStoreGroup(seen, group) {
	const [first, ...others] = group.identities;
	seen[first] = [...AG_STORED.map((field) => group[field]), ...others];
	for (const key of others) seen[key] = [group.ts, first];
}

/** @param {State['seen']} seen @param {string} key @returns {AgEvent | undefined} */
function agStoredGroup(seen, key) {
	let record = seen[key];
	if (Array.isArray(record) && typeof record[1] === 'string') {
		key = record[1];
		record = seen[key];
	}
	if (!Array.isArray(record) || typeof record[2] !== 'string') return undefined;
	return {
		...Object.fromEntries(AG_STORED.map((field, i) => [field, record[i]])),
		identities: [key, ...record.slice(AG_STORED.length)]
	};
}

const agBucketRecord = (provider, group) => ({
	ts: group.ts,
	provider,
	model: group.model,
	tier: group.tier,
	session: group.session,
	input: group.input,
	cacheRead: group.cacheRead,
	cacheWrite5m: group.cacheWrite,
	cacheWrite1h: 0,
	output: group.totalOutput
});

// Antigravity's server writes glog lines in local time (`E1125 16:01:35.642032 ...`) to files
// named for the day the server started (`acp-server-20261125_160048-2753018.log`), in a `log`
// folder beside `conversations` and the login. A refused request is logged as RESOURCE_EXHAUSTED
// with "Resets in 1h24m24s".
const AG_SERVER_LOG = /-(\d{4})(\d{2})\d{2}_\d{6}(?:-\d+)?\.log$/;
const AG_LOG_TIME = /^[IWEF](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?\s/;
const AG_EXHAUSTED = /RESOURCE_EXHAUSTED|ResourceExhausted/;
const AG_RESETS_IN = /Resets in (?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/;

// Resolved, so a data dir linked to a default one is read once.
const agLogDirs = (dirs) =>
	dirs.map((dir) =>
		realPath(basename(dir) === 'conversations' ? join(dirname(dir), 'log') : join(dir, 'log'))
	);

// The hashed account of the login beside a log folder, if there is one and a key to hash it with.
function agLogAccount(logPath) {
	const key = accountKey();
	if (!key) return undefined;
	try {
		const { account } = antigravityLogin(
			readFileSync(join(dirname(dirname(logPath)), ANTIGRAVITY_TOKEN_FILE), 'utf8')
		);
		return account && accountHash('antigravity', account, key);
	} catch {
		return undefined;
	}
}

const sameLocalMinute = (a, b) =>
	a.getFullYear() === b.getFullYear() &&
	a.getMonth() === b.getMonth() &&
	a.getDate() === b.getDate() &&
	a.getHours() === b.getHours() &&
	a.getMinutes() === b.getMinutes();

const readAgServerLogs = jsonlReader(
	(ctx, _file, path) => {
		const [, year, month] = AG_SERVER_LOG.exec(basename(path)) ?? [];
		let account = null;
		return (line) => {
			if (!year || !AG_EXHAUSTED.test(line)) return;
			const t = AG_LOG_TIME.exec(line);
			const r = AG_RESETS_IN.exec(line);
			if (!t || !r || !(r[1] || r[2] || r[3] || r[4])) return;
			// A server started in December can log a refusal in January.
			const y = Number(year) + (Number(t[1]) < Number(month) ? 1 : 0);
			const ms = Number((t[6] ?? '').padEnd(3, '0').slice(0, 3));
			const local = new Date(
				y,
				t[1] - 1,
				Number(t[2]),
				Number(t[3]),
				Number(t[4]),
				Number(t[5]),
				ms
			);
			if (!Number.isFinite(local.getTime())) return;
			const [d, h, m, s] = r.slice(1).map((n) => Number(n ?? 0));
			const resetsInMs = (((d * 24 + h) * 60 + m) * 60 + s) * 1000;
			if (account === null) account = agLogAccount(path);
			// The hour repeated when summer time ends reads the same twice; only the right instant
			// can match a window's reset, so both are tried.
			const later = new Date(local.getTime() + HOUR_MS);
			for (const at of sameLocalMinute(local, later) ? [local, later] : [local]) {
				const ts = at.getTime();
				ctx.antigravityRefusals.push({ ts, resetsAtMs: ts + resetsInMs, account });
			}
		};
	},
	(dir) => walk(dir, (name) => AG_SERVER_LOG.test(name))
);

/** @type {Source['read']} */
async function readAntigravity(dirs, ctx, provider) {
	const { state } = ctx;
	await readAgServerLogs(agLogDirs(dirs), ctx, provider);
	/** @type {AgEvent[]} */
	const events = [];
	const read = new Set();
	// Keyed by the real path: a root in ANTIGRAVITY_DATA_DIR can be a link to a default one, which
	// scan reads in an earlier pass.
	for (const { real: path } of await antigravityDatabases(dirs)) {
		if (ctx.seenPaths.has(path)) continue;
		ctx.seenPaths.add(path);
		let st;
		try {
			// A write in WAL mode may leave the main file as it was.
			const [main, wal] = await Promise.all([stat(path), stat(`${path}-wal`).catch(() => null)]);
			st = {
				size: main.size + (wal?.size ?? 0),
				mtimeMs: Math.max(main.mtimeMs, wal?.mtimeMs ?? 0),
				mainMtimeMs: Math.floor(main.mtimeMs)
			};
		} catch {
			continue;
		}
		if (st.mtimeMs < ctx.cutoffMs) {
			delete state.files[path];
			continue;
		}
		const prev = state.rescan?.includes(provider) ? undefined : state.files[path];
		if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) continue;
		let db;
		try {
			db = await openSqlite(path);
			if (!db) return;
			const database = shortHash(`antigravity-db:${path}`);
			for (const e of agDatabaseEvents(db, path, st.mainMtimeMs)) {
				events.push({
					...e,
					model: agSchemaModel(e.model),
					mtimeOf: e.rank === AG_TS.FILE_MTIME ? database : '',
					session: shortHash(`antigravity:${e.session}`),
					identities: e.identities.map((id) => `ag:${shortHash(id)}`)
				});
			}
			read.add(database);
			state.files[path] = { size: st.size, mtimeMs: st.mtimeMs, offset: 0 };
			ctx.filesRead++;
			ctx.parsedBytes += st.size;
		} catch (err) {
			log(`skipping unreadable Antigravity database ${basename(path)}: ${err.message}`);
		} finally {
			db?.close();
		}
	}

	// An unchanged database is not read again, so its copies are known only through the groups
	// earlier runs stored. Merging those first, as ccusage would have read them first, and counting
	// the result in their place gives what one scan of every database gives.
	/** @type {Map<string, AgEvent>} */
	const stored = new Map();
	for (const key of events.flatMap((e) => e.identities)) {
		const group = agStoredGroup(state.seen, key);
		if (group) stored.set(group.identities[0], group);
	}
	for (const group of stored.values()) {
		removeRecord(state, agBucketRecord(provider, group));
		for (const key of group.identities) delete state.seen[key];
		// Its timestamp was that database's modification time, which this read replaces.
		if (group.rank === AG_TS.FILE_MTIME && read.has(group.mtimeOf)) group.ts = Infinity;
	}
	for (const group of agMergeEvents([...stored.values(), ...events])) {
		if (group.ts < ctx.cutoffMs) continue;
		group.tier = tierFor(
			ctx.resolvePrice(provider, group.model),
			group.input + group.cacheRead + group.cacheWrite
		);
		agStoreGroup(state.seen, group);
		addRecord(state, agBucketRecord(provider, group));
	}
}

const GOOGLE_PRICE_PREFIXES = ['google/', 'gemini/', 'vertex_ai/', 'openrouter/google/'];

/**
 * Antigravity's names are not LiteLLM's: `claude-4.5-sonnet` is LiteLLM's `claude-sonnet-4-5`, and
 * some Gemini models are listed only as `-preview`.
 */
function antigravityPriceKeys(model) {
	const base = model.replace(/-(?:extra-low|low|medium|high|thinking)$/, '');
	const claude = /^claude-(\d+(?:\.\d+)?)-(opus|sonnet|haiku)$/.exec(base);
	const names = new Set([model, base]);
	if (claude) names.add(`claude-${claude[2]}-${claude[1].replace('.', '-')}`);
	names.add(`${base}-preview`);
	// LiteLLM dropped Anthropic's own keys for retired Claude models; this gateway still lists them
	// at Anthropic's price, and it is the entry ccusage's lookup lands on.
	const prefixes = base.startsWith('claude-')
		? ['', 'vercel_ai_gateway/anthropic/', ...GOOGLE_PRICE_PREFIXES]
		: ['', ...GOOGLE_PRICE_PREFIXES];
	return [...names].flatMap((name) => prefixes.map((prefix) => prefix + name));
}

// OpenCode keeps one record per assistant message and rewrites it while the message runs: in
// SQLite (`message` in 1.x; `session_message` from 2.0, which copies the 1.x rows under the same
// ids) and, before SQLite, in `storage/message/<session>/<message>.json`. A message id counts
// from the first store that has it, 1.x rows first, so every `session_message` row left was
// written by 2.x.

/**
 * @typedef {{ id: string, session: string, ts: number, model: string, upstream: string, tokens: any, separateReasoning: boolean }} OpenCodeMessage
 */

/** @type {Map<string, string>} */
const opencodeUpstreams = new Map();

const OPENCODE_ALIASES = new Map([
	['gemini-3-pro-high', 'gemini-3-pro-preview'],
	['k2p6', 'kimi-k2.6']
]);
const CLAUDE_DOTTED = /^(claude-(?:haiku|opus|sonnet)-)(\d+)\.(\d)/;

function opencodePriceKeys(model) {
	const resolved = OPENCODE_ALIASES.get(model) ?? model;
	// LiteLLM spells claude-opus-4.5 and claude-opus-45 as claude-opus-4-5.
	const normalized = CLAUDE_DOTTED.test(resolved)
		? resolved.replace(CLAUDE_DOTTED, '$1$2-$3')
		: resolved.replace(/^(claude-(?:haiku|opus|sonnet)-\d)(\d)/, '$1-$2');
	const bases = [...new Set([resolved, normalized])];
	const upstream = opencodeUpstreams.get(model);
	// The upstream as ccusage spells it (zai_coding_plan), then its first word (zai).
	const prefixes = upstream
		? [...new Set([upstream.replaceAll('-', '_'), upstream.split('-')[0]])]
		: [];
	return [...bases, ...prefixes.flatMap((p) => bases.map((b) => `${p}/${b}`))];
}

/**
 * Cache reads and writes are outside `input`. OpenCode 1.x counts reasoning inside `output` and
 * records `total`. 2.x stores the visible output only (`output` minus reasoning) and no `total`,
 * so its reasoning is added back.
 */
function opencodeTokens(t, separateReasoning) {
	const input = num(t?.input);
	const cacheRead = num(t?.cache?.read);
	const cacheWrite = num(t?.cache?.write);
	let output = num(t?.output);
	const total = num(t?.total);
	if (total) output = Math.max(output, total - input - cacheRead - cacheWrite);
	else if (separateReasoning) output += num(t?.reasoning);
	return { input, output, cacheRead, cacheWrite };
}

async function opencodeDbPath(dir) {
	if (existsSync(join(dir, 'opencode.db'))) return join(dir, 'opencode.db');
	const names = await readdir(dir).catch(() => []);
	const channel = names.filter((n) => /^opencode-[A-Za-z0-9_-]+\.db$/.test(n)).sort()[0];
	return channel ? join(dir, channel) : null;
}

function readOpenCodeDb(db, sinceMs, out) {
	const columns = (table) =>
		new Set(
			db
				.prepare('SELECT name FROM pragma_table_info(?)')
				.all(table)
				.map((r) => r.name)
		);
	const add = (r, separateReasoning) => {
		if (out.has(r.id)) return;
		out.set(r.id, { ...r, tokens: parseJson(r.tokens ?? 'null'), separateReasoning });
	};
	const v1 = columns('message');
	if (v1.has('data')) {
		const since = v1.has('time_created') ? 'time_created >= ? AND' : '';
		const rows = db
			.prepare(
				`SELECT id, session_id AS session, json_extract(data, '$.time.created') AS ts,
				 json_extract(data, '$.modelID') AS model, json_extract(data, '$.providerID') AS upstream,
				 json_extract(data, '$.tokens') AS tokens
				 FROM message WHERE ${since} json_valid(data)`
			)
			.all(...(since ? [sinceMs] : []));
		for (const r of rows) add(r, false);
	}
	const v2 = columns('session_message');
	if (!v2.has('data') || !v2.has('type')) return;
	const sessions = columns('session_v2');
	// A 2.x fork starts with copies of its parent's rows, made when the fork is, that keep the
	// parent rows' time_created. OpenCode's own usage stats skip them the same way, and this needs
	// no parent row, so it holds after the parent is deleted.
	const forks =
		v2.has('time_created') && sessions.has('fork_session_id') && sessions.has('time_created');
	const since = v2.has('time_created') ? 'm.time_created >= ? AND' : '';
	const rows = db
		.prepare(
			`SELECT m.id, m.session_id AS session,
			 coalesce(json_extract(m.data, '$.time.created'), ${v2.has('time_created') ? 'm.time_created' : 'NULL'}) AS ts,
			 coalesce(json_extract(m.data, '$.model.id'), json_extract(m.data, '$.model.modelID'),
			   json_extract(m.data, '$.modelID')) AS model,
			 coalesce(json_extract(m.data, '$.model.providerID'), json_extract(m.data, '$.providerID')) AS upstream,
			 json_extract(m.data, '$.tokens') AS tokens
			 FROM session_message m
			 ${forks ? 'LEFT JOIN session_v2 s ON s.id = m.session_id' : ''}
			 WHERE ${since} json_valid(m.data) AND (m.type = 'assistant'
			   OR (m.type = 'compaction' AND json_extract(m.data, '$.status') = 'completed'))
			 ${forks ? 'AND (s.fork_session_id IS NULL OR m.time_created >= s.time_created)' : ''}`
		)
		.all(...(since ? [sinceMs] : []));
	for (const r of rows) add(r, true);
}

async function readOpenCodeFiles(dir, sinceMs, out) {
	for await (const path of walk(join(dir, 'storage', 'message'), (name) =>
		name.endsWith('.json')
	)) {
		if (out.has(basename(path, '.json'))) continue;
		const st = await stat(path).catch(() => null);
		if (!st || st.mtimeMs < sinceMs) continue;
		const o = parseJson(await readFile(path, 'utf8').catch(() => ''));
		const id = typeof o?.id === 'string' ? o.id : basename(path, '.json');
		if (!o || out.has(id)) continue;
		out.set(id, {
			id,
			session: o.sessionID,
			ts: o.time?.created,
			model: o.modelID,
			upstream: o.providerID,
			tokens: o.tokens,
			separateReasoning: false
		});
	}
}

const MODEL_FILE = /\.(?:gguf|ggml|bin|safetensors|onnx|pt|pth|ckpt|llamafile)$/i;

/**
 * A local model can be named by its path or a URL, which can carry a login, a query or a folder
 * name. Only a file name leaves the machine; an address without one becomes `local`.
 */
function opencodeModelName(id) {
	const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(id)?.[0] ?? '';
	const rest = id.slice(scheme.length);
	// `scheme:/...`, `//host/...`, or anything with a query, fragment or login after a scheme.
	const address = /^[/\\]{2}/.test(rest) || (scheme !== '' && /^[/\\]|[?#@]/.test(rest));
	const path = address || /^[/~.\\]|\\/.test(rest) || (rest.includes('/') && MODEL_FILE.test(rest));
	const clean = (name) => name.replace(/[^A-Za-z0-9._:/@-]/g, '-').slice(0, 100);
	if (!path) return clean(id.replace(/[?#].*$/s, ''));
	const local = address ? rest.replace(/[?#].*$/s, '').replace(/^[/\\]{2}[^/\\]*/, '') : rest;
	const name = local
		.split(/[/\\]/)
		.pop()
		.replace(/[?#].*$/s, '');
	return clean(!name || name.includes('@') ? 'local' : name);
}

const opencodeBucketKey = (provider, c) =>
	bucketKey(Math.floor(c[0] / HOUR_MS) * HOUR_MS, provider, c[6], c[1]);

/**
 * `left` collects, per session, the buckets a message of it moved out of; see dropLeftSessions.
 * @param {Map<string, Set<string>>} left
 */
function countOpenCode(ctx, provider, m, left) {
	if (typeof m.model !== 'string' || !m.model || typeof m.upstream !== 'string') return;
	// Claude Code writes its own transcript of these turns, and the claude source reads it.
	if (m.upstream === 'claude-agent') return;
	const ts = Number(m.ts);
	if (!Number.isFinite(ts) || ts < ctx.cutoffMs) return;

	const model = opencodeModelName(m.model);
	if (!opencodeUpstreams.has(model)) opencodeUpstreams.set(model, m.upstream);
	const t = opencodeTokens(m.tokens, m.separateReasoning);
	const session = shortHash(`opencode:${m.session ?? 'unknown'}`);
	const counted =
		t.input || t.output || t.cacheRead || t.cacheWrite
			? [
					ts,
					tierFor(ctx.resolvePrice(provider, model), t.input + t.cacheRead + t.cacheWrite),
					t.input,
					t.output,
					t.cacheRead,
					t.cacheWrite,
					model,
					m.upstream,
					session
				]
			: null;
	const key = `o:${shortHash(m.id)}`;
	const prev = Array.isArray(ctx.state.seen[key]) ? ctx.state.seen[key] : null;
	if (!prev ? !counted : counted?.every((v, i) => v === prev[i])) return;

	const add = ([at, tier, input, output, cacheRead, cacheWrite, modelAt = model], sign) => {
		addRecord(ctx.state, {
			ts: at,
			provider,
			model: modelAt,
			tier,
			session,
			input: sign * input,
			cacheRead: sign * cacheRead,
			cacheWrite5m: sign * cacheWrite,
			cacheWrite1h: 0,
			output: sign * output
		});
	};
	if (prev) add(prev, -1);
	if (counted) {
		add(counted, 1);
		ctx.state.seen[key] = counted;
	} else delete ctx.state.seen[key];
	const from = prev && opencodeBucketKey(provider, prev);
	if (from && (!counted || opencodeBucketKey(provider, counted) !== from)) {
		if (!left.has(session)) left.set(session, new Set());
		left.get(session).add(from);
	}
}

/**
 * A session leaves the bucket its message left, unless another of its messages is there. Checked
 * once for all messages, after they are counted: a new price tier can move thousands in one run,
 * and each check reads every message in the state.
 * @param {Map<string, Set<string>>} left
 */
function dropLeftSessions(ctx, provider, left) {
	if (!left.size) return;
	for (const [key, v] of Object.entries(ctx.state.seen)) {
		const keys = key.startsWith('o:') && Array.isArray(v) && left.get(v[8]);
		if (keys) keys.delete(opencodeBucketKey(provider, v));
	}
	for (const [session, keys] of left) {
		for (const key of keys) {
			const b = ctx.state.buckets[key];
			if (b) b.sessions = b.sessions.filter((s) => s !== session);
		}
	}
}

async function readOpenCode(paths, ctx, provider) {
	// Usage kept from messages no longer on disk still needs its upstream to be priced.
	for (const [key, v] of Object.entries(ctx.state.seen)) {
		if (key.startsWith('o:') && Array.isArray(v) && !opencodeUpstreams.has(v[6])) {
			if (typeof v[7] === 'string') opencodeUpstreams.set(v[6], v[7]);
		}
	}
	if (!paths.length) return;
	/** @type {Map<string, OpenCodeMessage>} */
	const messages = new Map();
	for (const dir of new Set(paths.map((p) => resolve(p)))) {
		const file = await opencodeDbPath(dir);
		if (file) {
			let db;
			try {
				db = await openSqlite(file);
				if (db) readOpenCodeDb(db, ctx.cutoffMs, messages);
			} catch (err) {
				log(`skipping unreadable OpenCode database: ${err.message}`);
			} finally {
				db?.close();
			}
		}
		await readOpenCodeFiles(dir, ctx.cutoffMs, messages);
	}
	/** @type {Map<string, Set<string>>} */
	const left = new Map();
	for (const m of messages.values()) countOpenCode(ctx, provider, m, left);
	dropLeftSessions(ctx, provider, left);
}

// ---------------------------------------------------------------------------
// Mistral Vibe
//
// Vibe keeps one directory per session (a subagent has its own) under logs/session/unified. Per
// call usage lives only in a journal that Vibe compacts away, so the durable record is the
// session's running total, `tokenUsage`. Each run books how much a total grew since the last one.

/** @typedef {{ id: string, root: string, model: string, updatedAt: number, uncached: number, cached: number, output: number }} VibeSession */

const VIBE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const VIBE_STATE_FILE = /^[A-Za-z0-9_-]+\.json$/;
const VIBE_JOURNAL = /^journal\/\d{16}\.jsonl$/;
const VIBE_MAX_TOKENS = 1e15;

async function readJsonFile(path) {
	try {
		return parseJson(await readFile(path, 'utf8'));
	} catch {
		return null;
	}
}

/** The session object inside a journal record that carries one, else undefined. */
function vibeJournalSession(rec) {
	if (rec?.type === 'projection_advanced') return rec.payload?.snapshot?.session;
	if (rec?.type !== 'projection_delta' || !Array.isArray(rec.payload?.delta)) return;
	return rec.payload.delta.findLast(
		(op) => op?.op === 'set_envelope' && isObject(op.state?.session)
	)?.state.session;
}

/**
 * @param {string} dir
 * @param {string} id
 * @returns {Promise<VibeSession | null>}
 */
async function readVibeSession(dir, id) {
	const generation = (await readJsonFile(join(dir, 'CURRENT')))?.generation;
	if (typeof generation !== 'string' || !/^\d{16}$/.test(generation)) return null;
	const genDir = join(dir, 'generations', generation);
	const manifest = await readJsonFile(join(genDir, 'manifest.json'));
	const stateFile = (entry, fallback) =>
		typeof entry?.path === 'string' && VIBE_STATE_FILE.test(entry.path) ? entry.path : fallback;
	const projectionFile = stateFile(manifest?.projection_state);
	if (!projectionFile) return null;
	let session = (await readJsonFile(join(genDir, projectionFile)))?.snapshot?.session;
	if (!isObject(session)) return null;

	const journalFile = manifest.recovery_journal_segment?.path;
	if (typeof journalFile === 'string' && VIBE_JOURNAL.test(journalFile)) {
		const text = await readFile(join(dir, journalFile), 'utf8').catch(() => '');
		// The last line is dropped: Vibe may still be writing it.
		const lines = text.split('\n');
		lines.pop();
		for (const line of lines) {
			if (!line.includes('"tokenUsage"')) continue;
			const newer = vibeJournalSession(parseJson(line));
			if (isObject(newer) && isObject(newer.tokenUsage)) session = newer;
		}
	}

	const usage = session.tokenUsage;
	const updatedAt = session.updatedAt;
	if (!isObject(usage) || !plausibleTime(updatedAt) || updatedAt > Date.now() + DAY_MS) return null;
	const counts = [usage.inputTokens, usage.cachedInputTokens ?? 0, usage.outputTokens];
	if (!counts.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= VIBE_MAX_TOKENS)) return null;
	const [input, cachedInput, output] = counts;
	const cached = Math.min(cachedInput, input);

	const runtimeFile = stateFile(manifest.runtime_state, 'runtime-state.json');
	const runtime = await readJsonFile(join(genDir, runtimeFile));
	const meta = await readJsonFile(join(dir, 'meta.json'));
	const metadata = runtime?.session_metadata;
	const catalogue = metadata?.completion_catalogue;
	// Vibe can switch a session's selected model back to its default without a new turn, while the
	// completion catalogue keeps the model it last ran.
	const model = [
		(typeof catalogue === 'string' ? parseJson(catalogue) : catalogue)?.model,
		meta?.config?.active_model,
		metadata?.active_model
	]
		.map(nonEmpty)
		.find(Boolean);
	const root = [metadata?.root_session_id, session.rootSessionId].find(
		(r) => typeof r === 'string' && r
	);
	return {
		id,
		root: root ?? id,
		model: localModelName(model ?? 'unknown'),
		updatedAt,
		uncached: input - cached,
		cached,
		output
	};
}

const vibeTotal = (s) => s.uncached + s.cached + s.output;

/**
 * Reads every store in one call, so a session found in two of them counts once, at its larger
 * total. Its counted totals live in `state.vibe`, which pruneState and --reset leave alone: a
 * session resumed after the window, or rebuilt in a later hour, would otherwise count again.
 */
async function readVibe(paths, ctx, provider) {
	if (!paths.length) return;
	/** @type {Map<string, VibeSession>} */
	const sessions = new Map();
	for (const dir of new Set(paths.map((p) => resolve(p)))) {
		for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
			if (!entry.isDirectory() || !VIBE_ID.test(entry.name)) continue;
			const s = await readVibeSession(join(dir, entry.name), entry.name).catch(() => null);
			const held = sessions.get(entry.name);
			if (s && (!held || vibeTotal(s) > vibeTotal(held))) sessions.set(entry.name, s);
		}
	}
	const counted = (ctx.state.vibe ??= {});
	const onDisk = new Set();
	for (const s of sessions.values()) {
		const key = shortHash(s.id);
		onDisk.add(key);
		const prev = counted[key] ?? [s.updatedAt, 0, 0, 0];
		if (s.updatedAt < ctx.cutoffMs && !counted[key]) continue;
		const now = [s.uncached, s.cached, s.output];
		const [input, cacheRead, output] = now.map((n, i) => Math.max(0, n - prev[i + 1]));
		counted[key] = [Math.max(prev[0], s.updatedAt), ...now.map((n, i) => Math.max(n, prev[i + 1]))];
		if (s.updatedAt >= ctx.cutoffMs && (input || cacheRead || output)) {
			addRecord(ctx.state, {
				ts: s.updatedAt,
				provider,
				model: s.model,
				tier: 0,
				session: shortHash(`mistral:${s.root}`),
				input,
				cacheRead,
				cacheWrite5m: 0,
				cacheWrite1h: 0,
				output
			});
		}
	}
	for (const [key, [updatedAt]] of Object.entries(counted)) {
		if (!onDisk.has(key) && updatedAt < ctx.cutoffMs) delete counted[key];
	}
}

/**
 * @typedef {{ state: State, resolvePrice: (provider: string, model: string) => any, cutoffMs: number, codexRefusals: number[], antigravityRefusals: { ts: number, resetsAtMs: number, account?: string }[], seenPaths: Set<string>, filesRead: number, parsedBytes: number }} ReadContext
 * @typedef {{
 *   paths: string[],
 *   envPaths: () => string[],
 *   read: (paths: string[], ctx: ReadContext, provider: string) => Promise<void>,
 *   priceKeys: (model: string) => string[]
 * }} Source
 */

/**
 * Every agent the collector reads, keyed by the provider id its rows carry. Each id must also be
 * in PROVIDERS in src/schema.ts, or the server rejects the snapshot.
 *
 * - `paths`: where its data lives by default.
 * - `envPaths`: where env-var overrides point. Called after the env file is loaded.
 * - `read`: adds the usage under the paths it is given with addRecord. scan calls it with
 *   `paths`, and once every source has read those, with `envPaths`, so a file two sources reach
 *   goes to the one it is a default of. `jsonlReader` reads append-only JSONL by byte offset.
 *   Any other reader (a SQLite file through openSqlite, a JSON file rewritten in place) reads its
 *   data whole on every run and skips what it counted before through `state.seen`, keyed with a
 *   provider prefix and valued with the record's timestamp so pruneState can drop it.
 * - `priceKeys`: the LiteLLM keys to try for a model, in order.
 *
 * @type {Record<string, Source>}
 */
const SOURCES = {
	claude: {
		paths: [join(HOME, '.claude', 'projects'), join(HOME, '.config', 'claude', 'projects')],
		envPaths: claudeEnvPaths,
		read: jsonlReader((ctx) => claudeLineHandler(ctx.state, ctx.resolvePrice, ctx.cutoffMs)),
		priceKeys: litellmKeys('anthropic')
	},
	codex: {
		paths: [join(HOME, '.codex', 'sessions'), join(HOME, '.codex', 'archived_sessions')],
		envPaths: () => [
			...fromEnv('CODEX_HOME', 'sessions'),
			...fromEnv('CODEX_HOME', 'archived_sessions')
		],
		read: jsonlReader((ctx, file, path) =>
			codexLineHandler(
				ctx.state,
				file,
				ctx.resolvePrice,
				ctx.cutoffMs,
				path.match(/([0-9a-f-]{36})\.jsonl$/)?.[1] ?? path,
				ctx.codexRefusals
			)
		),
		priceKeys: litellmKeys('openai')
	},
	pi: {
		paths: [join(HOME, '.pi', 'agent', 'sessions')],
		envPaths: piEnvPaths,
		read: jsonlReader((ctx, file, path) =>
			piLineHandler(ctx.state, file, path, ctx.resolvePrice, ctx.cutoffMs)
		),
		// pi logs each backend's own model id. OpenRouter's carry a vendor and dotted versions
		// (`anthropic/claude-sonnet-4.5`) that LiteLLM may only know as `claude-sonnet-4-5`.
		priceKeys: (model) => {
			const bare = model.replace(/^[^/]+\//, '');
			return [
				...new Set(
					[model, bare, bare.replace(/(\d)\.(\d)/g, '$1-$2')].flatMap((m) =>
						PI_PRICE_PREFIXES.flatMap((p) => litellmKeys(p)(m))
					)
				)
			];
		}
	},
	grok: {
		paths: [join(HOME, '.grok', 'sessions')],
		envPaths: () => fromEnv('GROK_HOME', 'sessions'),
		read: jsonlReader(
			(ctx, _file, path) => grokLineHandler(ctx.state, ctx.cutoffMs, path),
			(dir) => walk(dir, (name) => name === 'updates.jsonl')
		),
		// Grok Build logs `grok-4.5-build`; LiteLLM prices it as `xai/grok-4.5`.
		priceKeys: (model) =>
			[model, model.replace(/-build$/, '')].flatMap((base) => [base, `xai/${base}`])
	},
	copilot: {
		paths: [join(HOME, '.copilot', 'session-state')],
		envPaths: () => fromEnv('COPILOT_HOME', 'session-state'),
		read: jsonlReader(
			(ctx, file, path) =>
				copilotLineHandler(
					ctx.state,
					file,
					ctx.resolvePrice,
					ctx.cutoffMs,
					basename(dirname(path))
				),
			sessionEvents
		),
		priceKeys: (model) => {
			const claude = model.startsWith('claude-');
			const name = claude ? model.replace(/(\d)\.(\d)/g, '$1-$2') : model;
			const prefix = claude ? 'anthropic' : model.startsWith('gemini-') ? 'gemini' : 'openai';
			return [...new Set([...litellmKeys(prefix)(name), `github_copilot/${model}`])];
		}
	},
	antigravity: {
		paths: [
			...ANTIGRAVITY_ROOTS.map((root) => join(HOME, root, 'conversations')),
			...t3AntigravityDirs(join(HOME, '.t3'))
		],
		envPaths: antigravityEnvDirs,
		read: readAntigravity,
		priceKeys: antigravityPriceKeys
	},
	gemini: {
		paths: [join(HOME, '.gemini', 'tmp')],
		envPaths: () => envDirs('GEMINI_DATA_DIR'),
		read: readGemini,
		priceKeys: (model) => [
			...['gemini', 'vertex_ai', 'openrouter/google'].map((p) => `${p}/${model}`),
			model
		]
	},
	opencode: {
		// Its default dir depends on XDG_DATA_HOME and, as in ccusage, OPENCODE_DATA_DIR
		// (comma-separated) replaces it, so both come from envPaths. No other source reads these files.
		paths: [],
		envPaths: () => {
			if (process.env.OPENCODE_DATA_DIR !== undefined) return envDirs('OPENCODE_DATA_DIR');
			const xdg = process.env.XDG_DATA_HOME;
			return [join(xdg && isAbsolute(xdg) ? xdg : join(HOME, '.local', 'share'), 'opencode')];
		},
		read: readOpenCode,
		priceKeys: opencodePriceKeys
	},
	mistral: {
		// readVibe needs every store in one call, so the default comes from envPaths too.
		paths: [],
		envPaths: () => [
			join(HOME, '.vibe', 'logs', 'session', 'unified'),
			...fromEnv('VIBE_HOME', 'logs', 'session', 'unified')
		],
		read: readVibe,
		priceKeys: (model) => [`mistral/${model}`, model]
	}
};

/** @param {[string, Source][]} sources */
async function scan(state, resolvePrice, cutoffMs, sources, polled) {
	/** @type {ReadContext} */
	const ctx = {
		state,
		resolvePrice,
		cutoffMs,
		codexRefusals: [],
		antigravityRefusals: [],
		seenPaths: new Set(),
		filesRead: 0,
		parsedBytes: 0
	};
	for (const [provider, source] of sources) await source.read(source.paths, ctx, provider);
	for (const [provider, source] of sources) await source.read(source.envPaths(), ctx, provider);
	// After every file: a full reading of the refused window can come later in the logs.
	for (const ts of ctx.codexRefusals) codexRefusal(state, ts, polled);
	for (const refusal of ctx.antigravityRefusals) antigravityRefusal(state, refusal);
	for (const path of Object.keys(state.files)) {
		if (!ctx.seenPaths.has(path)) delete state.files[path];
	}
	delete state.rescan;
	log(
		`read ${ctx.filesRead} changed file(s), ${(ctx.parsedBytes / 1e6).toFixed(1)} MB of new log data`
	);
}

// ---------------------------------------------------------------------------
// Snapshot

const round = (n, d = 6) => Math.round(n * 10 ** d) / 10 ** d;

const PRIVATE_PATH = /(^|[^a-z])arn:|:\/\/|^\/|(^|\/)projects\/|^[^/]*\.[a-z]{2,}(:\d+)?\//i;

// A model name can be a cloud resource id or gateway URL, which may carry an account id, so only
// its last segment leaves the machine. Applied here so it covers every provider and names already
// in saved state. The server has the same rule in src/model-name.ts.
function publicModelName(model) {
	if (!PRIVATE_PATH.test(model)) return model;
	const last = model.split(/[?#]/)[0].split('/').filter(Boolean).at(-1) ?? '';
	return (/(^|[^a-z])arn:/i.test(last) ? last.split(':').at(-1) : last) || 'unknown';
}

/**
 * @param {Record<string, Bucket>} buckets
 * @param {(b: Bucket, provider: string, model: string, tier: number) => Cost} costFor
 * @param {{ deviceId: string, pricingSource: string, providers: string[], nowMs: number, coverageStartMs: number, limits?: Record<string, Limit> }} meta
 *   `providers` names the session counts the snapshot carries.
 */
function buildSnapshot(
	buckets,
	costFor,
	{ deviceId, pricingSource, providers, nowMs, coverageStartMs, limits: windows = {} }
) {
	const hourlyCutoff = Math.floor((nowMs - HOURLY_DAYS * DAY_MS) / DAY_MS) * DAY_MS;
	/** @type {Map<string, any>} */
	const rows = new Map();
	for (const [key, b] of Object.entries(buckets)) {
		const [hourStr, provider, rawModel, tierStr] = key.split('|');
		const model = publicModelName(rawModel);
		const hourMs = Number(hourStr);
		if (hourMs < coverageStartMs) continue;
		const daily = hourMs < hourlyCutoff;
		const start = daily ? Math.floor(hourMs / DAY_MS) * DAY_MS : hourMs;
		const rowKey = `${start}|${daily ? 'd' : 'h'}|${provider}|${model}`;
		const c = costFor(b, provider, rawModel, Number(tierStr));
		let row = rows.get(rowKey);
		if (!row) {
			row = {
				hour: new Date(start).toISOString(),
				...(daily ? { granularity: 'day' } : {}),
				provider,
				model,
				sessionSet: new Set(),
				inputTokens: 0,
				cacheReadTokens: 0,
				cacheWrite5mTokens: 0,
				cacheWrite1hTokens: 0,
				outputTokens: 0,
				costUsd: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
				cacheSavingsUsd: 0
			};
			rows.set(rowKey, row);
		}
		for (const s of b.sessions) row.sessionSet.add(s);
		row.inputTokens += b.input;
		row.cacheReadTokens += b.cacheRead;
		row.cacheWrite5mTokens += b.cacheWrite5m;
		row.cacheWrite1hTokens += b.cacheWrite1h;
		row.outputTokens += b.output;
		row.costUsd.input += c.input;
		row.costUsd.cacheRead += c.cacheRead;
		row.costUsd.cacheWrite += c.cacheWrite;
		row.costUsd.output += c.output;
		row.cacheSavingsUsd += c.savings;
	}

	const hourly = [...rows.values()]
		.sort((a, b) => a.hour.localeCompare(b.hour) || a.model.localeCompare(b.model))
		.map(({ sessionSet, costUsd, cacheSavingsUsd, ...row }) => ({
			hour: row.hour,
			...(row.granularity ? { granularity: row.granularity } : {}),
			provider: row.provider,
			model: row.model,
			sessions: sessionSet.size,
			inputTokens: row.inputTokens,
			cacheReadTokens: row.cacheReadTokens,
			cacheWrite5mTokens: row.cacheWrite5mTokens,
			cacheWrite1hTokens: row.cacheWrite1hTokens,
			outputTokens: row.outputTokens,
			costUsd: {
				input: round(costUsd.input),
				cacheRead: round(costUsd.cacheRead),
				cacheWrite: round(costUsd.cacheWrite),
				output: round(costUsd.output)
			},
			cacheSavingsUsd: round(cacheSavingsUsd)
		}));

	// Distinct sessions per range, per provider. Session ids never leave the machine.
	const ranges = { '24h': DAY_MS, '7d': 7 * DAY_MS, '30d': 30 * DAY_MS, '90d': 90 * DAY_MS };
	const currentHour = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
	const sessionCounts = {};
	const all = new Set();
	for (const [name, span] of Object.entries(ranges)) {
		const from = currentHour + HOUR_MS - span;
		const sets = Object.fromEntries(providers.map((p) => [p, new Set()]));
		for (const [key, b] of Object.entries(buckets)) {
			const [hourStr, provider] = key.split('|');
			const h = Number(hourStr);
			if (h < from || h < coverageStartMs) continue;
			for (const s of b.sessions) sets[provider]?.add(s);
		}
		const counts = Object.fromEntries(providers.map((p) => [p, sets[p].size]));
		sessionCounts[name] = { ...counts, all: Object.values(counts).reduce((a, n) => a + n, 0) };
	}
	for (const [key, b] of Object.entries(buckets)) {
		if (Number(key.split('|')[0]) >= coverageStartMs) for (const s of b.sessions) all.add(s);
	}

	// The 24h count is only for the local --summary; published ranges are day-granular.
	const { '24h': sessions24h, ...publicCounts } = sessionCounts;
	const snapshot = {
		schemaVersion: SCHEMA_VERSION,
		deviceId,
		generatedAt: new Date(nowMs).toISOString(),
		coverageStart: new Date(coverageStartMs).toISOString(),
		pricingSource,
		hourly,
		sessionsTotal: all.size,
		sessionCounts: publicCounts
	};
	// A window never used carries nothing; older versions stored an idle window's placeholder
	// from every poll.
	const limits = Object.values(windows)
		.filter((w) => Date.parse(w.resetsAt) >= coverageStartMs && (w.peakPercent > 0 || w.hitAt))
		.sort(
			(a, b) =>
				a.resetsAt.localeCompare(b.resetsAt) ||
				a.provider.localeCompare(b.provider) ||
				a.window.localeCompare(b.window) ||
				(a.account ?? '').localeCompare(b.account ?? '')
		)
		.slice(-MAX_LIMIT_WINDOWS);
	if (limits.length) snapshot.limits = limits;
	return { snapshot, sessions24h };
}

// Local only (never posted), so hit times may be shown to the minute.
function limitLines(snapshot, nowMs) {
	const from = nowMs - 7 * DAY_MS;
	const hits = new Map();
	for (const w of snapshot.limits ?? []) {
		if (!w.hitAt || Date.parse(w.hitAt) < from) continue;
		const key = `${w.provider} ${w.window}`;
		hits.set(key, [...(hits.get(key) ?? []), w.hitAt.slice(0, 16).replace('T', ' ')]);
	}
	if (!hits.size) return [];
	return [
		'Limits hit, last 7 days (UTC)',
		...[...hits].map(
			([key, times]) => `  ${key.padEnd(24)} ${times.length}x  last ${times.sort().at(-1)}`
		)
	];
}

function printSummary(snapshot, sessions24h, nowMs) {
	const from = Math.floor(nowMs / HOUR_MS) * HOUR_MS + HOUR_MS - DAY_MS;
	const byModel = new Map();
	let total = 0;
	let tokens = 0;
	let savings = 0;
	const byType = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
	for (const r of snapshot.hourly) {
		if (r.granularity === 'day' || Date.parse(r.hour) < from) continue;
		const c = r.costUsd.input + r.costUsd.cacheRead + r.costUsd.cacheWrite + r.costUsd.output;
		const t =
			r.inputTokens +
			r.cacheReadTokens +
			r.cacheWrite5mTokens +
			r.cacheWrite1hTokens +
			r.outputTokens;
		total += c;
		tokens += t;
		savings += r.cacheSavingsUsd;
		for (const k of Object.keys(byType)) byType[k] += r.costUsd[k];
		const m = byModel.get(r.model) ?? { cost: 0, tokens: 0 };
		m.cost += c;
		m.tokens += t;
		byModel.set(r.model, m);
	}
	const usd = (n) => `$${n.toFixed(2)}`;
	const lines = [
		`Past 24h on "${snapshot.deviceId || '(no device id)'}" (API-price estimate, ${snapshot.pricingSource})`,
		`  total cost      ${usd(total)}`,
		`  sessions        ${sessions24h.all}`,
		`  tokens          ${(tokens / 1e6).toFixed(2)}M`,
		`  cache savings   ${usd(savings)}`,
		`  by type         input ${usd(byType.input)} · cache read ${usd(byType.cacheRead)} · cache write ${usd(byType.cacheWrite)} · output ${usd(byType.output)}`,
		...[...byModel.entries()]
			.sort((a, b) => b[1].cost - a[1].cost)
			.map(
				([m, v]) =>
					`  ${m.padEnd(28)} ${usd(v.cost).padStart(10)}  ${(v.tokens / 1e6).toFixed(1)}M tok`
			),
		...limitLines(snapshot, nowMs),
		...(snapshot.pricingSource === 'cursor'
			? []
			: [`Compare with \`bunx ccusage claude daily\` (Claude Code only) for this device.`])
	];
	console.error(lines.join('\n'));
}

// ---------------------------------------------------------------------------
// Cursor
//
// Cursor keeps usage on its servers, per account, so it is read from Cursor's API instead of
// local logs and sent under its own device id: the same account on two machines is one history.

async function cursorRequest(path, bearer, body, headers = {}) {
	const res = await fetch(
		`${localOverride('BIG_SPENDER_CURSOR_API_URL', 'https://api2.cursor.sh')}${path}`,
		{
			method: 'POST',
			headers: {
				authorization: `Bearer ${bearer}`,
				'content-type': 'application/json',
				...headers
			},
			body: JSON.stringify(body),
			// Never forward the key or token to another host.
			redirect: 'error',
			signal: AbortSignal.timeout(30_000)
		}
	);
	if (!res.ok) {
		const hint =
			res.status === 401 || res.status === 403 ? '; check BIG_SPENDER_CURSOR_API_KEY' : '';
		throw new Error(`Cursor ${path} answered HTTP ${res.status}${hint}`);
	}
	const json = await res.json().catch(() => null);
	if (!json || typeof json !== 'object' || Array.isArray(json)) {
		throw new Error(`Cursor ${path} answered with something other than a JSON object`);
	}
	return json;
}

/** Trades a Cursor user API key for the short-lived access token its dashboard RPCs accept. */
async function cursorAccessToken(apiKey) {
	const { accessToken } = await cursorRequest('/auth/exchange_user_api_key', apiKey, {});
	if (typeof accessToken !== 'string' || !accessToken) {
		throw new Error('Cursor did not return an access token for BIG_SPENDER_CURSOR_API_KEY');
	}
	assertHeaderSafe(accessToken, "Cursor's access token");
	return accessToken;
}

/** The first page of the usage events with fromMs <= timestamp < toMs, as Cursor answers it. */
async function cursorPage(token, fromMs, toMs, pageSize) {
	const body = await cursorRequest(
		'/aiserver.v1.DashboardService/GetFilteredUsageEvents',
		token,
		{ page: 1, pageSize, startDate: String(fromMs), endDate: String(toMs - 1) },
		{ 'connect-protocol-version': '1' }
	);
	// A failed call can still answer 200, with an error body that would read as an empty window.
	if ('error' in body || 'code' in body || 'message' in body) {
		throw new Error('Cursor answered with an error instead of usage events');
	}
	return body;
}

/**
 * Raw usage events with fromMs <= timestamp < toMs. Cursor gives events no unique id and its pages
 * can overlap, so instead of paging, a window holding more than one page is split in two.
 */
async function cursorEvents(token, fromMs, toMs) {
	const body = await cursorPage(token, fromMs, toMs, CURSOR_PAGE_SIZE);
	// Connect leaves out empty fields, so a window without events answers {}.
	const total = Number(body.totalUsageEventsCount ?? 0);
	const events = body.usageEventsDisplay ?? [];
	if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(events)) {
		throw new Error('Cursor answered with a usage page in an unexpected shape');
	}
	let inside;
	if (total > CURSOR_PAGE_SIZE) {
		if (toMs - fromMs < 2)
			throw new Error(`Cursor listed ${total} usage events in one millisecond`);
		const mid = fromMs + Math.floor((toMs - fromMs) / 2);
		inside = [
			...(await cursorEvents(token, fromMs, mid)),
			...(await cursorEvents(token, mid, toMs))
		];
	} else {
		inside = events.filter((e) => {
			const ts = Number(e?.timestamp);
			return ts >= fromMs && ts < toMs;
		});
	}
	// Posting a short window would replace complete days on the server with partial ones. Events
	// that arrive while the halves are read can make a split window longer, never shorter.
	if (inside.length < total || (total <= CURSOR_PAGE_SIZE && inside.length !== total)) {
		throw new Error(
			`Cursor counted ${total} usage events in a window but returned ${inside.length} inside it`
		);
	}
	return inside;
}

const cursorCount = (v) => num(typeof v === 'string' ? Number(v) : v);

/** Cursor model names are free text ("Premium (Codex 5.3)"); the server accepts only slugs. */
const cursorModel = (name) =>
	String(name ?? '')
		.toLowerCase()
		.replace(/[^a-z0-9._:@-]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 100) || 'unknown';

/**
 * One usage event as tokens and Cursor's own price, or null for events without token counts:
 * Cursor billed per request before mid-2025, and some free-credit events report no tokens.
 */
function parseCursorEvent(raw) {
	const u = raw?.tokenUsage;
	if (!u || typeof u !== 'object') return null;
	const ts = Number(raw.timestamp);
	const t = {
		input: cursorCount(u.inputTokens),
		cacheRead: cursorCount(u.cacheReadTokens),
		cacheWrite: cursorCount(u.cacheWriteTokens),
		output: cursorCount(u.outputTokens)
	};
	if (!Number.isFinite(ts) || t.input + t.cacheRead + t.cacheWrite + t.output === 0) return null;
	const conversation = typeof raw.conversationId === 'string' ? raw.conversationId : '';
	return {
		ts,
		model: cursorModel(raw.model),
		session: conversation && conversation !== 'null' ? shortHash(`cursor:${conversation}`) : null,
		...t,
		usd: cursorCount(u.totalCents) / 100
	};
}

// Cursor reports one price per event. It is split over the token types in these proportions
// (typical API price ratios) so the cost-by-type breakdown has something to show; the total is
// always Cursor's.
const CURSOR_PRICE_RATIO = { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 };

/** @returns {Record<string, Bucket>} */
function cursorBuckets(events) {
	/** @type {Record<string, Bucket>} */
	const buckets = {};
	const w = CURSOR_PRICE_RATIO;
	for (const e of events) {
		const key = bucketKey(Math.floor(e.ts / HOUR_MS) * HOUR_MS, 'cursor', e.model, 0);
		const b = (buckets[key] ??= {
			input: 0,
			cacheRead: 0,
			cacheWrite5m: 0,
			cacheWrite1h: 0,
			output: 0,
			sessions: [],
			cost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, savings: 0 }
		});
		b.input += e.input;
		b.cacheRead += e.cacheRead;
		b.cacheWrite5m += e.cacheWrite;
		b.output += e.output;
		if (e.session && !b.sessions.includes(e.session)) b.sessions.push(e.session);
		const unit =
			e.usd /
			(e.input * w.input +
				e.cacheRead * w.cacheRead +
				e.cacheWrite * w.cacheWrite +
				e.output * w.output);
		b.cost.input += e.input * w.input * unit;
		b.cost.cacheRead += e.cacheRead * w.cacheRead * unit;
		b.cost.cacheWrite += e.cacheWrite * w.cacheWrite * unit;
		b.cost.output += e.output * w.output * unit;
		b.cost.savings += e.cacheRead * (w.input - w.cacheRead) * unit;
	}
	return buckets;
}

/** The first day the read after one at `readAt` asks for again. Whole UTC days, as the server replaces. */
const cursorRereadFrom = (readAt) => (Math.floor(readAt / DAY_MS) - CURSOR_REREAD_DAYS) * DAY_MS;

/**
 * Covers every field, so a kept day changed by anything but keepCursor is never sent. A version
 * that keeps or parses the days differently must change what is hashed, to drop the older ones.
 */
const cursorKeptSum = ({ id, fullAt, readAt, days, buckets }) =>
	shortHash(JSON.stringify([id, fullAt, readAt, days, buckets]));

/**
 * The kept days when this run may build on them, or null when it must read everything. Counting
 * from the last read's day, not today's, means a day is read once more after the two days that
 * follow it have ended, and a gap between runs leaves no day unread.
 * @param {any} kept @param {string} id @param {number} nowMs
 * @returns {CursorKept | null}
 */
function usableCursorKept(kept, id, nowMs) {
	if (!isObject(kept) || kept.id !== id || kept.sum !== cursorKeptSum(kept)) return null;
	// A read from the future means the clock went back, so its age says nothing.
	if (kept.readAt > nowMs || nowMs - kept.fullAt >= CURSOR_FULL_READ_MS) return null;
	return kept;
}

/**
 * Whether Cursor still counts as many events in the kept days as when they were read. Anything
 * but a clear yes, a failed request included, is a no: the caller then reads everything.
 * @param {CursorKept} kept
 */
async function cursorCountHolds(token, kept, coverageStartMs) {
	const body = await cursorPage(token, coverageStartMs, cursorRereadFrom(kept.readAt), 1).catch(
		() => null
	);
	if (!body) return false;
	// Connect leaves out empty fields, so no events means no count either.
	const none = body.totalUsageEventsCount === undefined && body.usageEventsDisplay === undefined;
	const total = none ? 0 : body.totalUsageEventsCount;
	let expected = 0;
	for (const [day, n] of Object.entries(kept.days)) {
		if (Number(day) >= coverageStartMs) expected += n;
	}
	return String(total) === String(expected);
}

/**
 * What the next run needs from this read: the days it will not ask for again, and how many
 * events Cursor listed on each, with those that carry no tokens.
 * @param {Record<string, Bucket>} buckets
 * @param {Record<string, number>} days
 * @param {{ id: string, fullAt: number, nowMs: number, coverageStartMs: number }} read
 * @returns {CursorKept}
 */
function keepCursor(buckets, days, { id, fullAt, nowMs, coverageStartMs }) {
	const before = cursorRereadFrom(nowMs);
	const closed = (record) =>
		Object.fromEntries(
			Object.entries(record).filter(([key]) => {
				const ms = Number(key.split('|')[0]);
				return ms >= coverageStartMs && ms < before;
			})
		);
	const kept = { id, fullAt, readAt: nowMs, days: closed(days), buckets: closed(buckets) };
	return { ...kept, sum: cursorKeptSum(kept) };
}

/**
 * The Cursor account's snapshot. Until a backfill has been posted it covers all history;
 * after that the same 90 days as the device snapshot, since the server keeps older days. With
 * usable kept days, and as many events in them as before, only the days after them are read.
 * `keep` is what to store for the next run: nothing for an account whose 90 days fit in one page,
 * because one request reads them all.
 * @param {string} apiKey
 * @param {{ id: string, backfill: boolean, kept: unknown, nowMs: number, coverageStartMs: number }} opts
 */
async function cursorSnapshot(apiKey, { id, backfill, kept: stored, nowMs, coverageStartMs }) {
	let kept = backfill ? null : usableCursorKept(stored, id, nowMs);
	const token = await cursorAccessToken(apiKey);
	if (kept && !(await cursorCountHolds(token, kept, coverageStartMs))) {
		log('older Cursor usage changed or could not be checked; reading all 90 days again');
		kept = null;
	}
	const fromMs = kept
		? cursorRereadFrom(kept.readAt)
		: backfill
			? CURSOR_EARLIEST_MS
			: coverageStartMs;
	const raw = await cursorEvents(token, fromMs, nowMs + 1);
	const events = raw.map(parseCursorEvent).filter((e) => e !== null);
	let firstMs = coverageStartMs;
	for (const e of events) firstMs = Math.min(firstMs, Math.floor(e.ts / DAY_MS) * DAY_MS);
	const buckets = { ...kept?.buckets, ...cursorBuckets(events) };
	const built = buildSnapshot(buckets, (b) => b.cost, {
		deviceId: CURSOR_DEVICE_ID,
		pricingSource: 'cursor',
		providers: ['claude', 'codex', 'cursor'],
		nowMs,
		coverageStartMs: firstMs
	});
	/** @type {Record<string, number>} */
	const days = { ...kept?.days };
	let listed = 0;
	for (const e of raw) {
		const day = Math.floor(Number(e.timestamp) / DAY_MS) * DAY_MS;
		if (day < coverageStartMs) continue;
		days[day] = (days[day] ?? 0) + 1;
		listed++;
	}
	const keep =
		kept || listed > CURSOR_PAGE_SIZE
			? keepCursor(buckets, days, { id, fullAt: kept?.fullAt ?? nowMs, nowMs, coverageStartMs })
			: undefined;
	return { ...built, keep };
}

// ---------------------------------------------------------------------------
// Upload

// fetch quotes the whole header in its error for some of these, which would print the secret.
function assertHeaderSafe(secret, name) {
	if (!/^[\x21-\x7e]+$/.test(secret)) {
		throw new Error(
			`${name} contains characters that are not allowed in an HTTP header; check it for spaces or a stray newline`
		);
	}
}

// The 422s an older server sends: its strict schema names the key it doesn't know. Any other
// limits error is a real bug and must not silently drop the windows.
const OLD_SERVER_422 = /Unrecognized key.{0,20}limits/;
const NO_ACCOUNTS_422 = /limits\.\d+: Unrecognized key.{0,5}account/;

async function post(snapshot) {
	try {
		return await postOnce(snapshot);
	} catch (err) {
		if (err.status !== 422 || !snapshot.limits) throw err;
		if (NO_ACCOUNTS_422.test(err.message) && snapshot.limits.some((w) => 'account' in w)) {
			log('warning: the server is too old to tell accounts apart; sending limits without them');
			return await post({ ...snapshot, limits: snapshot.limits.map(({ account, ...w }) => w) });
		}
		if (!OLD_SERVER_422.test(err.message)) throw err;
		log('warning: the server is too old to store limit data; sending usage without it');
		const { limits, ...usageOnly } = snapshot;
		return await postOnce(usageOnly);
	}
}

async function postOnce(snapshot) {
	const { url, token } = delivery;
	if (!url || !token) {
		throw new Error('BIG_SPENDER_INGEST_URL and BIG_SPENDER_INGEST_TOKEN must be set');
	}
	assertHeaderSafe(token, 'the ingest token');
	const body = gzipSync(JSON.stringify(snapshot));
	let lastErr;
	for (let attempt = 1; attempt <= POST_ATTEMPTS; attempt++) {
		try {
			const res = await fetch(url, {
				method: 'POST',
				headers: {
					authorization: `Bearer ${token}`,
					'content-type': 'application/json',
					'content-encoding': 'gzip'
				},
				body,
				signal: AbortSignal.timeout(30_000)
			});
			const reply = await res.text();
			const text = reply.slice(0, 300);
			if (res.ok) {
				log(
					`posted ${snapshot.hourly.length} rows for "${snapshot.deviceId}" (${body.length} bytes gzipped): ${text}`
				);
				return parseJson(reply)?.result;
			}
			lastErr = Object.assign(new Error(`HTTP ${res.status}: ${text}`), { status: res.status });
			// Client errors other than rate limiting won't fix themselves.
			if (res.status >= 400 && res.status < 500 && res.status !== 429) break;
		} catch (err) {
			lastErr = err;
		}
		if (attempt < POST_ATTEMPTS) {
			const wait = 2 ** attempt * 1000;
			log(`POST failed (${lastErr.message}); retrying in ${wait / 1000}s`);
			await new Promise((r) => setTimeout(r, wait));
		}
	}
	throw lastErr;
}

// One file per device per UTC day, rewritten each run, so a day costs one small file. Renamed
// into place because `big-spender report` may be reading the folder. A backfill is sent only once,
// so it gets a file that later runs leave alone; its name sorts, and so merges, before the day's.
async function writeInbox(snapshot, backfill) {
	const dir = join(delivery.dir, 'inbox', snapshot.deviceId);
	const file = join(
		dir,
		`${snapshot.generatedAt.slice(0, 10)}${backfill ? '-backfill' : ''}.json.gz`
	);
	await mkdir(dir, { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	await writeFile(tmp, gzipSync(JSON.stringify(snapshot)));
	await rename(tmp, file);
	log(`wrote ${snapshot.hourly.length} rows for "${snapshot.deviceId}" to ${file}`);
	return 'stored';
}

const deliver = (snapshot, backfill = false) =>
	delivery.kind === 'local' ? writeInbox(snapshot, backfill) : post(snapshot);

// ---------------------------------------------------------------------------

let delivery;

async function main() {
	loadEnvFile();
	delivery = resolveDelivery();
	const deviceId = setting('DEVICE_ID');
	if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(deviceId)) {
		if (!(DRY_RUN || SUMMARY_ONLY)) {
			throw new Error('BIG_SPENDER_DEVICE_ID must be a lowercase slug like "laptop" or "desktop"');
		}
	}
	if (deviceId === CURSOR_DEVICE_ID) {
		throw new Error(
			`the device id "${CURSOR_DEVICE_ID}" is reserved for Cursor usage; rename this machine with big-spender install --device <id> --rename`
		);
	}
	const release = await acquireLock();
	if (!release) {
		log('another run is in progress; skipping');
		return;
	}
	try {
		const nowMs = Date.now();
		const coverageStartMs = Math.floor((nowMs - RETENTION_DAYS * DAY_MS) / DAY_MS) * DAY_MS;

		const pricing = await loadPricing();
		const resolvePrice = makePriceResolver(pricing.models);
		const state = await loadState();
		pruneState(state, coverageStartMs);
		const sources = Object.entries(SOURCES);
		const known = new Set(Object.keys(SOURCES));
		const polled = await pollLimits(state, nowMs);
		await scan(state, resolvePrice, coverageStartMs, sources, polled);
		await saveState(state);

		const buckets = Object.fromEntries(
			Object.entries(state.buckets).filter(([key]) => known.has(key.split('|')[1]))
		);
		const used = new Set(Object.keys(buckets).map((k) => k.split('|')[1]));
		const device = buildSnapshot(
			buckets,
			(b, provider, model, tier) => costOf(resolvePrice(provider, model), tier, b),
			{
				deviceId: setting('DEVICE_ID'),
				pricingSource: `litellm@${new Date(pricing.fetchedAt).toISOString().slice(0, 10)}`,
				// Older servers require the claude and codex counts and reject any other key, so another
				// provider's count is sent only once this device has used it.
				providers: [...known].filter((p) => p === 'claude' || p === 'codex' || used.has(p)),
				nowMs,
				coverageStartMs,
				limits: state.limits
			}
		);
		if (SUMMARY_ONLY) {
			printSummary(device.snapshot, device.sessions24h, nowMs);
			return;
		}

		// A Cursor failure is held until this device's snapshot is posted, so it never blocks it.
		const cursorKey = (process.env.BIG_SPENDER_CURSOR_API_KEY ?? '').trim();
		const backfillId = shortHash(
			`${delivery.kind === 'local' ? delivery.dir : delivery.url}\n${cursorKey}`
		);
		const backfill = !(state.cursorBackfills ?? []).includes(backfillId);
		let cursor = null;
		let cursorError = null;
		if (cursorKey) {
			try {
				assertHeaderSafe(cursorKey, 'BIG_SPENDER_CURSOR_API_KEY');
				cursor = await cursorSnapshot(cursorKey, {
					id: backfillId,
					backfill,
					kept: state.cursorKept,
					nowMs,
					coverageStartMs
				});
			} catch (err) {
				cursorError = new Error(`Cursor: ${err?.message ?? err}`);
			}
		}

		if (DRY_RUN) {
			for (const built of [device, cursor]) {
				if (!built) continue;
				console.log(JSON.stringify(built.snapshot, null, 2));
				printSummary(built.snapshot, built.sessions24h, nowMs);
			}
			if (cursorError) throw cursorError;
			return;
		}
		if (cursor && (cursor.keep || state.cursorKept)) {
			// Saved before the posts: it records what Cursor answered, not what the server has. Every
			// snapshot carries all 90 days, so the next one makes up for a failed post.
			state.cursorKept = cursor.keep;
			await saveState(state).catch((err) =>
				log(`warning: could not keep the Cursor days for the next run: ${err?.message ?? err}`)
			);
		}
		await deliver(device.snapshot);
		if (cursorError) throw cursorError;
		if (cursor) {
			const result = await deliver(cursor.snapshot, backfill);
			if (backfill && result === 'stored') {
				(state.cursorBackfills ??= []).push(backfillId);
				await saveState(state);
			} else if (result !== 'stored') {
				log(
					`warning: the server kept a newer "${CURSOR_DEVICE_ID}" snapshot (${result}); is Cursor set up on two machines?`
				);
			}
		}
	} finally {
		await release();
	}
}

main().catch((err) => {
	log(`error: ${err?.message ?? err}`);
	process.exit(1);
});
