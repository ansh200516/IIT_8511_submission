/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * How fast Lumi teaches the active ticket. The lead sets it on the team dashboard.
 * It does not move a*: Teach stays Teach. Slow unpacks one idea. Fast gives the whole step.
 * Thresholds match team-server/src/pace.ts.
 */

export type LearningPace = 'slow' | 'steady' | 'fast';

export function clampLearningRate(rate: number): number {
	return Math.max(0.25, Math.min(2.5, rate));
}

export function paceOf(rate: number): LearningPace {
	if (rate < 0.7) {
		return 'slow';
	}
	if (rate > 1.3) {
		return 'fast';
	}
	return 'steady';
}
