/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Types for the adaptive companion (PRD "Accelerate Without Atrophy"): a deterministic optimizer
 * picks how much the AI does for each task, a policy compiler turns that into capabilities, and a
 * guard enforces them on everything the model produces.
 */

/** The five-level assistance ladder of PRD §4.1. "Do + Gate" is DO with a diff-audit gate. */
export type AdaptiveBand =
	| 'TEACH'
	| 'PARTIAL_CONTRACT_TESTS'
	| 'PARTIAL_FADED_SCAFFOLD'
	| 'PARTIAL_DRAFT_BLANKS'
	| 'DO';

export const ADAPTIVE_BANDS: readonly AdaptiveBand[] = ['TEACH', 'PARTIAL_CONTRACT_TESTS', 'PARTIAL_FADED_SCAFFOLD', 'PARTIAL_DRAFT_BLANKS', 'DO'];

export const ADAPTIVE_BAND_LABELS: Readonly<Record<AdaptiveBand, string>> = {
	TEACH: 'Teach',
	PARTIAL_CONTRACT_TESTS: 'Partial · Contract & Tests',
	PARTIAL_FADED_SCAFFOLD: 'Partial · Faded Scaffold',
	PARTIAL_DRAFT_BLANKS: 'Partial · Draft + Blanks',
	DO: 'Do',
};

/** The state names of PRD §2.2, used when the change of band is said aloud. */
export const ADAPTIVE_BAND_STATE_NAMES: Readonly<Record<AdaptiveBand, string>> = {
	TEACH: 'Teach',
	PARTIAL_CONTRACT_TESTS: 'Partial-Light',
	PARTIAL_FADED_SCAFFOLD: 'Partial-Mid',
	PARTIAL_DRAFT_BLANKS: 'Partial-Heavy',
	DO: 'Do',
};

/** PRD §3.5 hyperparameters. */
export interface IAdaptiveHyperparameters {
	/** AI speedup efficiency η. */
	readonly eta: number;
	/** Unassisted slowdown factors α_s, α_f. */
	readonly alphaS: number;
	readonly alphaF: number;
	/** Objective weights w_L, w_R, w_ψ. */
	readonly wL: number;
	readonly wR: number;
	readonly wPsi: number;
	/** ZPD Gaussian width σ. */
	readonly sigma: number;
	/** Softplus smoothing τ (days). */
	readonly tau: number;
	/** AI hallucination / audit factor γ. */
	readonly gammaHalluc: number;
	/** Budget shadow price λ_0, κ. */
	readonly lambda0: number;
	readonly kappa: number;
	/** Per-day deadline penalty θ, and θ for P0 work. */
	readonly theta: number;
	readonly thetaP0: number;
}

/** The task state vector of PRD §3.1 (B_total is 1: the budget is a fraction). */
export interface IAdaptiveTaskState {
	/** T_dead: remaining deadline slack in days. */
	readonly tDead: number;
	/** R: task risk score. */
	readonly risk: number;
	/** f: codebase familiarity. */
	readonly familiarity: number;
	/** s(t): estimated mastery of the ticket's concept tags. */
	readonly skill: number;
	/** ψ(t): intra-task thrashing index. */
	readonly thrash: number;
	/** B_rem / B_total. */
	readonly budgetRemaining: number;
	/** P0 work uses θ_P0. */
	readonly urgency: 'normal' | 'p0';
	/** T_0: baseline human duration in days. */
	readonly baselineDays: number;
	/** The engineer has not yet practised one of the ticket's concepts (nothing in their profile). */
	readonly newConcept?: boolean;
}

export type AdaptiveOverrideReason = 'untracked_urgency' | 'blocked_on_external' | 'false_risk_score';

/** Workflow telemetry (PRD §3.4). The first help request on a ticket is not a hint event. */
export type AdaptiveEvent =
	| { readonly kind: 'start' }
	| { readonly kind: 'fail'; readonly elapsedDays: number }
	| { readonly kind: 'hint' }
	| { readonly kind: 'pass' }
	| { readonly kind: 'time'; readonly elapsedDays: number }
	| { readonly kind: 'override'; readonly reason: AdaptiveOverrideReason };

export type AdaptiveEventKind = AdaptiveEvent['kind'];

/** Where a piece of telemetry came from, shown next to it on the trajectory. */
export type AdaptiveEventSource = 'terminal' | 'button' | 'agent' | 'prompt' | 'command' | 'system';

/** The five terms of J(a), as signed contributions (learning adds, the costs subtract). */
export interface IAdaptiveObjectiveTerms {
	readonly learning: number;
	readonly deadline: number;
	readonly risk: number;
	readonly budget: number;
	readonly thrash: number;
	readonly total: number;
}

export interface IAdaptiveCurvePoint extends IAdaptiveObjectiveTerms {
	readonly a: number;
}

