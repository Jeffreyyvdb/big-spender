import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withSandbox, type Sandbox } from './helpers.ts';
import {
	HOUR,
	NEXT_HOUR,
	iso,
	withUsageApi,
	collect,
	type Win,
	windows,
	warnings,
	accountsOf,
	AG_TOKEN,
	agLogin,
	writeT3AntigravityLogin,
	agBucket
} from './poll-helpers.ts';

const nowWindow = (minutes: number) => Date.now() + minutes * 60_000;

test('Antigravity quota buckets are polled from both endpoints, the live reading winning', async () => {
	await withSandbox(async (box) => {
		await writeT3AntigravityLogin(box, agLogin());
		await withUsageApi(async (api, seen, url) => {
			api.agDaily.body = {
				groups: [
					{
						buckets: [
							agBucket('gemini-weekly', 'weekly', 0.75, NEXT_HOUR + 48 * HOUR),
							agBucket('gemini-5h', '5h', undefined, NEXT_HOUR + 2 * HOUR)
						]
					}
				]
			};
			api.agProd.body = {
				groups: [
					{
						buckets: [
							agBucket('gemini-5h', '5h', 1, nowWindow(300)),
							agBucket('3p-weekly', 'weekly', 1, nowWindow(10080)),
							agBucket('3p-5h', '5h', 0.9, NEXT_HOUR + 3 * HOUR)
						]
					}
				]
			};
			const res = await collect(box, url);
			assert.equal(res.code, 0, res.stderr);
			assert.deepEqual(windows(res.snap, 'antigravity'), [
				['five_hour_3p', iso(NEXT_HOUR + 3 * HOUR), 10, false],
				['five_hour_gemini', iso(NEXT_HOUR + 2 * HOUR), 100, true],
				['seven_day_gemini', iso(NEXT_HOUR + 48 * HOUR), 25, false]
			]);
			assert.equal(accountsOf(res.snap, 'antigravity').size, 1);
			assert.deepEqual(seen.map((s) => s.path).sort(), ['/agDaily', '/agProd']);
			for (const s of seen) {
				assert.equal(s.headers.authorization, `Bearer ${AG_TOKEN}`);
				assert.match(String(s.headers['user-agent']), /^antigravity\/hub\/[\d.]+ \(aidev_client;/);
			}
			const state = await readFile(
				join(box.env.XDG_CACHE_HOME, 'big-spender', 'state.json'),
				'utf8'
			);
			for (const secret of [AG_TOKEN, 'ag-refresh-secret', 'someone@example.com']) {
				assert.ok(
					!res.stdout.includes(secret) && !res.stderr.includes(secret) && !state.includes(secret)
				);
			}
		});
	});
});

test('two T3 profiles signed in to one Google account are polled once', async () => {
	await withSandbox(async (box) => {
		await writeT3AntigravityLogin(box, agLogin(), 'p1');
		await writeT3AntigravityLogin(box, agLogin(), 'p2');
		await withUsageApi(async (api, seen, url) => {
			api.agDaily.body = { groups: [{ buckets: [agBucket('gemini-5h', '5h', 0.5, NEXT_HOUR)] }] };
			const res = await collect(box, url);
			assert.equal(res.code, 0, res.stderr);
			assert.equal(seen.length, 2, 'one request per endpoint');
			assert.equal(res.snap.limits.length, 1);
		});
	});
});

test('an expired Antigravity login sends nothing and warns once', async () => {
	await withSandbox(async (box) => {
		await writeT3AntigravityLogin(box, agLogin({ expiry: iso(Date.now() - 1000) }));
		await withUsageApi(async (_api, seen, url) => {
			const res = await collect(box, url);
			assert.equal(res.code, 0, res.stderr);
			assert.deepEqual(seen, []);
			assert.match(res.stderr, /antigravity usage not polled: the login token expired/);
		});
	});
});

// Antigravity's server logs a refused request in glog format, in local time, with how long until
// the quota resets. The collector runs these tests with TZ=Etc/GMT-1 (UTC+1, no DST).
const AG_TZ = { TZ: 'Etc/GMT-1' };

const AG_UTC_OFFSET = HOUR;

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

const agLocal = (ms: number) => new Date(ms + AG_UTC_OFFSET);

const agLogTime = (ms: number) => {
	const d = agLocal(ms);
	return `${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}000`;
};

const AG_QUOTA =
	'Individual quota reached. Please upgrade your subscription to increase your limits.';

// `logTime` is the glog time after the level letter: `MMDD hh:mm:ss.micros`.
const agRefusalLine = (logTime: string, resetsIn: string, prefix = 'agent executor error: ') =>
	`E${logTime}     404 errorreport.go:282] ${prefix}generating and executing: transport error (ResourceExhausted, HTTP 429): ${AG_QUOTA} Resets in ${resetsIn}.: RESOURCE_EXHAUSTED (code 429): ${AG_QUOTA} Resets in ${resetsIn}.`;

const agRefusalLines = (ms: number, resetsIn: string) => [
	agRefusalLine(agLogTime(ms), resetsIn),
	agRefusalLine(agLogTime(ms + 2), resetsIn, '')
];

const agProfileDir = (box: Sandbox, profile = 'p1') =>
	join(box.home, '.t3', 'userdata', 'providers', 'antigravity', profile, 'antigravity-acp');

const agStamp = (ms: number) => {
	const d = agLocal(ms);
	return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}_${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
};

// Writes (or appends to) an Antigravity server log; returns its path.
async function writeAgLog(dir: string, name: string, lines: string[], flag = 'w') {
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, name), lines.join('\n') + '\n', { flag });
	return join(dir, name);
}

