import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ITeamEvent, ITeamTicket } from './engine.ts';
import type { IPaceRecord } from './pace.ts';

/**
 * Live team data in one JSON file (data/store.json by default). Seeded demo history is never
 * written here: it is generated in memory (seed.ts), so turning it off or resetting live data is
 * always clean.
 */

export interface ISprintSettings {
	readonly name: string;
	/** Epoch ms of day 1. */
	readonly startedAt: number;
	readonly lengthDays: number;
	/** The team-set learning budget (PS: "within a team-set learning budget"). */
	readonly learningBudgetHours: number;
}

export interface ISettings {
	readonly team: string;
	/** Show the seeded team next to live data. */
	readonly includeSeed: boolean;
	/** Aggregates over fewer engineers than this are hidden (k-anonymity floor). */
	readonly minGroup: number;
	readonly highMasteryThreshold: number;
	readonly sprint: ISprintSettings;
	/** Optional: the repository on this machine, so ticket previews can read code and git. */
	readonly repoPath?: string;
}

export interface IStoreData {
	settings: ISettings;
	tickets: ITeamTicket[];
	events: ITeamEvent[];
	engineers: string[];
	/** Learning rate per ticket id. Applies to seeded ids too: the lead can open any ticket. */
	paces: Record<string, IPaceRecord>;
}

const DAY = 86_400_000;

export function defaultSettings(now: number): ISettings {
	return {
		team: 'Commerce Platform squad',
		includeSeed: true,
		minGroup: 2,
		highMasteryThreshold: 0.7,
		sprint: { name: 'Sprint 24', startedAt: startOfDay(now) - 5 * DAY, lengthDays: 10, learningBudgetHours: 80 },
	};
}

export function startOfDay(at: number): number {
	const d = new Date(at);
	d.setHours(0, 0, 0, 0);
	return d.getTime();
}

export class Store {
	data: IStoreData;

	constructor(private readonly path: string | undefined, now = Date.now()) {
		this.data = { settings: defaultSettings(now), tickets: [], events: [], engineers: [], paces: {} };
		if (path && existsSync(path)) {
			try {
				const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<IStoreData>;
				this.data = {
					settings: { ...this.data.settings, ...(raw.settings ?? {}), sprint: { ...this.data.settings.sprint, ...(raw.settings?.sprint ?? {}) } },
					tickets: raw.tickets ?? [],
					events: raw.events ?? [],
					engineers: raw.engineers ?? [],
					paces: raw.paces ?? {},
				};
			} catch {
				// A corrupt file starts fresh rather than taking the dashboard down
			}
		}
	}

	save(): void {
		if (!this.path) {
			return;
		}
		mkdirSync(dirname(this.path), { recursive: true });
		const tmp = `${this.path}.tmp`;
		writeFileSync(tmp, JSON.stringify(this.data, null, 1));
		renameSync(tmp, this.path);
	}

	addEngineer(name: string): void {
		const clean = name.trim();
		if (clean && !this.data.engineers.some(e => e.toLowerCase() === clean.toLowerCase())) {
			this.data.engineers.push(clean);
		}
	}
}