export interface IAdaptiveDecision {
	/** The unconstrained optimum of J(a). */
	readonly aRaw: number;
	/** The autonomy actually used, after hysteresis and overrides. */
	readonly aStar: number;
	readonly band: AdaptiveBand;
	/** J(a) and its terms at a*. */
	readonly terms: IAdaptiveObjectiveTerms;
	readonly zpdTarget: number;
	readonly lambdaT: number;
	/** Expected completion time T(a*) in days. */
	readonly expectedDays: number;
	readonly curve: readonly IAdaptiveCurvePoint[];
	readonly rationale: string;
}

export interface IAdaptiveTrajectoryPoint {
	/** Simulated hours since the ticket started. */
	readonly hours: number;
	readonly aStar: number;
	readonly band: AdaptiveBand;
	readonly event: AdaptiveEventKind;
	readonly source: AdaptiveEventSource;
	readonly at: number;
}

export interface IAdaptiveSession {
	readonly ticketId: string;
	/** The inputs as loaded (preset or measured), for the dashboard. */
	readonly initialState: IAdaptiveTaskState;
	readonly state: IAdaptiveTaskState;
	readonly decision: IAdaptiveDecision;
	/** The curve before the last change, drawn as a ghost. */
	readonly previousCurve?: readonly IAdaptiveCurvePoint[];
	readonly trajectory: readonly IAdaptiveTrajectoryPoint[];
	readonly override?: AdaptiveOverrideReason;
	readonly simulatedHours: number;
	/** Help requests on this ticket (the first is neutral, later ones are hints). */
	readonly helpRequests: number;
	readonly startedAt: number;
}

// ---------------------------------------------------------------------------------------------
// Tickets (simulated Jira / Linear, read from .lumi/tickets/*.json)
// ---------------------------------------------------------------------------------------------

export interface IAdaptiveRegion {
	/** Function name, or Class.method. */
	readonly name: string;
	readonly path: string;
	/** The concept the engineer learns by writing it, used in the TODO(learn: …) marker. */
	readonly tag: string;
	readonly todo: string;
}

export interface IAdaptivePointer {
	readonly path: string;
	readonly symbol?: string;
	readonly why: string;
}

export interface IAdaptiveAuditRubric {
	/** Each group is a set of synonyms; an answer covers a group if it uses any of them. */
	readonly groups: readonly (readonly string[])[];
	readonly minGroups: number;
}

export interface IAdaptiveTicket {
	readonly id: string;
	readonly title: string;
	readonly summary: string;
	readonly scenario?: number;
	readonly storyPoints: number;
	readonly slackDays: number;
	readonly urgency: 'normal' | 'p0';
	readonly conceptTags: readonly string[];
	readonly files: readonly string[];
	readonly testFiles: readonly string[];
	readonly testCommand: string;
	readonly risk: {
		readonly blastRadius: number;
		readonly irreversibility: number;
		readonly security: number;
		readonly notes: readonly string[];
	};
	readonly regions: {
		readonly core: readonly IAdaptiveRegion[];
		readonly edge: readonly IAdaptiveRegion[];
	};
	readonly teach: {
		readonly question: string;
		readonly pointers: readonly IAdaptivePointer[];
		readonly hints: readonly string[];
		readonly pseudocode: string;
	};
	readonly audit: {
		readonly question: string;
		readonly rubric: IAdaptiveAuditRubric;
		readonly explanation: string;
	};
	/** Exact demo inputs (PRD §6). Without them, skill and familiarity are measured. */
	readonly preset?: {
		readonly skill: number;
		readonly familiarity: number;
		readonly budgetRemaining: number;
	};
}

// ---------------------------------------------------------------------------------------------
// Capability policy (PRD §4.2): a wire contract shown verbatim, so it keeps the PRD's snake_case
// ---------------------------------------------------------------------------------------------

export type PrdToolName =
	| 'read_file'
	| 'search_repo'
	| 'run_tests'
	| 'propose_test_diff'
	| 'propose_interface_diff'
	| 'propose_scaffold_diff'
	| 'apply_full_patch';

export const PRD_TOOL_NAMES: readonly PrdToolName[] = ['read_file', 'search_repo', 'run_tests', 'propose_test_diff', 'propose_interface_diff', 'propose_scaffold_diff', 'apply_full_patch'];

/**
 * What stands between the work and the merge. `diff_audit` locks the merge until the engineer
 * explains the change (high risk); `explain_back` asks one question without locking (a concept
 * that is new to the engineer, written by the AI because there was no time to teach it).
 */
export type AdaptiveVerificationGate = 'none' | 'unit_tests_pass' | 'diff_audit' | 'explain_back';

/** What a level costs, from the engine's time model (PRD §3.2): estimates, not measurements. */
export interface IAdaptiveCost {
	/** T(0): the engineer alone, in days. */
	readonly aloneDays: number;
	/** T(a*): at the chosen level. */
	readonly chosenDays: number;
	/** T(1): the AI writes all of it. */
	readonly aiDays: number;
	/** The learning time the chosen level spends, in working hours. */
	readonly learningHours: number;
}