async function writeAgServerLog(box: Sandbox, startedMs: number, lines: string[], profile = 'p1') {
	const startup = `I${agLogTime(startedMs)}     101 server_oauth.go:221] applyAuthResult: authMethod=consumer`;
	return writeAgLog(
		join(agProfileDir(box, profile), 'log'),
		`acp-server-${agStamp(startedMs)}-2753018.log`,
		[startup, ...lines]
	);
}

// State from an earlier run that polled the window; polling is then off.
async function seedAgWindow(box: Sandbox, window: string, resetsAtMs: number, peakPercent: number) {
	const dir = join(box.env.XDG_CACHE_HOME, 'big-spender');
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, 'state.json'),
		JSON.stringify({
			version: 1,
			files: {},
			seen: {},
			buckets: {},
			limits: {
				[`antigravity|${window}|${resetsAtMs}`]: {
					provider: 'antigravity',
					window,
					resetsAt: iso(resetsAtMs),
					peakPercent
				}
			},
			fixes: ['claude-final-output', 'usage-limits', 'codex-refusals']
		})
	);
}

const agHits = (snap: { limits?: Win[] }) =>
	(snap.limits ?? [])
		.filter((w) => w.provider === 'antigravity')
		.map((w) => [w.window, w.resetsAt, w.peakPercent, w.hitAt])
		.sort();

// Seen on 2026-11-25: the poll read gemini-5h at 99.37% at 15:01:20 UTC, Antigravity refused at
// 15:01:35 with "Resets in 1h24m24s", and the next poll could not run before the 16:26 reset.
test('an Antigravity refusal in the server log starts the lockout at the refusal', async () => {
	await withSandbox(async (box) => {
		await writeT3AntigravityLogin(box, agLogin());
		const resetsAt = NEXT_HOUR;
		const refusedAt = resetsAt - (HOUR + 24 * 60_000 + 24_000) - 360;
		await writeAgServerLog(box, refusedAt - 60_000, agRefusalLines(refusedAt, '1h24m24s'));
		await withUsageApi(async (api, _seen, url) => {
			api.agDaily.body = {
				groups: [
					{
						buckets: [
							agBucket('gemini-5h', '5h', 0.0063116, resetsAt),
							agBucket('gemini-weekly', 'weekly', 0.34, NEXT_HOUR + 48 * HOUR)
						]
					}
				]
			};
			const res = await collect(box, url, AG_TZ);
			assert.equal(res.code, 0, res.stderr);
			assert.deepEqual(
				res.snap.limits
					.filter((w: Win) => w.provider === 'antigravity')
					.map((w: Win) => [w.window, w.resetsAt, w.peakPercent, w.hitAt])
					.sort(),
				[
					['five_hour_gemini', iso(resetsAt), 100, iso(refusedAt)],
					['seven_day_gemini', iso(NEXT_HOUR + 48 * HOUR), 66, undefined]
				]
			);
		});
	});
});

