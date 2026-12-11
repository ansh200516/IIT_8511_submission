import {
	BAND_LEVEL,
	computeRisk,
	decayedMastery,
	eventFor,
	humanDays,
	MEASURED_PARAMS,
	reduceSession,
	skillForTags,
	startSession,
	updateSkillsOnMerge,
} from './engine.ts';
import type { AdaptiveBand, AdaptiveOverrideReason, IAdaptiveSession, IAdaptiveTicket, ITeamEvent, ITeamTicket, SkillStore } from './engine.ts';
import { startOfDay } from './store.ts';

/**
 * A seeded team history for the demo: five engineers working ~5 weeks of tickets. Nothing is
 * hand-written: every decision, escalation and mastery change is produced by the same engine the
 * IDE runs, driven by a simulated "true ability" per concept tag that grows when the engineer
 * writes the core themselves. Deterministic for a given day, so the dashboard is stable.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;

interface IModule {
	readonly tag: string;
	readonly file: string;
	readonly title: string;
	readonly risk: { blastRadius: number; irreversibility: number; security: number };
}

const MODULES: readonly IModule[] = [
	{ tag: 'pagination', file: 'shopcore/catalog/pagination.py', title: 'Cursor pagination for', risk: { blastRadius: 0.4, irreversibility: 0.2, security: 0.1 } },
	{ tag: 'caching', file: 'shopcore/catalog/repository.py', title: 'TTL cache for', risk: { blastRadius: 0.5, irreversibility: 0.2, security: 0.1 } },
	{ tag: 'jwt-auth', file: 'shopcore/auth/jwt_tokens.py', title: 'Token validation in', risk: { blastRadius: 0.85, irreversibility: 0.6, security: 1.0 } },
	{ tag: 'rbac', file: 'shopcore/auth/rbac.py', title: 'Role checks on', risk: { blastRadius: 0.8, irreversibility: 0.5, security: 0.9 } },
	{ tag: 'concurrency', file: 'shopcore/checkout/inventory.py', title: 'Race-free reservation in', risk: { blastRadius: 0.7, irreversibility: 0.8, security: 0.3 } },
	{ tag: 'payments', file: 'shopcore/checkout/service.py', title: 'Refund flow in', risk: { blastRadius: 0.8, irreversibility: 0.95, security: 0.6 } },
	{ tag: 'config', file: 'shopcore/config/settings.py', title: 'Settings loader for', risk: { blastRadius: 0.3, irreversibility: 0.2, security: 0.2 } },
	{ tag: 'validation', file: 'shopcore/auth/routes.py', title: 'Input validation on', risk: { blastRadius: 0.4, irreversibility: 0.3, security: 0.4 } },
];

interface ISeedEngineer {
	readonly name: string;
	/** Tags this engineer is mostly assigned (index into MODULES), and their starting true ability. */
	readonly focus: readonly number[];
	readonly ability: Readonly<Record<string, number>>;
	/** Tickets per week. */
	readonly pace: number;
}

const ENGINEERS: readonly ISeedEngineer[] = [
	{ name: 'Asha Menon', focus: [2, 3, 7, 4], ability: { 'jwt-auth': 0.75, 'rbac': 0.7, 'validation': 0.7, 'concurrency': 0.5 }, pace: 2.2 },
	{ name: 'Ravi Kumar', focus: [0, 1, 6, 0, 1], ability: { 'pagination': 0.3, 'caching': 0.25, 'config': 0.5 }, pace: 2.6 },
	{ name: 'Meera Iyer', focus: [4, 5, 1, 4], ability: { 'concurrency': 0.45, 'payments': 0.55, 'caching': 0.5 }, pace: 2.0 },
	{ name: 'Kabir Shah', focus: [3, 2, 7, 0], ability: { 'rbac': 0.25, 'jwt-auth': 0.2, 'validation': 0.35, 'pagination': 0.4 }, pace: 2.4 },
	{ name: 'Nisha Rao', focus: [5, 6, 0, 5], ability: { 'payments': 0.35, 'config': 0.6, 'pagination': 0.55 }, pace: 2.0 },
];