/** The team's learning budget for the sprint, in hours: the team lead sets the total. */
export interface IAdaptiveBudget {
	readonly totalHours: number;
	readonly leftHours: number;
}

/** What a merged ticket did to the engineer's skill profile, and what it cost. */
export interface IAdaptiveReceipt {
	readonly ticketId: string;
	readonly band: AdaptiveBand;
	readonly gate: AdaptiveVerificationGate;
	/** The explanation asked before merge: given, missed, or (undefined) not asked. */
	readonly explained?: boolean;
	/** The engineer deferred the teaching step on this ticket. */
	readonly deferred: boolean;
	readonly skills: readonly { readonly tag: string; readonly before: number; readonly after: number }[];
	readonly failsFixedUnassisted: number;
	readonly hintsUsed: number;
	/** Concepts the AI wrote for the engineer on this ticket: practice they still owe. */
	readonly owedAdded: readonly string[];
	/** Owed concepts the engineer has now written themselves. */
	readonly owedCleared: readonly string[];
	readonly cost: IAdaptiveCost;
	readonly budget: IAdaptiveBudget;
}

export interface ICapabilityPolicy {
	readonly task_id: string;
	readonly a_star: number;
	readonly band: AdaptiveBand;
	readonly rationale: string;
	readonly allowed_tools: readonly PrdToolName[];
	readonly blocked_tools: readonly PrdToolName[];
	readonly protected_skill_regions: readonly string[];
	readonly max_generated_loc_ratio: number;
	readonly required_todo_markers: number;
	readonly verification_gate: AdaptiveVerificationGate;
	readonly require_diff_explanation: boolean;
}

// ---------------------------------------------------------------------------------------------
// Reading ticket JSON
// ---------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback);
const num = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
const unit = (value: unknown, fallback: number): number => Math.max(0, Math.min(1, num(value, fallback)));
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : []);

function readRegions(value: unknown, fallbackPath: string): IAdaptiveRegion[] {
	if (!Array.isArray(value)) {
		return [];
	}
	return value.filter(isRecord).map(r => ({
		name: str(r.name),
		path: str(r.path, fallbackPath),
		tag: str(r.tag, 'core-skill'),
		todo: str(r.todo, 'Implement this core step'),
	})).filter(r => r.name.length > 0);
}

/** A ticket from its JSON, or undefined when it lacks an id, files or a test command. */
export function readAdaptiveTicket(raw: unknown): IAdaptiveTicket | undefined {
	if (!isRecord(raw)) {
		return undefined;
	}
	const id = str(raw.id).trim();
	const files = strings(raw.files);
	const testCommand = str(raw.testCommand).trim();
	if (!id || files.length === 0 || !testCommand) {
		return undefined;
	}
	const risk = isRecord(raw.risk) ? raw.risk : {};
	const regions = isRecord(raw.regions) ? raw.regions : {};
	const teach = isRecord(raw.teach) ? raw.teach : {};
	const audit = isRecord(raw.audit) ? raw.audit : {};
	const rubric = isRecord(audit.rubric) ? audit.rubric : {};
	const preset = isRecord(raw.preset) ? raw.preset : undefined;
	const groups = Array.isArray(rubric.groups) ? rubric.groups.map(strings).filter(g => g.length > 0) : [];
	return {
		id,
		title: str(raw.title, id),
		summary: str(raw.summary),
		scenario: typeof raw.scenario === 'number' ? raw.scenario : undefined,
		storyPoints: Math.max(0.5, num(raw.storyPoints, 2)),
		slackDays: Math.max(0.1, num(raw.slackDays, 2)),
		urgency: raw.urgency === 'p0' ? 'p0' : 'normal',
		conceptTags: strings(raw.conceptTags),
		files,
		testFiles: strings(raw.testFiles),
		testCommand,
		risk: {
			blastRadius: unit(risk.blastRadius, 0.5),
			irreversibility: unit(risk.irreversibility, 0.5),
			security: unit(risk.security, 0.5),
			notes: strings(risk.notes),
		},
		regions: {
			core: readRegions(regions.core, files[0]),
			edge: readRegions(regions.edge, files[0]),
		},
		teach: {
			question: str(teach.question),
			pointers: Array.isArray(teach.pointers)
				? teach.pointers.filter(isRecord).map(p => ({ path: str(p.path), symbol: typeof p.symbol === 'string' ? p.symbol : undefined, why: str(p.why) })).filter(p => p.path.length > 0)
				: [],
			hints: strings(teach.hints),
			pseudocode: str(teach.pseudocode),
		},
		audit: {
			question: str(audit.question),
			rubric: { groups, minGroups: Math.max(1, Math.min(groups.length || 1, Math.round(num(rubric.minGroups, 2)))) },
			explanation: str(audit.explanation),
		},
		preset: preset ? {
			skill: unit(preset.skill, 0.45),
			familiarity: unit(preset.familiarity, 0.5),
			budgetRemaining: Math.max(0.05, unit(preset.budgetRemaining, 0.8)),
		} : undefined,
	};
}
