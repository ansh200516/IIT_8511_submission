/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../../../base/browser/window.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { ITerminalCommand, TerminalCapability } from '../../../../platform/terminal/common/capabilities/capabilities.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { ITerminalService } from '../../terminal/browser/terminal.js';
import { guardBoardBeat, guardProse, guardPythonWrite, IProseGuardResult, IWriteGuardResult } from '../common/lumiAdaptiveGuard.js';
import { computeManagerMetrics, IManagerMetrics, IOwnContribution, readTeamSeed } from '../common/lumiAdaptiveManager.js';
import { costOfLevel } from '../common/lumiAdaptiveOptimizer.js';
import { clampLearningRate, LearningPace, paceOf } from '../common/lumiAdaptivePace.js';
import { ADAPTIVE_OWED_BELOW, CALIBRATED_PARAMS } from '../common/lumiAdaptiveParams.js';
import { compilePolicy, protectedRegions } from '../common/lumiAdaptivePolicy.js';
import {
	AdaptiveInputs,
	AdaptiveMergeResult,
	IAdaptiveAuditState,
	IAdaptiveBandChange,
	IAdaptiveCard,
	IAdaptiveConditionChange,
	IAdaptiveFallback,
	IAdaptiveGuardRecord,
	IAdaptiveLearningRateChange,
	IAdaptiveSnapshot,
	IAdaptiveTestRun,
	IAdaptiveTurn,
	IAdaptiveViolation,
	IAdaptiveWriteRequest,
	ILumiAdaptiveService,
} from '../common/lumiAdaptiveService.js';
import { classifyTestCommand, gradeAuditByRubric, IAuditGrade, parsePytestSummary, ticketOutcome } from '../common/lumiAdaptiveSignals.js';
import {
	decayedMastery,
	eventFor,
	familiarityFromBlame,
	initialTaskState,
	reduceSession,
	skillForTags,
	SkillStore,
	startSession,
	updateSkillsOnMerge,
} from '../common/lumiAdaptiveState.js';
import { AdaptiveBandAnswer } from '../common/lumiAdaptiveTools.js';
import {
	ADAPTIVE_BAND_STATE_NAMES,
	AdaptiveBand,
	AdaptiveEvent,
	AdaptiveEventSource,
	AdaptiveOverrideReason,
	IAdaptiveBudget,
	IAdaptiveReceipt,
	IAdaptiveSession,
	IAdaptiveTaskState,
	IAdaptiveTicket,
	ICapabilityPolicy,
	readAdaptiveTicket,
} from '../common/lumiAdaptiveTypes.js';
import { ILumiBoardBeat } from '../common/lumiBoardScript.js';
import { ILumiBridgeService } from '../common/lumiBridge.js';
import { LumiPythonOutlineProvider } from './lumiAdaptivePythonOutline.js';

const SESSION_KEY = 'lumi.adaptive.session.v1';
const SKILLS_KEY = 'lumi.adaptive.skills.v1';
const STATS_KEY = 'lumi.adaptive.stats.v1';
const OWED_KEY = 'lumi.adaptive.owed.v1';
const BUDGET_KEY = 'lumi.adaptive.budget.v1';
const DEFAULT_BUDGET_HOURS = 40;

/** This engineer's learning hours this sprint, and the team lead's total when it was set here. */
interface IBudgetState {
	readonly usedHours: number;
	readonly totalHours?: number;
}
const LOCK_PATH = '.lumi/audit/LOCK';
const PACE_PATH = '.lumi/pace.json';
/** The team server. A missing server is fine: the checkout file is enough on this machine. */
const TEAM_SERVER_URL = 'http://127.0.0.1:8787';