test('an Antigravity refusal whose reset matches no window on file records nothing', async () => {
	await withSandbox(async (box) => {
		await writeT3AntigravityLogin(box, agLogin());
		const resetsAt = NEXT_HOUR;
		const refusedAt = resetsAt - 2 * HOUR;
		// Resets an hour away from the only polled window: not that window.
		await writeAgServerLog(box, refusedAt - 60_000, agRefusalLines(refusedAt, '1h0m0s'));
		await withUsageApi(async (api, _seen, url) => {
			api.agDaily.body = { groups: [{ buckets: [agBucket('gemini-5h', '5h', 0.4, resetsAt)] }] };
			const res = await collect(box, url, AG_TZ);
			assert.equal(res.code, 0, res.stderr);
			assert.deepEqual(windows(res.snap, 'antigravity'), [
				['five_hour_gemini', iso(resetsAt), 60, false]
			]);
		});
	});
});

test('an Antigravity refusal goes to the window it falls in, not one with the same reset', async () => {
	await withSandbox(async (box) => {
		await writeT3AntigravityLogin(box, agLogin());
		const resetsAt = NEXT_HOUR;
		const refusedAt = resetsAt - 48 * HOUR;
		await writeAgServerLog(box, refusedAt - 60_000, agRefusalLines(refusedAt, '2d0h0m0s'));
		await withUsageApi(async (api, _seen, url) => {
			api.agDaily.body = {
				groups: [
					{
						buckets: [
							agBucket('gemini-5h', '5h', 0.5, resetsAt),
							agBucket('gemini-weekly', 'weekly', 0.01, resetsAt)
						]
					}
				]
			};
			const res = await collect(box, url, AG_TZ);
			assert.equal(res.code, 0, res.stderr);
			assert.deepEqual(agHits(res.snap), [
				['five_hour_gemini', iso(resetsAt), 50, undefined],
				['seven_day_gemini', iso(resetsAt), 100, iso(refusedAt)]
			]);
		});
	});
});

test("an Antigravity refusal in one Google account's log is not blamed on another's window", async () => {
	await withSandbox(async (box) => {
		await writeT3AntigravityLogin(box, agLogin(), 'p1');
		const other = JSON.parse(agLogin({ expiry: iso(Date.now() - HOUR) }));
		other.id_token_email = 'other@example.com';
		await writeT3AntigravityLogin(box, JSON.stringify(other), 'p2');
		const resetsAt = NEXT_HOUR;
		const refusedAt = resetsAt - HOUR;
		await writeAgServerLog(box, refusedAt - 60_000, agRefusalLines(refusedAt, '1h0m0s'), 'p2');
		await withUsageApi(async (api, _seen, url) => {
			api.agDaily.body = { groups: [{ buckets: [agBucket('gemini-5h', '5h', 0.6, resetsAt)] }] };
			const res = await collect(box, url, AG_TZ);
			assert.equal(res.code, 0, res.stderr);
			assert.deepEqual(agHits(res.snap), [['five_hour_gemini', iso(resetsAt), 40, undefined]]);
		});
	});
});

test('an Antigravity refusal whose reset two windows share records nothing', async () => {
	await withSandbox(async (box) => {
		await writeT3AntigravityLogin(box, agLogin());
		const resetsAt = NEXT_HOUR;
		const refusedAt = resetsAt - HOUR;
		await writeAgServerLog(box, refusedAt - 60_000, agRefusalLines(refusedAt, '1h0m0s'));
		await withUsageApi(async (api, _seen, url) => {
			api.agDaily.body = {
				groups: [
					{
						buckets: [
							agBucket('gemini-5h', '5h', 0.02, resetsAt),
							agBucket('3p-5h', '5h', 0.5, resetsAt)
						]
					}
				]
			};
			const res = await collect(box, url, AG_TZ);
			assert.equal(res.code, 0, res.stderr);
			assert.deepEqual(agHits(res.snap), [
				['five_hour_3p', iso(resetsAt), 50, undefined],
				['five_hour_gemini', iso(resetsAt), 98, undefined]
			]);
		});
	});
});

