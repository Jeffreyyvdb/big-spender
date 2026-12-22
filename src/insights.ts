// What a range's numbers say, ready to draw: the parts, the peak, the days a limit was hit, and a
// sentence for each. Pure, serializable output and no Node or zod imports, so it also runs in a
// browser. Drawing it is up to the caller.
import { AGENTS, groupAgents } from './agents.ts';
import { OTHER } from './devices.ts';
import type { LimitsSummary } from './limits.ts';
import type { UsageProvider, UsageRange } from './schema.ts';
import type { Bucket, DeviceLine, RangeSummary } from './summary.ts';

export {
	AGENTS,
	groupAgents,
	limitWindowLabel,
	OWN_GROUP_MIN_COST,
	type AgentGroup,
	type AgentInfo
} from './agents.ts';

const DAY_MS = 86_400_000;
const STEP_MS: Record<Bucket, number> = { day: DAY_MS, week: 7 * DAY_MS };

/** A sentence split around the figure to highlight. Joined, the three parts are plain text. */
export type Sentence = { before: string; figure: string; after: string };

export type InsightPart = {
	name: string;
	color: string;
	cost: number;
	/** The agents summed by the "Other" part, costliest first. */
	members?: { provider: UsageProvider; cost: number; tokens: number }[];
};

export type Insights = {
	range: UsageRange;
	/** What one point covers: a UTC day, or an ISO week for `all`. */
	bucket: Bucket;
	/** Start and cost of each point. */
	points: { start: string; cost: number }[];
	/** Index of the costliest point, or null without any cost. */
	peak: number | null;
	totalCost: number;
	sessions: number | null;
	tokens: number;
	/** Costliest first, "Other" last. */
	agents: InsightPart[];
	machines: InsightPart[];
	/**
	 * Names of the agents that hit a usage limit, per point. Null when no limits were given, and
	 * for `all`, because limits only reach back 90 days.
	 */
	limits: string[][] | null;
	sentences: {
		total: Sentence;
		/** Null without any cost. */
		agent: Sentence | null;
		machine: Sentence | null;
		/** Null when `limits` is. */
		limits: Sentence | null;
	};
};

export type InsightsOptions = {
	/** Whose usage it is: "I used" on your own site, "You used" (the default) in a report. */
	voice?: 'I' | 'you';
};

/** Hits of one agent's limit windows, moved onto the points of a usage range. */
export type RangeLimits = {
	provider: UsageProvider;
	total: number;
	windows: { window: string; hits: number[]; lockedHours: number }[];
};

const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);

/** Lines the limit series up with a range's points. Windows and agents without a hit are left out. */
export function limitsForRange(limits: LimitsSummary, range: RangeSummary): RangeLimits[] {
	const step = STEP_MS[range.bucket];
	const offset = Date.parse(limits.from) - Date.parse(range.from);
	return limits.providers.flatMap(({ provider, windows }) => {
		const shown = windows.flatMap(({ window, series }) => {
			const hits = range.series.map(() => 0);
			let lockedHours = 0;
			series.hits.forEach((n, day) => {
				const i = Math.floor((offset + day * DAY_MS) / step);
				if (i < 0 || i >= hits.length) return;
				hits[i] += n;
				lockedHours += series.lockedHours[day];
			});
			return hits.some((n) => n > 0) ? [{ window, hits, lockedHours }] : [];
		});
		const total = sum(shown.flatMap((w) => w.hits));
		return total > 0 ? [{ provider, total, windows: shown }] : [];
	});
}

const usd = (n: number) => {
	const digits = n < 10 ? 2 : 0;
	return `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
};

const day = (iso: string) =>
	new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

const ranked = <T extends InsightPart>(parts: T[]): T[] =>
	parts
		.filter((p) => p.cost > 0)
		.sort(
			(a, b) => Number(a.name === OTHER.name) - Number(b.name === OTHER.name) || b.cost - a.cost
		);

/**
 * How much of the cost the leading part took. Only a part with at least half of it reads "79% of
 * it was X"; a smaller leader is named as the largest of several. "Other" sums small parts, so it
 * never leads while a named part exists, even when it is bigger.
 */
function leader<T extends InsightPart>(parts: T[], of: (top: T) => string): Sentence | null {
	const [top, ...rest] = parts;
	if (!top) return null;
	const after = ` ${of(top)}.`;
	if (!rest.length) return { before: '', figure: 'All', after: ` of it${after}` };
	const share = top.cost / sum(parts.map((p) => p.cost));
	// Rounding never claims 100% while another part has a share.
	const figure = `${Math.min(99, Math.round(share * 100))}%`;
	if (share >= 0.5) return { before: '', figure, after: ` of it${after}` };
	const named = rest.some((p) => p.cost > top.cost) ? 'named ' : '';
	return { before: `The largest ${named}share, `, figure, after: `,${after}` };
}

export function insights(
	range: RangeSummary,
	limits?: LimitsSummary,
	{ voice = 'you' }: InsightsOptions = {}
): Insights {
	const subject = voice === 'I' ? 'I' : 'You';
	const own = voice === 'I' ? 'my' : 'your';
	const points = range.series.map(({ start, cost }) => ({ start, cost }));
	const count = points.length;

	const max = Math.max(0, ...points.map((p) => p.cost));
	const peak = max > 0 ? points.findIndex((p) => p.cost === max) : null;
	const period = range.range === 'all' ? 'in total' : `in ${count} days`;

	const agents = ranked(
		groupAgents(range.providers).map((g): InsightPart => ({
			name: g.label,
			color: g.color,
			cost: g.cost,
			...(g.key === 'other' && {
				members: g.members.map(({ provider, cost, tokens }) => ({ provider, cost, tokens }))
			})
		}))
	);
	const machines = ranked(range.devices);
	const ranOn = (d: DeviceLine) =>
		d.name === OTHER.name
			? 'ran on other machines'
			: // Cursor's usage is per account and arrives as a device of its own.
				d.pricingSource === 'cursor'
				? `came from ${own} Cursor account`
				: `ran on ${own} ${d.name}`;

	const hits = limits && range.range !== 'all' ? limitsForRange(limits, range) : null;
	const limited =
		hits &&
		points.map((_, i) =>
			hits.filter((l) => l.windows.some((w) => w.hits[i] > 0)).map((l) => AGENTS[l.provider].label)
		);
	const daysHit = limited?.filter((names) => names.length > 0).length;

	return {
		range: range.range,
		bucket: range.bucket,
		points,
		peak,
		totalCost: range.totalCost,
		sessions: range.sessions,
		tokens: range.tokens.processed,
		agents,
		machines: machines.map(({ name, color, cost }) => ({ name, color, cost })),
		limits: limited,
		sentences: {
			total: {
				before: `${subject} used `,
				figure: peak === null ? 'no' : usd(range.totalCost),
				after:
					peak === null
						? ` AI tokens ${period}.`
						: ` of AI tokens ${period}, peaking at ${usd(max)} ${range.bucket === 'week' ? 'in the week of' : 'on'} ${day(points[peak].start)}.`
			},
			agent: leader(agents, (a) =>
				a.name === OTHER.name ? 'was a mix of small agents' : `was ${a.name}`
			),
			machine: leader(machines, ranOn),
			limits:
				daysHit === undefined
					? null
					: {
							before: `${subject} hit a usage limit on `,
							figure: daysHit ? `${daysHit} of ${count}` : 'none',
							after: daysHit ? ' days.' : ` of the ${count} days.`
						}
		}
	};
}
