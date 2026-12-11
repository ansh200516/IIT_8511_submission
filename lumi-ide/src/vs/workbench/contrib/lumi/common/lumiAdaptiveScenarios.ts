/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { AdaptiveBand, IAdaptiveTaskState } from './lumiAdaptiveTypes.js';

/**
 * The PRD §6 demo scenarios: their exact inputs and the band the calibrated optimizer gives them.
 * The demo workspace's tickets carry the same numbers as presets; these copies let the tests lock
 * the math without reading files.
 */

export interface IAdaptiveScenario {
	readonly ticketId: string;
	readonly label: string;
	readonly state: IAdaptiveTaskState;
	readonly expectedBand: AdaptiveBand;
}

const BASE = { thrash: 0, urgency: 'normal', baselineDays: 1 } as const;

export const ADAPTIVE_SCENARIOS: readonly IAdaptiveScenario[] = [
	{
		ticketId: 'TICKET-401',
		label: 'Scenario 1 · Junior learning (Teach)',
		state: { ...BASE, skill: 0.45, familiarity: 0.45, risk: 0.25, tDead: 2.5, budgetRemaining: 0.80 },
		expectedBand: 'TEACH',
	},
	{
		ticketId: 'TICKET-402',
		label: 'Scenario 2 · Risky refactor (Partial-Mid)',
		state: { ...BASE, skill: 0.40, familiarity: 0.20, risk: 0.85, tDead: 1.8, budgetRemaining: 0.65 },
		expectedBand: 'PARTIAL_FADED_SCAFFOLD',
	},
	{
		ticketId: 'TICKET-403',
		label: 'Scenario 3 · P0 hotfix (Do + Gate)',
		state: { ...BASE, skill: 0.35, familiarity: 0.25, risk: 0.90, tDead: 0.3, budgetRemaining: 0.70, urgency: 'p0' },
		expectedBand: 'DO',
	},
	{
		ticketId: 'TICKET-404',
		label: 'Bonus · Boilerplate (Do)',
		state: { ...BASE, skill: 0.90, familiarity: 0.90, risk: 0.10, tDead: 1.5, budgetRemaining: 0.80 },
		expectedBand: 'DO',
	},
];