test('an Antigravity refusal logged after the last poll counts while the login is expired', async () => {
	await withSandbox(async (box) => {
		await writeT3AntigravityLogin(box, agLogin());
		const resetsAt = NEXT_HOUR;
		const refusedAt = resetsAt - (HOUR + 24 * 60_000 + 24_000) - 360;
		const log = await writeAgServerLog(box, refusedAt - 60 * 60_000, []);
		await withUsageApi(async (api, _seen, url) => {
			api.agDaily.body = {
				groups: [{ buckets: [agBucket('gemini-5h', '5h', 0.0063116, resetsAt)] }]
			};
			const first = await collect(box, url, AG_TZ);
			assert.deepEqual(agHits(first.snap), [
				['five_hour_gemini', iso(resetsAt), 99.3688, undefined]
			]);

			await writeT3AntigravityLogin(box, agLogin({ expiry: iso(Date.now() - 60_000) }));
			await writeFile(log, agRefusalLines(refusedAt, '1h24m24s').join('\n') + '\n', {
				flag: 'a'
			});
			const res = await collect(box, url, AG_TZ);
			assert.equal(res.code, 0, res.stderr);
			assert.match(res.stderr, /antigravity usage not polled/);
			assert.deepEqual(agHits(res.snap), [
				['five_hour_gemini', iso(resetsAt), 100, iso(refusedAt)]
			]);
		});
	});
});

test('an Antigravity CLI refusal is blamed when one account is on file', async () => {
	await withSandbox(async (box) => {
		await writeT3AntigravityLogin(box, agLogin());
		const resetsAt = NEXT_HOUR;
		const refusedAt = resetsAt - HOUR;
		await writeAgLog(
			join(box.home, '.gemini', 'antigravity-cli', 'log'),
			`cli-${agStamp(refusedAt - 60_000)}.log`,
			agRefusalLines(refusedAt, '1h0m0s')
		);
		await withUsageApi(async (api, _seen, url) => {
			api.agDaily.body = { groups: [{ buckets: [agBucket('gemini-5h', '5h', 0.03, resetsAt)] }] };
			const res = await collect(box, url, AG_TZ);
			assert.equal(res.code, 0, res.stderr);
			assert.deepEqual(agHits(res.snap), [
				['five_hour_gemini', iso(resetsAt), 100, iso(refusedAt)]
			]);
		});
	});
});

test('an Antigravity refusal on 1 January in a log started on 31 December is in the new year', async () => {
	await withSandbox(async (box) => {
		const year = new Date().getUTCFullYear();
		// UTC+1: 00:30 local on 1 January is 23:30 UTC on 31 December.
		const refusedAt = Date.UTC(year, 11, 31, 23, 30);
		const resetsAt = Date.UTC(year + 1, 0, 1, 1, 0);
		await seedAgWindow(box, 'five_hour_gemini', resetsAt, 98);
		await writeAgLog(
			join(box.home, '.gemini', 'antigravity-cli', 'log'),
			`cli-${year}1231_230000.log`,
			[agRefusalLine('0101 00:30:00.000000', '1h30m0s')]
		);
		await withUsageApi(async (_api, _seen, url) => {
			const res = await collect(box, url, { ...AG_TZ, BIG_SPENDER_POLL_LIMITS: 'off' });
			assert.equal(res.code, 0, res.stderr);
			assert.deepEqual(agHits(res.snap), [
				['five_hour_gemini', iso(resetsAt), 100, iso(refusedAt)]
			]);
		});
	});
});

test('an Antigravity refusal in the hour repeated when summer time ends is placed', async () => {
	await withSandbox(async (box) => {
		// Europe/Amsterdam goes from 03:00 CEST back to 02:00 CET at 01:00 UTC on the last Sunday
		// of October, so 02:30 local happens at 00:30 and again at 01:30 UTC.
		const year = new Date().getUTCFullYear() + 1;
		const day = 31 - new Date(Date.UTC(year, 9, 31)).getUTCDay();
		const refusedAt = Date.UTC(year, 9, day, 1, 30);
		const resetsAt = Date.UTC(year, 9, day, 3, 0);
		await seedAgWindow(box, 'five_hour_gemini', resetsAt, 98);
		await writeAgLog(
			join(box.home, '.gemini', 'antigravity-cli', 'log'),
			`cli-${year}10${pad(day)}_020000.log`,
			[agRefusalLine(`10${pad(day)} 02:30:00.000000`, '1h30m0s')]
		);
		await withUsageApi(async (_api, _seen, url) => {
			const res = await collect(box, url, {
				TZ: 'Europe/Amsterdam',
				BIG_SPENDER_POLL_LIMITS: 'off'
			});
			assert.equal(res.code, 0, res.stderr);
			assert.deepEqual(agHits(res.snap), [
				['five_hour_gemini', iso(resetsAt), 100, iso(refusedAt)]
			]);
		});
	});
});

