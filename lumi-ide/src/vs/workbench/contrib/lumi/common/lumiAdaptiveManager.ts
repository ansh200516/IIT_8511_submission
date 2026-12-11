/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CALIBRATED_PARAMS } from './lumiAdaptiveParams.js';
import { IAdaptiveHyperparameters } from './lumiAdaptiveTypes.js';

/**
 * The Manager view (PRD §5.3): team-level aggregates only. The output type has no field that can
 * hold a per-engineer value, so hint counts, failures and AI reliance cannot leak through it.
 */

export interface ITeamMemberSeed {
	readonly id: string;
	readonly mastery: Readonly<Record<string, number>>;
	readonly sprint: {
		readonly tasks: number;
		readonly doTasks: number;
		readonly auditsTaken: number;
		readonly auditsPassed: number;
		readonly testFails: number;
		readonly failsResolvedUnassisted: number;
		readonly storyPoints: number;
	};
}

export interface ITeamSeed {
	readonly team: string;
	readonly sprint: {
		readonly name: string;
		readonly lengthDays: number;
		readonly day: number;
		readonly learningBudgetHours: number;
		readonly budgetRemainingByDay: readonly number[];
		readonly storyPointsByDay: readonly number[];
	};
	readonly conceptTags: readonly string[];
	readonly highMasteryThreshold: number;
	readonly members: readonly ITeamMemberSeed[];
}

export interface IManagerCoverage {
	readonly tag: string;
	readonly high: number;
	readonly developing: number;
	readonly novice: number;
}

export interface IManagerMetrics {
	readonly team: string;
	readonly sprint: string;
	readonly teamSize: number;
	readonly budget: {
		readonly totalHours: number;
		readonly remaining: number;
		readonly burnByDay: readonly number[];
	};
	/** The learning-budget shadow price λ_t for each sprint day. */
	readonly lambdaTrend: readonly number[];
	readonly velocity: {
		readonly pointsPerDay: number;
		readonly pointsByDay: readonly number[];
	};
	/** 0..1: how much of the team's delivery leans on AI without evidence of understanding. */
	readonly atrophyRiskIndex: number;
	readonly coverage: readonly IManagerCoverage[];
	readonly callouts: readonly string[];
}

/** This engineer's contribution to the team view, folded in anonymously. */
export interface IOwnContribution {
	readonly mastery: Readonly<Record<string, number>>;
	readonly tasks: number;
	readonly doTasks: number;
	readonly auditsTaken: number;
	readonly auditsPassed: number;
	readonly testFails: number;
	readonly failsResolvedUnassisted: number;
	readonly storyPoints: number;
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const num = (value: unknown, fallback = 0) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
const numbers = (value: unknown) => (Array.isArray(value) ? value.map(v => num(v)) : []);
const round = (value: number, places = 3) => Math.round(value * 10 ** places) / 10 ** places;

/** The team seed from .lumi/team.json, or undefined when it is not usable. */
export function readTeamSeed(raw: unknown): ITeamSeed | undefined {
	if (!isRecord(raw) || !isRecord(raw.sprint) || !Array.isArray(raw.members)) {
		return undefined;
	}
	const sprint = raw.sprint;
	const members = raw.members.filter(isRecord).map((m, i): ITeamMemberSeed => {
		const s = isRecord(m.sprint) ? m.sprint : {};
		const mastery: Record<string, number> = {};
		if (isRecord(m.mastery)) {
			for (const [tag, value] of Object.entries(m.mastery)) {
				mastery[tag] = Math.max(0, Math.min(1, num(value)));
			}
		}
		return {
			id: typeof m.id === 'string' ? m.id : `member-${i + 1}`,
			mastery,
			sprint: {
				tasks: num(s.tasks), doTasks: num(s.doTasks), auditsTaken: num(s.auditsTaken), auditsPassed: num(s.auditsPassed),
				testFails: num(s.testFails), failsResolvedUnassisted: num(s.failsResolvedUnassisted), storyPoints: num(s.storyPoints),
			},
		};
	});
	return {
		team: typeof raw.team === 'string' ? raw.team : 'Team',
		sprint: {
			name: typeof sprint.name === 'string' ? sprint.name : 'Sprint',
			lengthDays: num(sprint.lengthDays, 10),
			day: num(sprint.day, 0),
			learningBudgetHours: num(sprint.learningBudgetHours, 40),
			budgetRemainingByDay: numbers(sprint.budgetRemainingByDay),
			storyPointsByDay: numbers(sprint.storyPointsByDay),
		},
		conceptTags: Array.isArray(raw.conceptTags) ? raw.conceptTags.filter((t): t is string => typeof t === 'string') : [],
		highMasteryThreshold: num(raw.highMasteryThreshold, 0.7),
		members,
	};
}

/** Aggregate the team (and, anonymously, this engineer) into the Manager view. */
export function computeManagerMetrics(seed: ITeamSeed, own?: IOwnContribution, params: IAdaptiveHyperparameters = CALIBRATED_PARAMS): IManagerMetrics {
	const people: Array<Pick<ITeamMemberSeed, 'mastery'> & { readonly sprint: ITeamMemberSeed['sprint'] }> = [...seed.members];
	if (own) {
		people.push({ mastery: own.mastery, sprint: own });
	}
	const sum = (pick: (s: ITeamMemberSeed['sprint']) => number) => people.reduce((total, p) => total + pick(p.sprint), 0);

	const burn = seed.sprint.budgetRemainingByDay;
	const remaining = burn.length > 0 ? burn[burn.length - 1] : 1;
	const lambdaTrend = burn.map(b => round(params.lambda0 * Math.pow(1 / Math.max(b, 0.05), params.kappa)));
	const points = seed.sprint.storyPointsByDay;
	const extraPoints = own?.storyPoints ?? 0;
	const pointsByDay = points.map((p, i) => (i === points.length - 1 ? p + extraPoints : p));
	const elapsed = Math.max(1, points.length - 1);

	const tasks = sum(s => s.tasks);
	const doShare = tasks > 0 ? sum(s => s.doTasks) / tasks : 0;
	const auditPass = sum(s => s.auditsTaken) > 0 ? sum(s => s.auditsPassed) / sum(s => s.auditsTaken) : 1;
	const unassisted = sum(s => s.testFails) > 0 ? sum(s => s.failsResolvedUnassisted) / sum(s => s.testFails) : 1;
	const atrophyRiskIndex = round(0.5 * doShare * (1 - auditPass) + 0.5 * (1 - unassisted));

	const tags = seed.conceptTags.length > 0 ? seed.conceptTags : [...new Set(people.flatMap(p => Object.keys(p.mastery)))];
	const coverage = tags.map(tag => {
		const levels = people.map(p => p.mastery[tag] ?? 0);
		return {
			tag,
			high: levels.filter(v => v >= seed.highMasteryThreshold).length,
			developing: levels.filter(v => v >= 0.4 && v < seed.highMasteryThreshold).length,
			novice: levels.filter(v => v < 0.4).length,
		};
	});
	const callouts = coverage
		.filter(c => c.high <= 1)
		.map(c => c.high === 0 ? `No engineer has high mastery in ${c.tag} yet` : `Only 1 engineer has high mastery in ${c.tag}`);

	return {
		team: seed.team,
		sprint: seed.sprint.name,
		teamSize: people.length,
		budget: { totalHours: seed.sprint.learningBudgetHours, remaining, burnByDay: burn },
		lambdaTrend,
		velocity: { pointsPerDay: round(pointsByDay[pointsByDay.length - 1] / elapsed, 2), pointsByDay },
		atrophyRiskIndex,
		coverage,
		callouts,
	};
}
