import { resolveDevices, type DeviceConfig } from '../devices.ts';
import { fileStore } from '../store.ts';
import { limitHits, summarizeLimits, type LimitHitsReport, type LimitsSummary } from '../limits.ts';
import { summarize, type UsageSummary } from '../summary.ts';
import { authorized } from './auth.ts';
import { createIngest } from './ingest.ts';
import { cachedTotals } from './totals.ts';

export {
	DEVICE_ID,
	MAX_LIMIT_WINDOWS,
	PROVIDERS,
	RANGES,
	limitWindowSchema,
	usageRowSchema,
	usageSnapshotSchema,
	type LimitWindow,
	type UsageProvider,
	type UsageRange,
	type UsageRow,
	type UsageSnapshot
} from '../schema.ts';
export {
	limitHits,
	summarizeLimits,
	type LimitHit,
	type LimitHitDevice,
	type LimitHitsReport,
	type LimitsSeries,
	type LimitsSummary,
	type LimitWindowSummary
} from '../limits.ts';
export { OTHER, PALETTE, resolveDevices, type DeviceConfig, type DeviceInfo } from '../devices.ts';
export {
	summarize,
	type Bucket,
	type CostByType,
	type DeviceLine,
	type ModelLine,
	type ProviderLine,
	type RangeSummary,
	type SeriesPoint,
	type UsageSummary
} from '../summary.ts';

export type BigSpenderOptions = {
	/** Directory for the per-device snapshot files. Use a persistent volume. */
	dataDir: string;
	/** Bearer token collectors must send. Missing or empty turns ingest off (503). */
	ingestToken: string | undefined;
	/**
	 * Bearer token for `limitHits`. Missing or empty turns it off (503), and so does a token equal to
	 * `ingestToken`: every collector holds that one.
	 */
	adminToken?: string | undefined;
	devices: DeviceConfig;
};

export type BigSpender = {
	/** Handles a collector's `POST`. Wire it to whatever route you serve ingest on. */
	ingest(request: Request): Promise<Response>;
	/** Merged totals for every range: a new object after an ingest or five minutes. */
	summary(now?: number): Promise<UsageSummary>;
	/** Subscription limit hits over the last 90 UTC days, cached like `summary`. */
	limits(now?: number): Promise<LimitsSummary>;
	/** Admin only: exact time and devices of every recorded limit hit. Never cached. */
	limitHits(request: Request): Promise<Response>;
};

export function createBigSpender({
	dataDir,
	ingestToken,
	adminToken,
	devices
}: BigSpenderOptions): BigSpender {
	const admin = adminToken?.trim();
	const store = fileStore(dataDir);
	const summary = cachedTotals(
		store,
		(snapshots, now) => summarize(snapshots, now, devices),
		(snapshots) =>
			resolveDevices(
				snapshots.map((s) => s.deviceId),
				devices
			)
	);
	const limits = cachedTotals(store, summarizeLimits);

	return {
		ingest: createIngest({
			store,
			token: ingestToken,
			onStored: () => {
				summary.drop();
				limits.drop();
			}
		}),
		summary: summary.read,
		limits: limits.read,
		async limitHits(request) {
			if (!admin) return Response.json({ error: 'admin is not configured' }, { status: 503 });
			if (admin === ingestToken?.trim()) {
				return Response.json(
					{ error: 'admin token must differ from the ingest token' },
					{ status: 503 }
				);
			}
			if (!authorized(request.headers.get('authorization'), admin)) {
				return Response.json({ error: 'unauthorized' }, { status: 401 });
			}
			return Response.json(limitHits(await store.list(), Date.now()), {
				headers: { 'cache-control': 'no-store' }
			});
		}
	};
}