const REASONS: readonly AdaptiveOverrideReason[] = ['untracked_urgency', 'blocked_on_external', 'false_risk_score'];

/** mulberry32: small, fast, deterministic. */
function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export interface ISeedData {
	readonly tickets: ITeamTicket[];
	readonly events: ITeamEvent[];
	readonly engineers: string[];
}

export function generateSeed(now: number, sprint: { startedAt: number; lengthDays: number; learningBudgetHours: number }): ISeedData {
	const today = startOfDay(now);
	const random = rng(today / DAY);
	const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)];
	const tickets: ITeamTicket[] = [];
	const events: ITeamEvent[] = [];
	const historyStart = today - 35 * DAY;
	let counter = 100;

	/** Learning hours spent per sprint window, to give B_rem at any moment. */
	const spent: Array<{ at: number; hours: number }> = [];
	const budgetAt = (at: number) => {
		const sprintIndex = Math.floor((at - sprint.startedAt) / (sprint.lengthDays * DAY));
		const windowStart = sprint.startedAt + sprintIndex * sprint.lengthDays * DAY;
		const used = spent.filter(s => s.at >= windowStart && s.at < at).reduce((sum, s) => sum + s.hours, 0);
		return Math.max(0.05, 1 - used / sprint.learningBudgetHours);
	};

	// Interleave everyone's tickets in time order so the budget is shared like a real team's
	interface IJob { at: number; engineer: ISeedEngineer; module: IModule; second?: IModule }
	const jobs: IJob[] = [];
	for (const engineer of ENGINEERS) {
		let at = historyStart + random() * DAY;
		let i = 0;
		while (at < today + 0.5 * DAY) {
			const module = MODULES[engineer.focus[i % engineer.focus.length]];
			const second = random() < 0.25 ? MODULES[pick(engineer.focus)] : undefined;
			jobs.push({ at, engineer, module, second: second && second.tag !== module.tag ? second : undefined });
			at += (7 / engineer.pace) * DAY * (0.6 + 0.8 * random());
			i++;
		}
	}
	jobs.sort((a, b) => a.at - b.at);

	const ability = new Map<string, Record<string, number>>(ENGINEERS.map(e => [e.name, { ...e.ability }]));
	const skills = new Map<string, SkillStore>(ENGINEERS.map(e => [e.name, {}]));
	const touches = new Map<string, number>();

	for (const job of jobs) {
		const { engineer, module } = job;
		const id = `SEED-${counter++}`;
		const tags = job.second ? [module.tag, job.second.tag] : [module.tag];
		const files = job.second ? [module.file, job.second.file] : [module.file];
		const p0 = random() < 0.08;
		const slack = p0 ? 0.3 : pick([0.8, 1.5, 2, 2.5, 3, 3.5, 4, 5]);
		const storyPoints = pick([1, 1, 2, 2, 3]);
		const risk = {
			blastRadius: Math.max(module.risk.blastRadius, job.second?.risk.blastRadius ?? 0),
			irreversibility: Math.max(module.risk.irreversibility, job.second?.risk.irreversibility ?? 0),
			security: Math.max(module.risk.security, job.second?.risk.security ?? 0),
			notes: [],
		};
		const touchKey = `${engineer.name}|${module.file}`;
		const familiarity = Math.min(0.9, 0.1 + 0.8 * (1 - Math.exp(-(touches.get(touchKey) ?? 0) / 3)));
		const store = skills.get(engineer.name) ?? {};
		const seen = tags.some(tag => store[tag]);
		const skill = skillForTags(tags, store, job.at);
		const ticket: IAdaptiveTicket = {
			id, title: `${module.title} ${module.file.split('/').pop()}`, summary: '', storyPoints, slackDays: slack, urgency: p0 ? 'p0' : 'normal',
			conceptTags: tags, files, testFiles: [], testCommand: 'pytest', risk, regions: { core: [], edge: [] },
			teach: { question: '', pointers: [], hints: [], pseudocode: '' }, audit: { question: '', rubric: { groups: [], minGroups: 1 }, explanation: '' },
		};
		const state = {
			tDead: slack, risk: computeRisk(risk), familiarity, skill, thrash: 0,
			budgetRemaining: budgetAt(job.at), urgency: ticket.urgency, baselineDays: storyPoints * 0.5,
		};
		let session: IAdaptiveSession = startSession(ticket, state, MEASURED_PARAMS, job.at);
		const startBand = session.decision.band;
		let peak = BAND_LEVEL[startBand];
		const base = { engineer: engineer.name, ticketId: id, seed: true, conceptTags: tags, ticketOrigin: 'manager' as const };
		const deadline = new Date(job.at + slack * DAY).toISOString();
		tickets.push({
			id, title: ticket.title, summary: `Seeded history (${tags.join(', ')})`, assignee: engineer.name, files, deadline,
			storyPoints, urgency: ticket.urgency, status: 'open', createdAt: job.at - 2 * HOUR, updatedAt: job.at, seed: true,
			...(random() < 0.4 ? { risk } : {}),
		});
		events.push({
			...base, kind: 'start', at: job.at, aStar: session.decision.aStar, band: startBand, inputs: state, storyPoints,
			rationale: session.decision.rationale, terms: session.decision.terms,
			provenance: {
				deadline: 'clock', risk: random() < 0.4 ? 'manager' : 'inferred', conceptTags: 'inferred',
				familiarity: (touches.get(touchKey) ?? 0) > 0 ? 'git-blame' : 'git-log', skill: seen ? 'bkt' : 'cold-start', budgetRemaining: 'sprint',
			},
		});

		// In-progress work today stays open: only its start shows
		if (job.at > today - 0.2 * DAY) {
			tickets[tickets.length - 1] = { ...tickets[tickets.length - 1], status: 'in_progress' };
			continue;
		}

		const ab = ability.get(engineer.name) ?? {};
		const skillTrue = tags.reduce((s, tag) => s + (ab[tag] ?? 0.35), 0) / tags.length;
		let at = job.at;
		let fails = 0, hints = 0, override: AdaptiveOverrideReason | undefined;
		let passed = false;
		const push = (kind: ITeamEvent['kind'], extra: Partial<ITeamEvent>) => events.push({ ...base, kind, at, ...extra });
		const apply = (event: Parameters<typeof reduceSession>[1], source: 'terminal' | 'prompt' | 'button') => {
			const before = session.decision.band;
			session = reduceSession(session, event, MEASURED_PARAMS, ticket, source, at);
			peak = Math.max(peak, BAND_LEVEL[session.decision.band]);
			if (session.decision.band !== before) {
				push('decision', { trigger: event.kind, source, fromBand: before, band: session.decision.band, aStar: session.decision.aStar });
			}
		};

		for (let run = 0; run < 7 && !passed; run++) {
			const level = BAND_LEVEL[session.decision.band];
			// Help requests: the first on a ticket is free, later ones are hint telemetry (PRD §3.4)
			for (let h = 0; h < 3 && level <= 3 && random() < Math.pow(1 - skillTrue, 1.4) * 1.1; h++) {
				hints++;
				at += 0.4 * HOUR;
				push('hint', { band: session.decision.band });
				if (hints > 1) {
					apply(eventFor('hint'), 'prompt');
				}
			}
			if (!override && level <= 2 && random() < 0.05) {
				override = pick(REASONS);
				at += 0.1 * HOUR;
				push('override', { reason: override, band: session.decision.band });
				apply({ kind: 'override', reason: override }, 'button');
			}
			at += (1 + random() * 2) * HOUR;
			const pFail = (1 - skillTrue) * (1 - 0.75 * BAND_LEVEL[session.decision.band] / 4) * 0.95;
			if (random() < pFail) {
				fails++;
				push('test', { outcome: 'fail', band: session.decision.band });
				apply(eventFor('fail'), 'terminal');
			} else {
				passed = true;
				push('test', { outcome: 'pass', band: session.decision.band });
				apply(eventFor('pass'), 'terminal');
			}
		}

		const band: AdaptiveBand = session.decision.band;
		const engineerOwnedCore = band !== 'DO';
		let auditPassed: boolean | undefined;
		const cards: Array<'review' | 'postmortem' | 'learning'> = [];
		if (band === 'DO' && session.state.risk >= 0.7) {
			const firstTry = random() < 0.35 + 0.55 * skillTrue;
			const secondTry = firstTry || random() < 0.5;
			auditPassed = firstTry || secondTry;
			at += 0.2 * HOUR;
			push('audit', { auditPassed, attempts: firstTry ? 1 : 2, band });
			if (!auditPassed) {
				cards.push('review');
			}
		}
		if (override) {
			cards.push('review');
		}
		cards.push(band === 'DO' ? 'postmortem' : 'learning');

		const now2 = at + 0.3 * HOUR;
		const before = Object.fromEntries(tags.map(tag => [tag, decayedMastery(store[tag], now2)]));
		const nextStore = updateSkillsOnMerge(store, tags, {
			failuresResolvedUnassisted: engineerOwnedCore ? fails : 0,
			failuresResolvedWithDo: engineerOwnedCore ? 0 : fails,
			hintsUsed: Math.max(0, hints - 1),
			auditPassed,
			engineerOwnedCore,
		}, now2);
		skills.set(engineer.name, nextStore);
		const learningHours = Math.round(humanDays(session.state, MEASURED_PARAMS) * MEASURED_PARAMS.eta * (1 - session.decision.aStar) * 8 * 10) / 10;
		spent.push({ at: now2, hours: learningHours });
		const level = BAND_LEVEL[band];
		const protectedCount = level === 0 || level === 4 ? 0 : 1 + Math.floor(random() * 2);
		events.push({
			...base, kind: 'merge', at: now2, band, aStar: session.decision.aStar, startBand,
			peakBand: (Object.keys(BAND_LEVEL) as AdaptiveBand[]).find(b => BAND_LEVEL[b] === peak),
			mastery: Object.fromEntries(tags.map(tag => [tag, { before: before[tag], after: decayedMastery(nextStore[tag], now2) }])),
			skills: Object.fromEntries(tags.map(tag => [tag, nextStore[tag]])),
			evidence: { failsUnassisted: engineerOwnedCore ? fails : 0, failsWithDo: engineerOwnedCore ? 0 : fails, hintsUsed: Math.max(0, hints - 1), auditPassed, engineerOwnedCore },
			storyPoints, learningHours, guardRedactions: protectedCount, violations: protectedCount && random() < 0.3 ? 1 : 0, cards,
			reviewRevisions: Math.max(0, Math.round(4 * (1 - skillTrue) + (random() - 0.5) * 1.5 - (engineerOwnedCore ? 0 : 1))),
			answers: { teach: level === 0 ? 1 + hints : 0, partial: level >= 1 && level <= 3 ? 1 : 0, do: level === 4 ? 1 : 0 },
		});
		tickets[tickets.length - 1] = { ...tickets[tickets.length - 1], status: 'merged', updatedAt: now2 };

		// Real practice is what grows ability: writing the core yourself, less so with heavy help
		if (engineerOwnedCore) {
			for (const tag of tags) {
				ab[tag] = Math.min(0.95, (ab[tag] ?? 0.35) + 0.2 * (1 - (ab[tag] ?? 0.35)) * (1 - level / 4.5));
			}
		}
		touches.set(touchKey, (touches.get(touchKey) ?? 0) + 1);
	}

	// A few fresh, unstarted tickets so the board is never empty
	for (const [i, engineer] of ENGINEERS.slice(0, 3).entries()) {
		const module = MODULES[engineer.focus[(i + 1) % engineer.focus.length]];
		tickets.push({
			id: `SEED-${counter++}`, title: `${module.title} ${module.file.split('/').pop()} (follow-up)`, summary: 'Seeded backlog item',
			assignee: engineer.name, files: [module.file], deadline: new Date(today + (2 + i) * DAY).toISOString(),
			status: 'open', createdAt: now - (i + 1) * HOUR, updatedAt: now - (i + 1) * HOUR, seed: true,
		});
	}
	return { tickets, events, engineers: ENGINEERS.map(e => e.name) };
}
