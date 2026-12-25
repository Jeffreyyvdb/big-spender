import { isDeepStrictEqual } from 'node:util';
import type { UsageSnapshot } from '../schema.ts';
import type { SnapshotStore } from '../store.ts';

const SUMMARY_TTL_MS = 5 * 60 * 1000;
const DAY_MS = 86_400_000;

/**
 * Caches what `compute` returns for SUMMARY_TTL_MS. After that the caller gets a new object with the
 * time of its call, computed again only if the outcome can differ: another UTC day (all that
 * `summarize` and `summarizeLimits` take from the clock besides `generatedAt`), another snapshot
 * (the store replaces them, it never edits one), or another `config`, which may be edited in place.
 */
export function cachedTotals<T extends { generatedAt: string }>(
	store: SnapshotStore,
	compute: (snapshots: UsageSnapshot[], now: number) => T,
	config: (snapshots: UsageSnapshot[]) => unknown = () => null
) {
	let last: {
		value: T;
		computedAt: number;
		/** Never handed out, so a caller that edits `value` spoils it until the TTL at most. */
		pristine: T;
		snapshots: UsageSnapshot[];
		config: unknown;
	} | null = null;

	return {
		/** After an ingest. Also lets go of the replaced snapshot. */
		drop() {
			last = null;
		},
		async read(now = Date.now()): Promise<T> {
			// Check the cache after the await, with nothing async from there on: of the callers waiting for
			// the list, the first computes and the others find its value.
			const snapshots = await store.list();
			if (last && now - last.computedAt < SUMMARY_TTL_MS) return last.value;
			const used = config(snapshots);
			if (
				last &&
				Math.floor(now / DAY_MS) === Math.floor(last.computedAt / DAY_MS) &&
				snapshots.length === last.snapshots.length &&
				snapshots.every((s, i) => s === last!.snapshots[i]) &&
				isDeepStrictEqual(used, last.config)
			) {
				const generatedAt = new Date(now).toISOString();
				last.value = { ...structuredClone(last.pristine), generatedAt };
				last.computedAt = now;
				return last.value;
			}
			const value = compute(snapshots, now);
			last = { value, computedAt: now, pristine: structuredClone(value), snapshots, config: used };
			return value;
		}
	};
}
