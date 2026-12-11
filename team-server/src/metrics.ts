import { BAND_LEVEL, BAND_SHORT, CALIBRATED_PARAMS, decayedMastery, lambdaT } from './engine.ts';
import type { AdaptiveBand, ISkillRecord, ITeamEvent, ITeamTicket } from './engine.ts';
import type { ISettings } from './store.ts';

/**
 * The manager view. It answers the problem statement's four questions from what the IDEs pushed:
 *   1. proof of skill growth   2. AI necessity   3. data visibility   4. failure handling
 *
 * Visibility rule (the team's choice, stated on the dashboard): per engineer, a manager sees ONLY
 * skill growth (mastery per concept tag over time). Everything behavioural (hints, failures,
 * overrides, Do share, audit results) is aggregated over the team and hidden when fewer than
 * `minGroup` engineers contribute. Nothing in this file's output type can hold a per-engineer
 * behavioural value; test/privacy.test.ts walks the output to keep it that way.
 */

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const BANDS: AdaptiveBand[] = ['TEACH', 'PARTIAL_CONTRACT_TESTS', 'PARTIAL_FADED_SCAFFOLD', 'PARTIAL_DRAFT_BLANKS', 'DO'];
const round = (value: number, places = 3) => Math.round(value * 10 ** places) / 10 ** places;

export interface ISuppressed {
	readonly suppressed: true;
	readonly reason: string;
}
type Guarded<T> = T | ISuppressed;

export interface ISkillPoint { readonly at: number; readonly mastery: number }

export interface IEngineerSkill {
	readonly name: string;
	readonly seed: boolean;
	readonly series: Readonly<Record<string, readonly ISkillPoint[]>>;
	readonly current: Readonly<Record<string, number>>;
	/** Mean over tags of (latest mastery after a ticket − mastery before the first ticket on it). */
	readonly growth: number;
}

export interface IManagerOverview {
	readonly generatedAt: number;
	readonly mode: { readonly includeSeed: boolean; readonly minGroup: number; readonly engineers: number; readonly liveEngineers: number };
	readonly sprint: Guarded<{
		readonly name: string;
		readonly day: number;
		readonly lengthDays: number;
		readonly budget: { readonly totalHours: number; readonly spentHours: number; readonly remaining: number; readonly remainingByDay: readonly number[]; readonly lambdaByDay: readonly number[] };
		readonly pointsByDay: readonly number[];
		readonly atrophyByDay: readonly (number | null)[];
		readonly atrophyNow: number | null;
		readonly velocityPerDay: number;
	}>;
	readonly skillGrowth: {
		readonly engineers: readonly IEngineerSkill[];
		readonly tags: readonly string[];
		readonly coverage: readonly { readonly tag: string; readonly high: number; readonly developing: number; readonly novice: number }[];
		readonly callouts: readonly string[];
		readonly evidence: Guarded<{
			readonly weeks: readonly string[];
			readonly hintDepthByRepeat: readonly { readonly repeat: string; readonly avgHints: number; readonly tickets: number }[];
			readonly unassistedDebugRate: readonly (number | null)[];
			readonly auditPassRate: readonly (number | null)[];
			readonly reviewRevisions: readonly (number | null)[] | null;
			readonly growthByBand: readonly { readonly band: string; readonly avgGain: number; readonly tickets: number }[];
		}>;
	};
	readonly aiNecessity: Guarded<{
		readonly decisions: number;
		readonly tickets: number;
		readonly bandMix: readonly { readonly band: string; readonly share: number; readonly count: number }[];
		readonly aStarHistogram: readonly number[];
		readonly guardRedactions: number;
		readonly violationsCaught: number;
		readonly llmWork: { readonly teachAnswers: number; readonly scaffolds: number; readonly patches: number; readonly auditsGraded: number };
		readonly example?: { readonly ticketId: string; readonly band: string; readonly aStar: number; readonly rationale: string; readonly inputs: Readonly<Record<string, number | string>>; readonly provenance: Readonly<Record<string, string>>; readonly terms: Readonly<Record<string, number>> };
	}>;
	readonly visibility: {
		readonly minGroup: number;
		readonly managerSees: readonly string[];
		readonly engineerOnly: readonly string[];
		readonly suppressed: readonly string[];
	};
	readonly failureHandling: Guarded<{
		readonly starts: number;
		readonly coldStart: { readonly skill: number; readonly familiarityFromGit: number; readonly shareZeroSetup: number };
		readonly circuitBreaker: { readonly teachStarts: number; readonly escalated: number; readonly escalations: number; readonly avgFailsBeforeEscalation: number | null; readonly trappedInTeach: number };
		readonly overrides: { readonly total: number; readonly byReason: Readonly<Record<string, number>> };
		readonly cards: Readonly<Record<string, number>>;
		readonly audits: { readonly taken: number; readonly passed: number; readonly waived: number };
	}>;
	readonly tickets: readonly IManagerTicketRow[];
}

