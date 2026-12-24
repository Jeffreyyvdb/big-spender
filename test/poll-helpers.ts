import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, seedPricing, type Sandbox } from './helpers.ts';

export const COLLECTOR = fileURLToPath(new URL('../src/collector.mjs', import.meta.url));

export const HOUR = 3_600_000;

export const NEXT_HOUR = Math.floor(Date.now() / HOUR) * HOUR + HOUR;

export const iso = (ms: number) => new Date(ms).toISOString();

export type Seen = { path: string; headers: IncomingHttpHeaders };

export type Reply = { status: number; body: unknown };

export type Stub = { claude: Reply; codex: Reply; agDaily: Reply; agProd: Reply };

/** Both usage endpoints on one loopback server; each test sets what they answer. */
export async function withUsageApi(fn: (api: Stub, seen: Seen[], url: string) => Promise<void>) {
	const ok = () => ({ status: 200, body: {} });
	const api: Stub = { claude: ok(), codex: ok(), agDaily: ok(), agProd: ok() };
	const seen: Seen[] = [];
	const server = createServer((req, res) => {
		seen.push({ path: String(req.url), headers: req.headers });
		const route = /^\/(claude|codex|agDaily|agProd)/.exec(String(req.url))?.[1] as keyof Stub;
		const reply = api[route] ?? api.codex;
		res.writeHead(reply.status, { 'content-type': 'application/json' });
		res.end(JSON.stringify(reply.body));
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	try {
		await fn(api, seen, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
	} finally {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
}

export const CLAUDE_TOKEN = 'claude-secret-token';

export async function writeClaudeLogin(box: Sandbox, oauth: Record<string, unknown> | null) {
	await mkdir(join(box.home, '.claude'), { recursive: true });
	const login = oauth === null ? {} : { claudeAiOauth: oauth };
	await writeFile(join(box.home, '.claude', '.credentials.json'), JSON.stringify(login));
}

export const validClaude = (extra: Record<string, unknown> = {}) => ({
	accessToken: CLAUDE_TOKEN,
	refreshToken: 'claude-refresh-secret',
	expiresAt: Date.now() + HOUR,
	...extra
});

export const INGEST_TOKEN = 'ingest-token-for-tests';

export async function collect(
	box: Sandbox,
	url: string,
	extra: Record<string, string> = {},
	cwd?: string
) {
	await seedPricing(join(box.env.XDG_CACHE_HOME, 'big-spender'));
	const res = await run(
		COLLECTOR,
		['--dry-run'],
		{
			...box.env,
			BIG_SPENDER_DEVICE_ID: 'laptop',
			BIG_SPENDER_INGEST_TOKEN: INGEST_TOKEN,
			BIG_SPENDER_CLAUDE_USAGE_URL: `${url}/claude`,
			BIG_SPENDER_CODEX_USAGE_URL: `${url}/codex`,
			BIG_SPENDER_ANTIGRAVITY_DAILY_URL: `${url}/agDaily`,
			BIG_SPENDER_ANTIGRAVITY_USAGE_URL: `${url}/agProd`,
			...extra
		},
		cwd
	);
	return { ...res, snap: res.code === 0 ? JSON.parse(res.stdout) : null };
}

export type Win = {
	provider: string;
	account?: string;
	window: string;
	resetsAt: string;
	peakPercent: number;
	hitAt?: string;
};

export const windows = (snap: { limits?: Win[] }, provider: string) =>
	(snap.limits ?? [])
		.filter((w) => w.provider === provider)
		.map((w) => [w.window, w.resetsAt, w.peakPercent, w.hitAt !== undefined])
		.sort((a, b) => String(a[0]).localeCompare(String(b[0])));

export const warnings = (stderr: string) => stderr.match(/usage not polled/g)?.length ?? 0;

export const claudeBody = () => ({
	five_hour: { utilization: 37.4, resets_at: iso(NEXT_HOUR + 2 * HOUR + 200) },
	seven_day: { utilization: 12, resets_at: iso(NEXT_HOUR + 48 * HOUR) },
	seven_day_opus: { utilization: null, resets_at: null },
	seven_day_sonnet: { utilization: 100, resets_at: iso(NEXT_HOUR + 48 * HOUR) },
	seven_day_oauth_apps: null,
	cinder_cove: { utilization: 5, resets_at: iso(NEXT_HOUR + 48 * HOUR) },
	extra_usage: { is_enabled: true, utilization: 50 },
	limits: [
		{
			kind: 'weekly_scoped',
			percent: 4,
			resets_at: iso(NEXT_HOUR + 48 * HOUR),
			scope: { model: { display_name: 'Fable' } }
		},
		{
			kind: 'weekly_scoped',
			percent: 9,
			resets_at: iso(NEXT_HOUR + 48 * HOUR),
			scope: { model: { display_name: 'Fable 5.1' } }
		},
		{ kind: 'session', percent: 50, resets_at: iso(NEXT_HOUR), scope: {} }
	]
});

export const jwt = (payload: unknown) =>
	['e30', Buffer.from(JSON.stringify(payload)).toString('base64url'), 'sig'].join('.');

export const CODEX_ACCOUNT = 'acct-123';

export async function writeCodexLogin(
	box: Sandbox,
	token: string,
	accountId: string | null = CODEX_ACCOUNT
) {
	await mkdir(join(box.home, '.codex'), { recursive: true });
	await writeFile(
		join(box.home, '.codex', 'auth.json'),
		JSON.stringify({
			OPENAI_API_KEY: null,
			tokens: {
				id_token: 'id-secret',
				access_token: token,
				refresh_token: 'codex-refresh-secret',
				account_id: accountId
			}
		})
	);
}

export const liveCodexToken = () => jwt({ exp: Math.floor(Date.now() / 1000) + 3600 });

export const refusedClaudeWeekly = (ms: number, resetsAt: number) =>
	JSON.stringify({
		type: 'assistant',
		timestamp: iso(ms),
		isApiErrorMessage: true,
		error: 'rate_limit',
		apiErrorStatus: 429,
		message: { model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } },
		quotaLimits: {
			status: 'rejected',
			resetsAt: resetsAt / 1000,
			rateLimitType: 'seven_day_overage_included'
		}
	});

export async function writeClaudeLog(box: Sandbox, lines: string[]) {
	await mkdir(join(box.home, '.claude', 'projects', 'p'), { recursive: true });
	await writeFile(join(box.home, '.claude', 'projects', 'p', 's1.jsonl'), lines.join('\n') + '\n');
}

export const weeklyResetsAt = NEXT_HOUR + 48 * HOUR;

export const fableWeekly = (percent = 4) => ({
	kind: 'weekly_scoped',
	percent,
	resets_at: iso(weeklyResetsAt),
	scope: { model: { display_name: 'Fable' } }
});

export const SHARING_LIMIT =
	'stream disconnected before completion: The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.';

export const codexEvent = (ms: number, payload: Record<string, unknown>) =>
	JSON.stringify({ timestamp: iso(ms), type: 'event_msg', payload });

export const sharingRefusal = (ms: number) =>
	codexEvent(ms, {
		type: 'task_complete',
		error: { message: SHARING_LIMIT, codex_error_info: 'other' }
	});

export async function writeCodexLog(box: Sandbox, lines: string[]) {
	const dir = join(box.home, '.codex', 'sessions', '2026', '11');
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, 'rollout-a.jsonl'), lines.join('\n') + '\n');
}

export const codexFiveHour = (usedPercent: number, resetsAt: number) => ({
	rate_limit: {
		primary_window: {
			used_percent: usedPercent,
			limit_window_seconds: 18000,
			reset_after_seconds: 0,
			reset_at: resetsAt / 1000
		}
	}
});

export const fiveHourResetsAt = NEXT_HOUR + 2 * HOUR;

export const REFUSED_AT = NEXT_HOUR - 3 * HOUR;

export const OLD_FIVE_HOUR = NEXT_HOUR - 2 * HOUR;

export const WEEKLY = NEXT_HOUR + 48 * HOUR;

export const codexTokenCount = (
	ms: number,
	window_minutes: number,
	used: number,
	resetsAt: number
) =>
	codexEvent(ms, {
		type: 'token_count',
		rate_limits: {
			primary: { used_percent: used, window_minutes, resets_at: resetsAt / 1000 },
			secondary: null
		}
	});

export const polledWindow = (usedPercent: number, windowSeconds: number, resetsAt: number) => ({
	used_percent: usedPercent,
	limit_window_seconds: windowSeconds,
	reset_after_seconds: 0,
	reset_at: resetsAt / 1000
});

export const missedLockoutLogWithWeekly = () => [
	codexTokenCount(REFUSED_AT - HOUR, 300, 32, OLD_FIVE_HOUR),
	codexTokenCount(REFUSED_AT - HOUR, 10080, 50, WEEKLY),
	sharingRefusal(REFUSED_AT)
];

export const hitsOf = (snap: { limits: Win[] }) =>
	snap.limits.map((w) => [w.window, w.resetsAt, w.peakPercent, w.hitAt]);

export const accountsOf = (snap: { limits?: Win[] }, provider: string) =>
	new Set((snap.limits ?? []).filter((w) => w.provider === provider).map((w) => w.account));

// Antigravity

export const AG_TOKEN = 'ya29.antigravity-secret';

export const agLogin = (extra: Record<string, unknown> = {}) =>
	JSON.stringify({
		token: {
			access_token: AG_TOKEN,
			token_type: 'Bearer',
			refresh_token: 'ag-refresh-secret',
			expiry: iso(Date.now() + HOUR),
			...extra
		},
		auth_method: 'consumer',
		id_token_email: 'Someone@Example.com'
	});

export async function writeT3AntigravityLogin(box: Sandbox, text: string, profile = 'p1') {
	const dir = join(
		box.home,
		'.t3',
		'userdata',
		'providers',
		'antigravity',
		profile,
		'antigravity-acp'
	);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, 'antigravity-oauth-token'), text);
}

export const agBucket = (
	id: string,
	window: string,
	remaining: number | undefined,
	resetMs: number
) => ({
	bucketId: id,
	window,
	resetTime: iso(resetMs),
	...(remaining === undefined ? {} : { remainingFraction: remaining })
});
