import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeSnapshots } from '../src/history.ts';
import { publicModelName } from '../src/model-name.ts';
import { usageSnapshotSchema } from '../src/schema.ts';
import { row, run, seedPricing, snapshot, withSandbox } from './helpers.ts';

const COLLECTOR = fileURLToPath(new URL('../src/collector.mjs', import.meta.url));
const ACCOUNT = '123456789012';
const ARN = `arn:aws:bedrock:us-east-1:${ACCOUNT}:application-inference-profile/my-profile`;

const NAMES: [raw: string, clean: string][] = [
	[ARN, 'my-profile'],
	[`bedrock/${ARN}`, 'my-profile'],
	[`arn:aws:bedrock:us-east-1:${ACCOUNT}:bare-model`, 'bare-model'],
	[
		'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-opus-v1:0',
		'anthropic.claude-opus-v1:0'
	],
	[`bedrock:arn:aws:bedrock:us-east-1:${ACCOUNT}:prefixed-model`, 'prefixed-model'],
	[`https://gateway.example/v1/${ACCOUNT}/url-model`, 'url-model'],
	[`gateway.example.com/v1/${ACCOUNT}/host-model`, 'host-model'],
	[`projects/tenant-${ACCOUNT}/locations/eu/models/gcp-model`, 'gcp-model'],
	[`/subscriptions/${ACCOUNT}/deployments/azure-model`, 'azure-model'],
	['claude-opus-5-5', 'claude-opus-5-5'],
	['anthropic/claude-opus-5.5', 'anthropic/claude-opus-5.5'],
	['learn:latest', 'learn:latest'],
	['@cf/meta/llama-4', '@cf/meta/llama-4']
];

test('publicModelName cuts resource ids and gateway paths, and keeps ordinary names', () => {
	for (const [raw, clean] of NAMES) assert.equal(publicModelName(raw), clean);
});

test('the collector applies the same rule to Claude and Codex rows and merges equal names', async () => {
	await withSandbox(async ({ env, home }) => {
		await seedPricing(join(env.XDG_CACHE_HOME, 'big-spender'));
		const timestamp = new Date(Date.now() - 2 * 3_600_000).toISOString();
		const lines = (records: object[]) => records.map((r) => JSON.stringify(r) + '\n').join('');

		const claude = join(home, '.claude/projects/p');
		await mkdir(claude, { recursive: true });
		const models = NAMES.map(([raw]) => raw);
		await writeFile(
			join(claude, 's.jsonl'),
			lines(
				models.map((model, i) => ({
					type: 'assistant',
					timestamp,
					sessionId: 's',
					requestId: `r${i}`,
					message: { id: `m${i}`, model, usage: { input_tokens: 10, output_tokens: 1 } }
				}))
			)
		);
		const codex = join(home, '.codex/sessions/2026/01/01');
		await mkdir(codex, { recursive: true });
		await writeFile(
			join(codex, 'rollout-x.jsonl'),
			lines([
				{ timestamp, type: 'session_meta', payload: { id: 'x' } },
				{ timestamp, type: 'turn_context', payload: { model: ARN } },
				{
					timestamp,
					type: 'event_msg',
					payload: {
						type: 'token_count',
						info: {
							total_token_usage: { total_tokens: 11 },
							last_token_usage: { input_tokens: 10, output_tokens: 1 }
						}
					}
				}
			])
		);

		const res = await run(COLLECTOR, ['--dry-run'], { ...env, BIG_SPENDER_DEVICE_ID: 'laptop' });
		assert.equal(res.code, 0, res.stderr);
		assert.ok(!res.stdout.includes(ACCOUNT), 'account id leaked');
		const { hourly } = usageSnapshotSchema.parse(JSON.parse(res.stdout));
		const of = (p: string) => hourly.filter((r) => r.provider === p);
		assert.deepEqual(
			of('claude')
				.map((r) => r.model)
				.sort(),
			[...new Set(NAMES.map(([, clean]) => clean))].sort()
		);
		assert.equal(of('claude').find((r) => r.model === 'my-profile')?.inputTokens, 20);
		assert.deepEqual(
			of('codex').map((r) => r.model),
			['my-profile']
		);
	});
});

test('rows stored under a raw resource id are replaced, not counted twice', () => {
	const hour = '2026-11-14T21:00:00Z';
	const stored = {
		...snapshot('laptop'),
		hourly: [row('2026-11-13T21:00:00Z', ARN, 4), row(hour, ARN, 4)]
	};
	const next = { ...snapshot('laptop'), hourly: [row(hour, 'my-profile', 4)] };
	const merged = mergeSnapshots(stored, next).snapshot.hourly;
	assert.deepEqual(
		merged.map((r) => [r.hour.slice(0, 10), r.model]),
		[
			['2026-11-13', 'my-profile'],
			['2026-11-14', 'my-profile']
		]
	);
});

test('a resource id sent by an older collector is not stored', () => {
	const sent = { ...snapshot('laptop'), hourly: [row('2026-11-14T21:00:00Z', ARN, 4)] };
	assert.equal(mergeSnapshots(undefined, sent).snapshot.hourly[0].model, 'my-profile');
});
