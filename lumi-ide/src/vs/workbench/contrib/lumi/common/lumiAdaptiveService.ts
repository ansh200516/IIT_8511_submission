/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../base/common/event.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IGuardRegion, IProseGuardResult, IWriteGuardResult } from './lumiAdaptiveGuard.js';
import { IManagerMetrics } from './lumiAdaptiveManager.js';
import { IAuditGrade, ITestRunSummary } from './lumiAdaptiveSignals.js';
import { AdaptiveBandAnswer } from './lumiAdaptiveTools.js';
import {
	AdaptiveBand,
	AdaptiveEvent,
	AdaptiveEventKind,
	AdaptiveEventSource,
	AdaptiveOverrideReason,
	IAdaptiveBudget,
	IAdaptiveCost,
	IAdaptiveReceipt,
	IAdaptiveRegion,
	IAdaptiveSession,
	IAdaptiveTicket,
	ICapabilityPolicy,
} from './lumiAdaptiveTypes.js';
import { LearningPace } from './lumiAdaptivePace.js';
import { ILumiBoardBeat } from './lumiBoardScript.js';

/**
 * The adaptive companion of the PRD: one active ticket at a time, the autonomy level a* chosen for
 * it, and the capability policy every Lumi turn follows while it is active. With no active
 * ticket Lumi behaves as it always has.
 *
 * PRD §7.3 maps onto it as: /api/optimize → startTicket, /api/telemetry → recordEvent,
 * /api/assist → a Lumi turn under beginTurn's policy, /api/metrics/manager → getManagerMetrics.
 */

export const ILumiAdaptiveService = createDecorator<ILumiAdaptiveService>('lumiAdaptiveService');

/** Where the task inputs came from: the PRD §6 demo presets, or measured from the workspace. */
export type AdaptiveInputs = 'preset' | 'measured';

export interface IAdaptiveGuardRecord {
	readonly at: number;
	readonly tool: string;
	readonly path: string;
	readonly band: AdaptiveBand;
	readonly regions: readonly IGuardRegion[];
	readonly todoMarkers: number;
	readonly requiredTodoMarkers: number;
	readonly generatedLocRatio: number;
	readonly maxGeneratedLocRatio: number;
	readonly rejection?: string;
	readonly editId?: string;
}

export interface IAdaptiveViolation {
	readonly at: number;
	readonly band: AdaptiveBand;
	readonly tool: string;
	readonly detail: string;
}

export interface IAdaptiveTestRun {
	readonly at: number;
	readonly source: AdaptiveEventSource;
	readonly command: string;
	readonly summary: ITestRunSummary;
	/** What the run meant for the ticket (undefined: it said nothing about it). */
	readonly outcome?: 'pass' | 'fail';
	/** The end of pytest's output, for the model to debug from. */
	readonly outputTail?: string;
}

export type AdaptiveAuditStatus = 'not_required' | 'pending' | 'locked' | 'passed' | 'failed' | 'waived';

export interface IAdaptiveAuditState {
	readonly status: AdaptiveAuditStatus;
	readonly attempts: number;
	readonly question: string;
	readonly lastGrade?: IAuditGrade;
}

export interface IAdaptiveCard {
	readonly id: string;
	readonly kind: 'postmortem' | 'review' | 'learning';
	readonly ticketId: string;
	readonly title: string;
	readonly body: string;
	readonly at: number;
}

export interface IAdaptiveSnapshot {
	readonly ticket?: IAdaptiveTicket;
	readonly session?: IAdaptiveSession;
	readonly policy?: ICapabilityPolicy;
	readonly inputs: AdaptiveInputs;
	readonly familiaritySource: 'git-blame' | 'preset' | 'default';
	/** The latest structured answer (respond_teach / respond_partial / respond_do). */
	readonly answer?: AdaptiveBandAnswer;
	readonly hintsRevealed: number;
	readonly guardLog: readonly IAdaptiveGuardRecord[];
	readonly violations: readonly IAdaptiveViolation[];
	readonly testRuns: readonly IAdaptiveTestRun[];
	readonly audit: IAdaptiveAuditState;
	readonly cards: readonly IAdaptiveCard[];
	readonly merged: boolean;
	readonly offline: boolean;
	/** What the current level costs, from the engine's time model. */
	readonly cost?: IAdaptiveCost;
	/** The team's learning budget: the lead's hours for the sprint and what is left of them. */
	readonly budget: IAdaptiveBudget;
	/** Concepts the AI wrote for the engineer, by the ticket where it happened. */
	readonly owed: Readonly<Record<string, string>>;
	/** The skill-profile update of the ticket that just merged. */
	readonly receipt?: IAdaptiveReceipt;
	/** The lead's learning-rate dial for this ticket. 1 is steady. It does not move a*. */
	readonly learningRate: number;
	readonly learningPace: LearningPace;
}

