/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { bandForAutonomy, explainDecision, expectedDays, lambdaT, objectiveTerms, sampleCurve, solveAutonomy, zpdTarget } from './lumiAdaptiveOptimizer.js';
import {
	ADAPTIVE_COLD_START_SKILL,
	ADAPTIVE_DAYS_PER_STORY_POINT,
	ADAPTIVE_DEESCALATION_STEP,
	ADAPTIVE_FAIL_STEP_DAYS,
	ADAPTIVE_OVERRIDE_FLOOR,
	ADAPTIVE_RISK_WEIGHTS,
	ADAPTIVE_TIME_STEP_DAYS,
} from './lumiAdaptiveParams.js';
import {
	AdaptiveEvent,
	AdaptiveEventSource,
	AdaptiveOverrideReason,
	IAdaptiveDecision,
	IAdaptiveHyperparameters,
	IAdaptiveSession,
	IAdaptiveTaskState,
	IAdaptiveTicket,
} from './lumiAdaptiveTypes.js';

const clamp = (value: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, value));
const round3 = (value: number) => Math.round(value * 1000) / 1000;

// ---------------------------------------------------------------------------------------------
// PRD §3.4: online state updates and asymmetric hysteresis
// ---------------------------------------------------------------------------------------------

/** The state after one piece of telemetry (PRD §3.4, verbatim). */
export function applyEvent(state: IAdaptiveTaskState, event: AdaptiveEvent): IAdaptiveTaskState {
	switch (event.kind) {
		case 'fail':
			return {
				...state,
				skill: Math.max(0.10, state.skill - 0.07),
				thrash: Math.min(1.0, state.thrash + 0.22),
				tDead: Math.max(0.10, state.tDead - event.elapsedDays),
			};
		case 'hint':
			return { ...state, skill: Math.max(0.10, state.skill - 0.05), thrash: Math.min(1.0, state.thrash + 0.16) };
		case 'pass':
			return { ...state, skill: Math.min(0.95, state.skill + 0.11), thrash: Math.max(0.0, state.thrash - 0.35) };
		case 'time':
			return { ...state, tDead: Math.max(0.10, state.tDead - event.elapsedDays) };
		case 'override':
			// "Untracked urgency" means the ticket is more urgent than recorded: weigh its deadline as P0
			return event.reason === 'untracked_urgency' ? { ...state, urgency: 'p0' } : state;
		case 'start':
			return state;
	}
}

/**
 * a*(t) from a_raw: struggle and elapsed time escalate at once, a verified pass steps down by at
 * most 0.18 (PRD §3.4). A Force Do override keeps the ticket in Do.
 */
export function nextAutonomy(previous: number | undefined, aRaw: number, event: AdaptiveEvent, override?: AdaptiveOverrideReason): number {
	let next: number;
	if (previous === undefined || event.kind === 'start') {
		next = aRaw;
	} else if (event.kind === 'pass') {
		next = Math.max(aRaw, previous - ADAPTIVE_DEESCALATION_STEP);
	} else {
		next = Math.max(previous, aRaw);
	}
	if (override || event.kind === 'override') {
		next = Math.max(next, ADAPTIVE_OVERRIDE_FLOOR);
	}
	return round3(next);
}

/** Solve J(a), apply hysteresis and describe the result. */
export function decide(
	state: IAdaptiveTaskState,
	params: IAdaptiveHyperparameters,
	event: AdaptiveEvent,
	previous?: number,
	override?: AdaptiveOverrideReason,
	ticket?: IAdaptiveTicket,
): IAdaptiveDecision {
	const { aRaw } = solveAutonomy(state, params);
	const aStar = nextAutonomy(previous, aRaw, event, override);
	return {
		aRaw: round3(aRaw),
		aStar,
		band: bandForAutonomy(aStar),
		terms: objectiveTerms(aStar, state, params),
		zpdTarget: zpdTarget(state.skill, state.familiarity, state.thrash),
		lambdaT: lambdaT(state, params),
		expectedDays: expectedDays(aStar, state, params),
		curve: sampleCurve(state, params),
		rationale: explainDecision(state, params, aStar, ticket),
	};
}

