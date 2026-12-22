// Display names and colours of the coding agents, the grouping of small ones, and the names of
// their usage limit windows. No runtime imports beyond devices.ts, so browsers can load it.
import { OTHER } from './devices.ts';
import type { UsageProvider } from './schema.ts';
import type { ProviderLine } from './summary.ts';

export type AgentInfo = { label: string; color: string };

/** All colours clear 3:1 against a dark chart surface (#121614). */
export const AGENTS: Record<UsageProvider, AgentInfo> = {
	claude: { label: 'Claude Code', color: '#d97757' },
	codex: { label: 'Codex', color: '#f0eee4' },
	cursor: { label: 'Cursor', color: '#6aa5f0' },
	pi: { label: 'pi', color: '#b48ef0' },
	copilot: { label: 'GitHub Copilot', color: '#1fae86' },
	opencode: { label: 'OpenCode', color: '#b5a300' },
	grok: { label: 'Grok Build', color: '#d55181' },
	gemini: { label: 'Gemini CLI', color: '#3a8fe0' },
	antigravity: { label: 'Antigravity', color: '#a070e0' },
	mistral: { label: 'Mistral Vibe', color: '#ffaf00' }
};

// Groups keep this order, so stacks and legends don't swap between ranges.
const ORDER = Object.keys(AGENTS) as UsageProvider[];

/** An agent stands on its own only when it cost more than this in the range shown. */
export const OWN_GROUP_MIN_COST = 10;

/**
 * An agent as shown, or the "Other" group summing the agents too small to show alone. `members`
 * lists what it sums: one agent, or each folded one, costliest first.
 */
export type AgentGroup = Omit<ProviderLine, 'provider'> & {
	key: UsageProvider | 'other';
	label: string;
	color: string;
	members: ProviderLine[];
};

const total = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
const addSeries = (all: number[][]) => all[0].map((_, i) => total(all.map((s) => s[i])));

/** Agents over OWN_GROUP_MIN_COST, then one "Other" group, so the groups add up to the total. */
export function groupAgents(lines: ProviderLine[]): AgentGroup[] {
	const own = lines
		.filter((p) => p.cost > OWN_GROUP_MIN_COST)
		.sort((a, b) => ORDER.indexOf(a.provider) - ORDER.indexOf(b.provider))
		.map((line): AgentGroup => {
			const { provider, ...rest } = line;
			return { ...rest, key: provider, ...AGENTS[provider], members: [line] };
		});
	const small = lines
		.filter((p) => p.cost <= OWN_GROUP_MIN_COST)
		.sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
	if (!small.length) return own;
	const counts = small.map((p) => p.sessions).filter((n) => n !== null);
	return [
		...own,
		{
			key: 'other',
			label: OTHER.name,
			color: OTHER.color,
			members: small,
			cost: total(small.map((p) => p.cost)),
			share: total(small.map((p) => p.share)),
			tokens: total(small.map((p) => p.tokens)),
			tokenShare: total(small.map((p) => p.tokenShare)),
			sessions: counts.length ? total(counts) : null,
			series: {
				cost: addSeries(small.map((p) => p.series.cost)),
				tokens: addSeries(small.map((p) => p.series.tokens))
			}
		}
	];
}

const WINDOW_LENGTHS: Record<string, string> = { five_hour: '5-hour', seven_day: 'weekly' };
/** Model scopes whose capitalized slug reads wrong. Antigravity's `3p` covers Claude and GPT. */
const WINDOW_SCOPES: Record<string, string> = { '3p': 'Claude/GPT', gpt: 'GPT' };

/** Names a limit window: `five_hour` is "5-hour", `seven_day_opus` is "weekly Opus". */
export function limitWindowLabel(window: string): string {
	const [, length, scope] = /^(five_hour|seven_day)(?:_(.+))?$/.exec(window) ?? [];
	if (!length) return window.replaceAll('_', ' ');
	if (!scope) return WINDOW_LENGTHS[length];
	const name =
		WINDOW_SCOPES[scope] ??
		scope
			.split('_')
			.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
			.join(' ');
	return `${WINDOW_LENGTHS[length]} ${name}`;
}