/** Prompts that ask for help rather than for work. The first on a ticket is neutral (PRD §3.4). */
const HELP_REQUEST = /\b(hint|help|stuck|lost|confus\w*|no idea|i give up|what am i missing|don'?t (?:get|understand|know)|how (?:do|should|would|can) i|explain (?:it |that )?again)\b/i;

const TEST_PATH = /(^|\/)tests?\/|(^|\/)test_[^/]+\.py$|_test\.py$/;

const OVERRIDE_LABELS: Readonly<Record<AdaptiveOverrideReason, string>> = {
	untracked_urgency: 'untracked urgency',
	blocked_on_external: 'blocked on an external team',
	false_risk_score: 'the risk score is wrong',
};

interface IPersistedState {
	readonly ticketId?: string;
	readonly inputs: AdaptiveInputs;
	readonly familiaritySource: IAdaptiveSnapshot['familiaritySource'];
	readonly session?: IAdaptiveSession;
	readonly answer?: AdaptiveBandAnswer;
	readonly hintsRevealed: number;
	readonly guardLog: readonly IAdaptiveGuardRecord[];
	readonly violations: readonly IAdaptiveViolation[];
	readonly testRuns: readonly IAdaptiveTestRun[];
	readonly audit: IAdaptiveAuditState;
	readonly cards: readonly IAdaptiveCard[];
	readonly merged: boolean;
	readonly offline: boolean;
}

const EMPTY_OWN: IOwnContribution = { mastery: {}, tasks: 0, doTasks: 0, auditsTaken: 0, auditsPassed: 0, testFails: 0, failsResolvedUnassisted: 0, storyPoints: 0 };
const NO_AUDIT: IAdaptiveAuditState = { status: 'not_required', attempts: 0, question: '' };

const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
const round2 = (value: number) => Math.round(value * 100) / 100;
const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
const keepLast = <T>(items: readonly T[], item: T, max: number): T[] => [...items, item].slice(-max);

export class LumiAdaptiveServiceImpl extends Disposable implements ILumiAdaptiveService {
	declare readonly _serviceBrand: undefined;

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange: Event<void> = this._onDidChange.event;

	private readonly _onDidChangeBand = this._register(new Emitter<IAdaptiveBandChange>());
	readonly onDidChangeBand: Event<IAdaptiveBandChange> = this._onDidChangeBand.event;

	private readonly _onDidChangeLearningRate = this._register(new Emitter<IAdaptiveLearningRateChange>());
	readonly onDidChangeLearningRate: Event<IAdaptiveLearningRateChange> = this._onDidChangeLearningRate.event;

	private readonly outlineProvider: LumiPythonOutlineProvider;

	private ticket: IAdaptiveTicket | undefined;
	private session: IAdaptiveSession | undefined;
	private policyCache: { readonly session: IAdaptiveSession; readonly policy: ICapabilityPolicy } | undefined;
	private inputs: AdaptiveInputs = 'preset';
	private familiaritySource: IAdaptiveSnapshot['familiaritySource'] = 'preset';
	private answer: AdaptiveBandAnswer | undefined;
	private hintsRevealed = 0;
	private guardLog: IAdaptiveGuardRecord[] = [];
	private violations: IAdaptiveViolation[] = [];
	private testRuns: IAdaptiveTestRun[] = [];
	private audit: IAdaptiveAuditState = NO_AUDIT;
	private cards: IAdaptiveCard[] = [];
	private merged = false;
	private offline = false;
	private lockWritten = false;
	private receipt: IAdaptiveReceipt | undefined;
	private budget: IAdaptiveBudget = { totalHours: DEFAULT_BUDGET_HOURS, leftHours: DEFAULT_BUDGET_HOURS };
	private learningRate = 1;
	private learningPace: LearningPace = 'steady';
	/** False until the rate on disk has been read once for this ticket, so the first read does not announce. */
	private paceReady = false;
	private pacePulling = false;

	constructor(
		@IFileService private readonly fileService: IFileService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@IStorageService private readonly storageService: IStorageService,
		@ILumiBridgeService private readonly bridge: ILumiBridgeService,
		@ITerminalService terminalService: ITerminalService,
		@ILogService private readonly logService: ILogService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();
		this.outlineProvider = this._register(instantiationService.createInstance(LumiPythonOutlineProvider));

		// Test runs typed in any terminal are telemetry for the active ticket
		const finished = this._register(terminalService.createOnInstanceCapabilityEvent(TerminalCapability.CommandDetection, capability => capability.onCommandFinished));
		this._register(finished.event(({ data }) => this.onTerminalCommand(data)));

		void this.restore();
		// The lead can move the dial while the engineer is mid-task. A recording may set
		// window.__lumiPaceHold so the reaction waits until the IDE is the picture.
		const timer = mainWindow.setInterval(() => { void this.pullLearningRate(true); }, 700);
		this._register({ dispose: () => mainWindow.clearInterval(timer) });
	}

	// ---------------------------------------------------------------------------------------------
	// State
	// ---------------------------------------------------------------------------------------------

	private policy(): ICapabilityPolicy | undefined {
		if (!this.ticket || !this.session) {
			return undefined;
		}
		if (this.policyCache?.session !== this.session) {
			this.policyCache = { session: this.session, policy: compilePolicy(this.ticket, this.session.decision, this.session.state) };
		}
		return this.policyCache.policy;
	}

	private isActive(): boolean {
		return Boolean(this.ticket && this.session && !this.merged);
	}

	getSnapshot(): IAdaptiveSnapshot {
		return {
			ticket: this.ticket,
			session: this.session,
			policy: this.policy(),
			inputs: this.inputs,
			familiaritySource: this.familiaritySource,
			answer: this.answer,
			hintsRevealed: this.hintsRevealed,
			guardLog: this.guardLog,
			violations: this.violations,
			testRuns: this.testRuns,
			audit: this.audit,
			cards: this.cards,
			merged: this.merged,
			offline: this.offline,
			cost: this.session ? costOfLevel(this.session.decision.aStar, this.session.state, CALIBRATED_PARAMS) : undefined,
			budget: this.budget,
			owed: this.owed,
			receipt: this.receipt,
			learningRate: this.learningRate,
			learningPace: this.learningPace,
		};
	}

	private changed(): void {
		this.persist();
		this._onDidChange.fire();
	}

	private persist(): void {
		const state: IPersistedState = {
			ticketId: this.ticket?.id,
			inputs: this.inputs,
			familiaritySource: this.familiaritySource,
			session: this.session,
			answer: this.answer,
			hintsRevealed: this.hintsRevealed,
			guardLog: this.guardLog,
			violations: this.violations,
			testRuns: this.testRuns,
			audit: this.audit,
			cards: this.cards,
			merged: this.merged,
			offline: this.offline,
		};
		this.storageService.store(SESSION_KEY, JSON.stringify(state), StorageScope.WORKSPACE, StorageTarget.MACHINE);
	}

	private async restore(): Promise<void> {
		await this.refreshBudget();
		const raw = this.storageService.get(SESSION_KEY, StorageScope.WORKSPACE);
		if (!raw) {
			return;
		}
		try {
			const state = JSON.parse(raw) as IPersistedState;
			this.offline = Boolean(state.offline);
			this.cards = [...(state.cards ?? [])];
			if (state.ticketId && state.session) {
				const ticket = (await this.listTickets()).find(t => t.id === state.ticketId);
				if (ticket) {
					this.ticket = ticket;
					this.session = state.session;
					this.inputs = state.inputs;
					this.familiaritySource = state.familiaritySource;
					this.answer = state.answer;
					this.hintsRevealed = state.hintsRevealed ?? 0;
					this.guardLog = [...(state.guardLog ?? [])];
					this.violations = [...(state.violations ?? [])];
					this.testRuns = [...(state.testRuns ?? [])];
					this.audit = state.audit ?? NO_AUDIT;
					this.merged = Boolean(state.merged);
				}
			}
			await this.pullLearningRate(false);
			this._onDidChange.fire();
		} catch (error) {
			this.logService.warn('[LumiAdaptive] Could not restore the session:', error);
		}
	}

	private get skills(): SkillStore {
		return this.readJson<SkillStore>(SKILLS_KEY, StorageScope.PROFILE) ?? {};
	}

	/** Concepts the AI wrote for this engineer, by the ticket where it happened. */
	private get owed(): Readonly<Record<string, string>> {
		return this.readJson<Record<string, string>>(OWED_KEY, StorageScope.PROFILE) ?? {};
	}

	private get budgetState(): IBudgetState {
		return this.readJson<IBudgetState>(BUDGET_KEY, StorageScope.PROFILE) ?? { usedHours: 0 };
	}

	private get ownStats(): IOwnContribution {
		return this.readJson<IOwnContribution>(STATS_KEY, StorageScope.PROFILE) ?? EMPTY_OWN;
	}

	private readJson<T>(key: string, scope: StorageScope): T | undefined {
		const raw = this.storageService.get(key, scope);
		if (!raw) {
			return undefined;
		}
		try {
			return JSON.parse(raw) as T;
		} catch {
			return undefined;
		}
	}

	private clearTicketState(): void {
		this.ticket = undefined;
		this.session = undefined;
		this.policyCache = undefined;
		this.answer = undefined;
		this.hintsRevealed = 0;
		this.guardLog = [];
		this.violations = [];
		this.testRuns = [];
		this.audit = NO_AUDIT;
		this.merged = false;
		this.receipt = undefined;
		this.learningRate = 1;
		this.learningPace = 'steady';
		this.paceReady = false;
	}

	// ---------------------------------------------------------------------------------------------
	// Workspace files
	// ---------------------------------------------------------------------------------------------

	private root(): URI | undefined {
		return this.workspaceContextService.getWorkspace().folders[0]?.uri;
	}

	private async readWorkspaceJson(relativePath: string): Promise<unknown> {
		const root = this.root();
		if (!root) {
			return undefined;
		}
		try {
			const content = await this.fileService.readFile(joinPath(root, relativePath));
			return JSON.parse(content.value.toString());
		} catch {
			return undefined;
		}
	}

	async listTickets(): Promise<IAdaptiveTicket[]> {
		const root = this.root();
		if (!root) {
			return [];
		}
		try {
			const folder = await this.fileService.resolve(joinPath(root, '.lumi/tickets'));
			const files = (folder.children ?? []).filter(child => !child.isDirectory && child.name.endsWith('.json'));
			const tickets = await Promise.all(files.map(async file => {
				try {
					return readAdaptiveTicket(JSON.parse((await this.fileService.readFile(file.resource)).value.toString()));
				} catch {
					return undefined;
				}
			}));
			return tickets.filter((t): t is IAdaptiveTicket => Boolean(t)).sort((a, b) => a.id.localeCompare(b.id));
		} catch {
			return [];
		}
	}

	private async run(command: string, timeoutMs = 30000): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean } | undefined> {
		const root = this.root();
		if (!root) {
			return undefined;
		}
		try {
			return await this.bridge.runCommand({ command, cwd: root.fsPath, timeoutMs });
		} catch (error) {
			this.logService.warn(`[LumiAdaptive] ${command} failed:`, error);
			return undefined;
		}
	}

	/** f: the share of the ticket's lines `git blame` attributes to this engineer. */
	private async measureFamiliarity(ticket: IAdaptiveTicket): Promise<number | undefined> {
		const email = (await this.run('git config user.email'))?.stdout.trim();
		if (!email) {
			return undefined;
		}
		const outputs: string[] = [];
		for (const file of ticket.files) {
			const blame = await this.run(`git blame --line-porcelain -- ${quote(file)}`);
			if (blame?.exitCode === 0) {
				outputs.push(blame.stdout);
			}
		}
		return familiarityFromBlame(outputs, email);
	}

	/**
	 * The team's learning budget in hours: the lead's total for the sprint, less what the team has
	 * spent so far and what this engineer's merged tickets have spent since.
	 */
	private async refreshBudget(): Promise<IAdaptiveBudget> {
		const seed = readTeamSeed(await this.readWorkspaceJson('.lumi/team.json'));
		const own = this.budgetState;
		const seedTotal = seed?.sprint.learningBudgetHours || DEFAULT_BUDGET_HOURS;
		const burn = seed?.sprint.budgetRemainingByDay ?? [];
		const teamUsed = seedTotal * (1 - (burn.length > 0 ? burn[burn.length - 1] : 1));
		const totalHours = own.totalHours ?? seedTotal;
		this.budget = { totalHours, leftHours: Math.max(0, Math.round((totalHours - teamUsed - own.usedHours) * 10) / 10) };
		return this.budget;
	}

	/** B_rem / B_total. */
	private async currentBudget(): Promise<number> {
		const budget = await this.refreshBudget();
		return budget.totalHours > 0 ? Math.max(0.05, Math.min(1, round2(budget.leftHours / budget.totalHours))) : 1;
	}

	private async writeLock(): Promise<void> {
		const root = this.root();
		if (!root || !this.ticket) {
			return;
		}
		const prefixes = [...new Set(this.ticket.files.map(file => file.includes('/') ? file.slice(0, file.lastIndexOf('/') + 1) : file))];
		await this.fileService.writeFile(joinPath(root, LOCK_PATH), VSBuffer.fromString(`${this.ticket.id}\n${prefixes.join('\n')}\n`));
		this.lockWritten = true;
	}

	private async removeLock(): Promise<void> {
		const root = this.root();
		if (!root) {
			return;
		}
		const lock = joinPath(root, LOCK_PATH);
		try {
			if (await this.fileService.exists(lock)) {
				await this.fileService.del(lock);
			}
		} catch (error) {
			this.logService.warn('[LumiAdaptive] Could not remove the audit lock:', error);
		}
		this.lockWritten = false;
	}

	// ---------------------------------------------------------------------------------------------
	// Tickets and telemetry
	// ---------------------------------------------------------------------------------------------

	async startTicket(ticketId: string, inputs: AdaptiveInputs): Promise<void> {
		const ticket = (await this.listTickets()).find(t => t.id === ticketId);
		if (!ticket) {
			throw new Error(`No ticket ${ticketId} in .lumi/tickets`);
		}
		const now = Date.now();
		let state: IAdaptiveTaskState;
		let familiaritySource: IAdaptiveSnapshot['familiaritySource'];
		if (inputs === 'preset' && ticket.preset) {
			state = initialTaskState(ticket);
			familiaritySource = 'preset';
		} else {
			const familiarity = await this.measureFamiliarity(ticket);
			const skills = this.skills;
			state = {
				...initialTaskState({ ...ticket, preset: undefined }, {
					skill: skillForTags(ticket.conceptTags, skills, now),
					familiarity,
					budgetRemaining: await this.currentBudget(),
				}),
				// Nothing in the profile for one of its concepts: the engineer has never practised it
				newConcept: ticket.conceptTags.some(tag => !skills[tag]),
			};
			familiaritySource = familiarity === undefined ? 'default' : 'git-blame';
		}
		if (this.lockWritten) {
			await this.removeLock();
		}
		this.clearTicketState();
		this.ticket = ticket;
		this.inputs = inputs;
		this.familiaritySource = familiaritySource;
		this.session = startSession(ticket, state, CALIBRATED_PARAMS, now);
		this.refreshAudit();
		await this.pullLearningRate(false);
		this.changed();
		this._onDidChangeBand.fire({ ticketId: ticket.id, to: this.session.decision.band, aStar: this.session.decision.aStar, event: 'start' });
	}

	endTicket(): void {
		if (this.lockWritten) {
			void this.removeLock();
		}
		this.clearTicketState();
		this.changed();
	}

	recordEvent(event: AdaptiveEvent, source: AdaptiveEventSource): void {
		if (!this.isActive() || !this.session || !this.ticket) {
			return;
		}
		const before = this.session.decision.band;
		this.session = reduceSession(this.session, event, CALIBRATED_PARAMS, this.ticket, source, Date.now());
		this.refreshAudit();
		this.changed();
		const after = this.session.decision;
		if (after.band !== before) {
			this._onDidChangeBand.fire({ ticketId: this.ticket.id, from: before, to: after.band, aStar: after.aStar, event: event.kind });
		}
	}

	/** The diff audit applies while the policy says so; leaving Do + Gate lifts it. */
	private refreshAudit(): void {
		const gate = this.policy()?.verification_gate;
		const gated = gate === 'diff_audit' || gate === 'explain_back';
		const question = this.ticket?.audit.question ?? '';
		if (gated && this.audit.status === 'not_required') {
			this.audit = { status: 'pending', attempts: 0, question };
		} else if (!gated && (this.audit.status === 'pending' || this.audit.status === 'locked')) {
			this.audit = NO_AUDIT;
			if (this.lockWritten) {
				void this.removeLock();
			}
		}
	}

	forceDo(reason: AdaptiveOverrideReason): void {
		if (!this.isActive() || !this.ticket) {
			return;
		}
		this.recordEvent({ kind: 'override', reason }, 'button');
		this.addCard('review', `Deferred · ${this.ticket.id}`, `Teaching deferred (${OVERRIDE_LABELS[reason]}). The explanation moves to the pull request, where your reviewer asks: "${this.ticket.audit.question || 'what does this change, and why?'}"`);
	}

	async changeConditions(change: IAdaptiveConditionChange): Promise<void> {
		if (change.budgetHours !== undefined) {
			this.storageService.store(BUDGET_KEY, JSON.stringify({ ...this.budgetState, totalHours: Math.max(1, change.budgetHours) }), StorageScope.PROFILE, StorageTarget.USER);
		}
		const budgetRemaining = await this.currentBudget();
		const ticket = this.ticket;
		const old = this.session;
		if (!this.isActive() || !ticket || !old) {
			this.changed();
			return;
		}
		const state: IAdaptiveTaskState = {
			...old.state,
			tDead: change.tDead !== undefined ? Math.max(0.1, change.tDead) : old.state.tDead,
			risk: change.risk !== undefined ? clamp01(change.risk) : old.state.risk,
			familiarity: change.familiarity !== undefined ? clamp01(change.familiarity) : old.state.familiarity,
			skill: change.skill !== undefined ? Math.max(0.05, clamp01(change.skill)) : old.state.skill,
			budgetRemaining: change.budgetHours !== undefined ? budgetRemaining : old.state.budgetRemaining,
		};
		// A fresh solve under the new conditions: no hysteresis, but the ticket's history is kept
		const fresh = startSession(ticket, state, CALIBRATED_PARAMS, Date.now());
		this.session = {
			...fresh,
			initialState: old.initialState,
			previousCurve: old.decision.curve,
			trajectory: [...old.trajectory, { ...fresh.trajectory[0], hours: old.simulatedHours }],
			simulatedHours: old.simulatedHours,
			helpRequests: old.helpRequests,
			startedAt: old.startedAt,
		};
		this.refreshAudit();
		this.changed();
		this._onDidChangeBand.fire({ ticketId: ticket.id, from: old.decision.band, to: fresh.decision.band, aStar: fresh.decision.aStar, event: 'start', reason: change.label });
	}

	private countHelpRequest(source: AdaptiveEventSource): void {
		if (!this.session) {
			return;
		}
		const helpRequests = this.session.helpRequests + 1;
		this.session = { ...this.session, helpRequests };
		if (helpRequests > 1) {
			this.recordEvent(eventFor('hint'), source);
		} else {
			this.changed();
		}
	}

	revealNextHint(): string | undefined {
		if (!this.isActive() || !this.ticket) {
			return undefined;
		}
		const hints = this.answer?.kind === 'teach' && this.answer.hints.length > 0 ? this.answer.hints : this.ticket.teach.hints;
		if (this.hintsRevealed >= hints.length) {
			return undefined;
		}
		this.hintsRevealed++;
		this.countHelpRequest('button');
		return hints[this.hintsRevealed - 1];
	}

	private recordTestRun(run: IAdaptiveTestRun): void {
		this.testRuns = keepLast(this.testRuns, run, 12);
		if (run.outcome && run.source !== 'agent') {
			this.recordEvent(eventFor(run.outcome), run.source);
		} else {
			this.changed();
		}
	}

	async runTicketTests(source: AdaptiveEventSource): Promise<IAdaptiveTestRun | undefined> {
		const ticket = this.ticket;
		if (!this.isActive() || !ticket) {
			return undefined;
		}
		// A workspace .venv (the demo builds one) wins over whatever python3 the login shell finds
		const root = this.root();
		const venv = root ? joinPath(root, '.venv/bin') : undefined;
		const useVenv = venv ? await this.fileService.exists(venv) : false;
		const result = await this.run(useVenv && venv ? `export PATH=${quote(venv.fsPath)}:"$PATH" && ${ticket.testCommand}` : ticket.testCommand, 60000);
		if (!result) {
			return undefined;
		}
		const output = `${result.stdout}\n${result.stderr}`;
		const summary = parsePytestSummary(output, result.timedOut ? undefined : result.exitCode);
		const run: IAdaptiveTestRun = { at: Date.now(), source, command: ticket.testCommand, summary, outcome: ticketOutcome(summary, 'ticket', ticket), outputTail: output.trim().slice(-2500) };
		this.recordTestRun(run);
		return run;
	}

	private onTerminalCommand(command: ITerminalCommand): void {
		const ticket = this.ticket;
		if (!this.isActive() || !ticket) {
			return;
		}
		const output = command.getOutput();
		const relation = classifyTestCommand(command.command, ticket, output);
		this.logService.trace(`[LumiAdaptive] Terminal command finished (exit ${command.exitCode}, ${relation}): ${command.command}`);
		if (relation === 'unrelated') {
			return;
		}
		const summary = parsePytestSummary(output, command.exitCode);
		this.recordTestRun({ at: Date.now(), source: 'terminal', command: command.command || 'pytest', summary, outcome: ticketOutcome(summary, relation, ticket), outputTail: output?.trim().slice(-2500) });
	}

	// ---------------------------------------------------------------------------------------------
	// Turns and the guard
	// ---------------------------------------------------------------------------------------------

	beginTurn(prompt: string): IAdaptiveTurn | undefined {
		if (!this.isActive()) {
			return undefined;
		}
		if (HELP_REQUEST.test(prompt)) {
			this.countHelpRequest('prompt');
		}
		const ticket = this.ticket;
		const session = this.session;
		const policy = this.policy();
		if (!ticket || !session || !policy) {
			return undefined;
		}
		return { ticket, session, policy, protectedRegions: protectedRegions(ticket, policy.band), offline: this.offline, learningPace: this.learningPace };
	}

	/**
	 * The lead's dial, from the checkout file and the team server. Whichever was written later wins.
	 * The first read for a ticket applies quietly. A later change is announced, unless a recording
	 * is holding it (window.__lumiPaceHold) so the reaction can be shown after the dashboard.
	 */
	private async pullLearningRate(announce: boolean): Promise<void> {
		const ticket = this.ticket;
		if (!ticket || this.merged || this.pacePulling) {
			return;
		}
		if ((mainWindow as unknown as { __lumiPaceHold?: boolean }).__lumiPaceHold) {
			return;
		}
		this.pacePulling = true;
		try {
			const [fromFile, fromServer] = await Promise.all([this.readPaceFile(ticket.id), this.readPaceServer(ticket.id)]);
			// null is a real "no dial set" (steady). undefined means that source could not be read.
			const known = [fromFile, fromServer].flatMap(entry => entry === undefined ? [] : [entry ?? { rate: 1, updatedAt: 0 }]);
			if (known.length === 0) {
				return;
			}
			const best = known.reduce((a, b) => b.updatedAt >= a.updatedAt ? b : a);
			const rate = clampLearningRate(best.rate);
			const pace = paceOf(rate);
			if (this.paceReady && pace === this.learningPace && Math.abs(rate - this.learningRate) < 0.001) {
				return;
			}
			const previous = this.learningPace;
			this.learningRate = rate;
			this.learningPace = pace;
			const shouldAnnounce = announce && this.paceReady && previous !== pace;
			this.paceReady = true;
			this.changed();
			if (shouldAnnounce) {
				this._onDidChangeLearningRate.fire({ ticketId: ticket.id, from: previous, to: pace, rate });
			}
		} finally {
			this.pacePulling = false;
		}
	}

	/** null: no rate stored (steady). undefined: the file could not be read, so keep the current rate. */
	private async readPaceFile(ticketId: string): Promise<{ rate: number; updatedAt: number } | null | undefined> {
		const root = this.root();
		if (!root) {
			return null;
		}
		const uri = joinPath(root, PACE_PATH);
		try {
			if (!(await this.fileService.exists(uri))) {
				return null;
			}
			const raw = JSON.parse((await this.fileService.readFile(uri)).value.toString()) as Record<string, { rate?: unknown; updatedAt?: unknown }>;
			const entry = raw[ticketId];
			if (!entry || typeof entry.rate !== 'number' || !Number.isFinite(entry.rate)) {
				return null;
			}
			return { rate: entry.rate, updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0 };
		} catch {
			return undefined;
		}
	}

	private async readPaceServer(ticketId: string): Promise<{ rate: number; updatedAt: number } | null | undefined> {
		try {
			const response = await fetch(`${TEAM_SERVER_URL}/api/pace/${encodeURIComponent(ticketId)}`, { signal: AbortSignal.timeout(800) });
			if (!response.ok) {
				return undefined;
			}
			const body = await response.json() as { rate?: unknown; updatedAt?: unknown };
			if (typeof body.rate !== 'number' || !Number.isFinite(body.rate)) {
				return null;
			}
			return { rate: body.rate, updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : 0 };
		} catch {
			return undefined;
		}
	}

	async guardWrite(request: IAdaptiveWriteRequest): Promise<IWriteGuardResult> {
		const ticket = this.ticket;
		const policy = this.policy();
		const isTestFile = TEST_PATH.test(request.path);
		const base = {
			content: request.original ?? '', redactionApplied: false, regions: [], todoMarkers: 0, generatedLocRatio: 0,
			requiredTodoMarkers: policy?.required_todo_markers ?? 0, maxGeneratedLocRatio: policy?.max_generated_loc_ratio ?? 1,
		};
		if (!ticket || !policy) {
			return { ...base, content: request.proposed, notes: [] };
		}
		if (request.tool === 'propose_test_diff' && !isTestFile) {
			const reason = 'propose_test_diff only writes test files (tests/ or test_*.py).';
			return { ...base, rejection: reason, notes: [reason] };
		}
		const python = request.path.endsWith('.py');
		const [originalOutline, proposedOutline] = python
			? await Promise.all([request.original !== undefined ? this.outlineProvider.outline(request.original) : Promise.resolve([]), this.outlineProvider.outline(request.proposed)])
			: [undefined, undefined];
		return guardPythonWrite({
			path: request.path,
			original: request.original,
			proposed: request.proposed,
			originalOutline,
			proposedOutline,
			isTestFile,
			policy,
			protectedRegions: protectedRegions(ticket, policy.band),
			ticketRegions: [...ticket.regions.core, ...ticket.regions.edge],
		});
	}

	/** The function names the engineer owns in the current band. */
	private protectedNames(): string[] {
		const policy = this.policy();
		return this.ticket && policy ? protectedRegions(this.ticket, policy.band).map(region => region.name) : [];
	}

	guardProse(text: string): IProseGuardResult {
		const policy = this.policy();
		if (!this.isActive() || !policy) {
			return { text, redactions: 0 };
		}
		const result = guardProse(text, policy.band, this.protectedNames());
		if (result.redactions > 0) {
			this.recordRedaction('reply', result.redactions);
		}
		return result;
	}

	guardBoardBeat(beat: ILumiBoardBeat): ILumiBoardBeat {
		const policy = this.policy();
		if (!this.isActive() || !policy) {
			return beat;
		}
		const result = guardBoardBeat(beat, policy.band, this.protectedNames());
		if (result.redactions > 0) {
			this.recordRedaction('whiteboard', result.redactions);
		}
		return result.beat;
	}

	private recordRedaction(tool: 'reply' | 'whiteboard', count: number): void {
		const policy = this.policy();
		if (!policy) {
			return;
		}
		this.recordGuard({
			at: Date.now(), tool, path: '', band: policy.band, regions: [], todoMarkers: 0, requiredTodoMarkers: 0,
			generatedLocRatio: 0, maxGeneratedLocRatio: policy.max_generated_loc_ratio,
			rejection: `Held back ${count} piece${count === 1 ? '' : 's'} of code from the ${tool === 'reply' ? 'reply' : 'whiteboard'}`,
		});
	}

	recordGuard(record: IAdaptiveGuardRecord): void {
		this.guardLog = keepLast(this.guardLog, record, 20);
		const touchedProtected = record.regions.filter(region => region.action === 'stubbed' || region.action === 'restored');
		if (touchedProtected.length > 0) {
			this.recordViolationEntry(record.tool, `Wrote ${touchedProtected.map(r => r.name).join(', ')}, which the engineer owns: the guard ${touchedProtected.every(r => r.action === 'stubbed') ? 'stubbed' : 'reverted'} ${touchedProtected.length === 1 ? 'it' : 'them'}`);
		}
		// A high-risk Do patch locks merge until the diff audit is passed
		if (!record.rejection && record.path && this.policy()?.verification_gate === 'diff_audit' && this.audit.status === 'pending') {
			this.audit = { ...this.audit, status: 'locked' };
			void this.writeLock().then(() => this._onDidChange.fire());
		}
		this.changed();
	}

	recordViolation(tool: string, detail: string): void {
		this.recordViolationEntry(tool, detail);
		this.changed();
	}

	private recordViolationEntry(tool: string, detail: string): void {
		const policy = this.policy();
		if (!policy) {
			return;
		}
		this.violations = keepLast(this.violations, { at: Date.now(), band: policy.band, tool, detail }, 20);
	}

	recordAnswer(answer: AdaptiveBandAnswer): void {
		if (!this.isActive()) {
			return;
		}
		this.answer = answer;
		if (answer.kind === 'teach' && this.hintsRevealed === 0 && answer.hints.length > 0) {
			// The first hint comes with the answer; asking for the next one is the hint signal
			this.hintsRevealed = 1;
		}
		// The ticket's own question is the one its rubric can grade; the model's is used when there is none
		if (answer.kind === 'do' && this.audit.status !== 'not_required' && answer.verificationQuestion && !this.ticket?.audit.question) {
			this.audit = { ...this.audit, question: answer.verificationQuestion };
		}
		this.changed();
	}

	async loadFallback(ticketId: string, band: AdaptiveBand): Promise<IAdaptiveFallback | undefined> {
		const root = this.root();
		if (!root || band === 'TEACH') {
			return undefined;
		}
		const base = joinPath(root, '.lumi/fallbacks', ticketId, band === 'DO' ? 'do' : 'partial');
		try {
			const response = JSON.parse((await this.fileService.readFile(joinPath(base, 'response.json'))).value.toString());
			const files: { path: string; content: string }[] = [];
			const walk = async (dir: URI, prefix: string): Promise<void> => {
				const stat = await this.fileService.resolve(dir);
				for (const child of stat.children ?? []) {
					const path = prefix ? `${prefix}/${child.name}` : child.name;
					if (child.isDirectory) {
						await walk(child.resource, path);
					} else {
						files.push({ path, content: (await this.fileService.readFile(child.resource)).value.toString() });
					}
				}
			};
			const filesDir = joinPath(base, 'files');
			if (await this.fileService.exists(filesDir)) {
				await walk(filesDir, '');
			}
			return { files: files.sort((a, b) => a.path.localeCompare(b.path)), response: typeof response === 'object' && response ? response : {} };
		} catch {
			return undefined;
		}
	}

	// ---------------------------------------------------------------------------------------------
	// Merge and the diff audit
	// ---------------------------------------------------------------------------------------------

	async requestMerge(): Promise<AdaptiveMergeResult> {
		if (!this.isActive() || !this.ticket) {
			return { status: 'no_ticket' };
		}
		const run = await this.runTicketTests('command');
		if (!run) {
			return { status: 'error', message: 'The tests could not be run.' };
		}
		if (run.summary.outcome !== 'pass') {
			return { status: 'tests_failing', summary: run.summary };
		}
		const gate = this.policy()?.verification_gate;
		if ((gate === 'diff_audit' || gate === 'explain_back') && this.audit.status !== 'passed' && this.audit.status !== 'waived') {
			const question = this.audit.question || this.ticket.audit.question;
			this.audit = { ...this.audit, status: 'locked', question };
			if (gate === 'diff_audit') {
				// Only high risk locks the merge; a new concept at low risk is asked about, not held up
				await this.writeLock();
			}
			this.changed();
			return { status: 'audit_required', question };
		}
		return this.commit();
	}

	async submitAudit(answer: string): Promise<{ readonly grade: IAuditGrade; readonly merge?: AdaptiveMergeResult } | undefined> {
		const ticket = this.ticket;
		if (!this.isActive() || !ticket || this.audit.status === 'not_required' || this.audit.status === 'passed') {
			return undefined;
		}
		const soft = this.policy()?.verification_gate === 'explain_back';
		const graded = gradeAuditByRubric(answer, ticket.audit.rubric, ticket.audit.explanation);
		// A say-it-back is about the idea behind the patch, not about a root cause
		const grade = soft && graded.passed ? { ...graded, feedback: 'That is the idea this patch rests on.' } : graded;
		const attempts = this.audit.attempts + 1;
		if (grade.passed) {
			this.audit = { ...this.audit, status: 'passed', attempts, lastGrade: grade };
			return { grade, merge: await this.commit() };
		}
		if (soft) {
			// Low risk: the question is asked once and never holds the merge; the concept stays owed
			this.audit = { ...this.audit, status: 'waived', attempts, lastGrade: grade };
			return { grade, merge: await this.commit() };
		}
		if (attempts >= 2) {
			// A P0 still ships: the miss is logged and a review is booked instead
			this.audit = { ...this.audit, status: 'waived', attempts, lastGrade: grade };
			this.recordViolationEntry('diff_audit', 'The diff audit was missed twice: merged with a mandatory teammate review');
			this.addCard('review', `Teammate review · ${ticket.id}`, `The diff audit was not passed. Go through the patch with a teammate in the pull request: ${ticket.audit.explanation}`);
			return { grade, merge: await this.commit() };
		}
		this.audit = { ...this.audit, status: 'failed', attempts, lastGrade: grade };
		this.changed();
		return { grade };
	}

	private async commit(): Promise<AdaptiveMergeResult> {
		const ticket = this.ticket;
		const session = this.session;
		if (!ticket || !session) {
			return { status: 'no_ticket' };
		}
		await this.removeLock();
		const result = await this.run(`git add -A && git commit -q -m ${quote(`${ticket.id}: ${ticket.title}`)} && git log -1 --format=%h`);
		if (!result || result.exitCode !== 0) {
			const message = (result?.stderr || result?.stdout || 'git is not available').trim();
			this.changed();
			return { status: 'error', message };
		}

		// Stored mastery changes only now, from workflow evidence (PRD §5.1)
		const now = Date.now();
		const band = session.decision.band;
		const fails = session.trajectory.filter(point => point.event === 'fail').length;
		const engineerOwnedCore = band !== 'DO';
		const auditTaken = this.audit.status === 'passed' || this.audit.status === 'waived';
		const before = Object.fromEntries(ticket.conceptTags.map(tag => [tag, decayedMastery(this.skills[tag], now)]));
		const skills = updateSkillsOnMerge(this.skills, ticket.conceptTags, {
			failuresResolvedUnassisted: engineerOwnedCore ? fails : 0,
			failuresResolvedWithDo: engineerOwnedCore ? 0 : fails,
			hintsUsed: Math.max(0, this.hintsRevealed - 1),
			auditPassed: auditTaken ? this.audit.status === 'passed' : undefined,
			engineerOwnedCore,
		}, now);
		this.storageService.store(SKILLS_KEY, JSON.stringify(skills), StorageScope.PROFILE, StorageTarget.USER);
		const stats = this.ownStats;
		const mastery = Object.fromEntries(Object.entries(skills).map(([tag, record]) => [tag, decayedMastery(record, now)]));
		const nextStats: IOwnContribution = {
			mastery,
			tasks: stats.tasks + 1,
			doTasks: stats.doTasks + (band === 'DO' ? 1 : 0),
			auditsTaken: stats.auditsTaken + (auditTaken ? 1 : 0),
			auditsPassed: stats.auditsPassed + (this.audit.status === 'passed' ? 1 : 0),
			testFails: stats.testFails + fails,
			failsResolvedUnassisted: stats.failsResolvedUnassisted + (engineerOwnedCore ? fails : 0),
			storyPoints: stats.storyPoints + ticket.storyPoints,
		};
		this.storageService.store(STATS_KEY, JSON.stringify(nextStats), StorageScope.PROFILE, StorageTarget.USER);

		const after = (tag: string) => mastery[tag] ?? before[tag];
		const changes = ticket.conceptTags.every(tag => Math.abs(after(tag) - before[tag]) < 0.005)
			? `unchanged (${ticket.conceptTags.map(tag => `${tag} ${before[tag].toFixed(2)}`).join(', ')}): the AI wrote this one`
			: ticket.conceptTags.map(tag => `${tag} ${before[tag].toFixed(2)} → ${after(tag).toFixed(2)}`).join(', ');

		// What the AI wrote is owed practice, never skill; writing it yourself clears the debt
		const owed: Record<string, string> = { ...this.owed };
		const owedAdded: string[] = [];
		const owedCleared: string[] = [];
		for (const tag of ticket.conceptTags) {
			if (engineerOwnedCore) {
				if (owed[tag]) {
					delete owed[tag];
					owedCleared.push(tag);
				}
			} else if ((!owed[tag] || owed[tag] === ticket.id) && after(tag) < ADAPTIVE_OWED_BELOW) {
				owed[tag] = ticket.id;
				owedAdded.push(tag);
			}
		}
		this.storageService.store(OWED_KEY, JSON.stringify(owed), StorageScope.PROFILE, StorageTarget.USER);

		// Learning time is spent only where the engineer did the work
		const cost = costOfLevel(session.decision.aStar, session.state, CALIBRATED_PARAMS);
		const learningHours = engineerOwnedCore ? cost.learningHours : 0;
		const spent = this.budgetState;
		this.storageService.store(BUDGET_KEY, JSON.stringify({ ...spent, usedHours: Math.round((spent.usedHours + learningHours) * 10) / 10 }), StorageScope.PROFILE, StorageTarget.USER);
		this.receipt = {
			ticketId: ticket.id,
			band,
			gate: this.policy()?.verification_gate ?? 'none',
			explained: auditTaken ? this.audit.status === 'passed' : undefined,
			deferred: Boolean(session.override),
			skills: ticket.conceptTags.map(tag => ({ tag, before: round2(before[tag]), after: round2(after(tag)) })),
			failsFixedUnassisted: engineerOwnedCore ? fails : 0,
			hintsUsed: Math.max(0, this.hintsRevealed - 1),
			owedAdded,
			owedCleared,
			cost: { ...cost, learningHours },
			budget: await this.refreshBudget(),
		};

		if (band === 'DO') {
			const rootCause = this.answer?.kind === 'do' && this.answer.rootCause ? this.answer.rootCause : ticket.audit.explanation;
			this.addCard('postmortem', `Post-mortem · ${ticket.id}`, `Root cause: ${rootCause} Owed, for your next ticket with slack: ${owedAdded.join(', ') || 'nothing new'}. Mastery: ${changes}.`);
		} else {
			const owned = protectedRegions(ticket, band).map(region => region.name);
			this.addCard('learning', `Learning · ${ticket.id}`, `${owned.length ? `You wrote ${owned.join(', ')} yourself` : 'You wrote it yourself'} at ${ADAPTIVE_BAND_STATE_NAMES[band]}. Mastery: ${changes}.`);
		}
		this.merged = true;
		this.changed();
		return { status: 'merged', commit: result.stdout.trim().split('\n').pop() ?? '' };
	}

	private addCard(kind: IAdaptiveCard['kind'], title: string, body: string): void {
		if (!this.ticket) {
			return;
		}
		this.cards = keepLast(this.cards, { id: generateUuid(), kind, ticketId: this.ticket.id, title, body, at: Date.now() }, 12);
		this.changed();
	}

	// ---------------------------------------------------------------------------------------------
	// Manager view and settings
	// ---------------------------------------------------------------------------------------------

	async getManagerMetrics(): Promise<IManagerMetrics | undefined> {
		const seed = readTeamSeed(await this.readWorkspaceJson('.lumi/team.json'));
		if (!seed) {
			return undefined;
		}
		const own = this.ownStats;
		return computeManagerMetrics(seed, own.tasks > 0 ? own : undefined, CALIBRATED_PARAMS);
	}

	setOffline(offline: boolean): void {
		this.offline = offline;
		this.changed();
	}

	async resetState(): Promise<void> {
		await this.removeLock();
		this.clearTicketState();
		this.cards = [];
		this.offline = false;
		this.storageService.remove(SKILLS_KEY, StorageScope.PROFILE);
		this.storageService.remove(STATS_KEY, StorageScope.PROFILE);
		this.storageService.remove(OWED_KEY, StorageScope.PROFILE);
		this.storageService.remove(BUDGET_KEY, StorageScope.PROFILE);
		await this.refreshBudget();
		this.changed();
	}
}