/** The simulated time an event costs (failed runs take two hours; the time button four). */
export function eventFor(kind: 'fail' | 'time' | 'hint' | 'pass'): AdaptiveEvent {
	switch (kind) {
		case 'fail': return { kind: 'fail', elapsedDays: ADAPTIVE_FAIL_STEP_DAYS };
		case 'time': return { kind: 'time', elapsedDays: ADAPTIVE_TIME_STEP_DAYS };
		case 'hint': return { kind: 'hint' };
		case 'pass': return { kind: 'pass' };
	}
}

// ---------------------------------------------------------------------------------------------
// Sessions: one per active ticket
// ---------------------------------------------------------------------------------------------

export function startSession(ticket: IAdaptiveTicket, state: IAdaptiveTaskState, params: IAdaptiveHyperparameters, now: number): IAdaptiveSession {
	const decision = decide(state, params, { kind: 'start' }, undefined, undefined, ticket);
	return {
		ticketId: ticket.id,
		initialState: state,
		state,
		decision,
		trajectory: [{ hours: 0, aStar: decision.aStar, band: decision.band, event: 'start', source: 'system', at: now }],
		simulatedHours: 0,
		helpRequests: 0,
		startedAt: now,
	};
}

/** The session after one telemetry event: new state, re-solved J(a), hysteresis, trajectory point. */
export function reduceSession(
	session: IAdaptiveSession,
	event: AdaptiveEvent,
	params: IAdaptiveHyperparameters,
	ticket: IAdaptiveTicket | undefined,
	source: AdaptiveEventSource,
	now: number,
): IAdaptiveSession {
	const state = applyEvent(session.state, event);
	const override = event.kind === 'override' ? event.reason : session.override;
	const decision = decide(state, params, event, session.decision.aStar, override, ticket);
	const elapsedDays = event.kind === 'fail' || event.kind === 'time' ? event.elapsedDays : 0;
	const hours = session.simulatedHours + elapsedDays * 24;
	return {
		...session,
		state,
		decision,
		previousCurve: session.decision.curve,
		override,
		simulatedHours: hours,
		trajectory: [...session.trajectory, { hours, aStar: decision.aStar, band: decision.band, event: event.kind, source, at: now }],
	};
}

// ---------------------------------------------------------------------------------------------
// Inputs measured from the workflow
// ---------------------------------------------------------------------------------------------

/** R: weighted blast radius, irreversibility and security sensitivity (PRD §3.1). */
export function computeRisk(risk: IAdaptiveTicket['risk']): number {
	const w = ADAPTIVE_RISK_WEIGHTS;
	return round3(clamp(w.blastRadius * risk.blastRadius + w.irreversibility * risk.irreversibility + w.security * risk.security, 0, 1));
}

/** T_0 for a ticket: its story points times the team's days per point. */
export function baselineDays(ticket: IAdaptiveTicket): number {
	return ticket.storyPoints * ADAPTIVE_DAYS_PER_STORY_POINT;
}

/** The PRD §6 preset inputs of a demo ticket, or the measured ones when given. */
export function initialTaskState(
	ticket: IAdaptiveTicket,
	measured: { readonly skill?: number; readonly familiarity?: number; readonly budgetRemaining?: number } = {},
): IAdaptiveTaskState {
	return {
		tDead: ticket.slackDays,
		risk: computeRisk(ticket.risk),
		familiarity: clamp(ticket.preset?.familiarity ?? measured.familiarity ?? 0.5, 0, 1),
		skill: clamp(ticket.preset?.skill ?? measured.skill ?? ADAPTIVE_COLD_START_SKILL, 0.05, 1),
		thrash: 0,
		budgetRemaining: clamp(ticket.preset?.budgetRemaining ?? measured.budgetRemaining ?? 1, 0.05, 1),
		urgency: ticket.urgency,
		baselineDays: baselineDays(ticket),
	};
}

/**
 * f from `git blame --line-porcelain` output: the share of lines last written by the engineer.
 * Uncommitted lines are the engineer's own work.
 */
export function familiarityFromBlame(porcelainOutputs: readonly string[], myEmail: string): number | undefined {
	const me = `<${myEmail.trim().toLowerCase()}>`;
	let total = 0;
	let mine = 0;
	for (const output of porcelainOutputs) {
		for (const line of output.split('\n')) {
			if (!line.startsWith('author-mail ')) {
				continue;
			}
			total++;
			const mail = line.slice('author-mail '.length).trim().toLowerCase();
			if (mail === me || mail === '<not.committed.yet>') {
				mine++;
			}
		}
	}
	return total > 0 ? round3(mine / total) : undefined;
}