test('Antigravity server logs reached through a linked ANTIGRAVITY_DATA_DIR are read once', async () => {
	await withSandbox(async (box) => {
		const root = join(box.home, '.gemini', 'antigravity');
		await writeAgLog(join(root, 'log'), `cli-${agStamp(Date.now() - HOUR)}.log`, ['I1125 x']);
		const linked = join(box.home, 'linked-ag');
		await symlink(root, linked);
		await withUsageApi(async (_api, _seen, url) => {
			const res = await collect(box, url, {
				...AG_TZ,
				ANTIGRAVITY_DATA_DIR: linked,
				BIG_SPENDER_POLL_LIMITS: 'off'
			});
			assert.equal(res.code, 0, res.stderr);
			const state = JSON.parse(
				await readFile(join(box.env.XDG_CACHE_HOME, 'big-spender', 'state.json'), 'utf8')
			);
			assert.equal(Object.keys(state.files).filter((f) => f.endsWith('.log')).length, 1);
		});
	});
});

test('one Antigravity endpoint failing still records the other', async () => {
	await withSandbox(async (box) => {
		await writeT3AntigravityLogin(box, agLogin());
		await withUsageApi(async (api, _seen, url) => {
			api.agDaily = { status: 503, body: {} };
			api.agProd.body = { groups: [{ buckets: [agBucket('gemini-5h', '5h', 0.5, NEXT_HOUR)] }] };
			const res = await collect(box, url);
			assert.equal(warnings(res.stderr), 0, res.stderr);
			assert.deepEqual(windows(res.snap, 'antigravity'), [
				['five_hour_gemini', iso(NEXT_HOUR), 50, false]
			]);
		});
	});
});

test(
	'on Linux the Antigravity CLI login is read from the keyring',
	{ skip: process.platform !== 'linux' },
	async () => {
		await withSandbox(async (box) => {
			const bin = join(box.home, 'bin');
			await mkdir(bin, { recursive: true });
			const login = join(box.home, 'keyring-login.json');
			await writeFile(login, agLogin());
			await writeFile(
				join(bin, 'secret-tool'),
				`#!/bin/sh\n[ "$*" = "lookup service gemini username antigravity" ] && exec cat '${login}'\nexit 1\n`,
				{ mode: 0o755 }
			);
			await withUsageApi(async (api, seen, url) => {
				api.agDaily.body = { groups: [{ buckets: [agBucket('3p-5h', '5h', 0.8, NEXT_HOUR)] }] };
				const res = await collect(box, url, { PATH: `${bin}:/usr/bin:/bin` });
				assert.equal(res.code, 0, res.stderr);
				assert.equal(seen.length, 2);
				assert.deepEqual(windows(res.snap, 'antigravity'), [
					['five_hour_3p', iso(NEXT_HOUR), 20, false]
				]);
			});
		});
	}
);

const AGY_EMAIL = 'someone@example.com';

const AGY_LOG_LINE = 'applyAuthResult: email=Someone@Example.com, authMethod=consumer';

const agyBucket = (id: string, window: string, remaining: number, reset?: string) => ({
	id,
	window,
	remaining_fraction: remaining,
	...(reset === undefined ? {} : { reset_time: reset })
});

const agyUsageBody = () => ({
	status: 'SUCCESS',
	command: {
		name: 'usage',
		data: {
			groups: [
				{
					name: 'Gemini',
					buckets: [
						agyBucket('gemini-weekly', 'weekly', 0.4, iso(NEXT_HOUR + 48 * HOUR)),
						agyBucket('gemini-5h', '5h', 1, '1970-01-01T00:00:00Z')
					]
				},
				{
					name: 'Third party',
					buckets: [
						{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1, disabled: true },
						agyBucket('3p-5h', '5h', 0.9, iso(NEXT_HOUR + 3 * HOUR))
					]
				}
			]
		}
	}
});

