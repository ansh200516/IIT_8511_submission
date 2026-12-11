/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener } from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { ILocalizedString, localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import { IWorkbenchContribution, WorkbenchPhase, registerWorkbenchContribution2 } from '../../../common/contributions.js';
import {
	Extensions as ViewExtensions,
	IViewContainersRegistry,
	IViewDescriptor,
	IViewsRegistry,
	ViewContainer,
	ViewContainerLocation,
} from '../../../common/views.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { ADAPTIVE_SCENARIOS } from '../common/lumiAdaptiveScenarios.js';
import { ILumiAdaptiveService } from '../common/lumiAdaptiveService.js';
import { eventFor } from '../common/lumiAdaptiveState.js';
import { ADAPTIVE_BAND_STATE_NAMES, AdaptiveOverrideReason } from '../common/lumiAdaptiveTypes.js';
import { ILumiService } from '../common/lumiService.js';
import { LumiAdaptiveServiceImpl } from './lumiAdaptiveServiceImpl.js';
import { LumiCursorOverlayController } from './lumiCursorOverlay.js';
import { LumiGraphicsWindowController } from './lumiGraphicsWindow.js';
import { LumiInlinePromptController } from './lumiInlinePrompt.js';
import { LumiServiceImpl } from './lumiServiceImpl.js';
import { LumiViewPane } from './lumiViewPane.js';

registerSingleton(ILumiService, LumiServiceImpl, InstantiationType.Delayed);
registerSingleton(ILumiAdaptiveService, LumiAdaptiveServiceImpl, InstantiationType.Delayed);

export const LUMI_VIEW_CONTAINER_ID = 'workbench.view.lumiContainer';

const lumiIcon = registerIcon(
	'lumi-view-icon',
	Codicon.sparkleFilled,
	localize('lumiViewIcon', 'View icon of Lumi AI Companion.'),
);

const lumiViewContainer: ViewContainer = Registry.as<IViewContainersRegistry>(ViewExtensions.ViewContainersRegistry).registerViewContainer({
	id: LUMI_VIEW_CONTAINER_ID,
	title: localize2('lumi.viewContainer.label', 'Lumi'),
	icon: lumiIcon,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [LUMI_VIEW_CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
	storageId: LUMI_VIEW_CONTAINER_ID,
	hideIfEmpty: false,
	order: 0,
}, ViewContainerLocation.AuxiliaryBar, { isDefault: true });

const lumiViewDescriptor: IViewDescriptor = {
	id: LumiViewPane.ID,
	name: localize2('lumi.view.label', 'Lumi AI Companion'),
	containerIcon: lumiViewContainer.icon,
	containerTitle: lumiViewContainer.title.value,
	singleViewPaneContainerTitle: lumiViewContainer.title.value,
	canToggleVisibility: false,
	canMoveView: true,
	ctorDescriptor: new SyncDescriptor(LumiViewPane),
	openCommandActionDescriptor: {
		id: 'lumi.openChat',
		title: localize2('lumi.openChat', 'Open Lumi'),
		order: 0,
	},
};

Registry.as<IViewsRegistry>(ViewExtensions.ViewsRegistry).registerViews([lumiViewDescriptor], lumiViewContainer);

const COACH_CATEGORY = localize2('lumiCoach.category', 'Lumi Coach');

/** Lumi Coach commands. Everything they show is told on the whiteboard and by voice. */
const LUMI_COACH_COMMANDS = {
	why: 'lumi.coach.why',
	team: 'lumi.coach.team',
	loadScenario: 'lumi.coach.loadScenario',
	startTicket: 'lumi.coach.startTicket',
	runTests: 'lumi.coach.runTests',
	simulateFail: 'lumi.coach.simulateFail',
	askHint: 'lumi.coach.askHint',
	simulateTime: 'lumi.coach.simulateTime',
	simulatePass: 'lumi.coach.simulatePass',
	forceDo: 'lumi.coach.forceDo',
	changeConditions: 'lumi.coach.changeConditions',
	completeMerge: 'lumi.coach.completeMerge',
	endTicket: 'lumi.coach.endTicket',
	toggleOffline: 'lumi.coach.toggleOffline',
	resetState: 'lumi.coach.resetState',
} as const;

type CoachCondition = 'tDead' | 'risk' | 'familiarity' | 'skill' | 'budgetHours';

/** How a changed condition is said on the board, before what it does to the level. */
const COACH_CONDITION_LABELS: Readonly<Record<CoachCondition, (value: number) => string>> = {
	tDead: value => `With ${value} days of slack`,
	risk: value => `With risk at ${value}`,
	familiarity: value => `With familiarity at ${value}`,
	skill: value => `With skill at ${value}`,
	budgetHours: value => `With a team learning budget of ${value} hours`,
};

class LumiWorkbenchContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.lumi';

	private readonly statusEntry = this._register(new MutableDisposable<IStatusbarEntryAccessor>());
	private readonly coachStatusEntry = this._register(new MutableDisposable<IStatusbarEntryAccessor>());
	private pttActive = false;
	private readonly inlinePrompt: LumiInlinePromptController;

	constructor(
		@IInstantiationService instantiationService: IInstantiationService,
		@ILumiService private readonly lumiService: ILumiService,
		@ILumiAdaptiveService private readonly adaptiveService: ILumiAdaptiveService,
		@IStatusbarService private readonly statusbarService: IStatusbarService,
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
		@IStorageService storageService: IStorageService,
		@ILogService logService: ILogService,
	) {
		super();

		this._register(instantiationService.createInstance(LumiCursorOverlayController));
		this._register(instantiationService.createInstance(LumiGraphicsWindowController));
		this.inlinePrompt = this._register(instantiationService.createInstance(LumiInlinePromptController));

		this.installPushToTalkMonitor();
		this.installStatusBarEntry();
		this.installCoachStatusEntry();
		this.registerCommands();
		this.registerCoachCommands();

		logService.info('[Lumi] Workbench contribution initialized.');

		// Voice, the cursor, and the whiteboard replace the chat sidebar.
		storageService.store('lumi.chatSidebarRemoved.v1', true, StorageScope.APPLICATION, StorageTarget.USER);
		setTimeout(() => {
			if (this.layoutService.isVisible(Parts.AUXILIARYBAR_PART)) {
				this.layoutService.setPartHidden(true, Parts.AUXILIARYBAR_PART);
			}
		}, 400);
	}

	private installPushToTalkMonitor(): void {
		this._register(addDisposableListener(mainWindow, 'keydown', (e: KeyboardEvent) => {
			if (e.repeat) {
				return;
			}
			// Control + Option (Alt) push-to-talk shortcut, matching Lumi
			if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey) {
				if (!this.pttActive) {
					this.pttActive = true;
					void this.lumiService.startVoiceCapture();
				}
			}
		}, true));

		this._register(addDisposableListener(mainWindow, 'keyup', (e: KeyboardEvent) => {
			if (!this.pttActive) {
				return;
			}
			if (!e.ctrlKey || !e.altKey) {
				this.pttActive = false;
				void this.lumiService.stopVoiceCaptureAndSubmit();
			}
		}, true));

		this._register(addDisposableListener(mainWindow, 'blur', () => {
			if (this.pttActive) {
				this.pttActive = false;
				void this.lumiService.stopVoiceCaptureAndSubmit();
			}
		}));
	}

	private installStatusBarEntry(): void {
		const updateEntry = () => {
			const state = this.lumiService.getVoiceState();
			const label = state === 'listening'
				? '$(mic-filled) Lumi: Listening'
				: state === 'processing'
					? '$(loading~spin) Lumi: Thinking'
					: state === 'responding'
						? '$(unmute) Lumi: Speaking'
						: '$(sparkle-filled) Lumi';

			const entry = {
				name: localize('lumiStatusName', 'Lumi AI Companion'),
				text: label,
				ariaLabel: localize('lumiStatusAria', 'Lumi AI Companion'),
				tooltip: localize('lumiStatusTooltip', 'Hold Control+Option to talk to Lumi'),
				command: 'lumi.toggleVoice',
				kind: state === 'listening' ? ('prominent' as const) : undefined,
			};

			if (!this.statusEntry.value) {
				this.statusEntry.value = this.statusbarService.addEntry(entry, 'status.lumi', StatusbarAlignment.RIGHT, 1000);
			} else {
				this.statusEntry.value.update(entry);
			}
		};

		updateEntry();
		this._register(this.lumiService.onDidChangeVoiceState(() => updateEntry()));
	}

	/** "Teach · 0.20", "Do + Gate · merge locked": the active ticket's band, next to Lumi's. */
	private installCoachStatusEntry(): void {
		const update = () => {
			const snapshot = this.adaptiveService.getSnapshot();
			if (!snapshot.ticket || !snapshot.session || !snapshot.policy) {
				this.coachStatusEntry.clear();
				return;
			}
			const decision = snapshot.session.decision;
			const name = `${ADAPTIVE_BAND_STATE_NAMES[decision.band]}${snapshot.policy.verification_gate === 'diff_audit' ? ' + Gate' : ''}`;
			const pace = snapshot.learningPace === 'steady' ? '' : ` · ${snapshot.learningPace}`;
			const text = snapshot.merged
				? `$(check) ${localize('lumiCoach.status.merged', "{0} merged", snapshot.ticket.id)}`
				: snapshot.audit.status === 'locked' && snapshot.policy.verification_gate === 'diff_audit'
					? `$(lock) ${localize('lumiCoach.status.locked', "{0} · merge locked", name)}`
					: `$(mortar-board) ${name} · ${decision.aStar.toFixed(2)}${pace}`;
			const entry = {
				name: localize('lumiCoach.status.name', "Lumi Coach"),
				text,
				ariaLabel: text.replace(/\$\([^)]+\)\s*/, ''),
				tooltip: `${snapshot.ticket.id}: ${decision.rationale}${pace ? ` · learning rate ${snapshot.learningPace}` : ''}`,
				command: LUMI_COACH_COMMANDS.why,
			};
			if (!this.coachStatusEntry.value) {
				this.coachStatusEntry.value = this.statusbarService.addEntry(entry, 'status.lumi.adaptive', StatusbarAlignment.RIGHT, 999);
			} else {
				this.coachStatusEntry.value.update(entry);
			}
		};
		update();
		this._register(this.adaptiveService.onDidChange(() => update()));
	}

	private registerCoachCommands(): void {
		const simulate = (id: string, title: ILocalizedString, kind: 'fail' | 'time' | 'pass') => {
			this._register(registerAction2(class extends Action2 {
				constructor() {
					super({ id, title, category: COACH_CATEGORY, f1: true });
				}
				run(accessor: ServicesAccessor): void {
					accessor.get(ILumiAdaptiveService).recordEvent(eventFor(kind), 'button');
				}
			}));
		};

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: LUMI_COACH_COMMANDS.why, title: localize2('lumiCoach.why', 'Why This Level?'), category: COACH_CATEGORY, f1: true });
			}
			async run(accessor: ServicesAccessor): Promise<void> {
				await accessor.get(ILumiService).runCoachAction('why');
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: LUMI_COACH_COMMANDS.team, title: localize2('lumiCoach.team', 'Show Team View'), category: COACH_CATEGORY, f1: true });
			}
			async run(accessor: ServicesAccessor): Promise<void> {
				await accessor.get(ILumiService).runCoachAction('team');
			}
		}));

		const startTicket = async (accessor: ServicesAccessor, inputs: 'preset' | 'measured', ticketId?: string) => {
			const adaptive = accessor.get(ILumiAdaptiveService);
			const quickInput = accessor.get(IQuickInputService);
			const notifications = accessor.get(INotificationService);
			let id = typeof ticketId === 'string' ? ticketId : undefined;
			if (!id) {
				const tickets = await adaptive.listTickets();
				if (tickets.length === 0) {
					notifications.notify({ severity: Severity.Info, message: localize('lumiCoach.noTickets', "No tickets in .lumi/tickets in this workspace.") });
					return;
				}
				const items: (IQuickPickItem & { id: string })[] = tickets
					.filter(t => inputs === 'measured' || t.preset)
					.map(t => ({ id: t.id, label: `${t.id} · ${t.title}`, description: ADAPTIVE_SCENARIOS.find(s => s.ticketId === t.id)?.label, detail: t.summary }));
				const picked = await quickInput.pick(items, { placeHolder: inputs === 'preset' ? localize('lumiCoach.pickScenario', "Load a demo scenario (PRD §6 inputs)") : localize('lumiCoach.pickTicket', "Start a ticket with inputs measured from this repository") });
				id = picked?.id;
			}
			if (!id) {
				return;
			}
			try {
				await adaptive.startTicket(id, inputs);
			} catch (error) {
				notifications.notify({ severity: Severity.Error, message: error instanceof Error ? error.message : String(error) });
			}
		};

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: LUMI_COACH_COMMANDS.loadScenario, title: localize2('lumiCoach.loadScenario', 'Load Demo Scenario...'), category: COACH_CATEGORY, f1: true });
			}
			async run(accessor: ServicesAccessor, ticketId?: string): Promise<void> {
				await startTicket(accessor, 'preset', ticketId);
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: LUMI_COACH_COMMANDS.startTicket, title: localize2('lumiCoach.startTicket', 'Start Ticket...'), category: COACH_CATEGORY, f1: true });
			}
			async run(accessor: ServicesAccessor, ticketId?: string): Promise<void> {
				await startTicket(accessor, 'measured', ticketId);
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: LUMI_COACH_COMMANDS.runTests, title: localize2('lumiCoach.runTestsCmd', 'Run Ticket Tests'), category: COACH_CATEGORY, f1: true });
			}
			async run(accessor: ServicesAccessor): Promise<void> {
				const notifications = accessor.get(INotificationService);
				const run = await accessor.get(ILumiAdaptiveService).runTicketTests('command');
				if (!run) {
					notifications.notify({ severity: Severity.Info, message: localize('lumiCoach.noRun', "No ticket in progress, or the tests could not be run.") });
					return;
				}
				const s = run.summary;
				notifications.notify({
					severity: s.outcome === 'pass' ? Severity.Info : Severity.Warning,
					message: localize('lumiCoach.runResult', "{0}: {1} passed, {2} failing.", run.command, s.passed, s.failed + s.errors),
				});
			}
		}));

		simulate(LUMI_COACH_COMMANDS.simulateFail, localize2('lumiCoach.simulateFail', 'Simulate Failed Test Run'), 'fail');
		simulate(LUMI_COACH_COMMANDS.simulateTime, localize2('lumiCoach.simulateTime', 'Simulate Four Hours Passing'), 'time');
		simulate(LUMI_COACH_COMMANDS.simulatePass, localize2('lumiCoach.simulatePass', 'Simulate Passing Test Run'), 'pass');

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: LUMI_COACH_COMMANDS.askHint, title: localize2('lumiCoach.askHintCmd', 'Ask for a Hint'), category: COACH_CATEGORY, f1: true });
			}
			async run(accessor: ServicesAccessor): Promise<void> {
				await accessor.get(ILumiService).runCoachAction('hint');
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: LUMI_COACH_COMMANDS.forceDo, title: localize2('lumiCoach.deferCmd', 'Defer Teaching Step...'), category: COACH_CATEGORY, f1: true });
			}
			async run(accessor: ServicesAccessor, reason?: AdaptiveOverrideReason): Promise<void> {
				const adaptive = accessor.get(ILumiAdaptiveService);
				const quickInput = accessor.get(IQuickInputService);
				let chosen = reason;
				if (!chosen) {
					const items: (IQuickPickItem & { reason: AdaptiveOverrideReason })[] = [
						{ reason: 'untracked_urgency', label: localize('lumiCoach.reason.urgency', "Untracked urgency"), detail: localize('lumiCoach.reason.urgencyDetail', "More urgent than the ticket says: weigh the deadline as P0") },
						{ reason: 'blocked_on_external', label: localize('lumiCoach.reason.blocked', "Blocked on an external team"), detail: localize('lumiCoach.reason.blockedDetail', "Learning this now does not pay off") },
						{ reason: 'false_risk_score', label: localize('lumiCoach.reason.risk', "The risk score is wrong"), detail: localize('lumiCoach.reason.riskDetail', "The ticket's risk inputs overstate it") },
					];
					chosen = (await quickInput.pick(items, { placeHolder: localize('lumiCoach.reason.deferPlaceholder', "Why defer the teaching on this ticket? Nobody is told, and the concept goes on your owed list.") }))?.reason;
				}
				if (chosen) {
					adaptive.forceDo(chosen);
				}
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: LUMI_COACH_COMMANDS.changeConditions, title: localize2('lumiCoach.changeConditions', 'Change Conditions...'), category: COACH_CATEGORY, f1: true });
			}
			async run(accessor: ServicesAccessor, field?: CoachCondition, value?: number): Promise<void> {
				const adaptive = accessor.get(ILumiAdaptiveService);
				const quickInput = accessor.get(IQuickInputService);
				const snapshot = adaptive.getSnapshot();
				const state = snapshot.session?.state;
				const items: (IQuickPickItem & { field: CoachCondition })[] = [
					{ field: 'tDead', label: localize('lumiCoach.condition.slack', "Deadline Slack"), description: state ? localize('lumiCoach.condition.slackNow', "now {0} days", state.tDead.toFixed(1)) : undefined, detail: localize('lumiCoach.condition.slackDetail', "Days left before the ticket is due") },
					{ field: 'risk', label: localize('lumiCoach.condition.risk', "Risk"), description: state ? localize('lumiCoach.condition.now', "now {0}", state.risk.toFixed(2)) : undefined, detail: localize('lumiCoach.condition.riskDetail', "0 to 1: blast radius, irreversibility and security sensitivity") },
					{ field: 'familiarity', label: localize('lumiCoach.condition.familiarity', "Familiarity"), description: state ? localize('lumiCoach.condition.now', "now {0}", state.familiarity.toFixed(2)) : undefined, detail: localize('lumiCoach.condition.familiarityDetail', "0 to 1: the share of this code the engineer wrote") },
					{ field: 'skill', label: localize('lumiCoach.condition.skill', "Skill"), description: state ? localize('lumiCoach.condition.now', "now {0}", state.skill.toFixed(2)) : undefined, detail: localize('lumiCoach.condition.skillDetail', "0 to 1: the engineer's mastery of the ticket's concepts") },
					{ field: 'budgetHours', label: localize('lumiCoach.condition.budget', "Team Learning Budget"), description: localize('lumiCoach.condition.budgetNow', "now {0} hours a sprint, {1} left", snapshot.budget.totalHours, Math.round(snapshot.budget.leftHours)), detail: localize('lumiCoach.condition.budgetDetail', "Set by the team lead: the learning hours the team accepts this sprint") },
				];
				const chosen = field ?? (await quickInput.pick(items, { placeHolder: localize('lumiCoach.condition.placeholder', "Which condition changes?") }))?.field;
				if (!chosen) {
					return;
				}
				const entered = value ?? Number(await quickInput.input({
					prompt: localize('lumiCoach.condition.prompt', "New value for {0}", items.find(item => item.field === chosen)?.label ?? chosen),
					validateInput: async text => text.trim() && Number.isFinite(Number(text)) && Number(text) >= 0 ? undefined : localize('lumiCoach.condition.invalid', "Enter a number, 0 or more"),
				}) ?? NaN);
				if (!Number.isFinite(entered)) {
					return;
				}
				await adaptive.changeConditions({ label: COACH_CONDITION_LABELS[chosen](entered), [chosen]: entered });
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: LUMI_COACH_COMMANDS.completeMerge, title: localize2('lumiCoach.completeMerge', 'Complete and Merge'), category: COACH_CATEGORY, f1: true });
			}
			async run(accessor: ServicesAccessor): Promise<void> {
				await accessor.get(ILumiService).runCoachAction('merge');
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: LUMI_COACH_COMMANDS.endTicket, title: localize2('lumiCoach.endTicket', 'End Ticket'), category: COACH_CATEGORY, f1: true });
			}
			run(accessor: ServicesAccessor): void {
				accessor.get(ILumiAdaptiveService).endTicket();
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: LUMI_COACH_COMMANDS.toggleOffline, title: localize2('lumiCoach.toggleOffline', 'Toggle Offline Fallback'), category: COACH_CATEGORY, f1: true });
			}
			run(accessor: ServicesAccessor): void {
				const adaptive = accessor.get(ILumiAdaptiveService);
				adaptive.setOffline(!adaptive.getSnapshot().offline);
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: LUMI_COACH_COMMANDS.resetState, title: localize2('lumiCoach.resetState', 'Reset Demo State'), category: COACH_CATEGORY, f1: true });
			}
			async run(accessor: ServicesAccessor): Promise<void> {
				const adaptive = accessor.get(ILumiAdaptiveService);
				const { confirmed } = await accessor.get(IDialogService).confirm({
					message: localize('lumiCoach.resetConfirm', "Forget the ticket, its logs and cards, and the skills learned so far?"),
					detail: localize('lumiCoach.resetDetail', "Files are left alone. To reset the demo repository too, run scripts/prepare_demo.sh again."),
					primaryButton: localize({ key: 'lumiCoach.resetButton', comment: ['&& denotes a mnemonic'] }, "&&Reset"),
				});
				if (confirmed) {
					await adaptive.resetState();
				}
			}
		}));
	}

	private registerCommands(): void {
		const inlinePrompt = this.inlinePrompt;

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: 'lumi.openSettings',
					title: localize2('lumi.openSettings', 'Lumi: Open Settings'),
					f1: true,
				});
			}
			async run(accessor: ServicesAccessor): Promise<void> {
				const views = accessor.get(IViewsService);
				const view = await views.openView<LumiViewPane>(LumiViewPane.ID, true);
				view?.openSettings();
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: 'lumi.inlineAsk',
					title: localize2('lumi.inlineAsk', 'Lumi: Inline Ask / Edit'),
					f1: true,
					keybinding: {
						primary: KeyMod.CtrlCmd | KeyCode.KeyK,
						when: EditorContextKeys.editorTextFocus,
						weight: KeybindingWeight.WorkbenchContrib + 30,
					},
					menu: [{
						id: MenuId.EditorContext,
						group: '1_lumi',
						order: 1,
					}],
				});
			}
			run(): void {
				inlinePrompt.open();
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: 'lumi.explainSelection',
					title: localize2('lumi.explainSelection', 'Lumi: Explain Selection'),
					f1: true,
					menu: [{
						id: MenuId.EditorContext,
						group: '1_lumi',
						order: 2,
					}],
				});
			}
			async run(accessor: ServicesAccessor): Promise<void> {
				await accessor.get(ILumiService).explainActiveSelection();
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: 'lumi.explainFile',
					title: localize2('lumi.explainFile', 'Lumi: Explain Active File'),
					f1: true,
					menu: [{
						id: MenuId.EditorContext,
						group: '1_lumi',
						order: 3,
					}, {
						id: MenuId.ExplorerContext,
						group: '1_lumi',
						order: 1,
					}],
				});
			}
			async run(accessor: ServicesAccessor): Promise<void> {
				await accessor.get(ILumiService).explainActiveFile();
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: 'lumi.explainDiagnostics',
					title: localize2('lumi.explainDiagnostics', 'Lumi: Explain & Fix Workspace Errors'),
					f1: true,
				});
			}
			async run(accessor: ServicesAccessor): Promise<void> {
				await accessor.get(ILumiService).explainDiagnostics();
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: 'lumi.toggleVoice',
					title: localize2('lumi.toggleVoice', 'Lumi: Toggle Voice Talk'),
					f1: true,
					keybinding: {
						primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.Space,
						weight: KeybindingWeight.WorkbenchContrib + 20,
					},
				});
			}
			async run(accessor: ServicesAccessor): Promise<void> {
				await accessor.get(ILumiService).toggleVoiceCapture();
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: 'lumi.toggleCursor',
					title: localize2('lumi.toggleCursor', 'Lumi: Toggle Always-On Blue Cursor'),
					f1: true,
					keybinding: {
						primary: KeyMod.Alt | KeyMod.Shift | KeyCode.KeyC,
						weight: KeybindingWeight.WorkbenchContrib + 20,
					},
				});
			}
			run(accessor: ServicesAccessor): void {
				const lumi = accessor.get(ILumiService);
				const settings = lumi.getSettings();
				lumi.updateSettings({ alwaysShowCursor: !settings.alwaysShowCursor });
			}
		}));

		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({
					id: 'lumi.replayIntro',
					title: localize2('lumi.replayIntro', 'Lumi: Replay Intro Animation'),
					f1: true,
				});
			}
			run(accessor: ServicesAccessor): void {
				accessor.get(ILumiService).replayIntro();
			}
		}));
	}
}

registerWorkbenchContribution2(LumiWorkbenchContribution.ID, LumiWorkbenchContribution, WorkbenchPhase.AfterRestored);
