import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { mergeSnapshots } from './history.ts';
import { DEVICE_ID, usageSnapshotSchema, type UsageSnapshot } from './schema.ts';

export type SaveResult = 'stored' | 'stale';

export type SnapshotStore = {
	list(): Promise<UsageSnapshot[]>;
	save(snapshot: UsageSnapshot): Promise<SaveResult>;
};

/** One device's stored snapshot, or why there is none. Throws when the file cannot be read. */
async function readStored(dir: string, id: string): Promise<UsageSnapshot | 'missing' | 'invalid'> {
	let text: string;
	try {
		text = await readFile(join(dir, `${id}.json`), 'utf8');
	} catch (err) {
		if ((err as { code?: string }).code === 'ENOENT') return 'missing';
		throw err;
	}
	try {
		const parsed = usageSnapshotSchema.safeParse(JSON.parse(text));
		return parsed.success && parsed.data.deviceId === id ? parsed.data : 'invalid';
	} catch {
		return 'invalid';
	}
}

async function loadFromDisk(dir: string): Promise<Map<string, UsageSnapshot>> {
	const out = new Map<string, UsageSnapshot>();
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return out;
	}
	for (const name of names) {
		const id = name.replace(/\.json$/, '');
		if (!name.endsWith('.json') || !DEVICE_ID.test(id)) continue;
		try {
			const stored = await readStored(dir, id);
			if (stored === 'invalid') {
				console.warn(`[big-spender] ignoring invalid snapshot file ${name}`);
			} else if (stored !== 'missing') out.set(id, stored);
		} catch (err) {
			console.warn(
				`[big-spender] could not read ${name}:`,
				err instanceof Error ? err.message : err
			);
		}
	}
	return out;
}

export function fileStore(dir: string): SnapshotStore {
	const root = resolve(dir);
	let loading: Promise<Map<string, UsageSnapshot>> | null = null;
	const snapshots = () => (loading ??= loadFromDisk(root));
	let previousSave: Promise<unknown> = Promise.resolve();

	return {
		async list() {
			return [...(await snapshots()).values()];
		},
		save(snap) {
			const run = previousSave.then(() => save(snap));
			previousSave = run.catch(() => {});
			return run;
		}
	};

	async function save(snap: UsageSnapshot): Promise<SaveResult> {
		const all = await snapshots();
		let current = all.get(snap.deviceId);
		let invalid = false;
		if (!current) {
			// The load may have skipped a file that holds history, so look again before replacing it.
			const stored = await readStored(root, snap.deviceId);
			if (stored === 'invalid') invalid = true;
			else if (stored !== 'missing') all.set(snap.deviceId, (current = stored));
		}
		if (current && Date.parse(current.generatedAt) > Date.parse(snap.generatedAt)) {
			return 'stale';
		}

		const { snapshot, droppedDays } = mergeSnapshots(current, snap);
		// loadFromDisk skips an invalid file, which would lose the whole history.
		if (!usageSnapshotSchema.safeParse(snapshot).success) {
			throw new Error(`${snap.deviceId}: merged history is invalid, the stored file is kept`);
		}
		if (droppedDays > 0) {
			console.warn(
				`[big-spender] ${snap.deviceId}: history is full, dropped the oldest ${droppedDays} day(s)`
			);
		}

		await mkdir(root, { recursive: true });
		const file = join(root, `${snap.deviceId}.json`);
		const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
		await writeFile(tmp, JSON.stringify(snapshot));
		if (invalid) {
			const aside = `${file}.invalid-${Date.now()}`;
			await rename(file, aside);
			console.warn(`[big-spender] ${snap.deviceId}: moved the invalid snapshot file to ${aside}`);
		}
		await rename(tmp, file);

		all.set(snap.deviceId, snapshot);
		return 'stored';
	}
}