/** A fake `agy` in the sandbox: it writes the log where --log-file says and prints `stdout`. */
async function writeFakeAgy(
	box: Sandbox,
	opts: { stdout?: unknown; fail?: boolean; exit?: number; noEmail?: boolean } = {}
) {
	const bin = join(box.home, 'bin');
	await mkdir(bin, { recursive: true });
	const body = join(box.home, 'agy-body.json');
	await writeFile(body, JSON.stringify(opts.stdout ?? agyUsageBody()));
	const marker = join(box.home, 'agy-ran');
	const script = [
		'#!/bin/sh',
		`touch '${marker}'`,
		'[ "$1" = "--log-file" ] || exit 2',
		opts.noEmail ? 'echo "OAuth: signed in" > "$2"' : `echo '${AGY_LOG_LINE}' > "$2"`,
		opts.noEmail ? '' : `echo 'OAuth: authenticated successfully as Someone@Example.com' >> "$2"`,
		opts.fail ? 'echo "boom Someone@Example.com" >&2; exit 1' : `cat '${body}'`,
		`exit ${opts.exit ?? 0}`,
		''
	].join('\n');
	await writeFile(join(bin, 'agy'), script, { mode: 0o755 });
	return {
		bin,
		marker,
		ran: () =>
			readFile(marker).then(
				() => true,
				() => false
			)
	};
}

const noTrace = async (box: Sandbox, res: { stdout: string; stderr: string }) => {
	const state = await readFile(join(box.env.XDG_CACHE_HOME, 'big-spender', 'state.json'), 'utf8');
	for (const secret of [AGY_EMAIL, AGY_LOG_LINE, 'authenticated successfully']) {
		assert.ok(
			![res.stdout, res.stderr, state].some((text) =>
				text.toLowerCase().includes(secret.toLowerCase())
			),
			secret
		);
	}
};

test(
	'agy usage is read before the token files, which an expired login does not stop',
	{ skip: process.platform === 'win32' },
	async () => {
		await withSandbox(async (box) => {
			const agy = await writeFakeAgy(box);
			await writeT3AntigravityLogin(box, agLogin({ expiry: iso(Date.now() - HOUR) }));
			const tmp = join(box.home, 'tmp');
			await mkdir(tmp);
			await withUsageApi(async (_api, seen, url) => {
				const res = await collect(box, url, {
					BIG_SPENDER_AGY: '',
					PATH: `${agy.bin}:/usr/bin:/bin`,
					TMPDIR: tmp
				});
				assert.equal(res.code, 0, res.stderr);
				assert.deepEqual(windows(res.snap, 'antigravity'), [
					['five_hour_3p', iso(NEXT_HOUR + 3 * HOUR), 10, false],
					['seven_day_gemini', iso(NEXT_HOUR + 48 * HOUR), 60, false]
				]);
				assert.deepEqual(seen, []);
				assert.equal(warnings(res.stderr), 0, res.stderr);
				assert.match(res.stderr, /polled antigravity usage: [^\n]*seven_day_gemini 60%/);
				assert.doesNotMatch(res.stderr, /five_hour_gemini/, 'a 1970 reset is not a reading');
				assert.equal(accountsOf(res.snap, 'antigravity').size, 1);
				assert.deepEqual(await readdir(tmp), []);
				await noTrace(box, res);
			});
		});
	}
);

test(
	'when agy fails, the token login is polled and the failure is warned about',
	{ skip: process.platform === 'win32' },
	async () => {
		await withSandbox(async (box) => {
			const agy = await writeFakeAgy(box, { fail: true });
			await writeT3AntigravityLogin(box, agLogin());
			await withUsageApi(async (api, seen, url) => {
				api.agDaily.body = { groups: [{ buckets: [agBucket('3p-5h', '5h', 0.8, NEXT_HOUR)] }] };
				const res = await collect(box, url, {
					BIG_SPENDER_AGY: '',
					PATH: `${agy.bin}:/usr/bin:/bin`
				});
				assert.equal(res.code, 0, res.stderr);
				assert.deepEqual(windows(res.snap, 'antigravity'), [
					['five_hour_3p', iso(NEXT_HOUR), 20, false]
				]);
				assert.ok(seen.length > 0);
				assert.match(
					res.stderr,
					/warning: antigravity usage not polled: agy usage failed \(exit 1\)/
				);
				await noTrace(box, res);
			});
		});
	}
);

