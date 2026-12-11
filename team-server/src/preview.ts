import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
	BAND_SHORT,
	chooseFamiliarity,
	completeTicket,
	computeRisk,
	decide,
	MEASURED_PARAMS,
	parseGitLog,
	skillForTags,
} from './engine.ts';
import type { AdaptiveBand, IAdaptiveTaskState, IGitFileStats, ISkillRecord, ITeamEvent, ITeamTicket, SkillStore } from './engine.ts';
import type { ISettings } from './store.ts';

/**
 * What mode Lumi would start a ticket in, computed on the manager's side with the same engine
 * and the same inference as the IDE. When the server can see the repository (settings.repoPath),
 * it reads the code and git history like the IDE would; otherwise it infers from the path alone
 * and says so. The IDE measures again when the engineer actually starts the ticket.
 */

export interface IPreview {
	readonly band: AdaptiveBand;
	readonly label: string;
	readonly aStar: number;
	readonly rationale: string;
	readonly inputs: IAdaptiveTaskState;
	readonly provenance: Readonly<Record<string, string>>;
	readonly conceptTags: readonly string[];
	readonly core: readonly string[];
	readonly edge: readonly string[];
	readonly testCommand: string;
	readonly riskNotes: readonly string[];
	readonly sawCode: boolean;
	readonly terms: Readonly<Record<string, number>>;
}

export type PartialTeamTicket = Omit<ITeamTicket, 'status' | 'createdAt' | 'updatedAt'>;

/** The engineer's latest BKT record per tag, from the merges their IDE pushed. */
export function engineerSkills(events: readonly ITeamEvent[], engineer: string): SkillStore {
	const store: Record<string, ISkillRecord> = {};
	for (const m of events.filter(e => e.kind === 'merge' && e.engineer.toLowerCase() === engineer.toLowerCase()).sort((a, b) => a.at - b.at)) {
		Object.assign(store, m.skills ?? {});
	}
	return store;
}

export function budgetRemaining(events: readonly ITeamEvent[], settings: ISettings, now: number): number {
	const sp = settings.sprint;
	const spent = events.filter(e => e.kind === 'merge' && e.at >= sp.startedAt && e.at < sp.startedAt + sp.lengthDays * 86_400_000).reduce((s, m) => s + (m.learningHours ?? 0), 0);
	return Math.max(0.05, 1 - spent / Math.max(1, sp.learningBudgetHours));
}

function git(repo: string, args: string[]): string | undefined {
	try {
		return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
	} catch {
		return undefined;
	}
}

/** Files, code and git stats for the ticket, when the repository is on this machine. */
export function observeRepo(repoPath: string | undefined, files: readonly string[], engineer: string, now: number) {
	if (!repoPath || !existsSync(repoPath)) {
		return { code: {}, repoFiles: undefined, git: undefined as IGitFileStats | undefined, blame: undefined as number | undefined };
	}
	const root = resolve(repoPath);
	const code: Record<string, string> = {};
	for (const f of files) {
		const p = join(root, f);
		if (p.startsWith(root) && existsSync(p)) {
			try {
				code[f] = readFileSync(p, 'utf8').slice(0, 200_000);
			} catch { /* unreadable: inferred from the path */ }
		}
	}
	const repoFiles = git(root, ['ls-files'])?.split('\n').filter(Boolean);
	const log = git(root, ['log', '-n', '300', '--format=%an%x09%ae%x09%ct', '--', ...files]);
	const stats = log !== undefined ? parseGitLog(log, { name: engineer }, now) : undefined;
	let total = 0, mine = 0;
	for (const f of files) {
		for (const line of (git(root, ['blame', '--line-porcelain', '--', f]) ?? '').split('\n')) {
			if (line.startsWith('author ')) {
				total++;
				mine += line.slice(7).trim().toLowerCase() === engineer.toLowerCase() ? 1 : 0;
			}
		}
	}
	return { code, repoFiles, git: stats, blame: total > 0 ? Math.round((mine / total) * 1000) / 1000 : undefined };
}

export function repoFileList(repoPath: string | undefined): string[] {
	return repoPath && existsSync(repoPath) ? (git(resolve(repoPath), ['ls-files'])?.split('\n').filter(Boolean) ?? []) : [];
}

export function previewTicket(partial: PartialTeamTicket, ctx: { readonly events: readonly ITeamEvent[]; readonly settings: ISettings; readonly now: number }): IPreview {
	const { now } = ctx;
	const obs = observeRepo(ctx.settings.repoPath, partial.files, partial.assignee, now);
	const o = partial.overrides ?? {};
	const risk = o.risk !== undefined ? { blastRadius: o.risk, irreversibility: o.risk, security: o.risk } : partial.risk;
	const { ticket, provenance, riskNotes } = completeTicket({ ...partial, origin: 'manager', risk }, { code: obs.code, repoFiles: obs.repoFiles, git: obs.git, now });

	const skills = engineerSkills(ctx.events, partial.assignee);
	const known = ticket.conceptTags.some(tag => skills[tag]);
	const fam = chooseFamiliarity(obs.blame, obs.git);
	const inputs: IAdaptiveTaskState = {
		tDead: ticket.slackDays,
		risk: computeRisk(ticket.risk),
		familiarity: o.familiarity ?? fam.value ?? 0.5,
		skill: o.skill ?? skillForTags(ticket.conceptTags, skills, now),
		thrash: 0,
		budgetRemaining: budgetRemaining(ctx.events, ctx.settings, now),
		urgency: ticket.urgency,
		baselineDays: ticket.storyPoints * 0.5,
	};
	const decision = decide(inputs, MEASURED_PARAMS, { kind: 'start' }, undefined, undefined, ticket);
	return {
		band: decision.band,
		label: BAND_SHORT[decision.band],
		aStar: decision.aStar,
		rationale: decision.rationale,
		inputs,
		provenance: {
			...provenance,
			risk: o.risk !== undefined ? 'manager' : provenance.risk,
			familiarity: o.familiarity !== undefined ? 'manager' : fam.source,
			skill: o.skill !== undefined ? 'manager' : known ? 'bkt' : 'cold-start',
			budgetRemaining: 'sprint',
		},
		conceptTags: ticket.conceptTags,
		core: ticket.regions.core.map(r => r.name),
		edge: ticket.regions.edge.map(r => r.name),
		testCommand: ticket.testCommand,
		riskNotes,
		sawCode: Object.keys(obs.code).length > 0,
		terms: Object.fromEntries(Object.entries(decision.terms).map(([k, v]) => [k, Math.round(v * 1000) / 1000])),
	};
}
