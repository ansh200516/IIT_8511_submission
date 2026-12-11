/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IPartialTicket } from './clickyAdaptiveInference.js';
import { ISkillRecord } from './clickyAdaptiveState.js';
import {
	AdaptiveBand,
	AdaptiveEventKind,
	AdaptiveEventSource,
	AdaptiveOverrideReason,
	IAdaptiveObjectiveTerms,
	IAdaptiveTaskState,
} from './clickyAdaptiveTypes.js';

/**
 * The wire contract between Lumi IDE and the team server (team-server/ at the repo root), which
 * hosts the manager dashboard. The IDE pulls the tickets assigned to its engineer and pushes what
 * happened on them; the server keeps the raw events and only ever shows a manager the aggregates
 * (plus each engineer's skill growth, nothing else per person). Shared by both sides, so it has no
 * workbench imports.
 */

export const TEAM_SERVER_DEFAULT_URL = 'http://127.0.0.1:8787';

export type TeamTicketStatus = 'open' | 'in_progress' | 'merged' | 'closed';

/** A ticket as the manager wrote it. Everything except id, title, assignee and files is optional. */
export interface ITeamTicket extends IPartialTicket {
	readonly title: string;
	readonly assignee: string;
	/** ISO timestamp. */
	readonly deadline?: string;
	/** Inputs the manager set by hand. Anything left out is measured or inferred when the ticket starts. */
	readonly overrides?: { readonly skill?: number; readonly familiarity?: number; readonly risk?: number };
	readonly status: TeamTicketStatus;
	readonly createdAt: number;
	readonly updatedAt: number;
	/** Seeded demo history, hidden when the dashboard shows live data only. */
	readonly seed?: boolean;
}

export type TeamEventKind = 'start' | 'decision' | 'test' | 'hint' | 'override' | 'audit' | 'merge' | 'end';

/** One thing that happened on a ticket, pushed by the IDE as it happens. */
export interface ITeamEvent {
	readonly engineer: string;
	readonly ticketId: string;
	readonly kind: TeamEventKind;
	readonly at: number;
	readonly seed?: boolean;
	readonly ticketOrigin?: 'workspace' | 'manager' | 'file';
	readonly conceptTags?: readonly string[];

	/** The decision after this event. */
	readonly aStar?: number;
	readonly band?: AdaptiveBand;
	readonly fromBand?: AdaptiveBand;
	/** The telemetry that caused a decision event. */
	readonly trigger?: AdaptiveEventKind;
	readonly source?: AdaptiveEventSource;

	// start
	readonly inputs?: IAdaptiveTaskState;
	/** Input -> where its value came from (manager, inferred, git-blame, bkt, clock, …). */
	readonly provenance?: Readonly<Record<string, string>>;
	readonly storyPoints?: number;
	readonly rationale?: string;
	readonly terms?: IAdaptiveObjectiveTerms;

	// test
	readonly outcome?: 'pass' | 'fail';
	// override
	readonly reason?: AdaptiveOverrideReason;
	// audit
	readonly auditPassed?: boolean;
	readonly attempts?: number;

	// merge
	/** Mastery per concept tag before and after this ticket (BKT, decayed). */
	readonly mastery?: Readonly<Record<string, { readonly before: number; readonly after: number }>>;
	/** The engineer's BKT records for the ticket's tags after the merge. */
	readonly skills?: Readonly<Record<string, ISkillRecord>>;
	readonly evidence?: {
		readonly failsUnassisted: number;
		readonly failsWithDo: number;
		readonly hintsUsed: number;
		readonly auditPassed?: boolean;
		readonly engineerOwnedCore: boolean;
	};
	readonly startBand?: AdaptiveBand;
	readonly peakBand?: AdaptiveBand;
	/** Learning time the ticket consumed from the team budget (ΔT_learn at the final a*, hours). */
	readonly learningHours?: number;
	readonly guardRedactions?: number;
	readonly violations?: number;
	readonly cards?: readonly ('review' | 'postmortem' | 'learning')[];
	readonly answers?: { readonly teach: number; readonly partial: number; readonly do: number };
	/** Senior review revisions on the PR (needs a code-host connector; only seeded history has it). */
	readonly reviewRevisions?: number;
}

/** The sprint's learning budget, which feeds B_rem into every decision. */
export interface ITeamBudget {
	readonly sprint: string;
	readonly totalHours: number;
	readonly spentHours: number;
	/** B_rem / B_total. */
	readonly remaining: number;
}