/** A change of the conditions a ticket is worked under, to see how the level responds. */
export interface IAdaptiveConditionChange {
	/** How the change is said on the board, e.g. "With 0.5 days of slack". */
	readonly label: string;
	readonly tDead?: number;
	readonly risk?: number;
	readonly familiarity?: number;
	readonly skill?: number;
	/** The team's learning budget for the sprint, in hours: the team lead's setting. */
	readonly budgetHours?: number;
}

/** What one Lumi turn may do while a ticket is active. */
export interface IAdaptiveTurn {
	readonly ticket: IAdaptiveTicket;
	readonly session: IAdaptiveSession;
	readonly policy: ICapabilityPolicy;
	readonly protectedRegions: readonly IAdaptiveRegion[];
	/** Answer from the ticket's prepared fallbacks instead of the model. */
	readonly offline: boolean;
	/** How fast this turn should teach. Read again when the answer is shown: the lead can change it mid-turn. */
	readonly learningPace: LearningPace;
}

/** The lead moved the learning-rate dial while a ticket was open. */
export interface IAdaptiveLearningRateChange {
	readonly ticketId: string;
	readonly from: LearningPace;
	readonly to: LearningPace;
	readonly rate: number;
}

export interface IAdaptiveBandChange {
	readonly ticketId: string;
	readonly from?: AdaptiveBand;
	readonly to: AdaptiveBand;
	readonly aStar: number;
	readonly event: AdaptiveEventKind;
	/** The changed condition that caused it, when the conditions were changed by hand. */
	readonly reason?: string;
}

/** A prepared answer for a ticket and band, read from .lumi/fallbacks. */
export interface IAdaptiveFallback {
	readonly files: readonly { readonly path: string; readonly content: string }[];
	readonly response: Record<string, unknown>;
}

export type AdaptiveMergeResult =
	| { readonly status: 'merged'; readonly commit: string }
	| { readonly status: 'audit_required'; readonly question: string }
	| { readonly status: 'tests_failing'; readonly summary: ITestRunSummary }
	| { readonly status: 'no_ticket' }
	| { readonly status: 'error'; readonly message: string };

export interface IAdaptiveWriteRequest {
	readonly tool: string;
	/** Workspace-relative path. */
	readonly path: string;
	readonly original: string | undefined;
	readonly proposed: string;
}

export interface ILumiAdaptiveService {
	readonly _serviceBrand: undefined;

	/** Anything shown on the Coach dashboard changed. */
	readonly onDidChange: Event<void>;
	readonly onDidChangeBand: Event<IAdaptiveBandChange>;
	/** The lead changed how fast Lumi teaches the active ticket. */
	readonly onDidChangeLearningRate: Event<IAdaptiveLearningRateChange>;

	getSnapshot(): IAdaptiveSnapshot;
	listTickets(): Promise<IAdaptiveTicket[]>;
	startTicket(ticketId: string, inputs: AdaptiveInputs): Promise<void>;
	endTicket(): void;

	recordEvent(event: AdaptiveEvent, source: AdaptiveEventSource): void;
	/** The engineer defers the teaching step on this ticket: Lumi writes it, and the concept is owed. */
	forceDo(reason: AdaptiveOverrideReason): void;
	/** Re-solve the active ticket under changed conditions (and set the team's learning budget). */
	changeConditions(change: IAdaptiveConditionChange): Promise<void>;
	revealNextHint(): string | undefined;
	runTicketTests(source: AdaptiveEventSource): Promise<IAdaptiveTestRun | undefined>;

	/** The policy for a Lumi turn about to start, or undefined when no ticket is active. */
	beginTurn(prompt: string): IAdaptiveTurn | undefined;
	guardWrite(request: IAdaptiveWriteRequest): Promise<IWriteGuardResult>;
	guardProse(text: string): IProseGuardResult;
	guardBoardBeat(beat: ILumiBoardBeat): ILumiBoardBeat;
	recordGuard(record: IAdaptiveGuardRecord): void;
	recordViolation(tool: string, detail: string): void;
	recordAnswer(answer: AdaptiveBandAnswer): void;
	loadFallback(ticketId: string, band: AdaptiveBand): Promise<IAdaptiveFallback | undefined>;

	requestMerge(): Promise<AdaptiveMergeResult>;
	submitAudit(answer: string): Promise<{ readonly grade: IAuditGrade; readonly merge?: AdaptiveMergeResult } | undefined>;

	getManagerMetrics(): Promise<IManagerMetrics | undefined>;
	setOffline(offline: boolean): void;
	/** Forget the session, logs, cards and learned skills (files are left alone). */
	resetState(): Promise<void>;
}