test(
	'BIG_SPENDER_AGY=off leaves agy alone and polls over HTTP',
	{ skip: process.platform === 'win32' },
	async () => {
		await withSandbox(async (box) => {
			const agy = await writeFakeAgy(box);
			await writeT3AntigravityLogin(box, agLogin());
			await withUsageApi(async (api, seen, url) => {
				api.agDaily.body = { groups: [{ buckets: [agBucket('3p-5h', '5h', 0.5, NEXT_HOUR)] }] };
				const res = await collect(box, url, {
					BIG_SPENDER_AGY: 'off',
					PATH: `${agy.bin}:/usr/bin:/bin`
				});
				assert.equal(res.code, 0, res.stderr);
				assert.equal(await agy.ran(), false);
				assert.ok(seen.length > 0);
				assert.deepEqual(windows(res.snap, 'antigravity'), [
					['five_hour_3p', iso(NEXT_HOUR), 50, false]
				]);
			});
		});
	}
);

test(
	'BIG_SPENDER_AGY names the binary even with no PATH',
	{ skip: process.platform === 'win32' },
	async () => {
		await withSandbox(async (box) => {
			const agy = await writeFakeAgy(box);
			await withUsageApi(async (_api, seen, url) => {
				const res = await collect(box, url, { BIG_SPENDER_AGY: join(agy.bin, 'agy') });
				assert.equal(res.code, 0, res.stderr);
				assert.equal(await agy.ran(), true);
				assert.deepEqual(seen, []);
				assert.equal(windows(res.snap, 'antigravity').length, 2);
			});
		});
	}
);

test(
	'a relative BIG_SPENDER_AGY is resolved against the working directory',
	{ skip: process.platform === 'win32' },
	async () => {
		await withSandbox(async (box) => {
			const agy = await writeFakeAgy(box);
			await withUsageApi(async (_api, seen, url) => {
				const res = await collect(box, url, { BIG_SPENDER_AGY: 'bin/agy' }, box.home);
				assert.equal(res.code, 0, res.stderr);
				assert.equal(await agy.ran(), true);
				assert.deepEqual(seen, []);
			});
		});
	}
);

const NO_BUCKETS = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [{}] } } };

for (const [what, opts, warning] of [
	['names no account', { noEmail: true }, /agy usage did not say which account is signed in/],
	['exits non-zero', { exit: 1 }, /agy usage failed \(exit 1\)/],
	['has no buckets', { stdout: NO_BUCKETS }, /agy usage gave no quota/]
] as const) {
	test(
		`agy output that ${what} is not used and the token login is polled`,
		{ skip: process.platform === 'win32' },
		async () => {
			await withSandbox(async (box) => {
				const agy = await writeFakeAgy(box, opts);
				await writeT3AntigravityLogin(box, agLogin());
				await withUsageApi(async (api, seen, url) => {
					api.agDaily.body = { groups: [{ buckets: [agBucket('3p-5h', '5h', 0.8, NEXT_HOUR)] }] };
					const res = await collect(box, url, {
						BIG_SPENDER_AGY: '',
						PATH: `${agy.bin}:/usr/bin:/bin`
					});
					assert.equal(res.code, 0, res.stderr);
					assert.equal(await agy.ran(), true);
					assert.ok(seen.length > 0);
					assert.deepEqual(windows(res.snap, 'antigravity'), [
						['five_hour_3p', iso(NEXT_HOUR), 20, false]
					]);
					assert.match(res.stderr, warning);
				});
			});
		}
	);
}

test('an Antigravity window that ended seconds ago still records its peak', async () => {
	await withSandbox(async (box) => {
		await writeT3AntigravityLogin(box, agLogin());
		await withUsageApi(async (api, _seen, url) => {
			api.agDaily.body = {
				groups: [{ buckets: [agBucket('3p-5h', '5h', 0.8, Date.now() - 2_000)] }]
			};
			const res = await collect(box, url);
			assert.equal(res.code, 0, res.stderr);
			assert.deepEqual(
				windows(res.snap, 'antigravity').map(([window, , percent]) => [window, percent]),
				[['five_hour_3p', 20]]
			);
		});
	});
});
