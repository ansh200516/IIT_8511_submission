/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IAdaptiveHyperparameters } from './clickyAdaptiveTypes.js';

/**
 * PRD §3.5 as written. With these values the formulas put Scenario 2 in Partial-Light (0.32, not
 * Partial-Mid) and the boilerplate bonus in Teach (0.00, not Do); kept to show why we recalibrated.
 */
export const PRD_V1_PARAMS: IAdaptiveHyperparameters = {
	eta: 0.72,
	alphaS: 0.90,
	alphaF: 0.60,
	wL: 1.45,
	wR: 1.35,
	wPsi: 0.85,
	sigma: 0.34,
	tau: 0.12,
	gammaHalluc: 0.72,
	lambda0: 0.10,
	kappa: 0.90,
	theta: 1.2,
	thetaP0: 2.0,
};

/**
 * Hyperparameters fitted by tools/calibrate_optimizer.py (formulas unchanged), so the demo
 * scenarios land in their PRD §6 bands with margins and survive ±2% changes to every value.
 * Re-run the script and copy tools/calibrated_params.json here to change them.
 */
export const CALIBRATED_PARAMS: IAdaptiveHyperparameters = {
	eta: 0.617,
	alphaS: 1.337,
	alphaF: 0.870,
	wL: 0.895,
	wR: 0.737,
	wPsi: 0.310,
	sigma: 0.207,
	tau: 0.12,
	gammaHalluc: 0.708,
	lambda0: 0.150,
	kappa: 0.988,
	theta: 1.581,
	thetaP0: 2.777,
};

/**
 * For measured tickets (the team server's, the open file's, or a workspace ticket started with
 * measured inputs): the calibrated values plus the deadline urgency shift, so a tightening
 * deadline walks a* through Partial-Light, -Mid and -Heavy before Do. The §6 presets keep
 * CALIBRATED_PARAMS, so their numbers are unchanged.
 */
export const MEASURED_PARAMS: IAdaptiveHyperparameters = { ...CALIBRATED_PARAMS, urgencyShift: 1.5 };

/** Lower edges of Partial-Light, Partial-Mid, Partial-Heavy and Do (0.75 itself is Partial-Heavy). */
export const ADAPTIVE_BAND_EDGES = [0.30, 0.45, 0.60, 0.75] as const;

/** Points the J(a) grid is solved on (a = i / steps). */
export const ADAPTIVE_SOLVER_STEPS = 2000;

/** Points sampled for the dashboard's J(a) curve. */
export const ADAPTIVE_CURVE_SAMPLES = 101;

/** Simulated time a failed test run costs, and the "+4h" telemetry button. */
export const ADAPTIVE_FAIL_STEP_DAYS = 2 / 24;
export const ADAPTIVE_TIME_STEP_DAYS = 4 / 24;

/** Days of work per story point, so T_0 = storyPoints × this. */
export const ADAPTIVE_DAYS_PER_STORY_POINT = 0.5;

/** Risk score weights: blast radius, irreversibility, security sensitivity (PRD §3.1). */
export const ADAPTIVE_RISK_WEIGHTS = { blastRadius: 0.40, irreversibility: 0.25, security: 0.35 } as const;

/** R at or above this makes Do a "Do + Gate": merge waits for the diff audit (PRD §4.1). */
export const ADAPTIVE_GATE_RISK = 0.70;

/** Hysteresis: a verified pass lowers a* by at most this much (PRD §3.4). */
export const ADAPTIVE_DEESCALATION_STEP = 0.18;

/** A Force Do override keeps a* at least here for the rest of the ticket. */
export const ADAPTIVE_OVERRIDE_FLOOR = 0.8;

/** Cold-start mastery for concept tags never seen before (PRD §5.4). */
export const ADAPTIVE_COLD_START_SKILL = 0.45;
