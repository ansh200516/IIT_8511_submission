/**
 * The one place the team server reaches the deterministic adaptive engine (optimizer, BKT, inference,
 * wire types). In this standalone repo it comes from the copy in ../engine/. After merging with the
 * IDE, point these imports at the IDE's own files and delete ../engine/, so a dashboard preview and an
 * IDE decision can never disagree.
 */
export {
	bandForAutonomy,
	explainDecision,
	humanDays,
	lambdaT,
	objectiveTerms,
} from '../engine/clickyAdaptiveOptimizer.ts';
export { CALIBRATED_PARAMS, MEASURED_PARAMS } from '../engine/clickyAdaptiveParams.ts';
export {
	computeRisk,
	decayedMastery,
	decide,
	eventFor,
	reduceSession,
	skillForTags,
	startSession,
	updateSkillsOnMerge,
} from '../engine/clickyAdaptiveState.ts';
export type { ISkillRecord, SkillStore } from '../engine/clickyAdaptiveState.ts';
export {
	chooseFamiliarity,
	completeTicket,
	isTestPath,
	parseDeadline,
	parseGitLog,
} from '../engine/clickyAdaptiveInference.ts';
export type { IGitFileStats, InputSource, IPartialTicket } from '../engine/clickyAdaptiveInference.ts';
export { ADAPTIVE_BAND_LABELS, ADAPTIVE_BAND_STATE_NAMES, ADAPTIVE_BANDS } from '../engine/clickyAdaptiveTypes.ts';
export type {
	AdaptiveBand,
	AdaptiveOverrideReason,
	IAdaptiveHyperparameters,
	IAdaptiveSession,
	IAdaptiveTaskState,
	IAdaptiveTicket,
} from '../engine/clickyAdaptiveTypes.ts';
export type { ITeamBudget, ITeamEvent, ITeamTicket, TeamTicketStatus } from '../engine/clickyAdaptiveTeam.ts';

import type { AdaptiveBand } from '../engine/clickyAdaptiveTypes.ts';

export const BAND_LEVEL: Readonly<Record<AdaptiveBand, number>> = {
	TEACH: 0,
	PARTIAL_CONTRACT_TESTS: 1,
	PARTIAL_FADED_SCAFFOLD: 2,
	PARTIAL_DRAFT_BLANKS: 3,
	DO: 4,
};

/** The short names used on the dashboard (PRD §2.2). */
export const BAND_SHORT: Readonly<Record<AdaptiveBand, string>> = {
	TEACH: 'Teach',
	PARTIAL_CONTRACT_TESTS: 'Partial · Light',
	PARTIAL_FADED_SCAFFOLD: 'Partial · Medium',
	PARTIAL_DRAFT_BLANKS: 'Partial · Heavy',
	DO: 'Do',
};