/** A ticket on the board: what the policy decided for it, never how the engineer behaved on it. */
export interface IManagerTicketRow {
	readonly id: string;
	readonly title: string;
	readonly assignee: string;
	readonly status: string;
	readonly deadline?: string;
	readonly createdAt: number;
	readonly seed: boolean;
	readonly files: readonly string[];
	readonly startBand?: string;
	readonly startAStar?: number;
	readonly startRationale?: string;
	readonly startInputs?: Readonly<Record<string, number | string>>;
	readonly provenance?: Readonly<Record<string, string>>;
	readonly previewBand?: string;
	readonly previewAStar?: number;
}

export interface IOverviewInput {
	readonly tickets: readonly (ITeamTicket & { readonly preview?: { readonly band: AdaptiveBand; readonly aStar: number } })[];
	readonly events: readonly ITeamEvent[];
	readonly engineers: readonly string[];
	readonly settings: ISettings;
	readonly now: number;
}

const people = (events: readonly ITeamEvent[]) => new Set(events.map(e => e.engineer));

export function managerOverview(input: IOverviewInput): IManagerOverview {
	const { events, settings, now } = input;
	const k = Math.max(1, settings.minGroup);
	const suppressed: string[] = [];
	const guard = <T>(name: string, contributing: readonly ITeamEvent[], build: () => T): Guarded<T> => {
		const n = people(contributing).size;
		if (n < k) {
			suppressed.push(name);
			return { suppressed: true, reason: n === 0 ? 'No data yet.' : `Only ${n} engineer${n === 1 ? '' : 's'} contributed; the privacy floor is ${k}.` };
		}
		return build();
	};

	const merges = events.filter(e => e.kind === 'merge');
	const starts = events.filter(e => e.kind === 'start');
	const engineerNames = [...new Set([...input.engineers, ...events.map(e => e.engineer)])];
	const liveEngineers = new Set(events.filter(e => !e.seed).map(e => e.engineer)).size;

	// ---------------------------------------------------------------------------------------- sprint
	const sp = settings.sprint;
	const sprintEnd = sp.startedAt + sp.lengthDays * DAY;
	const inSprint = (e: ITeamEvent) => e.at >= sp.startedAt && e.at < sprintEnd;
	const sprintMerges = merges.filter(inSprint);
	const day = Math.max(1, Math.min(sp.lengthDays, Math.ceil((now - sp.startedAt) / DAY)));
	const sprint = guard('sprint health', events.filter(inSprint), () => {
		const remainingByDay: number[] = [];
		const lambdaByDay: number[] = [];
		const pointsByDay: number[] = [];
		const atrophyByDay: (number | null)[] = [];
		let spent = 0;
		for (let d = 0; d < day; d++) {
			const from = sp.startedAt + d * DAY, to = from + DAY;
			const todays = sprintMerges.filter(m => m.at >= from && m.at < to);
			spent += todays.reduce((s, m) => s + (m.learningHours ?? 0), 0);
			const remaining = Math.max(0, 1 - spent / sp.learningBudgetHours);
			remainingByDay.push(round(remaining));
			lambdaByDay.push(round(lambdaT({ budgetRemaining: remaining } as never, CALIBRATED_PARAMS)));
			pointsByDay.push(todays.reduce((s, m) => s + (m.storyPoints ?? 0), 0));
			atrophyByDay.push(atrophyIndex(merges.filter(m => m.at >= to - WEEK && m.at < to)));
		}
		const totalPoints = pointsByDay.reduce((a, b) => a + b, 0);
		return {
			name: sp.name, day, lengthDays: sp.lengthDays,
			budget: { totalHours: sp.learningBudgetHours, spentHours: round(spent, 1), remaining: remainingByDay[remainingByDay.length - 1] ?? 1, remainingByDay, lambdaByDay },
			pointsByDay, atrophyByDay, atrophyNow: atrophyByDay[atrophyByDay.length - 1] ?? null, velocityPerDay: round(totalPoints / day, 2),
		};
	});

	// ----------------------------------------------------------------------------- 1. skill growth
	const tagSet = new Set<string>();
	const engineers: IEngineerSkill[] = engineerNames.map(name => {
		const mine = merges.filter(m => m.engineer === name && m.mastery).sort((a, b) => a.at - b.at);
		const series: Record<string, ISkillPoint[]> = {};
		const latest: Record<string, ISkillRecord> = {};
		const startedAt = (m: ITeamEvent) => starts.find(s => s.engineer === m.engineer && s.ticketId === m.ticketId)?.at ?? m.at - DAY / 4;
		for (const m of mine) {
			for (const [tag, change] of Object.entries(m.mastery ?? {})) {
				tagSet.add(tag);
				const s = series[tag] ??= [{ at: Math.min(startedAt(m), m.at - 1), mastery: round(change.before) }];
				s.push({ at: m.at, mastery: round(change.after) });
				const record = m.skills?.[tag];
				if (record) {
					latest[tag] = record;
				}
			}
		}
		const current = Object.fromEntries(Object.keys(series).map(tag => [tag, round(latest[tag] ? decayedMastery(latest[tag], now) : series[tag][series[tag].length - 1].mastery)]));
		const gains = Object.values(series).map(points => points[points.length - 1].mastery - points[0].mastery);
		// End each line today, at the mastery that forgetting has left
		for (const [tag, points] of Object.entries(series)) {
			if (now - points[points.length - 1].at > DAY / 2) {
				points.push({ at: now, mastery: current[tag] });
			}
		}
		return { name, seed: mine.length > 0 && mine.every(m => m.seed), series, current, growth: gains.length ? round(gains.reduce((a, b) => a + b, 0) / gains.length) : 0 };
	}).filter(e => Object.keys(e.series).length > 0 || input.engineers.includes(e.name));
	const tags = [...tagSet].sort();
	const coverage = tags.map(tag => {
		const levels = engineers.map(e => e.current[tag] ?? 0);
		return {
			tag,
			high: levels.filter(v => v >= settings.highMasteryThreshold).length,
			developing: levels.filter(v => v >= 0.4 && v < settings.highMasteryThreshold).length,
			novice: levels.filter(v => v < 0.4).length,
		};
	});
	const callouts = coverage.filter(c => c.high <= 1).map(c => c.high === 0 ? `No engineer has high mastery in ${c.tag} yet` : `Only 1 engineer has high mastery in ${c.tag}`);

	const weekStarts = Array.from({ length: 5 }, (_, i) => now - (5 - i) * WEEK);
	const byWeek = <T>(pick: (week: ITeamEvent[]) => T) => weekStarts.map(start => pick(merges.filter(m => m.at >= start && m.at < start + WEEK)));
	const evidence = guard('skill evidence', merges, () => {
		// Hint depth on the n-th ticket an engineer does with the same concept tag (owned-core work)
		const seen = new Map<string, number>();
		const buckets = new Map<string, number[]>();
		for (const m of [...merges].sort((a, b) => a.at - b.at)) {
			for (const tag of m.conceptTags ?? []) {
				const key = `${m.engineer}|${tag}`;
				const n = (seen.get(key) ?? 0) + 1;
				seen.set(key, n);
				if (m.evidence?.engineerOwnedCore) {
					const label = n >= 4 ? '4th+' : ['1st', '2nd', '3rd'][n - 1];
					(buckets.get(label) ?? buckets.set(label, []).get(label))!.push(m.evidence.hintsUsed);
				}
			}
		}
		const hintDepthByRepeat = ['1st', '2nd', '3rd', '4th+'].filter(l => buckets.has(l)).map(label => {
			const values = buckets.get(label) ?? [];
			return { repeat: label, avgHints: round(values.reduce((a, b) => a + b, 0) / values.length, 2), tickets: values.length };
		});
		const rate = (num: number, den: number) => den > 0 ? round(num / den) : null;
		const withRevisions = merges.some(m => m.reviewRevisions !== undefined);
		const gainByBand = new Map<string, number[]>();
		for (const m of merges) {
			if (!m.startBand || !m.mastery) {
				continue;
			}
			const gains = Object.values(m.mastery).map(c => c.after - c.before);
			const label = BAND_LEVEL[m.startBand] === 0 ? 'Teach' : BAND_LEVEL[m.startBand] === 4 ? 'Do' : 'Partial';
			(gainByBand.get(label) ?? gainByBand.set(label, []).get(label))!.push(gains.reduce((a, b) => a + b, 0) / Math.max(1, gains.length));
		}
		return {
			weeks: weekStarts.map(w => new Date(w).toISOString().slice(5, 10)),
			hintDepthByRepeat,
			unassistedDebugRate: byWeek(week => {
				const own = week.reduce((s, m) => s + (m.evidence?.failsUnassisted ?? 0), 0);
				const ai = week.reduce((s, m) => s + (m.evidence?.failsWithDo ?? 0), 0);
				return rate(own, own + ai);
			}),
			auditPassRate: byWeek(week => {
				const audited = week.filter(m => m.evidence?.auditPassed !== undefined);
				return rate(audited.filter(m => m.evidence?.auditPassed).length, audited.length);
			}),
			reviewRevisions: withRevisions ? byWeek(week => {
				const values = week.map(m => m.reviewRevisions).filter((v): v is number => v !== undefined);
				return values.length ? round(values.reduce((a, b) => a + b, 0) / values.length, 2) : null;
			}) : null,
			growthByBand: ['Teach', 'Partial', 'Do'].filter(l => gainByBand.has(l)).map(band => {
				const values = gainByBand.get(band) ?? [];
				return { band, avgGain: round(values.reduce((a, b) => a + b, 0) / values.length), tickets: values.length };
			}),
		};
	});

	// ----------------------------------------------------------------------------- 2. AI necessity
	const decisions = events.filter(e => e.kind === 'start' || e.kind === 'decision');
	const aiNecessity = guard('AI necessity', events, () => {
		const counts = BANDS.map(band => starts.filter(s => s.band === band).length);
		const histogram = Array.from({ length: 10 }, (_, i) => starts.filter(s => s.aStar !== undefined && Math.min(9, Math.floor(s.aStar * 10)) === i).length);
		const sum = (pick: (m: ITeamEvent) => number) => merges.reduce((s, m) => s + pick(m), 0);
		const example = [...starts].reverse().find(s => s.terms && s.inputs && !s.seed) ?? [...starts].reverse().find(s => s.terms && s.inputs);
		return {
			decisions: decisions.length,
			tickets: starts.length,
			bandMix: BANDS.map((band, i) => ({ band: BAND_SHORT[band], count: counts[i], share: starts.length ? round(counts[i] / starts.length) : 0 })),
			aStarHistogram: histogram,
			guardRedactions: sum(m => m.guardRedactions ?? 0),
			violationsCaught: sum(m => m.violations ?? 0),
			llmWork: {
				teachAnswers: sum(m => m.answers?.teach ?? 0),
				scaffolds: sum(m => m.answers?.partial ?? 0),
				patches: sum(m => m.answers?.do ?? 0),
				auditsGraded: events.filter(e => e.kind === 'audit').length,
			},
			example: example && example.inputs && example.band && example.aStar !== undefined ? {
				ticketId: example.ticketId,
				band: BAND_SHORT[example.band],
				aStar: example.aStar,
				rationale: example.rationale ?? '',
				inputs: {
					'deadline slack (days)': round(example.inputs.tDead, 2), risk: round(example.inputs.risk, 2), familiarity: round(example.inputs.familiarity, 2),
					skill: round(example.inputs.skill, 2), 'learning budget left': round(example.inputs.budgetRemaining, 2), urgency: example.inputs.urgency,
				},
				provenance: example.provenance ?? {},
				terms: Object.fromEntries(Object.entries(example.terms ?? {}).map(([key, v]) => [key, round(v)])),
			} : undefined,
		};
	});

	// -------------------------------------------------------------------------- 4. failure handling
	const failureHandling = guard('failure handling', events, () => {
		const teachStarts = starts.filter(s => s.band === 'TEACH');
		const escalations = events.filter(e => e.kind === 'decision' && e.fromBand && e.band && BAND_LEVEL[e.band] > BAND_LEVEL[e.fromBand] && e.trigger !== 'override');
		const escalatedTickets = new Set(escalations.map(e => `${e.engineer}|${e.ticketId}`));
		const failsBefore = [...escalatedTickets].map(key => {
			const first = escalations.filter(e => `${e.engineer}|${e.ticketId}` === key).sort((a, b) => a.at - b.at)[0];
			return events.filter(e => `${e.engineer}|${e.ticketId}` === key && e.kind === 'test' && e.outcome === 'fail' && e.at <= first.at).length;
		});
		const teachMerged = merges.filter(m => m.startBand === 'TEACH');
		const overrides = events.filter(e => e.kind === 'override');
		const byReason: Record<string, number> = {};
		for (const o of overrides) {
			byReason[o.reason ?? 'unknown'] = (byReason[o.reason ?? 'unknown'] ?? 0) + 1;
		}
		const cards: Record<string, number> = { review: 0, postmortem: 0, learning: 0 };
		for (const m of merges) {
			for (const c of m.cards ?? []) {
				cards[c] = (cards[c] ?? 0) + 1;
			}
		}
		const audits = events.filter(e => e.kind === 'audit');
		const coldSkill = starts.filter(s => s.provenance?.skill === 'cold-start').length;
		const gitFam = starts.filter(s => s.provenance?.familiarity === 'git-blame' || s.provenance?.familiarity === 'git-log').length;
		const zeroSetup = starts.filter(s => s.provenance && s.provenance.familiarity !== 'manager' && s.provenance.skill !== 'manager').length;
		return {
			starts: starts.length,
			coldStart: { skill: coldSkill, familiarityFromGit: gitFam, shareZeroSetup: starts.length ? round(zeroSetup / starts.length) : 0 },
			circuitBreaker: {
				teachStarts: teachStarts.length,
				escalated: teachStarts.filter(s => escalatedTickets.has(`${s.engineer}|${s.ticketId}`)).length,
				escalations: escalations.length,
				avgFailsBeforeEscalation: failsBefore.length ? round(failsBefore.reduce((a, b) => a + b, 0) / failsBefore.length, 2) : null,
				trappedInTeach: teachMerged.filter(m => m.band === 'TEACH' && (m.evidence?.failsUnassisted ?? 0) >= 3).length,
			},
			overrides: { total: overrides.length, byReason },
			cards,
			audits: { taken: audits.length, passed: audits.filter(a => a.auditPassed).length, waived: audits.filter(a => a.auditPassed === false).length },
		};
	});

	// ------------------------------------------------------------------------------------- tickets
	const startOf = new Map<string, ITeamEvent>();
	for (const s of starts) {
		const key = `${s.engineer}|${s.ticketId}`;
		if (!startOf.has(key)) {
			startOf.set(key, s);
		}
	}
	const tickets: IManagerTicketRow[] = input.tickets.map(t => {
		const s = startOf.get(`${t.assignee}|${t.id}`) ?? starts.find(e => e.ticketId === t.id);
		return {
			id: t.id, title: t.title, assignee: t.assignee, status: t.status, deadline: t.deadline, createdAt: t.createdAt, seed: Boolean(t.seed), files: t.files,
			startBand: s?.band ? BAND_SHORT[s.band] : undefined,
			startAStar: s?.aStar,
			startRationale: s?.rationale,
			startInputs: s?.inputs ? { tDead: round(s.inputs.tDead, 2), risk: round(s.inputs.risk, 2), familiarity: round(s.inputs.familiarity, 2), skill: round(s.inputs.skill, 2), budget: round(s.inputs.budgetRemaining, 2) } : undefined,
			provenance: s?.provenance,
			previewBand: t.preview ? BAND_SHORT[t.preview.band] : undefined,
			previewAStar: t.preview?.aStar,
		};
	}).sort((a, b) => b.createdAt - a.createdAt);

	return {
		generatedAt: now,
		mode: { includeSeed: settings.includeSeed, minGroup: k, engineers: engineers.length, liveEngineers },
		sprint,
		skillGrowth: { engineers, tags, coverage, callouts, evidence },
		aiNecessity,
		visibility: {
			minGroup: k,
			managerSees: [
				'Each engineer\'s mastery per concept tag over time (skill growth only)',
				'Team skill coverage per concept tag',
				'Team learning-budget burn and its shadow price λ_t',
				'Team velocity against the atrophy-risk index',
				'Team-level evidence trends: hint depth on repeat tags, unassisted debug rate, audit pass rate',
				'Team-level failure handling: cold starts, escalations, overrides by reason, deferred cards',
				'Per ticket: the mode the policy chose at the start, its inputs and why',
				'Per ticket: the learning rate the lead set (slow, steady or fast), which changes teaching pace and not the level',
			],
			engineerOnly: [
				'Their own hint history and every hint they asked for',
				'Their own failed test runs and escalations on each ticket',
				'Their own Force Do overrides and reasons',
				'Their own diff-audit answers and results',
				'How much of each ticket the AI wrote for them (Do share)',
			],
			suppressed,
		},
		failureHandling,
		tickets,
	};
}

/** PRD §5.3 atrophy-risk index over a set of merges: AI-written work without proof of understanding. */
export function atrophyIndex(merges: readonly ITeamEvent[]): number | null {
	if (merges.length === 0) {
		return null;
	}
	const doShare = merges.filter(m => m.evidence && !m.evidence.engineerOwnedCore).length / merges.length;
	const audited = merges.filter(m => m.evidence?.auditPassed !== undefined);
	const auditPass = audited.length ? audited.filter(m => m.evidence?.auditPassed).length / audited.length : 1;
	const own = merges.reduce((s, m) => s + (m.evidence?.failsUnassisted ?? 0), 0);
	const all = own + merges.reduce((s, m) => s + (m.evidence?.failsWithDo ?? 0), 0);
	const unassisted = all > 0 ? own / all : 1;
	return round(0.5 * doShare * (1 - auditPass) + 0.5 * (1 - unassisted));
}
