/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ADAPTIVE_BAND_EDGES, ADAPTIVE_CURVE_SAMPLES, ADAPTIVE_GATE_RISK, ADAPTIVE_SOLVER_STEPS } from './clickyAdaptiveParams.js';
import {
	AdaptiveBand,
	IAdaptiveCurvePoint,
	IAdaptiveHyperparameters,
	IAdaptiveObjectiveTerms,
	IAdaptiveTaskState,
	IAdaptiveTicket,
} from './clickyAdaptiveTypes.js';

/**
 * The continuous objective J(a) of PRD §3, implemented verbatim. Deterministic and fast: the whole
 * curve is evaluated in well under a millisecond, so it is re-solved on every telemetry event.
 */

/** sp_τ(x) = τ ln(1 + e^{x/τ}), written so large arguments do not overflow. */
export function softplus(x: number, tau: number): number {
	const z = x / tau;
	return tau * (z > 30 ? z + Math.log1p(Math.exp(-z)) : Math.log1p(Math.exp(z)));
}

/**
 * a_zpd(s, f, ψ) = clip(0.52 − 0.50s − 0.22f + 0.28ψ, 0, 0.62). With an urgency shift (measured
 * tickets only, see IAdaptiveHyperparameters.urgencyShift) it slides up by shift · u · headroom.
 */
export function zpdTarget(skill: number, familiarity: number, thrash: number, urgency = 0, shift = 0): number {
	const base = Math.min(0.62, Math.max(0, 0.52 - 0.50 * skill - 0.22 * familiarity + 0.28 * thrash));
	if (!shift || urgency <= 0) {
		return base;
	}
	const headroom = (1 - 0.85 * skill) * (1 - 0.45 * familiarity);
	return Math.min(0.85, base + shift * urgency * headroom);
}

/** u = clip(1 − T_dead / T_human, 0, 1): how much of the time it would take alone is already gone. */
export function deadlineUrgency(state: IAdaptiveTaskState, params: IAdaptiveHyperparameters): number {
	const tHuman = humanDays(state, params);
	return tHuman > 0 ? Math.min(1, Math.max(0, 1 - state.tDead / tHuman)) : 0;
}

/** The ZPD target for a state under these parameters (with the urgency shift when they carry one). */
export function zpdTargetFor(state: IAdaptiveTaskState, params: IAdaptiveHyperparameters): number {
	return zpdTarget(state.skill, state.familiarity, state.thrash, deadlineUrgency(state, params), params.urgencyShift ?? 0);
}

/** λ_t = λ_0 (B_total / max(B_rem, 0.05 B_total))^κ, with B_total = 1. */
export function lambdaT(state: IAdaptiveTaskState, params: IAdaptiveHyperparameters): number {
	return params.lambda0 * Math.pow(1 / Math.max(state.budgetRemaining, 0.05), params.kappa);
}

/** T_human(s, f) = T_0 (1 + α_s(1 − s) + α_f(1 − f)). */
export function humanDays(state: IAdaptiveTaskState, params: IAdaptiveHyperparameters): number {
	return state.baselineDays * (1 + params.alphaS * (1 - state.skill) + params.alphaF * (1 - state.familiarity));
}

/** T(a) = T_human (1 − η a). */
export function expectedDays(a: number, state: IAdaptiveTaskState, params: IAdaptiveHyperparameters): number {
	return humanDays(state, params) * (1 - params.eta * a);
}

/** J(a) and its five terms. Learning is a gain; deadline, risk, budget and thrash are costs. */
export function objectiveTerms(a: number, state: IAdaptiveTaskState, params: IAdaptiveHyperparameters): IAdaptiveObjectiveTerms {
	const { skill: s, familiarity: f, thrash: psi, risk: R, tDead } = state;
	const theta = state.urgency === 'p0' ? params.thetaP0 : params.theta;
	const tHuman = humanDays(state, params);
	const tA = tHuman * (1 - params.eta * a);
	const dTLearn = tHuman * params.eta * (1 - a);
	const aZpd = zpdTargetFor(state, params);

	const headroom = (1 - 0.85 * s) * (1 - 0.45 * f);
	const effort = 1 - 0.92 * a;
	const zpdMatch = Math.exp(-((a - aZpd) ** 2) / (2 * params.sigma ** 2));
	const thrashDamping = Math.max(0.25, 1 - 0.55 * psi * (1 - a));
	const learningGain = headroom * effort * zpdMatch * thrashDamping;

	const over = softplus(tA - tDead, params.tau);
	const deadlineCost = theta * over + 0.45 * theta * over * over;
	const riskCost = R * ((1 - a) ** 2 * (1 - 0.65 * s - 0.35 * f) + a * a * params.gammaHalluc * (1 - 0.55 * s));
	const budgetCost = lambdaT(state, params) * dTLearn;
	const thrashCost = params.wPsi * psi * (1 - a) ** 2;

	const learning = params.wL * learningGain;
	const deadline = -deadlineCost;
	const risk = -params.wR * riskCost;
	const budget = -budgetCost;
	const thrash = -thrashCost;
	return { learning, deadline, risk, budget, thrash, total: learning + deadline + risk + budget + thrash };
}

/** a_raw = argmax J(a) on a grid of `steps` + 1 points. Ties go to the lower a (less autonomy). */
export function solveAutonomy(state: IAdaptiveTaskState, params: IAdaptiveHyperparameters, steps = ADAPTIVE_SOLVER_STEPS): { readonly aRaw: number; readonly jMax: number } {
	let best = 0;
	let jMax = -Infinity;
	for (let i = 0; i <= steps; i++) {
		const a = i / steps;
		const j = objectiveTerms(a, state, params).total;
		if (j > jMax) {
			jMax = j;
			best = a;
		}
	}
	return { aRaw: best, jMax };
}