// ---------------------------------------------------------------------------------------------
// Skill s per concept tag: Bayesian Knowledge Tracing with forgetting (PRD §3.1, §5.1)
// ---------------------------------------------------------------------------------------------

export interface ISkillRecord {
	readonly mastery: number;
	readonly updatedAt: number;
	readonly observations: number;
}

export type SkillStore = Readonly<Record<string, ISkillRecord>>;

/**
 * Deliberately cautious: evidence from assisted work is noisy (a pass may owe something to a hint),
 * so guess and slip are high and one ticket moves mastery by a step, never to the top.
 */
const BKT = { learn: 0.05, slip: 0.20, guess: 0.50, halfLifeDays: 45, floor: 0.05 } as const;
const DAY_MS = 24 * 3600 * 1000;

/** Mastery fades with time since it was last shown (never below the floor). */
export function decayedMastery(record: ISkillRecord | undefined, now: number): number {
	if (!record) {
		return ADAPTIVE_COLD_START_SKILL;
	}
	const days = Math.max(0, (now - record.updatedAt) / DAY_MS);
	return clamp(record.mastery * Math.pow(0.5, days / BKT.halfLifeDays), BKT.floor, 1);
}

/** One BKT observation: the engineer showed (or did not show) the skill. */
export function bktUpdate(record: ISkillRecord | undefined, correct: boolean, now: number): ISkillRecord {
	const prior = decayedMastery(record, now);
	const posterior = correct
		? prior * (1 - BKT.slip) / (prior * (1 - BKT.slip) + (1 - prior) * BKT.guess)
		: prior * BKT.slip / (prior * BKT.slip + (1 - prior) * (1 - BKT.guess));
	const mastery = clamp(posterior + (1 - posterior) * BKT.learn, BKT.floor, 1);
	return { mastery: round3(mastery), updatedAt: now, observations: (record?.observations ?? 0) + 1 };
}

/** s for a ticket: the mean decayed mastery of its concept tags (0.45 for unseen tags). */
export function skillForTags(tags: readonly string[], store: SkillStore, now: number): number {
	if (tags.length === 0) {
		return ADAPTIVE_COLD_START_SKILL;
	}
	return round3(tags.reduce((sum, tag) => sum + decayedMastery(store[tag], now), 0) / tags.length);
}

/** Workflow-native evidence gathered while a ticket was worked (PRD §5.1). */
export interface ISkillEvidence {
	/** Test failures later fixed without escalating to Do, and those that needed Do. */
	readonly failuresResolvedUnassisted: number;
	readonly failuresResolvedWithDo: number;
	/** Hints revealed on this ticket. */
	readonly hintsUsed: number;
	/** The diff-audit result, when one was taken. */
	readonly auditPassed?: boolean;
	/** False when the AI wrote the core (Do): asking for few hints then shows nothing. */
	readonly engineerOwnedCore?: boolean;
}

/** Mastery after a merged ticket. Only workflow evidence counts; there are no quizzes. */
export function updateSkillsOnMerge(store: SkillStore, tags: readonly string[], evidence: ISkillEvidence, now: number): SkillStore {
	const observations: boolean[] = [];
	// One observation per kind of evidence: a ticket is one piece of work, however many runs it took
	if (evidence.failuresResolvedUnassisted > 0) {
		observations.push(true);
	}
	if (evidence.failuresResolvedWithDo > 0) {
		observations.push(false);
	}
	const engineerOwnedCore = evidence.engineerOwnedCore !== false;
	if (engineerOwnedCore) {
		observations.push(evidence.hintsUsed <= 1);
	}
	// Passing an audit of the AI's patch shows understanding of it, not the skill to write it:
	// on Do work only a missed audit counts
	if (evidence.auditPassed !== undefined && (engineerOwnedCore || !evidence.auditPassed)) {
		observations.push(evidence.auditPassed);
	}
	if (observations.length === 0) {
		return store;
	}
	const next: Record<string, ISkillRecord> = { ...store };
	for (const tag of tags) {
		let record = next[tag];
		for (const correct of observations) {
			record = bktUpdate(record, correct, now);
		}
		next[tag] = record;
	}
	return next;
}