/** J(a) and its terms at evenly spaced a, for the dashboard. */
export function sampleCurve(state: IAdaptiveTaskState, params: IAdaptiveHyperparameters, samples = ADAPTIVE_CURVE_SAMPLES): IAdaptiveCurvePoint[] {
	const points: IAdaptiveCurvePoint[] = [];
	for (let i = 0; i < samples; i++) {
		const a = i / (samples - 1);
		points.push({ a, ...objectiveTerms(a, state, params) });
	}
	return points;
}

/** The PRD §4.1 band for an autonomy level. */
export function bandForAutonomy(a: number): AdaptiveBand {
	const [light, mid, heavy, doEdge] = ADAPTIVE_BAND_EDGES;
	if (a < light) {
		return 'TEACH';
	}
	if (a < mid) {
		return 'PARTIAL_CONTRACT_TESTS';
	}
	if (a < heavy) {
		return 'PARTIAL_FADED_SCAFFOLD';
	}
	if (a <= doEdge) {
		return 'PARTIAL_DRAFT_BLANKS';
	}
	return 'DO';
}

type TermKey = Exclude<keyof IAdaptiveObjectiveTerms, 'total'>;
const TERM_KEYS: readonly TermKey[] = ['learning', 'deadline', 'risk', 'budget', 'thrash'];

const f2 = (value: number) => value.toFixed(2);

/** A term as a noun phrase built from the inputs that drive it, for the side of the ladder it favours. */
function describeTerm(term: TermKey, state: IAdaptiveTaskState, params: IAdaptiveHyperparameters, favoursDo: boolean): string {
	const tHuman = humanDays(state, params);
	switch (term) {
		case 'learning': {
			const zpd = zpdTargetFor(state, params);
			// Learning favours more autonomy only when struggle has moved its sweet spot up the ladder
			return favoursDo && zpd > 0.05
				? `${state.thrash > 0 ? 'struggle moved the learning sweet spot to' : 'the learning sweet spot sits at'} a = ${f2(zpd)} (thrash ${f2(state.thrash)})`
				: `learning headroom ${f2((1 - 0.85 * state.skill) * (1 - 0.45 * state.familiarity))} (skill ${f2(state.skill)}, familiarity ${f2(state.familiarity)})`;
		}
		case 'deadline': return `${f2(state.tDead)}d of slack when doing it alone takes about ${f2(tHuman)}d`;
		case 'risk': return `risk ${f2(state.risk)}`;
		case 'budget': return `${f2(tHuman * params.eta)}d of extra learning time (budget ${Math.round(state.budgetRemaining * 100)}% left)`;
		case 'thrash': return `thrash ${f2(state.thrash)} after repeated setbacks`;
	}
}

function listNames(names: readonly string[]): string {
	if (names.length === 0) {
		return '';
	}
	return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const capitalize = (text: string) => text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}` : text;

/**
 * A plain-language reason for a*, built only from the numbers (no model involved). In Teach and Do
 * it names the term that gained most by moving to a* from the other end of the ladder and the term
 * that lost most; in the Partial bands, the strongest pull from each end. Then it says who does
 * what in this band.
 */
export function explainDecision(state: IAdaptiveTaskState, params: IAdaptiveHyperparameters, aStar: number, ticket?: IAdaptiveTicket): string {
	const band = bandForAutonomy(aStar);
	const at = objectiveTerms(aStar, state, params);
	const fromTeach = objectiveTerms(0, state, params);
	const fromDo = objectiveTerms(1, state, params);
	/** The term that changed most, in the given direction, on the way from `from` to a*. */
	const most = (from: IAdaptiveObjectiveTerms, sign: 1 | -1) => {
		const best = TERM_KEYS.map(k => ({ k, change: sign * (at[k] - from[k]) })).sort((x, y) => y.change - x.change)[0];
		// Gaining on the way up from Teach, or losing on the way down from Do, favours autonomy
		const favoursDo = (from === fromTeach) === (sign === 1);
		return best && best.change > 0.005 ? describeTerm(best.k, state, params, favoursDo) : '';
	};
	const weigh = (winner: string, loser: string, joiner: string) =>
		winner ? `${capitalize(winner)}${loser && loser !== winner ? `${joiner}${loser}` : ''}. ` : '';
	const balance = weigh(most(fromTeach, 1), most(fromDo, 1), ', held back by ');
	const core = ticket?.regions.core.map(r => r.name) ?? [];
	const edge = ticket?.regions.edge.map(r => r.name) ?? [];

	switch (band) {
		case 'TEACH':
			return `${weigh(most(fromDo, 1), most(fromDo, -1), ' outweighs ')}Lumi coaches with questions and repo pointers; you own the design, the code and the debugging.`;
		case 'PARTIAL_CONTRACT_TESTS':
			return `${balance}Lumi writes types, docstrings and failing tests; you own every function body${core.length ? ` (${listNames(core)})` : ''}.`;
		case 'PARTIAL_FADED_SCAFFOLD':
			return `${balance}Lumi scaffolds the plumbing and tests; you own ${core.length ? listNames(core) : 'the core logic'}.`;
		case 'PARTIAL_DRAFT_BLANKS':
			return `${balance}Lumi drafts nearly all of it and leaves ${edge.length ? listNames(edge) : 'the edge cases'} for you.`;
		case 'DO': {
			const gated = state.risk >= ADAPTIVE_GATE_RISK;
			return `${weigh(most(fromTeach, 1), most(fromTeach, -1), ' outweighs ')}Lumi writes the full patch and a regression test${gated ? '; merge waits for a 30-second diff audit because the risk is high' : ''}.`;
		}
	}
}
