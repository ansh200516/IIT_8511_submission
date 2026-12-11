/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../../../base/browser/window.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { isAbsolute, normalize } from '../../../../base/common/path.js';
import { joinPath, relativePath } from '../../../../base/common/resources.js';
import { escapeRegExpCharacters } from '../../../../base/common/strings.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { SymbolKinds } from '../../../../editor/common/languages.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelContentProvider, ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { IOutlineModelService } from '../../../../editor/contrib/documentSymbols/browser/outlineModel.js';
import {
	ILumiApiCredentials,
	ILumiChatMessage,
	ILumiChatMessagePart,
	ILumiEnvKeyStatus,
	ILumiStreamEvent,
	ILumiToolCallPayload,
	ILumiToolDefinition,
} from '../../../../platform/lumi/common/lumi.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IMarkerService, MarkerSeverity } from '../../../../platform/markers/common/markers.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { ISecretStorageService } from '../../../../platform/secrets/common/secrets.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IEditorService, SIDE_GROUP } from '../../../services/editor/common/editorService.js';
import { ISearchService, QueryType, resultIsMatch } from '../../../services/search/common/search.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { ITerminalService } from '../../terminal/browser/terminal.js';
import { ADAPTIVE_ALWAYS_BLOCKED_TOOLS, answerToolFor, bandContractPrompt, lumiToolNamesFor } from '../common/lumiAdaptivePolicy.js';
import { outlinePython } from '../common/lumiAdaptivePython.js';
import { IAdaptiveBandChange, IAdaptiveLearningRateChange, IAdaptiveSnapshot, IAdaptiveTurn, ILumiAdaptiveService } from '../common/lumiAdaptiveService.js';
import { AdaptiveBandAnswer, adaptiveToolDefinitions, applyWriteArgs, readBandAnswer, teachAnswerFromTicket } from '../common/lumiAdaptiveTools.js';
import { ADAPTIVE_BAND_LABELS, ADAPTIVE_BAND_STATE_NAMES } from '../common/lumiAdaptiveTypes.js';
import { auditBoard, auditResultBoard, bandChangeBoard, doBoard, hintBoard, ILumiBoardScript, ICoachCodeSpan, ICoachContext, levelBoard, paceBoard, partialBoard, teachBoard, teamBoard } from '../common/lumiCoachBoards.js';
import { LumiBoardComposer, getLumiMarkBounds } from '../common/lumiBoardComposer.js';
import { asksForWork, goesStraightToWhiteboard, wantsResultExplained } from '../common/lumiBoardIntent.js';
import { LUMI_BOARD_DIRECTOR_PROMPT, buildBoardDirectorUserMessage } from '../common/lumiBoardPrompt.js';
import { LumiBoardScriptEvent, LumiBoardScriptParser } from '../common/lumiBoardScript.js';
import { ILumiBridgeService, ILumiScreenshot } from '../common/lumiBridge.js';
import { LumiCoachAction, LumiSecretKeyName, ILumiService } from '../common/lumiService.js';
import {
	LumiVoiceState,
	ILumiFileEditRecord,
	ILumiGraphicBeat,
	ILumiGraphicCommand,
	ILumiGraphicMark,
	ILumiGraphicScene,
	ILumiPointTarget,
	ILumiSettings,
	ILumiToolExecution,
	ILumiUiMessage,
} from '../common/lumiTypes.js';
import { LumiBoardPlayer, ILumiBoardPlayerHost } from './lumiBoardPlayer.js';
import { LumiCanvasTextMeasurer } from './lumiBoardTextMeasurer.js';
import { compileSafeMathFn } from './lumiGraphicsMath.js';
import { LumiVoiceAudioController } from './lumiVoiceCapture.js';

const LUMI_SETTINGS_STORAGE_KEY = 'lumi.settings.v5';
/** A Lumi Coach turn falls back to the ticket's prepared answer when the model goes quiet this long. */
const COACH_TURN_IDLE_MS = 30000;
const COACH_TURN_MAX_MS = 75000;
const COACH_TEST_PATH = /(^|\/)tests?\/|(^|\/)test_[^/]+\.py$|_test\.py$/;
/** Spoken (or typed) Coach requests that are answered on the board without a model. */
const COACH_INTENTS: ReadonlyArray<readonly [LumiCoachAction, RegExp]> = [
	['team', /\b(?:team|manager)(?:'s)? (?:view|dashboard|metrics|board)\b|\bhow(?:'s| is) the team\b/i],
	['merge', /^\s*(?:(?:ok(?:ay)?|alright),?\s*)?(?:merge|ship it|complete (?:and|&) merge|complete the ticket)\b|\b(?:merge (?:it|this|now)|ready to merge|let'?s merge)\b/i],
	['why', /\bwhy\b.*\b(?:level|band|mode|a ?star|teach(?:ing)?|partial|won'?t you|can'?t you|aren'?t you|not (?:writ|do))|\b(?:explain|show)(?: me)? (?:the |this |your )?(?:level|band|decision|math|curve|trade-?off)\b/i],
	['defer', /\b(?:defer|learn (?:it|this|that) later|skip the (?:teaching|lesson)|no time to learn)\b/i],
	['hint', /\b(?:hint|clue|nudge|i'?m stuck)\b/i],
];
/** What the level costs and what is owed, for the boards that say it. */
const coachContext = (snapshot: IAdaptiveSnapshot): ICoachContext | undefined => snapshot.cost ? { cost: snapshot.cost, budget: snapshot.budget, owed: snapshot.owed } : undefined;
const COACH_AUDIT_SECONDS = 30;
const LUMI_ORIGINAL_SCHEME = 'lumi-original';
const SECRET_PREFIX = 'lumi.secret.';

const SECRET_KEYS: readonly LumiSecretKeyName[] = [
	'geminiApiKey',
	'groqApiKey',
	'openrouterApiKey',
	'cerebrasApiKey',
	'sambanovaApiKey',
	'nvidiaApiKey',
	'mistralApiKey',
	'huggingfaceApiKey',
	'cohereApiKey',
	'cloudflareApiKey',
	'cloudflareAccountId',
	'pollinationsApiKey',
	'anthropicApiKey',
	'openaiApiKey',
	'deepgramApiKey',
	'deepgramVoiceModel',
	'assemblyaiApiKey',
	'elevenlabsApiKey',
	'elevenlabsVoiceId',
	'lumiWorkerUrl',
];

const DEFAULT_SETTINGS: ILumiSettings = {
	provider: 'auto',
	model: 'auto-round-robin',
	mode: 'agent',
	sttProvider: 'auto',
	ttsProvider: 'deepgram',
	alwaysShowCursor: true,
	autoSpeak: true,
	attachScreenshotOnVoice: true,
};

export class LumiServiceImpl extends Disposable implements ILumiService, ITextModelContentProvider {
	declare readonly _serviceBrand: undefined;

	private readonly _onDidChangeMessages = this._register(new Emitter<void>());
	readonly onDidChangeMessages: Event<void> = this._onDidChangeMessages.event;

	private readonly _onDidChangeVoiceState = this._register(new Emitter<LumiVoiceState>());
	readonly onDidChangeVoiceState: Event<LumiVoiceState> = this._onDidChangeVoiceState.event;

	private readonly _onDidChangeAudioLevel = this._register(new Emitter<number>());
	readonly onDidChangeAudioLevel: Event<number> = this._onDidChangeAudioLevel.event;

	private readonly _onDidChangeSettings = this._register(new Emitter<ILumiSettings>());
	readonly onDidChangeSettings: Event<ILumiSettings> = this._onDidChangeSettings.event;

	private readonly _onDidRequestPoint = this._register(new Emitter<ILumiPointTarget>());
	readonly onDidRequestPoint: Event<ILumiPointTarget> = this._onDidRequestPoint.event;

	private readonly _onDidChangeResponseBubble = this._register(new Emitter<string | undefined>());
	readonly onDidChangeResponseBubble: Event<string | undefined> = this._onDidChangeResponseBubble.event;

	private readonly _onDidRequestReplayIntro = this._register(new Emitter<void>());
	readonly onDidRequestReplayIntro: Event<void> = this._onDidRequestReplayIntro.event;

	private readonly _onDidGraphicCommand = this._register(new Emitter<ILumiGraphicCommand>());
	readonly onDidGraphicCommand: Event<ILumiGraphicCommand> = this._onDidGraphicCommand.event;

	private readonly messages: ILumiUiMessage[] = [];
	private readonly conversationHistory: ILumiChatMessage[] = [];
	private readonly editRecords = new Map<string, ILumiFileEditRecord>();
	private readonly originalContentsByResource = new Map<string, { content: string; targetUri: URI }>();

	private readonly audioController = this._register(new LumiVoiceAudioController());

	private voiceState: LumiVoiceState = 'idle';
	private settings: ILumiSettings;
	private activeGraphicScene: ILumiGraphicScene | undefined;
	private activeBoardPlayer: LumiBoardPlayer | undefined;
	private boardMeasurer: LumiCanvasTextMeasurer | undefined;
	/** Whiteboard explanations told during the request being answered. */
	private turnWhiteboardRuns = 0;
	/** The model was already told once, in this request, to do the work before explaining it. */
	private turnWhiteboardDeferred = false;
	/** The capability policy of the request being answered, while a Lumi Coach ticket is active. */
	private adaptiveTurn: IAdaptiveTurn | undefined;
	/** The ticket and band the conversation history was built under ('none' outside the Coach). */
	private adaptiveContextKey = 'none';
	/** The tools offered to the model for the request being answered. */
	private turnOfferedTools: ReadonlySet<string> | undefined;
	/** The structured answer (respond_*) given while answering the current request. */
	private turnBandAnswer: AdaptiveBandAnswer | undefined;
	/** The functions the guard kept for the engineer during the current request. */
	private turnStubs: Array<ICoachCodeSpan & { readonly tag: string; readonly todo: string }> = [];
	/** A diff audit waiting for its spoken answer. */
	private coachAudit: { readonly question: string; readonly attempt: number; timer?: number } | undefined;
	/** A change of band that happened while Lumi was busy, told once it is free. */
	private deferredBandChange: IAdaptiveBandChange | undefined;
	private deferredPace: IAdaptiveLearningRateChange | undefined;
	private activeRequestId: string | undefined;
	private generationAborted = false;
	private lastUserPrompt = '';
	private _isGenerating = false;
	private responseBubbleClearTimer: number | undefined;
	private captionTimers: number[] = [];

	get isGenerating(): boolean {
		return this._isGenerating;
	}

	constructor(
		@ILumiBridgeService private readonly bridge: ILumiBridgeService,
		@IFileService private readonly fileService: IFileService,
		@ITextFileService private readonly textFileService: ITextFileService,
		@IEditorService private readonly editorService: IEditorService,
		@ICodeEditorService private readonly codeEditorService: ICodeEditorService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@ISearchService private readonly searchService: ISearchService,
		@IMarkerService private readonly markerService: IMarkerService,
		@ITextModelService private readonly textModelService: ITextModelService,
		@IModelService private readonly modelService: IModelService,
		@ILanguageService private readonly languageService: ILanguageService,
		@ISecretStorageService private readonly secretStorageService: ISecretStorageService,
		@IStorageService private readonly storageService: IStorageService,
		@INotificationService private readonly notificationService: INotificationService,
		@ILogService private readonly logService: ILogService,
		@ICommandService private readonly commandService: ICommandService,
		@IViewsService private readonly viewsService: IViewsService,
		@ITerminalService private readonly terminalService: ITerminalService,
		@IOpenerService private readonly openerService: IOpenerService,
		@IOutlineModelService private readonly outlineModelService: IOutlineModelService,
		@ILumiAdaptiveService private readonly adaptiveService: ILumiAdaptiveService,
	) {
		super();
		this.settings = this.loadSettings();
		this._register(textModelService.registerTextModelContentProvider(LUMI_ORIGINAL_SCHEME, this));
		this._register(this.audioController.onDidChangeAudioLevel(level => {
			this._onDidChangeAudioLevel.fire(level);
		}));
		// A new level is shown on the whiteboard: the marker on the ladder and the curve that moved it
		this._register(this.adaptiveService.onDidChangeBand(change => {
			this.deferredBandChange = change;
			this.flushDeferredCoachBoards();
		}));
		this._register(this.adaptiveService.onDidChangeLearningRate(change => {
			this.deferredPace = change;
			this.flushDeferredPace();
		}));
		this._register({ dispose: () => mainWindow.clearTimeout(this.coachAudit?.timer) });
	}

	// =========================================================================
	// ITextModelContentProvider for Diff Previews
	// =========================================================================

	async provideTextContent(resource: URI): Promise<ITextModel | null> {
		const existing = this.modelService.getModel(resource);
		if (existing && !existing.isDisposed()) {
			return existing;
		}
		const entry = this.originalContentsByResource.get(resource.toString());
		if (!entry) {
			return null;
		}
		const languageSelection = this.languageService.createByFilepathOrFirstLine(entry.targetUri);
		return this.modelService.createModel(entry.content, languageSelection, resource, false);
	}

	// =========================================================================
	// Settings & Credentials
	// =========================================================================

	private loadSettings(): ILumiSettings {
		const raw = this.storageService.get(LUMI_SETTINGS_STORAGE_KEY, StorageScope.APPLICATION);
		if (!raw) {
			return { ...DEFAULT_SETTINGS };
		}
		try {
			return { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<ILumiSettings>) };
		} catch {
			return { ...DEFAULT_SETTINGS };
		}
	}

	getSettings(): ILumiSettings {
		return { ...this.settings };
	}

	updateSettings(patch: Partial<ILumiSettings>): void {
		this.settings = { ...this.settings, ...patch };
		this.storageService.store(LUMI_SETTINGS_STORAGE_KEY, JSON.stringify(this.settings), StorageScope.APPLICATION, StorageTarget.USER);
		this._onDidChangeSettings.fire(this.getSettings());
	}

	getEnvKeyStatus(): Promise<ILumiEnvKeyStatus> {
		return this.bridge.getEnvKeyStatus();
	}

	async getSecretKeyStatus(): Promise<Record<LumiSecretKeyName, boolean>> {
		const result = {} as Record<LumiSecretKeyName, boolean>;
		await Promise.all(SECRET_KEYS.map(async (key) => {
			const val = await this.secretStorageService.get(`${SECRET_PREFIX}${key}`);
			result[key] = Boolean(val?.trim());
		}));
		return result;
	}

	async getSecretKeyPreview(keyName: LumiSecretKeyName): Promise<string | undefined> {
		const val = await this.secretStorageService.get(`${SECRET_PREFIX}${keyName}`);
		if (!val?.trim()) {
			return undefined;
		}
		const trimmed = val.trim();
		if (trimmed.length <= 8) {
			return '••••';
		}
		return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
	}

	async setSecretKey(keyName: LumiSecretKeyName, value: string): Promise<void> {
		const trimmed = value.trim();
		if (!trimmed) {
			await this.secretStorageService.delete(`${SECRET_PREFIX}${keyName}`);
		} else {
			await this.secretStorageService.set(`${SECRET_PREFIX}${keyName}`, trimmed);
		}
	}

	private async loadCredentials(): Promise<ILumiApiCredentials> {
		const entries = await Promise.all(SECRET_KEYS.map(async (k) => {
			const val = await this.secretStorageService.get(`${SECRET_PREFIX}${k}`);
			return [k, val?.trim() || undefined] as const;
		}));
		return Object.fromEntries(entries) as ILumiApiCredentials;
	}

	// =========================================================================
	// State Getters & Quick Actions
	// =========================================================================

	getMessages(): readonly ILumiUiMessage[] {
		return this.messages;
	}

	getVoiceState(): LumiVoiceState {
		return this.voiceState;
	}

	private setVoiceState(state: LumiVoiceState): void {
		if (this.voiceState !== state) {
			this.voiceState = state;
			this._onDidChangeVoiceState.fire(state);
		}
	}

	clearChat(): void {
		void this.stopGeneration();
		this.messages.length = 0;
		this.conversationHistory.length = 0;
		this._onDidChangeMessages.fire();
		this._onDidChangeResponseBubble.fire(undefined);
	}

	async stopGeneration(): Promise<void> {
		this.generationAborted = true;
		if (this.activeBoardPlayer) {
			this.activeBoardPlayer.cancel();
			this.activeBoardPlayer = undefined;
			this._onDidRequestPoint.fire({ kind: 'ui', uiTarget: 'editor', label: '', returnToCursor: true });
		}
		if (this.activeRequestId) {
			const id = this.activeRequestId;
			this.activeRequestId = undefined;
			await this.bridge.cancelChatStream(id);
		}
		this._isGenerating = false;
		await this.stopSpeaking();
		if (this.voiceState === 'processing' || this.voiceState === 'responding') {
			this.setVoiceState('idle');
		}
	}

	async explainActiveSelection(): Promise<void> {
		const editor = this.codeEditorService.getActiveCodeEditor() ?? this.codeEditorService.getFocusedCodeEditor();
		const model = editor?.getModel();
		const selection = editor?.getSelection();
		if (!model || !selection || selection.isEmpty()) {
			await this.explainActiveFile();
			return;
		}
		const filePath = this.toWorkspaceRelativePath(model.uri);
		await this.sendMessage(`Explain lines ${selection.startLineNumber} to ${selection.endLineNumber} of ${filePath}.`, {
			attachScreenshot: false,
			whiteboard: { uri: model.uri, focus: { startLine: selection.startLineNumber, endLine: selection.endLineNumber } },
		});
	}

	async explainActiveFile(): Promise<void> {
		const editor = this.codeEditorService.getActiveCodeEditor() ?? this.codeEditorService.getFocusedCodeEditor();
		const model = editor?.getModel();
		if (!model) {
			await this.sendMessage('Explain the structure and purpose of this workspace.', { attachScreenshot: false });
			return;
		}
		const filePath = this.toWorkspaceRelativePath(model.uri);
		await this.sendMessage(`Explain ${filePath}: what it does, how it works and why it is built that way.`, {
			attachScreenshot: false,
			whiteboard: model.uri.scheme === 'file' ? { uri: model.uri } : undefined,
		});
	}

	async explainDiagnostics(): Promise<void> {
		await this.sendMessage('Check the current IDE diagnostics/errors across the workspace and explain what is wrong and how to fix them.', {
			attachScreenshot: false,
		});
	}

	replayIntro(): void {
		this._onDidRequestReplayIntro.fire();
	}

	pointAt(target: ILumiPointTarget): void {
		this._onDidRequestPoint.fire(target);
	}

	openGraphicScene(scene: ILumiGraphicScene): void {
		void this.replayGraphicScene(scene);
	}

	// =========================================================================
	// Voice Push-to-Talk & TTS
	// =========================================================================

	async toggleVoiceCapture(): Promise<void> {
		if (this.voiceState === 'listening') {
			await this.stopVoiceCaptureAndSubmit();
		} else {
			await this.startVoiceCapture();
		}
	}

	async startVoiceCapture(): Promise<void> {
		if (this.voiceState === 'listening') {
			return;
		}
		await this.stopGeneration();
		await this.stopSpeaking();
		this._onDidChangeResponseBubble.fire(undefined);

		try {
			this.setVoiceState('listening');
			const started = await this.audioController.startRecording();
			if (!started && this.getVoiceState() === 'listening') {
				this.setVoiceState('idle');
			}
		} catch (error) {
			this.setVoiceState('idle');
			const msg = error instanceof Error ? error.message : String(error);
			this.notificationService.error(`Lumi microphone error: ${msg}`);
		}
	}

	async stopVoiceCaptureAndSubmit(): Promise<void> {
		if (this.voiceState !== 'listening') {
			this.audioController.cancelRecording();
			return;
		}

		this.setVoiceState('processing');
		const recorded = await this.audioController.stopRecording();
		if (!recorded) {
			this.setVoiceState('idle');
			return;
		}

		try {
			const credentials = await this.loadCredentials();
			const sttContext = await this.collectDynamicSttContext();
			const screenshotPromise = this.settings.attachScreenshotOnVoice
				? this.bridge.captureIdeWindowScreenshot().catch(() => undefined)
				: Promise.resolve(undefined);

			const [transcript, preCapturedScreenshot] = await Promise.all([
				this.bridge.transcribeAudio({
					provider: this.settings.sttProvider,
					audioBase64: recorded.audioBase64,
					mimeType: recorded.mimeType,
					credentials,
					keyterms: sttContext.keyterms,
					contextSummary: sttContext.contextSummary,
				}),
				screenshotPromise,
			]);

			const cleanTranscript = transcript.trim();
			if (!cleanTranscript) {
				this.setVoiceState('idle');
				return;
			}

			await this.sendMessage(cleanTranscript, {
				fromVoice: true,
				attachScreenshot: this.settings.attachScreenshotOnVoice,
				preCapturedScreenshot,
			});
		} catch (error) {
			this.setVoiceState('idle');
			const msg = error instanceof Error ? error.message : String(error);
			this.notificationService.error(`Lumi voice transcription failed: ${msg}`);
		}
	}

	private clearCaptionTimers(): void {
		if (this.responseBubbleClearTimer !== undefined) {
			mainWindow.clearTimeout(this.responseBubbleClearTimer);
			this.responseBubbleClearTimer = undefined;
		}
		for (const id of this.captionTimers) {
			mainWindow.clearTimeout(id);
		}
		this.captionTimers = [];
	}

	async speakText(text: string, options?: { keepCursorAtTarget?: boolean }): Promise<void> {
		const clean = this.prepareSpokenText(text);
		if (!clean || this.settings.ttsProvider === 'off') {
			return;
		}

		await this.stopSpeaking();
		this.clearCaptionTimers();
		this.setVoiceState('responding');

		// Break multi-sentence replies into live rotating sentence captions so the floating bubble never freezes on clipped text
		const sentences = clean.split(/(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
		if (!options?.keepCursorAtTarget && sentences.length > 1 && clean.length > 240) {
			this._onDidChangeResponseBubble.fire(sentences[0]);
			let elapsedMs = Math.max(2200, sentences[0].length * 52);
			for (let sIdx = 1; sIdx < sentences.length; sIdx++) {
				const sentence = sentences[sIdx];
				const timerId = mainWindow.setTimeout(() => {
					if (this.voiceState === 'responding') {
						this._onDidChangeResponseBubble.fire(sentence);
					}
				}, elapsedMs);
				this.captionTimers.push(timerId);
				elapsedMs += Math.max(2200, sentence.length * 52);
			}
		} else {
			this._onDidChangeResponseBubble.fire(clean);
		}

		try {
			const credentials = await this.loadCredentials();
			const result = await this.bridge.synthesizeSpeech({
				provider: this.settings.ttsProvider,
				text: clean,
				credentials,
			});

			if (result.audioBase64) {
				await this.audioController.playBase64Audio(result.audioBase64);
			} else if (!result.spokenBySystem) {
				await this.audioController.speakWithWebSpeechFallback(clean);
			}
		} catch (error) {
			this.logService.warn('[LumiService] TTS failed:', error);
		} finally {
			if (!options?.keepCursorAtTarget) {
				this.clearCaptionTimers();
				if (this.voiceState === 'responding') {
					this.setVoiceState('idle');
				}
				this.responseBubbleClearTimer = mainWindow.setTimeout(() => {
					this.responseBubbleClearTimer = undefined;
					if (this.voiceState === 'idle') {
						this._onDidChangeResponseBubble.fire(undefined);
					}
				}, 3200);
			}
		}
	}

	async stopSpeaking(): Promise<void> {
		this.clearCaptionTimers();
		this.audioController.stopPlayback();
		await this.bridge.stopSpeech();
	}

	// =========================================================================
	// Core Chat & Tool-Calling Agent Loop
	// =========================================================================

	private extractNamedFile(prompt: string): string | undefined {
		const match = prompt.match(/(?:^|[\s"'`])([\w./\\-]+\.(?:md|py|ts|tsx|js|jsx|json|txt|css|html|sh))\b/i);
		return match?.[1];
	}

	// =========================================================================
	// Whiteboard Explanations: the model writes the script, the board draws it while it is spoken
	// =========================================================================

	private async findWorkspaceFile(rawPath: string): Promise<URI | undefined> {
		const direct = this.resolveWorkspaceUri(rawPath);
		if (await this.fileService.exists(direct)) {
			return direct;
		}
		const folders = this.workspaceContextService.getWorkspace().folders;
		const name = rawPath.split(/[\\/]/).pop();
		if (folders.length === 0 || !name) {
			return undefined;
		}
		try {
			const found = await this.searchService.fileSearch({
				type: QueryType.File,
				filePattern: name,
				folderQueries: folders.map(f => ({ folder: f.uri })),
				maxResults: 5,
			}, CancellationToken.None);
			return found.results.find(match => match.resource.path.endsWith(`/${name}`))?.resource ?? found.results[0]?.resource;
		} catch {
			return undefined;
		}
	}

	/** What a whiteboard request is about: a file it names, the selection, the open file, or nothing (an idea). */
	private async resolveWhiteboardTarget(prompt: string): Promise<{ uri: URI; focus?: { startLine: number; endLine: number } } | undefined> {
		const named = this.extractNamedFile(prompt);
		if (named) {
			const uri = await this.findWorkspaceFile(named);
			if (uri) {
				return { uri };
			}
		}
		const editor = this.codeEditorService.getActiveCodeEditor() ?? this.codeEditorService.getFocusedCodeEditor();
		const model = editor?.getModel();
		if (!model || model.uri.scheme !== 'file') {
			return undefined;
		}
		const pointsAtSomething = /\b(this|that|these|those|it|here|current|select(?:ed|ion)|highlighted|open(?:ed)? file|the (?:file|code|document|doc|prd|readme|script|module|spec|function|method|class))\b/i.test(prompt);
		if (!pointsAtSomething) {
			return undefined;
		}
		// With code selected, "this" is the selection, unless the whole file is asked for
		const selection = editor?.getSelection();
		const wholeFile = /\b(file|whole|entire|everything|document|doc|prd|readme|module|script)\b/i.test(prompt);
		if (selection && !selection.isEmpty() && !wholeFile) {
			return { uri: model.uri, focus: { startLine: selection.startLineNumber, endLine: selection.endLineNumber } };
		}
		return { uri: model.uri };
	}

	private createBoardPlayerHost(fromVoice: boolean, assistantUiMsg: ILumiUiMessage | undefined, totalBeats: () => number | undefined): ILumiBoardPlayerHost {
		const ttsProvider = this.settings.ttsProvider;
		const speak = (fromVoice || this.settings.autoSpeak) && ttsProvider !== 'off';
		const credentials = this.loadCredentials();
		return {
			speak,
			fireGraphic: command => this._onDidGraphicCommand.fire(command),
			underlineCode: anchor => {
				this._onDidRequestPoint.fire(anchor
					? { kind: 'code', path: anchor.path, line: anchor.startLine, endLine: anchor.endLine, label: '', keepHighlight: true, underlineOnly: true }
					: { kind: 'code', label: '', underlineOnly: true });
			},
			prepareSpeech: async text => {
				if (ttsProvider === 'system') {
					return undefined;
				}
				const clean = this.prepareSpokenText(text);
				if (!clean) {
					return undefined;
				}
				const result = await this.bridge.synthesizeSpeech({ provider: ttsProvider, text: clean, credentials: await credentials, prefetch: true });
				return result.audioBase64 ? this.audioController.decodeBase64Audio(result.audioBase64) : undefined;
			},
			playSpeech: audio => this.audioController.playAudioBuffer(audio),
			speakLive: async text => {
				const clean = this.prepareSpokenText(text);
				if (!clean) {
					return;
				}
				const result = await this.bridge.synthesizeSpeech({ provider: ttsProvider, text: clean, credentials: await credentials });
				if (result.audioBase64) {
					await this.audioController.playBase64Audio(result.audioBase64);
				} else if (!result.spokenBySystem) {
					await this.audioController.speakWithWebSpeechFallback(clean);
				}
			},
			beatStarted: (beat, beatIndex) => {
				this.setVoiceState('responding');
				// The board carries the words in its own caption: no second bubble over the drawing
				this._onDidChangeResponseBubble.fire(undefined);
				if (assistantUiMsg && beat.say) {
					const total = totalBeats();
					assistantUiMsg.text += `${assistantUiMsg.text ? '\n' : ''}${beatIndex + 1}. **${beat.label || `Step ${beatIndex + 1}`}**: ${beat.say}`;
					assistantUiMsg.pointTarget = undefined;
					this.logService.trace(`[LumiService] whiteboard beat ${beatIndex + 1}${total ? `/${total}` : ''}`);
					this._onDidChangeMessages.fire();
				}
			},
		};
	}

	private finishBoardSession(player: LumiBoardPlayer): void {
		if (this.activeBoardPlayer === player) {
			this.activeBoardPlayer = undefined;
		}
		if (player.isCancelled) {
			return;
		}
		if (this.getVoiceState() !== 'listening') {
			this.setVoiceState('idle');
		}
		this._onDidRequestPoint.fire({ kind: 'ui', uiTarget: 'editor', label: '', returnToCursor: true });
		if (!this._isGenerating) {
			// A change of band that arrived while this board was being told comes next
			this.flushDeferredCoachBoards();
		}
	}

	/**
	 * Explains a file, a part of one, or an idea on the whiteboard.
	 *
	 * The model is asked for a board script (see lumiBoardPrompt.ts) and streams it. Each beat
	 * is laid out and handed to the player the moment it has arrived, so the first line is
	 * spoken and drawn while the rest is still being written.
	 */
	private async runWhiteboardExplanation(params: {
		request: string;
		uri?: URI;
		focus?: { startLine: number; endLine: number };
		notes?: string;
		fromVoice: boolean;
		assistantUiMsg: ILumiUiMessage;
	}): Promise<{ beats: number; title: string; summary: string; rawText: string; path?: string }> {
		let sourcePath: string | undefined;
		let numberedSource: string | undefined;
		let lineCount = 0;
		if (params.uri) {
			const content = (await this.textFileService.read(params.uri)).value;
			const lines = content.split(/\r?\n/);
			lineCount = lines.length;
			sourcePath = this.toWorkspaceRelativePath(params.uri);
			const numbered: string[] = [];
			let budget = 52000;
			for (let i = 0; i < lines.length; i++) {
				const line = `${i + 1}: ${lines[i]}`;
				budget -= line.length + 1;
				if (budget < 0) {
					numbered.push(`... (${lines.length - i} more lines not shown)`);
					break;
				}
				numbered.push(line);
			}
			numberedSource = numbered.join('\n');
			// The file is on screen while it is explained, so its lines can be underlined
			await this.openFile(params.uri, params.focus?.startLine ?? 1, 1);
		}

		this.clearCaptionTimers();
		this._onDidChangeResponseBubble.fire(undefined);
		const boardWidth = 720;
		let scene: ILumiGraphicScene = {
			id: generateUuid(),
			title: sourcePath ?? 'Lumi Whiteboard',
			board: 'grid',
			width: boardWidth,
			height: 420,
			beats: [],
			headerMarks: [],
		};
		this.activeGraphicScene = scene;
		this._onDidGraphicCommand.fire({ type: 'open_scene', scene });
		this._onDidGraphicCommand.fire({ type: 'thinking', sceneId: scene.id, active: true, text: sourcePath ? `Reading ${sourcePath}…` : 'Thinking it through…' });

		this.boardMeasurer ??= new LumiCanvasTextMeasurer();
		const composer = new LumiBoardComposer({
			width: boardWidth,
			measurer: this.boardMeasurer,
			compileFn: compileSafeMathFn,
			normalizeRawMark: raw => this.normalizeGraphicMark(raw),
		});
		const beats: ILumiGraphicBeat[] = [];
		const host = this.createBoardPlayerHost(params.fromVoice, params.assistantUiMsg, () => undefined);
		const player = new LumiBoardPlayer(scene.id, host);
		player.setWaitingText(sourcePath ? `Reading ${sourcePath}…` : 'Thinking it through…');
		this.activeBoardPlayer = player;

		const parser = new LumiBoardScriptParser();
		let headerDrawn = false;
		let beatsToSkip = 0;
		let rawText = '';
		const take = (events: LumiBoardScriptEvent[]) => {
			for (const event of events) {
				if (player.isCancelled) {
					return;
				}
				if (event.type === 'header') {
					if (!headerDrawn && beats.length === 0) {
						headerDrawn = true;
						const headerMarks = composer.layoutHeader(event.header);
						scene = { ...scene, title: event.header.title, heading: event.header.title, subtitle: event.header.subtitle, headerMarks };
						this._onDidGraphicCommand.fire({ type: 'set_title', sceneId: scene.id, title: sourcePath ? `${sourcePath} · ${event.header.title}` : event.header.title });
						player.drawNow(headerMarks);
					}
					continue;
				}
				if (beatsToSkip > 0) {
					// Another model started over from the top: what was already told is not told twice
					beatsToSkip--;
					continue;
				}
				// Under a Lumi Coach policy the board never shows code the engineer is meant to write
				const beat = this.adaptiveTurn ? this.adaptiveService.guardBoardBeat(event.beat) : event.beat;
				const anchor = beat.code && sourcePath
					? { path: sourcePath, startLine: Math.min(Math.max(1, lineCount), beat.code.startLine), endLine: Math.min(Math.max(1, lineCount), beat.code.endLine) }
					: undefined;
				const laidOut = composer.layoutBeat({ ...beat, code: anchor }, beats.length);
				beats.push(laidOut);
				player.setWaitingText('Sketching the next part…');
				player.enqueue(laidOut);
			}
		};

		let streamError: unknown;
		try {
			const result = await this.runSingleLlmTurn({
				systemPrompt: LUMI_BOARD_DIRECTOR_PROMPT,
				tools: [],
				credentials: await this.loadCredentials(),
				messages: [{
					role: 'user',
					parts: [{
						type: 'text',
						text: buildBoardDirectorUserMessage({
							request: params.request,
							sourcePath,
							numberedSource,
							sourceLineCount: lineCount,
							sourceKind: sourcePath && /\.(md|mdx|markdown|txt|rst|adoc)$/i.test(sourcePath) ? 'document' : 'code',
							focusRange: params.focus,
							notes: [params.notes, this.coachWhiteboardNote()].filter(Boolean).join('\n') || undefined,
						}),
					}],
				}],
				maxTokens: 6000,
				forLiveNarration: true,
				onRetryReset: () => {
					beatsToSkip = beats.length;
					rawText = '';
					parser.reset();
				},
				onTextDelta: delta => {
					rawText += delta;
					take(parser.push(delta));
				},
			});
			if (result.providerLabel) {
				params.assistantUiMsg.providerLabel = result.providerLabel;
			}
			take(parser.finish());
		} catch (error) {
			streamError = error;
		}

		player.end();
		if (beats.length === 0) {
			player.cancel();
			this.activeBoardPlayer = undefined;
			this._onDidGraphicCommand.fire({ type: 'close_scene', sceneId: scene.id });
			if (streamError && !this.generationAborted) {
				throw streamError;
			}
			return { beats: 0, title: scene.title, summary: '', rawText, path: sourcePath };
		}

		await player.done;
		this.turnWhiteboardRuns++;
		scene = { ...scene, beats };
		this.activeGraphicScene = scene;
		params.assistantUiMsg.graphicScene = scene;
		this._onDidGraphicCommand.fire({ type: 'finish_scene', sceneId: scene.id, scene });
		this.finishBoardSession(player);

		const told = beats.slice(0, player.isCancelled ? player.toldBeats : beats.length);
		const summary = [
			`[Explained on the whiteboard${sourcePath ? ` from ${sourcePath}` : ''}: "${scene.title}"]`,
			...told.map((beat, i) => `${i + 1}. ${beat.label ?? 'Step'}: ${beat.say ?? ''}`),
		].join('\n');
		return { beats: beats.length, title: scene.title, summary, rawText, path: sourcePath };
	}

	/** What the files made or changed while answering this request were, for the explanation that follows. */
	private describeTurnEdits(assistantUiMsg: ILumiUiMessage): string {
		if (assistantUiMsg.edits.length === 0) {
			return '';
		}
		return [
			'The assistant has just written or changed this code at the user\'s request. Explain the code as it now is:',
			...assistantUiMsg.edits.map(edit => `- ${edit.existedBefore ? 'changed' : 'created'} ${edit.path}: ${edit.explanation}`),
		].join('\n');
	}

	/**
	 * A request that only asks to understand something is told on the whiteboard straight away:
	 * explaining is visual by default, nobody has to say "visually". Requests that also want
	 * something written or changed go to the agent, which does that first.
	 */
	private async tryWhiteboardFromPrompt(
		prompt: string,
		fromVoice: boolean,
		assistantUiMsg: ILumiUiMessage,
		forcedTarget?: { uri: URI; focus?: { startLine: number; endLine: number } },
	): Promise<boolean> {
		if (!forcedTarget && !goesStraightToWhiteboard(prompt)) {
			return false;
		}
		const target = forcedTarget ?? await this.resolveWhiteboardTarget(prompt);
		// With no file to explain, what was just said in the chat is the context ("can you draw that?")
		const earlier = target ? undefined : this.messages.filter(m => m !== assistantUiMsg && m.text.trim()).slice(-3, -1).map(m => `${m.role}: ${m.text.trim().slice(0, 700)}`).join('\n');
		const outcome = await this.runWhiteboardExplanation({ request: prompt, uri: target?.uri, focus: target?.focus, notes: earlier || undefined, fromVoice, assistantUiMsg });

		if (outcome.beats === 0) {
			if (this.generationAborted) {
				assistantUiMsg.isStreaming = false;
				this._onDidChangeMessages.fire();
				return true;
			}
			// Nothing drawable came back: answer in words rather than leave an empty board
			assistantUiMsg.text = this.adaptiveService.guardProse(outcome.rawText.trim()).text || 'I could not put that on the whiteboard this time. Ask me again and I will have another go.';
		}
		assistantUiMsg.isStreaming = false;
		this._isGenerating = false;
		this.activeRequestId = undefined;
		this.conversationHistory.push({ role: 'assistant', parts: [{ type: 'text', text: outcome.summary || assistantUiMsg.text }] });
		this._onDidChangeMessages.fire();
		if (outcome.beats === 0 && (fromVoice || this.settings.autoSpeak)) {
			await this.speakText(assistantUiMsg.text);
		} else if (this.getVoiceState() !== 'listening') {
			this.setVoiceState('idle');
		}
		return true;
	}

	/** Tells a finished scene again from the start (the board's Replay button). */
	private async replayGraphicScene(scene: ILumiGraphicScene): Promise<void> {
		await this.stopGeneration();
		this.generationAborted = false;
		this.activeGraphicScene = scene;
		this._onDidGraphicCommand.fire({ type: 'open_scene', scene });
		await new Promise(resolve => mainWindow.setTimeout(resolve, 160));

		if (!scene.beats.every(beat => beat.laidOut)) {
			// A board drawn from positioned marks: each beat is fitted as it is drawn
			const scratch: ILumiUiMessage = { id: generateUuid(), role: 'assistant', text: '', tools: [], edits: [], timestamp: Date.now() };
			await this.playGraphicBeatsLive(scene, scene.beats, 0, false, scratch);
			return;
		}

		const player = new LumiBoardPlayer(scene.id, this.createBoardPlayerHost(false, undefined, () => scene.beats.length), scene.beats.length);
		this.activeBoardPlayer = player;
		player.drawNow(scene.headerMarks ?? []);
		for (const beat of scene.beats) {
			player.enqueue(beat);
		}
		player.end();
		await player.done;
		if (!player.isCancelled) {
			this._onDidGraphicCommand.fire({ type: 'finish_scene', sceneId: scene.id, scene });
		}
		this.finishBoardSession(player);
	}

	async sendMessage(
		prompt: string,
		options: {
			fromVoice?: boolean;
			attachScreenshot?: boolean;
			extraContext?: string;
			preCapturedScreenshot?: ILumiScreenshot;
			/** Explain exactly this on the whiteboard (an Explain command), whatever the wording. */
			whiteboard?: { uri: URI; focus?: { startLine: number; endLine: number } };
		} = {},
	): Promise<void> {
		const trimmedPrompt = prompt.trim();
		if (!trimmedPrompt) {
			return;
		}
		this.lastUserPrompt = trimmedPrompt;
		this.turnWhiteboardRuns = 0;
		this.turnWhiteboardDeferred = false;

		await this.stopGeneration();
		this.generationAborted = false;
		this.setVoiceState('processing');

		// Lumi Coach: an audit answer, or a request the Coach answers on the board without a model
		if (await this.handleCoachRequest(trimmedPrompt, Boolean(options.fromVoice))) {
			return;
		}
		this._isGenerating = true;

		// With a Lumi Coach ticket active, this request follows the ticket's capability policy
		const turn = this.adaptiveService.beginTurn(trimmedPrompt);
		this.adaptiveTurn = turn;
		this.turnBandAnswer = undefined;
		this.turnStubs = [];
		this.turnOfferedTools = undefined;
		const contextKey = turn ? `${turn.ticket.id}:${turn.policy.band}` : 'none';
		if (contextKey !== this.adaptiveContextKey) {
			// Earlier turns ran under another policy: their tool calls must not be replayed under this one
			this.adaptiveContextKey = contextKey;
			this.conversationHistory.length = 0;
		}

		let screenshot: ILumiScreenshot | undefined = options.preCapturedScreenshot;
		if (!screenshot && options.attachScreenshot) {
			try {
				screenshot = await this.bridge.captureIdeWindowScreenshot();
			} catch (err) {
				this.logService.warn('[LumiService] Failed to capture IDE screenshot:', err);
			}
		}

		const userUiMsg: ILumiUiMessage = {
			id: generateUuid(),
			role: 'user',
			text: trimmedPrompt,
			fromVoice: options.fromVoice,
			hasScreenshot: Boolean(screenshot),
			tools: [],
			edits: [],
			timestamp: Date.now(),
		};
		this.messages.push(userUiMsg);

		const assistantUiMsg: ILumiUiMessage = {
			id: generateUuid(),
			role: 'assistant',
			text: '',
			tools: [],
			edits: [],
			isStreaming: true,
			timestamp: Date.now(),
		};
		this.messages.push(assistantUiMsg);
		this._onDidChangeMessages.fire();

		try {
			const rootEntries = await this.getWorkspaceRootSummary();
			const ideSnapshot = this.collectIdeContextSnapshot(rootEntries);
			const userParts: ILumiChatMessagePart[] = [];

			if (screenshot) {
				userParts.push({
					type: 'image',
					mimeType: screenshot.mimeType,
					base64Data: screenshot.base64Data,
					label: `IDE window screenshot (dimensions: ${screenshot.width}x${screenshot.height} pixels; CSS viewport: ${Math.round(mainWindow.innerWidth)}x${Math.round(mainWindow.innerHeight)}).`,
				});
			}

			const contextualPrompt = [
				`<ide_context>\n${ideSnapshot}\n</ide_context>`,
				options.extraContext ? `<extra_context>\n${options.extraContext}\n</extra_context>` : '',
				trimmedPrompt,
			].filter(Boolean).join('\n\n');

			userParts.push({ type: 'text', text: contextualPrompt });
			this.conversationHistory.push({ role: 'user', parts: userParts });

			if (await this.tryWhiteboardFromPrompt(trimmedPrompt, Boolean(options.fromVoice), assistantUiMsg, options.whiteboard)) {
				return;
			}

			// Keep last 24 messages to bound prompt growth
			if (this.conversationHistory.length > 24) {
				this.conversationHistory.splice(0, this.conversationHistory.length - 24);
			}

			const credentials = await this.loadCredentials();
			const systemPrompt = this.buildSystemPrompt(Boolean(options.fromVoice), turn);
			const tools = this.getTurnTools(turn);
			this.turnOfferedTools = new Set(tools.map(tool => tool.name));
			// Below Do, nothing the model writes reaches the screen before the guard has read it
			const streamToUi = !turn || turn.policy.band === 'DO';

			let finalAssistantText = '';
			let walkthroughNarrated = false;
			let answered = false;
			const maxSteps = 10;

			if (turn?.offline) {
				finalAssistantText = await this.answerFromFallback(turn, assistantUiMsg);
				answered = true;
			}

			for (let step = 0; step < maxSteps && !answered; step++) {
				if (this.generationAborted) {
					break;
				}

				const stepStartText = assistantUiMsg.text;
				let llmResult: { text: string; toolCalls: ILumiToolCallPayload[]; providerLabel?: string };
				try {
					llmResult = await this.runSingleLlmTurn({
						systemPrompt,
						tools,
						credentials,
						deadline: turn ? { idleMs: COACH_TURN_IDLE_MS, maxMs: COACH_TURN_MAX_MS } : undefined,
						onRetryReset: () => {
							assistantUiMsg.text = stepStartText;
							this._onDidChangeMessages.fire();
						},
						onTextDelta: (delta) => {
							if (!streamToUi) {
								return;
							}
							assistantUiMsg.text += delta;
							this._onDidChangeMessages.fire();
							if (options.fromVoice && !walkthroughNarrated) {
								const cleanPreview = this.stripPointTags(assistantUiMsg.text);
								if (cleanPreview) {
									this._onDidChangeResponseBubble.fire(cleanPreview);
								}
							}
						},
					});
				} catch (error) {
					if (!turn || this.generationAborted) {
						throw error;
					}
					// A Coach turn always ends with an answer: the ticket's prepared one if the model fails
					// before it has written anything or answered (reading files first does not count)
					this.logService.warn('[LumiService] Coach turn without a model answer:', error);
					if (!this.turnBandAnswer && assistantUiMsg.edits.length === 0) {
						finalAssistantText = await this.answerFromFallback(turn, assistantUiMsg);
					}
					answered = true;
					break;
				}
				const { toolCalls, providerLabel } = llmResult;
				// Text that is shown only after the guard has read it
				const text = streamToUi ? llmResult.text : this.adaptiveService.guardProse(llmResult.text).text;
				if (providerLabel) {
					assistantUiMsg.providerLabel = providerLabel;
				}

				if (this.generationAborted) {
					break;
				}
				if (!streamToUi && text) {
					assistantUiMsg.text += text;
					this._onDidChangeMessages.fire();
				}

				const assistantParts: ILumiChatMessagePart[] = [];
				if (text) {
					assistantParts.push({ type: 'text', text });
				}
				for (const tc of toolCalls) {
					assistantParts.push({
						type: 'tool_call',
						id: tc.id,
						name: tc.name,
						args: tc.args,
						thoughtSignature: tc.thoughtSignature,
					});
				}
				if (assistantParts.length > 0) {
					this.conversationHistory.push({ role: 'assistant', parts: assistantParts });
				}

				if (toolCalls.length === 0) {
					finalAssistantText = text;
					break;
				}

				// Execute tool calls
				const toolResultParts: ILumiChatMessagePart[] = [];
				for (const tc of toolCalls) {
					if (this.generationAborted) {
						break;
					}
					if (tc.name === 'walkthrough_sections') {
						walkthroughNarrated = true;
					} else if (tc.name === 'draw_realtime_graphic' || tc.name === 'update_realtime_graphic') {
						const hasSpokenBeats = tc.name === 'draw_realtime_graphic'
							? Array.isArray(tc.args?.['beats']) && (tc.args['beats'] as Array<Record<string, unknown>>).some(b => typeof b?.['say'] === 'string' && String(b['say']).trim().length > 0)
							: typeof (tc.args?.['beat'] as Record<string, unknown> | undefined)?.['say'] === 'string';
						if (hasSpokenBeats && (options.fromVoice || this.settings.autoSpeak) && this.settings.ttsProvider !== 'off') {
							walkthroughNarrated = true;
						}
					}
					const toolRecord: ILumiToolExecution = {
						id: tc.id,
						name: tc.name,
						summary: this.formatToolSummary(tc.name, tc.args),
						status: 'running',
					};
					assistantUiMsg.tools.push(toolRecord);
					this._onDidChangeMessages.fire();

					const execResult = await this.executeTool(tc, screenshot, assistantUiMsg, Boolean(options.fromVoice));
					if (this.turnWhiteboardRuns > 0) {
						walkthroughNarrated = true;
					}
					const updatedIdx = assistantUiMsg.tools.findIndex(t => t.id === tc.id);
					if (updatedIdx !== -1) {
						assistantUiMsg.tools[updatedIdx] = {
							...toolRecord,
							summary: execResult.summary || toolRecord.summary,
							status: execResult.isError ? 'error' : 'done',
							filePath: execResult.filePath,
							line: execResult.line,
							editId: execResult.editId,
						};
						this._onDidChangeMessages.fire();
					}

					toolResultParts.push({
						type: 'tool_result',
						id: tc.id,
						name: tc.name,
						result: execResult.output,
						isError: execResult.isError,
					});
				}

				if (toolResultParts.length > 0) {
					this.conversationHistory.push({ role: 'tool', parts: toolResultParts });
				}
				// The band's structured answer closes a Coach turn
				if (turn && toolCalls.some(tc => tc.name.startsWith('respond_'))) {
					answered = true;
				}

				if (text && step < maxSteps - 1) {
					assistantUiMsg.text += '\n\n';
				}
			}

			// Asked to make something AND explain it, and the model stopped once it was made:
			// the explanation still happens, about the file that was actually written
			if (!this.generationAborted && this.turnWhiteboardRuns === 0 && assistantUiMsg.edits.length > 0 && wantsResultExplained(trimmedPrompt)) {
				const made = assistantUiMsg.edits[assistantUiMsg.edits.length - 1];
				const outcome = await this.runWhiteboardExplanation({
					request: trimmedPrompt,
					uri: made.uri,
					notes: this.describeTurnEdits(assistantUiMsg),
					fromVoice: Boolean(options.fromVoice),
					assistantUiMsg,
				});
				if (outcome.beats > 0) {
					walkthroughNarrated = true;
					this.conversationHistory.push({ role: 'assistant', parts: [{ type: 'text', text: outcome.summary }] });
				}
			}

			// A Coach turn is told on the whiteboard as its band's answer (the question and hint, what is yours, the patch)
			if (turn && !this.generationAborted) {
				if (await this.presentCoachAnswer(turn, assistantUiMsg, Boolean(options.fromVoice), finalAssistantText)) {
					walkthroughNarrated = true;
				}
				finalAssistantText = '';
			}

			// Parse any [POINT...] tags while preserving beat/section narration accumulated during tools
			const baseMsgText = assistantUiMsg.text.trim();
			const tailMsgText = finalAssistantText.trim();
			const combinedMsgText = baseMsgText
				? (tailMsgText && !baseMsgText.includes(tailMsgText) ? `${baseMsgText}\n\n${tailMsgText}` : baseMsgText)
				: tailMsgText;
			const parsedPoint = this.parsePointTags(combinedMsgText, screenshot);
			assistantUiMsg.text = parsedPoint.cleanText;
			if (parsedPoint.pointTarget) {
				assistantUiMsg.pointTarget = parsedPoint.pointTarget;
			}
			assistantUiMsg.isStreaming = false;
			this._isGenerating = false;
			this.activeRequestId = undefined;
			this._onDidChangeMessages.fire();

			if (parsedPoint.pointTarget) {
				this._onDidRequestPoint.fire(parsedPoint.pointTarget);
			}

			if (!this.generationAborted && !walkthroughNarrated && (options.fromVoice || this.settings.autoSpeak) && assistantUiMsg.text.trim()) {
				await this.speakText(assistantUiMsg.text);
			} else if (this.getVoiceState() !== 'listening') {
				this.setVoiceState('idle');
			}
		} catch (error) {
			const errMsg = error instanceof Error ? error.message : String(error);
			assistantUiMsg.error = errMsg;
			assistantUiMsg.isStreaming = false;
			if (!assistantUiMsg.text) {
				assistantUiMsg.text = `Sorry, I hit an error: ${errMsg}`;
			}
			this._onDidChangeMessages.fire();
			this.setVoiceState('idle');
		} finally {
			this._isGenerating = false;
			this.activeRequestId = undefined;
			this.flushDeferredCoachBoards();
		}
	}

	private runSingleLlmTurn(params: {
		systemPrompt: string;
		tools: readonly ILumiToolDefinition[];
		credentials: ILumiApiCredentials;
		onRetryReset: () => void;
		onTextDelta: (delta: string) => void;
		/** Sent instead of the conversation so far (a side request with its own brief). */
		messages?: readonly ILumiChatMessage[];
		maxTokens?: number;
		forLiveNarration?: boolean;
		/**
		 * Give up (and cancel the stream) after this long without any stream event, or this long in
		 * all. A cancelled stream never settles by itself, so the deadline has to settle it.
		 */
		deadline?: { readonly idleMs: number; readonly maxMs: number };
	}): Promise<{ text: string; toolCalls: ILumiToolCallPayload[]; providerLabel?: string }> {
		const requestId = generateUuid();
		this.activeRequestId = requestId;

		return new Promise((resolve, reject) => {
			let fullText = '';
			const collectedToolCalls: ILumiToolCallPayload[] = [];
			let settled = false;
			let idleTimer: number | undefined;
			let maxTimer: number | undefined;

			const settle = () => {
				settled = true;
				subscription.dispose();
				mainWindow.clearTimeout(idleTimer);
				mainWindow.clearTimeout(maxTimer);
			};
			const giveUp = (reason: string) => {
				if (settled) {
					return;
				}
				settle();
				if (this.activeRequestId === requestId) {
					this.activeRequestId = undefined;
				}
				void this.bridge.cancelChatStream(requestId);
				reject(new Error(reason));
			};
			const armIdle = () => {
				if (params.deadline) {
					mainWindow.clearTimeout(idleTimer);
					idleTimer = mainWindow.setTimeout(() => giveUp(`No answer for ${Math.round(params.deadline!.idleMs / 1000)} seconds`), params.deadline.idleMs);
				}
			};

			const subscription = this.bridge.onDidStreamEvent((event: ILumiStreamEvent) => {
				if (event.requestId !== requestId || settled) {
					return;
				}
				armIdle();
				if (event.type === 'retry_reset') {
					fullText = '';
					collectedToolCalls.length = 0;
					params.onRetryReset();
				} else if (event.type === 'text_delta') {
					fullText += event.delta;
					params.onTextDelta(event.delta);
				} else if (event.type === 'tool_calls') {
					collectedToolCalls.push(...event.toolCalls);
				} else if (event.type === 'error') {
					settle();
					reject(new Error(event.message));
				} else if (event.type === 'done') {
					settle();
					resolve({ text: event.fullText || fullText, toolCalls: collectedToolCalls, providerLabel: event.providerLabel });
				}
			});
			if (params.deadline) {
				armIdle();
				maxTimer = mainWindow.setTimeout(() => giveUp(`No complete answer within ${Math.round(params.deadline!.maxMs / 1000)} seconds`), params.deadline.maxMs);
			}

			void this.bridge.startChatStream({
				requestId,
				provider: this.settings.provider,
				model: this.settings.model,
				systemPrompt: params.systemPrompt,
				messages: params.messages ?? this.conversationHistory,
				tools: params.tools,
				credentials: params.credentials,
				maxTokens: params.maxTokens ?? 4096,
				forLiveNarration: params.forLiveNarration,
			}).catch((err) => {
				if (!settled) {
					settle();
					reject(err);
				}
			});
		});
	}

	// =========================================================================
	// IDE Tool Definitions & Execution
	// =========================================================================

	/** The tools for one request: everything, or only what a Lumi Coach policy allows. */
	private getTurnTools(turn: IAdaptiveTurn | undefined): ILumiToolDefinition[] {
		const all = this.getAvailableTools();
		if (!turn) {
			return all;
		}
		const allowed = lumiToolNamesFor(turn.policy);
		return [
			...all.filter(tool => allowed.has(tool.name) && !ADAPTIVE_ALWAYS_BLOCKED_TOOLS.includes(tool.name)),
			...adaptiveToolDefinitions(turn.policy),
		];
	}

	private getAvailableTools(): ILumiToolDefinition[] {
		const readTools: ILumiToolDefinition[] = [
			{
				name: 'get_active_editor',
				description: 'Get the currently active editor file path, cursor position, selected text, and open editor tabs.',
				parameters: {
					type: 'object',
					properties: {},
				},
			},
			{
				name: 'read_file',
				description: 'Read a file in the workspace with line numbers. Always use this before explaining or editing an unfamiliar file.',
				parameters: {
					type: 'object',
					properties: {
						path: { type: 'string', description: 'Relative workspace path or absolute path to the file.' },
						startLine: { type: 'number', description: 'Optional 1-based start line.' },
						endLine: { type: 'number', description: 'Optional 1-based end line.' },
					},
					required: ['path'],
				},
			},
			{
				name: 'list_files',
				description: 'List files and directories inside the workspace.',
				parameters: {
					type: 'object',
					properties: {
						directory: { type: 'string', description: 'Optional relative directory path (defaults to workspace root).' },
						maxDepth: { type: 'number', description: 'Maximum recursion depth (default 3).' },
					},
				},
			},
			{
				name: 'search_text',
				description: 'Search for text or regex across files in the workspace.',
				parameters: {
					type: 'object',
					properties: {
						query: { type: 'string', description: 'Text or pattern to search for.' },
						isRegex: { type: 'boolean', description: 'Whether query is a regex (default false).' },
						maxResults: { type: 'number', description: 'Max matches to return (default 40).' },
					},
					required: ['query'],
				},
			},
			{
				name: 'get_diagnostics',
				description: 'Get current IDE compiler, linter, or language-server errors and warnings.',
				parameters: {
					type: 'object',
					properties: {
						path: { type: 'string', description: 'Optional file path to filter diagnostics.' },
					},
				},
			},
			{
				name: 'open_file',
				description: 'Open a file in the IDE editor and optionally jump to a specific line or open side-by-side.',
				parameters: {
					type: 'object',
					properties: {
						path: { type: 'string', description: 'File path to open.' },
						line: { type: 'number', description: '1-based line number to reveal.' },
						column: { type: 'number', description: '1-based column number.' },
						sideBySide: { type: 'boolean', description: 'Open in a split editor group to the side (default false).' },
					},
					required: ['path'],
				},
			},
			{
				name: 'find_files',
				description: 'Search workspace file paths by filename or pattern (like Cmd+P Quick Open).',
				parameters: {
					type: 'object',
					properties: {
						pattern: { type: 'string', description: 'Filename substring or glob pattern.' },
						maxResults: { type: 'number', description: 'Max file paths to return (default 40).' },
					},
					required: ['pattern'],
				},
			},
			{
				name: 'get_symbols',
				description: 'List classes, functions, methods, and symbols with line numbers in a file (like Cmd+Shift+O Outline).',
				parameters: {
					type: 'object',
					properties: {
						path: { type: 'string', description: 'File path to inspect symbols for.' },
					},
					required: ['path'],
				},
			},
			{
				name: 'open_view',
				description: 'Open or focus an IDE panel or sidebar view (explorer, search, source-control, debug, extensions, terminal, problems, outline, output, lumi).',
				parameters: {
					type: 'object',
					properties: {
						view: { type: 'string', description: 'Target IDE view name.' },
					},
					required: ['view'],
				},
			},
			{
				name: 'search_ide_commands',
				description: 'Search registered VS Code Command Palette actions by keyword so you can invoke any IDE action.',
				parameters: {
					type: 'object',
					properties: {
						query: { type: 'string', description: 'Keyword such as "format", "split", "git", "debug", "comment", "fold", "theme".' },
					},
					required: ['query'],
				},
			},
			{
				name: 'open_url',
				description: 'Open an external web URL or local dev server URL (e.g. http://localhost:3000) in the browser.',
				parameters: {
					type: 'object',
					properties: {
						url: { type: 'string', description: 'URL to open.' },
					},
					required: ['url'],
				},
			},
			{
				name: 'point_at_ide',
				description: 'Fly Lumi\'s glowing blue cursor triangle to underline and point at a specific code line/range, IDE UI panel/button, or screenshot coordinate.',
				parameters: {
					type: 'object',
					properties: {
						kind: { type: 'string', enum: ['code', 'ui', 'screen'], description: 'Target kind: code line/range, workbench UI area, or raw screenshot x/y.' },
						path: { type: 'string', description: 'File path when kind is "code".' },
						line: { type: 'number', description: '1-based start line number when kind is "code".' },
						endLine: { type: 'number', description: 'Optional 1-based end line number to underline a whole section.' },
						uiTarget: { type: 'string', description: 'UI target name when kind is "ui": explorer, search, source-control, debug, extensions, terminal, lumi-panel, editor, status-bar, settings.' },
						x: { type: 'number', description: 'Pixel X when kind is "screen".' },
						y: { type: 'number', description: 'Pixel Y when kind is "screen".' },
						label: { type: 'string', description: 'Short 1-4 word label.' },
						bubbleText: { type: 'string', description: 'Optional short speech bubble text shown while pointing.' },
					},
					required: ['kind', 'label'],
				},
			},
			{
				name: 'walkthrough_sections',
				description: 'Guided interactive walkthrough of a file or PRD. Smooth-scrolls through ALL major sections from top to bottom, underlines each section in glowing blue, flies Lumi directly from section to section, and speaks each explanation in order.',
				parameters: {
					type: 'object',
					properties: {
						path: { type: 'string', description: 'File path to walk through (e.g. "prd.md").' },
						steps: {
							type: 'array',
							description: 'Ordered sections covering the ENTIRE document/file from top to bottom (typically 5 to 9 sections for a PRD or multi-section file; include every major heading/module).',
							items: {
								type: 'object',
								properties: {
									startLine: { type: 'number', description: '1-based start line of this section.' },
									endLine: { type: 'number', description: '1-based end line to underline (typically 1-4 header/summary lines).' },
									label: { type: 'string', description: 'Short 2-4 word pill label (e.g. "1. Executive Summary").' },
									narration: { type: 'string', description: '1 or 2 natural spoken sentences that explain what this section means and why it matters. Never just restate its heading (max ~240 chars).' },
								},
								required: ['startLine', 'endLine', 'label', 'narration'],
							},
						},
					},
					required: ['path', 'steps'],
				},
			},
			{
				name: 'explain_on_whiteboard',
				description: 'The default way to explain anything: a file, a part of a file, or any concept, told on Lumi\'s whiteboard. The tool writes and tells the whole explanation itself: it is spoken aloud in a natural voice while each diagram (flows, graphs, tables, timelines, trees, code snippets) is sketched in sync with the line being said, and the matching source lines are underlined in the editor. Use it whenever the user wants something explained, whether or not they say "visually". If the user also asked you to write or change code, do that first and then pass that file as path.',
				parameters: {
					type: 'object',
					properties: {
						topic: { type: 'string', description: 'What to explain and what the user wants to get out of it, in a sentence.' },
						path: { type: 'string', description: 'Workspace file the explanation is about (for code you just wrote: that file). Leave out for a general concept.' },
						startLine: { type: 'number', description: 'Optional 1-based first line, when only a part of the file should be explained.' },
						endLine: { type: 'number', description: 'Optional 1-based last line of that part.' },
						notes: { type: 'string', description: 'Optional facts from this conversation that the explanation must take into account.' },
					},
					required: ['topic'],
				},
			},
			{
				name: 'draw_realtime_graphic',
				description: 'ONLY for an interactive 3D model of a physical object (one beat holding a figure3d mark). For every explanation, diagram, flow, graph, table or walkthrough use explain_on_whiteboard instead.',
				parameters: {
					type: 'object',
					properties: {
						title: { type: 'string', description: 'Window title shown on the whiteboard header (2-5 words).' },
						heading: { type: 'string', description: 'Title inked at top of warm paper canvas.' },
						subtitle: { type: 'string', description: 'Optional 1-line subtitle under heading.' },
						board: { type: 'string', description: 'Background pattern: "grid" (default), "dots", or "plain".' },
						width: { type: 'number', description: 'Canvas width in px (460-800, default 640).' },
						height: { type: 'number', description: 'Initial canvas height in px (320-1200, default 480; auto-expands & scrolls if more rows are added).' },
						beats: {
							type: 'array',
							description: 'Ordered drawing steps. For a source file, first explain the idea, then one beat per code block with code:{path,startLine,endLine}. Header uses y<82. Place each new row at a fresh y (Row1 y=92, Row2 y=220, Row3 y=350). Each beat draws its marks, speaks say, and underlines code when set.',
							items: {
								type: 'object',
								properties: {
									label: { type: 'string', description: 'Short 2-4 word pill label for cursor.' },
									say: { type: 'string', description: 'Concise natural spoken sentence explaining this step (max ~150 chars).' },
									pointAt: { type: 'array', items: { type: 'number' }, description: 'Optional [x, y] canvas coordinate for Lumi cursor when this beat does not anchor source lines.' },
									code: {
										type: 'object',
										description: 'Source lines this beat explains. The IDE underlines startLine–endLine and flies Lumi there while the beat is drawn and spoken. Required on every beat that explains a function, loop, or branch.',
										properties: {
											path: { type: 'string', description: 'Workspace-relative file path, e.g. merge_sort.py.' },
											startLine: { type: 'number', description: '1-based first line of this block.' },
											endLine: { type: 'number', description: '1-based last line of this block.' },
										},
										required: ['path', 'startLine', 'endLine'],
									},
									marks: {
										type: 'array',
										description: 'Shapes/diagrams to draw in this beat. Kinds: box({kind:"box",id?,x,y,w,h,label?,sublabel?,badge?,tone?}), pill({kind:"pill",id?,x,y,w?,h?,label,tone?}), sticky({kind:"sticky",id?,x,y,w?,h?,text,tone?,tiltDeg?}), circle({kind:"circle",id?,cx,cy,r,label?,sublabel?,tone?}), arrow/line({kind:"arrow"|"line",id?,points:[[x1,y1],[x2,y2]],label?,tone?,dashed?,curved?}), highlight({kind:"highlight",x,y,w,h,tone?}), text({kind:"text",x,y,text,size?,style?,tone?}), array_row({kind:"array_row",id?,x,y,title?,cells:[{value,index?,highlight?,tone?}]}), graph({kind:"graph",id?,x,y,w,h,xRange:[xmin,xmax],yRange:[ymin,ymax],xLabel?,yLabel?,series:[{fnExpr?,points?,label?,tone?,dashed?}],markers?:[{x,y,label?,tone?,guides?}]}), timeline({kind:"timeline",id?,x,y,w,events:[{label,caption?,tone?}]}), figure3d({kind:"figure3d",id?,x,y,w,h,title?,autoRotate?,explode?,camera?:{yaw?,pitch?,zoom?},parts:[{name?,shape:"cylinder"|"cone"|"sphere"|"box"|"torus"|"blade"|"ring",pos:[x,y,z],rot?:[rx,ry,rz],size:[sx,sy,sz],color?,label?,metalness?}],arrows3d?:[{from:[x,y,z],to:[x,y,z],color?,label?}]}), check/cross({kind:"check"|"cross",x,y,size?,tone?}). Tones: sky,mint,butter,peach,lilac,coral,cream,blue,leaf,orange,red,ink,steel,silver,sun.',
										items: { type: 'object' },
									},
								},
								required: ['marks'],
							},
						},
					},
					required: ['title', 'beats'],
				},
			},
			{
				name: 'update_realtime_graphic',
				description: 'Mutate the currently visible Lumi whiteboard without redrawing from scratch: add a new beat, highlight an existing part id, adjust 3D explode slider (0..1), or close the whiteboard.',
				parameters: {
					type: 'object',
					properties: {
						action: { type: 'string', description: '"add_beat" | "highlight_part" | "set_explode" | "close"' },
						beat: { type: 'object', description: 'Beat { label?, say?, pointAt?, code?:{path,startLine,endLine}, marks:[...] } when action="add_beat".' },
						partId: { type: 'string', description: 'Existing mark id when action="highlight_part".' },
						tone: { type: 'string', description: 'Highlight tone ("butter", "coral", "sky", "mint", etc.).' },
						explode: { type: 'number', description: 'Explode fraction 0..1 when action="set_explode".' },
					},
					required: ['action'],
				},
			},
		];

		if (this.settings.mode === 'ask') {
			return readTools;
		}

		return [
			...readTools,
			{
				name: 'edit_file',
				description: 'Replace an exact target block in an existing file with replacement text. Prefer this over write_file for targeted edits.',
				parameters: {
					type: 'object',
					properties: {
						path: { type: 'string', description: 'File path to modify.' },
						target: { type: 'string', description: 'Exact existing substring to replace.' },
						replacement: { type: 'string', description: 'New content to replace target with.' },
						explanation: { type: 'string', description: 'Brief explanation of why this edit is needed.' },
					},
					required: ['path', 'target', 'replacement'],
				},
			},
			{
				name: 'write_file',
				description: 'Create a NEW file (or overwrite an existing file when allowOverwrite is true). If the user asks for a new file, pick a fresh descriptive filename and keep allowOverwrite false.',
				parameters: {
					type: 'object',
					properties: {
						path: { type: 'string', description: 'File path to create or overwrite.' },
						content: { type: 'string', description: 'Full file contents.' },
						explanation: { type: 'string', description: 'Brief explanation of why this file is written.' },
						allowOverwrite: { type: 'boolean', description: 'Must be true to overwrite a file that already exists. Leave false/omitted when creating a new file.' },
					},
					required: ['path', 'content'],
				},
			},
			{
				name: 'create_folder',
				description: 'Create a new folder/directory in the workspace Explorer.',
				parameters: {
					type: 'object',
					properties: {
						path: { type: 'string', description: 'Folder path to create.' },
					},
					required: ['path'],
				},
			},
			{
				name: 'rename_or_move_file',
				description: 'Rename or move a file or folder in the workspace.',
				parameters: {
					type: 'object',
					properties: {
						fromPath: { type: 'string', description: 'Existing file or folder path.' },
						toPath: { type: 'string', description: 'New target path.' },
						overwrite: { type: 'boolean', description: 'Overwrite destination if it exists (default false).' },
					},
					required: ['fromPath', 'toPath'],
				},
			},
			{
				name: 'delete_file',
				description: 'Delete a file or folder from the workspace (uses OS trash when supported).',
				parameters: {
					type: 'object',
					properties: {
						path: { type: 'string', description: 'File or folder path to delete.' },
					},
					required: ['path'],
				},
			},
			{
				name: 'close_editor',
				description: 'Close an open editor tab (or all open editor tabs).',
				parameters: {
					type: 'object',
					properties: {
						path: { type: 'string', description: 'Optional file path to close (defaults to the active editor tab).' },
						closeAll: { type: 'boolean', description: 'Set true to close all open editor tabs.' },
					},
				},
			},
			{
				name: 'save_files',
				description: 'Save the specified file or all unsaved dirty editors to disk.',
				parameters: {
					type: 'object',
					properties: {
						path: { type: 'string', description: 'Optional file path to save (omitting saves all dirty files).' },
					},
				},
			},
			{
				name: 'run_command',
				description: 'Execute a command silently in the workspace root and return captured stdout/stderr to inspect output or test results.',
				parameters: {
					type: 'object',
					properties: {
						command: { type: 'string', description: 'Shell command to execute.' },
					},
					required: ['command'],
				},
			},
			{
				name: 'run_in_terminal',
				description: 'Open/focus a visible Integrated Terminal tab in the bottom IDE panel and execute a command interactively so the user sees it live.',
				parameters: {
					type: 'object',
					properties: {
						command: { type: 'string', description: 'Shell command to type and run in the IDE terminal.' },
						name: { type: 'string', description: 'Optional terminal tab name.' },
					},
					required: ['command'],
				},
			},
			{
				name: 'run_ide_command',
				description: 'Execute ANY VS Code Command Palette action by ID (e.g. editor.action.formatDocument, editor.action.organizeImports, workbench.action.splitEditor, git.commit, workbench.action.debug.start). Use search_ide_commands first if unsure of an ID.',
				parameters: {
					type: 'object',
					properties: {
						commandId: { type: 'string', description: 'Exact VS Code command identifier.' },
						argsJson: { type: 'string', description: 'Optional JSON array string of arguments to pass to the command.' },
					},
					required: ['commandId'],
				},
			},
		];
	}

	private async executeTool(
		tc: ILumiToolCallPayload,
		screenshot: ILumiScreenshot | undefined,
		assistantUiMsg: ILumiUiMessage,
		fromVoice = false,
	): Promise<{ output: string; summary?: string; isError?: boolean; filePath?: string; line?: number; editId?: string }> {
		const args = tc.args ?? {};
		if (this.turnOfferedTools && !this.turnOfferedTools.has(tc.name)) {
			// Models sometimes call tools they were not given; under a Coach policy that is a violation
			const turn = this.adaptiveTurn;
			const detail = turn
				? `${tc.name} is not allowed at ${ADAPTIVE_BAND_LABELS[turn.policy.band]} (a* = ${turn.policy.a_star.toFixed(2)})`
				: `${tc.name} was not offered`;
			if (turn) {
				this.adaptiveService.recordViolation(tc.name, detail);
			}
			return { output: `Refused: ${detail}. Use only these tools: ${[...this.turnOfferedTools].join(', ')}.`, summary: `Blocked ${tc.name}`, isError: true };
		}
		try {
			switch (tc.name) {
				case 'run_tests':
				case 'propose_test_diff':
				case 'propose_interface_diff':
				case 'propose_scaffold_diff':
				case 'apply_full_patch':
				case 'respond_teach':
				case 'respond_partial':
				case 'respond_do':
					return await this.executeCoachTool(tc.name, args, assistantUiMsg);
				case 'get_active_editor': {
					return { output: this.collectIdeContextSnapshot() };
				}
				case 'read_file': {
					const rawPath = String(args['path'] ?? '');
					const uri = this.resolveWorkspaceUri(rawPath);
					const content = (await this.textFileService.read(uri)).value;
					const lines = content.split(/\r?\n/);
					const start = Math.max(1, Number(args['startLine'] ?? 1));
					const end = Math.min(lines.length, Number(args['endLine'] ?? Math.min(lines.length, start + 399)));
					const slice = lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`).join('\n');
					const truncatedNote = end < lines.length ? `\n... (${lines.length - end} more lines)` : '';
					const displayPath = this.toWorkspaceRelativePath(uri);
					return {
						output: `File: ${displayPath} (${lines.length} lines, showing ${start}-${end})\n${slice}${truncatedNote}`,
						summary: `Read ${displayPath} (L${start}-${end})`,
						filePath: displayPath,
						line: start,
					};
				}
				case 'list_files': {
					const dirArg = typeof args['directory'] === 'string' ? args['directory'] : '';
					const maxDepth = Math.min(5, Math.max(1, Number(args['maxDepth'] ?? 3)));
					const baseUri = dirArg ? this.resolveWorkspaceUri(dirArg) : this.getPrimaryFolderUri();
					if (!baseUri) {
						return { output: 'No workspace folder is currently open.', isError: true };
					}
					const entries: string[] = [];
					await this.walkDirectory(baseUri, baseUri, maxDepth, 0, entries);
					return {
						output: entries.length ? entries.join('\n') : '(empty directory)',
						summary: `Listed ${entries.length} workspace items`,
					};
				}
				case 'search_text': {
					const query = String(args['query'] ?? '');
					const isRegex = Boolean(args['isRegex']);
					const maxResults = Math.min(100, Math.max(1, Number(args['maxResults'] ?? 40)));
					const folders = this.workspaceContextService.getWorkspace().folders;
					if (folders.length === 0) {
						return { output: 'No workspace folder is open to search.', isError: true };
					}
					const result = await this.searchService.textSearch({
						type: QueryType.Text,
						contentPattern: {
							pattern: isRegex ? query : escapeRegExpCharacters(query),
							isRegExp: true,
						},
						folderQueries: folders.map(f => ({ folder: f.uri })),
						maxResults,
					}, CancellationToken.None);

					const matches: string[] = [];
					for (const fileMatch of result.results) {
						if (!fileMatch.results) {
							continue;
						}
						const rel = this.toWorkspaceRelativePath(fileMatch.resource);
						for (const item of fileMatch.results) {
							if (!resultIsMatch(item)) {
								continue;
							}
							const line = (item.rangeLocations[0]?.source.startLineNumber ?? 0) + 1;
							matches.push(`${rel}:${line}: ${item.previewText.trim()}`);
							if (matches.length >= maxResults) {
								break;
							}
						}
						if (matches.length >= maxResults) {
							break;
						}
					}
					return {
						output: matches.length ? matches.join('\n') : `No matches found for "${query}".`,
						summary: `Searched "${query}" (${matches.length} matches)`,
					};
				}
				case 'get_diagnostics': {
					const filterPath = typeof args['path'] === 'string' && args['path'].trim() ? this.resolveWorkspaceUri(args['path']) : undefined;
					const markers = this.markerService.read({
						resource: filterPath,
						severities: MarkerSeverity.Error | MarkerSeverity.Warning,
						take: 80,
					});
					if (markers.length === 0) {
						return { output: 'No errors or warnings found.', summary: 'Checked diagnostics (0 issues)' };
					}
					const formatted = markers.map(m => {
						const sev = m.severity === MarkerSeverity.Error ? 'ERROR' : 'WARN';
						const rel = this.toWorkspaceRelativePath(m.resource);
						return `[${sev}] ${rel}:${m.startLineNumber}:${m.startColumn} — ${m.message}`;
					});
					return {
						output: formatted.join('\n'),
						summary: `Checked diagnostics (${markers.length} issues)`,
					};
				}
				case 'open_file': {
					const rawPath = String(args['path'] ?? '');
					const line = args['line'] !== undefined ? Number(args['line']) : undefined;
					const column = args['column'] !== undefined ? Number(args['column']) : undefined;
					const sideBySide = Boolean(args['sideBySide']);
					await this.openFile(rawPath, line, column, sideBySide);
					return {
						output: `Opened ${rawPath}${line ? ` at line ${line}` : ''}${sideBySide ? ' side-by-side' : ''}.`,
						summary: `Opened ${rawPath}${line ? `:${line}` : ''}`,
						filePath: rawPath,
						line,
					};
				}
				case 'find_files': {
					const pattern = String(args['pattern'] ?? '').trim();
					const maxResults = Math.min(100, Math.max(1, Number(args['maxResults'] ?? 40)));
					const folders = this.workspaceContextService.getWorkspace().folders;
					if (folders.length === 0) {
						return { output: 'No workspace folder is open.', isError: true };
					}
					const result = await this.searchService.fileSearch({
						type: QueryType.File,
						filePattern: pattern ? `*${pattern}*` : undefined,
						folderQueries: folders.map(f => ({ folder: f.uri })),
						maxResults,
					}, CancellationToken.None);
					const paths = result.results.map(m => this.toWorkspaceRelativePath(m.resource));
					return {
						output: paths.length ? paths.join('\n') : `No files matched "${pattern}".`,
						summary: `Found ${paths.length} files matching "${pattern}"`,
					};
				}
				case 'get_symbols': {
					const rawPath = String(args['path'] ?? '');
					const uri = this.resolveWorkspaceUri(rawPath);
					const ref = await this.textModelService.createModelReference(uri);
					try {
						const outline = await this.outlineModelService.getOrCreate(ref.object.textEditorModel, CancellationToken.None);
						const symbols = outline.asListOfDocumentSymbols();
						const rel = this.toWorkspaceRelativePath(uri);
						if (symbols.length === 0) {
							return { output: `No language symbols found in ${rel}.`, summary: `Symbols in ${rel}: 0`, filePath: rel };
						}
						const formatted = symbols.slice(0, 120).map(s => {
							const kindName = SymbolKinds.toIcon(s.kind).id.replace(/^symbol-/, '');
							return `[${kindName}] ${s.name} (L${s.range.startLineNumber}-${s.range.endLineNumber})`;
						});
						return {
							output: formatted.join('\n'),
							summary: `Found ${symbols.length} symbols in ${rel}`,
							filePath: rel,
						};
					} finally {
						ref.dispose();
					}
				}
				case 'open_view': {
					const view = String(args['view'] ?? '').trim().toLowerCase();
					if (view === 'terminal') {
						await this.terminalService.revealActiveTerminal(false);
						return { output: 'Opened Terminal panel.', summary: 'Opened Terminal' };
					}
					const containerMap: Record<string, string> = {
						'explorer': 'workbench.view.explorer',
						'search': 'workbench.view.search',
						'source-control': 'workbench.view.scm',
						'git': 'workbench.view.scm',
						'scm': 'workbench.view.scm',
						'debug': 'workbench.view.debug',
						'run': 'workbench.view.debug',
						'extensions': 'workbench.view.extensions',
					};
					const viewMap: Record<string, string> = {
						'problems': 'workbench.panel.markers.view',
						'diagnostics': 'workbench.panel.markers.view',
						'output': 'workbench.panel.output',
						'outline': 'outline',
						'lumi': 'workbench.view.lumi',
						'lumi-panel': 'workbench.view.lumi',
					};
					if (containerMap[view]) {
						await this.viewsService.openViewContainer(containerMap[view], true);
						return { output: `Opened view container: ${view}`, summary: `Opened ${view}` };
					}
					if (viewMap[view]) {
						await this.viewsService.openView(viewMap[view], true);
						return { output: `Opened view: ${view}`, summary: `Opened ${view}` };
					}
					await this.viewsService.openView(view, true);
					return { output: `Requested view: ${view}`, summary: `Opened ${view}` };
				}
				case 'search_ide_commands': {
					const query = String(args['query'] ?? '').trim().toLowerCase();
					const allIds = [...CommandsRegistry.getCommands().keys()];
					const matched = (query ? allIds.filter(id => id.toLowerCase().includes(query)) : allIds).slice(0, 60);
					return {
						output: matched.length ? matched.join('\n') : `No IDE commands matched "${query}".`,
						summary: `Found ${matched.length} commands matching "${query}"`,
					};
				}
				case 'open_url': {
					const url = String(args['url'] ?? '').trim();
					if (!url) {
						return { output: 'open_url requires a url.', isError: true };
					}
					await this.openerService.open(URI.parse(url));
					return { output: `Opened URL: ${url}`, summary: `Opened ${url}` };
				}
				case 'point_at_ide': {
					const target: ILumiPointTarget = {
						kind: (args['kind'] as 'code' | 'ui' | 'screen') ?? 'ui',
						path: typeof args['path'] === 'string' ? args['path'] : undefined,
						line: typeof args['line'] === 'number' ? args['line'] : undefined,
						endLine: typeof args['endLine'] === 'number' ? args['endLine'] : undefined,
						uiTarget: typeof args['uiTarget'] === 'string' ? args['uiTarget'] : undefined,
						x: typeof args['x'] === 'number' ? args['x'] : undefined,
						y: typeof args['y'] === 'number' ? args['y'] : undefined,
						screenshotWidth: screenshot?.width,
						screenshotHeight: screenshot?.height,
						label: String(args['label'] ?? 'here'),
						bubbleText: typeof args['bubbleText'] === 'string' ? args['bubbleText'] : undefined,
					};
					this._onDidRequestPoint.fire(target);
					return {
						output: `Lumi pointed at "${target.label}".`,
						summary: `Pointed at ${target.label}`,
						filePath: target.path,
						line: target.line,
					};
				}
				case 'walkthrough_sections': {
					const rawPath = String(args['path'] ?? '');
					const rawSteps = Array.isArray(args['steps']) ? args['steps'] as Array<Record<string, unknown>> : [];
					if (!rawPath || rawSteps.length === 0) {
						return { output: 'walkthrough_sections requires path and non-empty steps.', isError: true };
					}

					this.clearCaptionTimers();
					const shouldSpeak = fromVoice || this.settings.autoSpeak;

					for (let i = 0; i < rawSteps.length; i++) {
						if (this.generationAborted) {
							break;
						}
						const step = rawSteps[i];
						const startLine = Math.max(1, Number(step['startLine'] ?? 1));
						const endLine = Math.max(startLine, Number(step['endLine'] ?? startLine));
						const label = String(step['label'] ?? `Section ${i + 1}`);
						const narration = String(step['narration'] ?? '').trim();

						const sectionLine = `- **${label}** (L${startLine}–${endLine}): ${narration}`;
						assistantUiMsg.text += (assistantUiMsg.text ? '\n' : '') + sectionLine;
						this._onDidChangeMessages.fire();

						const target: ILumiPointTarget = {
							kind: 'code',
							path: rawPath,
							line: startLine,
							endLine,
							label,
							bubbleText: `${i + 1}/${rawSteps.length} · ${label}`,
							keepHighlight: true,
						};
						assistantUiMsg.pointTarget = target;
						this._onDidRequestPoint.fire(target);

						// Wait for smooth scroll + bezier arc flight before speaking/updating caption
						await new Promise(resolve => setTimeout(resolve, 680));
						if (this.generationAborted) {
							break;
						}

						if (shouldSpeak && narration && this.settings.ttsProvider !== 'off') {
							await this.speakText(narration, { keepCursorAtTarget: true });
						} else if (narration) {
							this._onDidChangeResponseBubble.fire(narration);
							await new Promise(resolve => setTimeout(resolve, Math.min(3400, Math.max(2000, narration.length * 36))));
						}
					}

					this.setVoiceState('idle');
					this._onDidRequestPoint.fire({
						kind: 'ui',
						uiTarget: 'editor',
						label: '',
						returnToCursor: true,
					});
					this.responseBubbleClearTimer = mainWindow.setTimeout(() => {
						this.responseBubbleClearTimer = undefined;
						this._onDidChangeResponseBubble.fire(undefined);
					}, 2200);

					return {
						output: `Completed interactive walkthrough of ${rawPath} across ${rawSteps.length} sections. Briefly wrap up in 1 short sentence without repeating all sections or confusing the document's product with Lumi.`,
						summary: `Walked through ${rawPath} (${rawSteps.length} sections)`,
						filePath: rawPath,
						line: Number(rawSteps[0]?.['startLine'] ?? 1),
					};
				}
				case 'explain_on_whiteboard': {
					const topic = String(args['topic'] ?? args['request'] ?? '').trim();
					const rawPath = typeof args['path'] === 'string' ? args['path'].trim() : '';
					const made = assistantUiMsg.edits.length > 0 ? assistantUiMsg.edits[assistantUiMsg.edits.length - 1] : undefined;
					// Below Do the model does not write the code, so there is nothing to do before explaining
					const mayWrite = !this.adaptiveTurn || this.adaptiveTurn.policy.band === 'DO';
					if (!made && mayWrite && !this.turnWhiteboardDeferred && this.settings.mode !== 'ask' && asksForWork(this.lastUserPrompt)) {
						// "Write X and explain it": explaining first would leave X unwritten
						this.turnWhiteboardDeferred = true;
						const writeTools = this.adaptiveTurn ? 'apply_full_patch' : 'write_file for new code, edit_file for a change';
						return {
							output: `Not yet. The user also asked for something to be written or changed. Do that first (${writeTools}), then call explain_on_whiteboard again with "path" set to that file, so the explanation is about the real code and its lines can be underlined. If there is truly nothing to write or change, call explain_on_whiteboard again exactly as before.`,
							summary: 'Doing the work before explaining it',
						};
					}
					let uri: URI | undefined;
					if (rawPath) {
						uri = await this.findWorkspaceFile(rawPath);
						if (!uri && !made) {
							return { output: `File not found: ${rawPath}. Call find_files to locate it, or leave path out to explain the idea itself.`, isError: true };
						}
					}
					// With no file named, the code that was just written is what gets explained
					uri ??= made?.uri;
					const startLine = Math.floor(Number(args['startLine']));
					const endLine = Math.floor(Number(args['endLine']));
					const focus = uri && Number.isFinite(startLine) && startLine >= 1
						? { startLine, endLine: Number.isFinite(endLine) && endLine >= startLine ? endLine : startLine }
						: undefined;
					const notes = [typeof args['notes'] === 'string' ? args['notes'] : '', this.describeTurnEdits(assistantUiMsg)].filter(Boolean).join('\n');
					const outcome = await this.runWhiteboardExplanation({
						request: [this.lastUserPrompt, topic].filter(Boolean).join('\n'),
						uri,
						focus,
						notes: notes || undefined,
						fromVoice,
						assistantUiMsg,
					});
					if (outcome.beats === 0) {
						return { output: 'The whiteboard explanation could not be produced this time. Explain it in words instead.', isError: true };
					}
					return {
						output: `${outcome.summary}\n\nThe user has seen and heard all of this. Reply with one short closing sentence at most; do not repeat the explanation.`,
						summary: `Explained "${outcome.title}" on the whiteboard (${outcome.beats} steps)`,
						filePath: outcome.path,
					};
				}
				case 'draw_realtime_graphic': {
					const scene = this.normalizeGraphicScene(args);
					if (scene.beats.length === 0 || !scene.beats.some(b => b.marks.length > 0)) {
						return { output: 'draw_realtime_graphic requires at least one beat containing valid marks.', isError: true };
					}

					this.clearCaptionTimers();
					this.activeGraphicScene = scene;
					assistantUiMsg.graphicScene = scene;
					this._onDidGraphicCommand.fire({ type: 'open_scene', scene });
					this._onDidChangeMessages.fire();

					// Allow window DOM mount & layout measurement before beat 0 begins
					await new Promise(resolve => mainWindow.setTimeout(resolve, 140));
					await this.playGraphicBeatsLive(scene, scene.beats, 0, fromVoice, assistantUiMsg);

					return {
						output: `Rendered real-time graphic "${scene.title}" across ${scene.beats.length} synchronized steps. You can answer follow-ups or call update_realtime_graphic to highlight parts, explode 3D views, or append new beats.`,
						summary: `Drew "${scene.title}" (${scene.beats.length} steps)`,
					};
				}
				case 'update_realtime_graphic': {
					const action = String(args['action'] ?? '').trim();
					if (action === 'close') {
						this._onDidGraphicCommand.fire({ type: 'close_scene', sceneId: this.activeGraphicScene?.id });
						return {
							output: 'Closed the Lumi visual whiteboard.',
							summary: 'Closed whiteboard',
						};
					}

					if (!this.activeGraphicScene) {
						return { output: 'No active graphic scene is currently open. Call draw_realtime_graphic first.', isError: true };
					}
					const scene = this.activeGraphicScene;

					if (action === 'highlight_part') {
						const partId = String(args['partId'] ?? '').trim();
						if (!partId) {
							return { output: 'update_realtime_graphic action="highlight_part" requires partId.', isError: true };
						}
						const tone = typeof args['tone'] === 'string' ? args['tone'] : 'butter';
						this._onDidGraphicCommand.fire({ type: 'highlight_part', sceneId: scene.id, partId, tone });
						return {
							output: `Highlighted part "${partId}" with tone "${tone}" on "${scene.title}".`,
							summary: `Highlighted ${partId}`,
						};
					}

					if (action === 'set_explode') {
						const explode = Math.max(0, Math.min(1, Number(args['explode'] ?? 0.5)));
						this._onDidGraphicCommand.fire({ type: 'set_explode', sceneId: scene.id, explode });
						return {
							output: `Set 3D explode factor to ${Math.round(explode * 100)}% on "${scene.title}".`,
							summary: `Exploded 3D view (${Math.round(explode * 100)}%)`,
						};
					}

					if (action === 'add_beat') {
						const rawBeat = this.coerceRecord(args['beat']);
						const normalized = rawBeat ? this.normalizeGraphicBeat(rawBeat, scene.beats.length) : undefined;
						if (!normalized || normalized.marks.length === 0) {
							return { output: 'update_realtime_graphic action="add_beat" requires beat with valid marks.', isError: true };
						}
						const updatedScene: ILumiGraphicScene = {
							...scene,
							beats: [...scene.beats, normalized],
						};
						this.activeGraphicScene = updatedScene;
						assistantUiMsg.graphicScene = updatedScene;
						this._onDidChangeMessages.fire();

						await this.playGraphicBeatsLive(updatedScene, [normalized], scene.beats.length, fromVoice, assistantUiMsg);
						return {
							output: `Appended beat "${normalized.label || updatedScene.beats.length}" to "${updatedScene.title}".`,
							summary: `Updated "${updatedScene.title}" (+1 step)`,
						};
					}

					return { output: `Unknown update_realtime_graphic action: ${action}`, isError: true };
				}
				case 'edit_file': {
					const rawPath = String(args['path'] ?? '');
					const target = String(args['target'] ?? '');
					const replacement = String(args['replacement'] ?? '');
					const explanation = String(args['explanation'] ?? 'Applied edit');
					const uri = this.resolveWorkspaceUri(rawPath);
					const existedBefore = await this.fileService.exists(uri);
					if (!existedBefore) {
						return { output: `File not found: ${rawPath}`, isError: true };
					}
					const originalContent = (await this.textFileService.read(uri)).value;
					const firstIdx = originalContent.indexOf(target);
					if (firstIdx === -1) {
						return {
							output: `Target block not found verbatim in ${rawPath}. Call read_file first to verify exact whitespace and lines.`,
							isError: true,
						};
					}
					const secondIdx = originalContent.indexOf(target, firstIdx + target.length);
					if (secondIdx !== -1) {
						return {
							output: `Target block matched multiple times in ${rawPath}. Provide more surrounding context so the edit is unique.`,
							isError: true,
						};
					}
					const newContent = originalContent.slice(0, firstIdx) + replacement + originalContent.slice(firstIdx + target.length);
					const changedLine = originalContent.slice(0, firstIdx).split(/\r?\n/).length;

					await this.textFileService.write(uri, newContent);
					await this.openFile(uri, changedLine, 1);

					const record = this.recordEdit(uri, originalContent, newContent, true, explanation);
					assistantUiMsg.edits.push(record);
					this._onDidRequestPoint.fire({
						kind: 'code',
						path: record.path,
						line: changedLine,
						label: `edited ${record.path}`,
						bubbleText: `updated line ${changedLine}!`,
					});
					return {
						output: `Updated ${record.path} (+${record.addedLines} / -${record.removedLines} lines) at line ${changedLine}.`,
						summary: `Edited ${record.path} (+${record.addedLines}/-${record.removedLines})`,
						filePath: record.path,
						line: changedLine,
						editId: record.id,
					};
				}
				case 'write_file': {
					const rawPath = String(args['path'] ?? '');
					const content = String(args['content'] ?? '');
					const explanation = String(args['explanation'] ?? 'Wrote file');
					const allowOverwrite = Boolean(args['allowOverwrite']);
					const uri = this.resolveWorkspaceUri(rawPath);
					const existedBefore = await this.fileService.exists(uri);
					if (existedBefore && !allowOverwrite) {
						return {
							output: `File '${this.toWorkspaceRelativePath(uri)}' already exists. If the user asked for a NEW file, pick a new descriptive filename instead of overwriting an existing file. Use edit_file for targeted modifications, or set allowOverwrite: true if intentionally replacing it.`,
							isError: true,
						};
					}
					const originalContent = existedBefore ? (await this.textFileService.read(uri)).value : '';

					const parentDir = joinPath(uri, '..');
					if (!(await this.fileService.exists(parentDir))) {
						await this.fileService.createFolder(parentDir);
					}
					await this.textFileService.write(uri, content);
					await this.openFile(uri, 1, 1);

					const record = this.recordEdit(uri, originalContent, content, existedBefore, explanation);
					assistantUiMsg.edits.push(record);
					this._onDidRequestPoint.fire({
						kind: 'code',
						path: record.path,
						line: 1,
						label: existedBefore ? `updated ${record.path}` : `created ${record.path}`,
						bubbleText: existedBefore ? 'updated this file!' : 'created this file!',
					});
					return {
						output: `${existedBefore ? 'Overwrote' : 'Created'} ${record.path} (+${record.addedLines} / -${record.removedLines} lines).`,
						summary: `${existedBefore ? 'Wrote' : 'Created'} ${record.path} (+${record.addedLines}/-${record.removedLines})`,
						filePath: record.path,
						line: 1,
						editId: record.id,
					};
				}
				case 'create_folder': {
					const rawPath = String(args['path'] ?? '').trim();
					if (!rawPath) {
						return { output: 'create_folder requires path.', isError: true };
					}
					const uri = this.resolveWorkspaceUri(rawPath);
					await this.fileService.createFolder(uri);
					const rel = this.toWorkspaceRelativePath(uri);
					return { output: `Created folder ${rel}.`, summary: `Created folder ${rel}` };
				}
				case 'rename_or_move_file': {
					const fromRaw = String(args['fromPath'] ?? '').trim();
					const toRaw = String(args['toPath'] ?? '').trim();
					const overwrite = Boolean(args['overwrite']);
					if (!fromRaw || !toRaw) {
						return { output: 'rename_or_move_file requires fromPath and toPath.', isError: true };
					}
					const fromUri = this.resolveWorkspaceUri(fromRaw);
					const toUri = this.resolveWorkspaceUri(toRaw);
					await this.fileService.move(fromUri, toUri, overwrite);
					const toRel = this.toWorkspaceRelativePath(toUri);
					return {
						output: `Moved ${this.toWorkspaceRelativePath(fromUri)} -> ${toRel}.`,
						summary: `Moved to ${toRel}`,
						filePath: toRel,
					};
				}
				case 'delete_file': {
					const rawPath = String(args['path'] ?? '').trim();
					if (!rawPath) {
						return { output: 'delete_file requires path.', isError: true };
					}
					const uri = this.resolveWorkspaceUri(rawPath);
					const rel = this.toWorkspaceRelativePath(uri);
					try {
						await this.fileService.del(uri, { recursive: true, useTrash: true });
					} catch {
						await this.fileService.del(uri, { recursive: true });
					}
					return { output: `Deleted ${rel}.`, summary: `Deleted ${rel}` };
				}
				case 'close_editor': {
					if (Boolean(args['closeAll'])) {
						await this.editorService.closeEditors(this.editorService.editors.map((e, i) => ({ editor: e, groupId: this.editorService.activeEditorPane?.group.id ?? i })));
						return { output: 'Closed open editors.', summary: 'Closed open editors' };
					}
					const rawPath = typeof args['path'] === 'string' && args['path'].trim() ? args['path'].trim() : undefined;
					if (rawPath) {
						const uri = this.resolveWorkspaceUri(rawPath);
						const matches = this.editorService.findEditors(uri);
						if (matches.length === 0) {
							return { output: `No open tab found for ${rawPath}.`, isError: true };
						}
						await this.editorService.closeEditors(matches);
						return { output: `Closed ${rawPath}.`, summary: `Closed ${rawPath}` };
					}
					await this.commandService.executeCommand('workbench.action.closeActiveEditor');
					return { output: 'Closed active editor tab.', summary: 'Closed active tab' };
				}
				case 'save_files': {
					const rawPath = typeof args['path'] === 'string' && args['path'].trim() ? args['path'].trim() : undefined;
					if (rawPath) {
						const uri = this.resolveWorkspaceUri(rawPath);
						await this.textFileService.save(uri);
						return { output: `Saved ${this.toWorkspaceRelativePath(uri)}.`, summary: `Saved ${rawPath}`, filePath: rawPath };
					}
					const res = await this.editorService.saveAll();
					return { output: res.success ? 'Saved all unsaved files.' : 'Some files could not be saved.', summary: 'Saved all files' };
				}
				case 'run_command': {
					const command = String(args['command'] ?? '');
					const primary = this.getPrimaryFolderUri();
					const cwd = primary ? primary.fsPath : process.cwd?.() || '/';
					const result = await this.bridge.runCommand({ command, cwd, timeoutMs: 25000 });
					const output = [
						`Exit code: ${result.exitCode}${result.timedOut ? ' (TIMED OUT)' : ''}`,
						result.stdout ? `STDOUT:\n${result.stdout.slice(0, 8000)}` : '',
						result.stderr ? `STDERR:\n${result.stderr.slice(0, 4000)}` : '',
					].filter(Boolean).join('\n');
					return {
						output,
						summary: `Ran \`${command}\` (exit ${result.exitCode})`,
						isError: result.exitCode !== 0,
					};
				}
				case 'run_in_terminal': {
					const command = String(args['command'] ?? '').trim();
					if (!command) {
						return { output: 'run_in_terminal requires command.', isError: true };
					}
					const name = typeof args['name'] === 'string' && args['name'].trim() ? args['name'].trim() : undefined;
					let instance = name ? undefined : this.terminalService.activeInstance;
					if (!instance) {
						instance = await this.terminalService.createTerminal(name ? { config: { name } } : undefined);
					}
					this.terminalService.setActiveInstance(instance);
					await this.terminalService.revealActiveTerminal(true);
					await instance.sendText(command, true);
					return {
						output: `Sent command to visible IDE terminal: ${command}`,
						summary: `Terminal: ${command}`,
					};
				}
				case 'run_ide_command': {
					const commandId = String(args['commandId'] ?? '').trim();
					if (!commandId) {
						return { output: 'run_ide_command requires commandId.', isError: true };
					}
					let parsedArgs: unknown[] = [];
					if (typeof args['argsJson'] === 'string' && args['argsJson'].trim()) {
						try {
							const parsed = JSON.parse(args['argsJson']);
							parsedArgs = Array.isArray(parsed) ? parsed : [parsed];
						} catch {
							return { output: 'argsJson must be valid JSON.', isError: true };
						}
					}
					const result = await this.commandService.executeCommand(commandId, ...parsedArgs);
					const resText = result !== undefined ? ` Result: ${JSON.stringify(result).slice(0, 1000)}` : '';
					return {
						output: `Executed IDE command '${commandId}'.${resText}`,
						summary: `Ran IDE command: ${commandId}`,
					};
				}
				default:
					return { output: `Unknown tool: ${tc.name}`, isError: true };
			}
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			return { output: `Tool error: ${msg}`, isError: true };
		}
	}

	// =========================================================================
	// Lumi Coach (adaptive companion) turns
	// =========================================================================

	private async executeCoachTool(
		name: string,
		args: Record<string, unknown>,
		assistantUiMsg: ILumiUiMessage,
	): Promise<{ output: string; summary?: string; isError?: boolean; filePath?: string; line?: number; editId?: string }> {
		const turn = this.adaptiveTurn;
		if (!turn) {
			return { output: `${name} needs an active Lumi Coach ticket.`, isError: true };
		}
		switch (name) {
			case 'run_tests': {
				const run = await this.adaptiveService.runTicketTests('agent');
				if (!run) {
					return { output: 'The tests could not be run.', isError: true };
				}
				const s = run.summary;
				return {
					output: `$ ${run.command}\nexit ${s.exitCode ?? '?'}: ${s.passed} passed, ${s.failed} failed, ${s.errors} errors\n${run.outputTail ?? ''}`,
					summary: `Ran the ticket's tests: ${s.passed} passed, ${s.failed + s.errors} failing`,
				};
			}
			case 'respond_teach':
			case 'respond_partial':
			case 'respond_do': {
				const answer = readBandAnswer(name, args, turn.ticket);
				if (!answer) {
					return { output: `Unknown answer tool ${name}.`, isError: true };
				}
				this.turnBandAnswer = this.guardAnswer(answer);
				this.adaptiveService.recordAnswer(this.turnBandAnswer);
				return { output: 'Answer recorded and shown to the engineer. Your turn is over.', summary: 'Answered' };
			}
			default:
				return this.applyCoachWrite(name, args, assistantUiMsg);
		}
	}

	/** A Coach write: the whole resulting file goes through the AST guard before it reaches disk. */
	private async applyCoachWrite(
		tool: string,
		args: Record<string, unknown>,
		assistantUiMsg: ILumiUiMessage,
	): Promise<{ output: string; summary?: string; isError?: boolean; filePath?: string; line?: number; editId?: string }> {
		const turn = this.adaptiveTurn;
		const rawPath = String(args['path'] ?? '').trim();
		if (!turn || !rawPath) {
			return { output: `${tool} requires path.`, isError: true };
		}
		const uri = this.resolveWorkspaceUri(rawPath);
		const path = this.toWorkspaceRelativePath(uri);
		const existed = await this.fileService.exists(uri);
		const original = existed ? (await this.textFileService.read(uri)).value : undefined;
		const proposed = applyWriteArgs(original, args);
		if (proposed.content === undefined) {
			return { output: proposed.error ?? 'Nothing to write.', isError: true };
		}
		const guard = await this.adaptiveService.guardWrite({ tool, path, original, proposed: proposed.content });
		const record = {
			at: Date.now(), tool, path, band: turn.policy.band, regions: guard.regions, todoMarkers: guard.todoMarkers,
			requiredTodoMarkers: guard.requiredTodoMarkers, generatedLocRatio: guard.generatedLocRatio, maxGeneratedLocRatio: guard.maxGeneratedLocRatio,
		};
		if (guard.rejection) {
			this.adaptiveService.recordGuard({ ...record, rejection: guard.rejection });
			return { output: `Not written: ${guard.rejection}`, summary: `Guard refused ${path}`, isError: true };
		}

		if (!existed) {
			const parentDir = joinPath(uri, '..');
			if (!(await this.fileService.exists(parentDir))) {
				await this.fileService.createFolder(parentDir);
			}
		}
		await this.textFileService.write(uri, guard.content);
		const stubbed = guard.regions.filter(region => region.action === 'stubbed');
		const restored = guard.regions.filter(region => region.action === 'restored');
		const focus = guard.regions[0];
		const regions = [...turn.ticket.regions.core, ...turn.ticket.regions.edge];
		for (const region of stubbed) {
			const todo = regions.find(r => r.name === region.name || region.name.endsWith(`.${r.name}`))?.todo ?? 'implement this step';
			this.turnStubs.push({ path, name: region.name, startLine: region.startLine, endLine: region.endLine, tag: region.tag, todo });
		}
		await this.openFile(uri, focus?.startLine ?? 1, 1);
		const edit = this.recordEdit(uri, original ?? '', guard.content, existed, String(args['explanation'] ?? `${tool} on ${path}`));
		assistantUiMsg.edits.push(edit);
		this.adaptiveService.recordGuard({ ...record, editId: edit.id });
		this._onDidRequestPoint.fire(focus
			? { kind: 'code', path, line: focus.startLine, endLine: focus.endLine, label: `${focus.name} is yours`, bubbleText: 'Guard kept this for you' }
			: { kind: 'code', path, line: 1, label: existed ? `updated ${path}` : `created ${path}`, bubbleText: existed ? 'updated this file!' : 'created this file!' });

		const notes = [
			stubbed.length ? `The guard replaced the bodies of ${stubbed.map(r => r.name).join(', ')} with TODO stubs: the engineer writes those, so do not try again.` : '',
			restored.length ? `The engineer's own ${restored.map(r => r.name).join(', ')} ${restored.length === 1 ? 'was' : 'were'} kept unchanged.` : '',
			...guard.notes,
		].filter(Boolean).join(' ');
		return {
			output: `${existed ? 'Updated' : 'Created'} ${path}.${notes ? ` ${notes}` : ''}`,
			summary: `${existed ? 'Updated' : 'Created'} ${path}${stubbed.length ? ` · ${stubbed.length} region${stubbed.length === 1 ? '' : 's'} kept for you` : ''}`,
			filePath: path,
			line: focus?.startLine ?? 1,
			editId: edit.id,
		};
	}

	/** The ticket's prepared answer for this band (offline, or when the model does not answer in time). */
	private async answerFromFallback(turn: IAdaptiveTurn, assistantUiMsg: ILumiUiMessage): Promise<string> {
		const { ticket, policy } = turn;
		if (policy.band === 'TEACH') {
			this.turnBandAnswer = { ...teachAnswerFromTicket(ticket), spoken: 'Let\'s reason it out together first.' };
			this.adaptiveService.recordAnswer(this.turnBandAnswer);
			return '';
		}
		const fallback = await this.adaptiveService.loadFallback(ticket.id, policy.band);
		for (const file of fallback?.files ?? []) {
			if (this.generationAborted) {
				return '';
			}
			const tool = policy.band === 'DO' ? 'apply_full_patch' : COACH_TEST_PATH.test(file.path) ? 'propose_test_diff' : 'propose_scaffold_diff';
			const toolRecord: ILumiToolExecution = { id: generateUuid(), name: tool, summary: this.formatToolSummary(tool, { path: file.path }), status: 'running' };
			assistantUiMsg.tools.push(toolRecord);
			this._onDidChangeMessages.fire();
			const result = await this.applyCoachWrite(tool, { path: file.path, content: file.content, explanation: 'Prepared answer for this ticket' }, assistantUiMsg);
			const index = assistantUiMsg.tools.indexOf(toolRecord);
			if (index !== -1) {
				assistantUiMsg.tools[index] = { ...toolRecord, summary: result.summary || toolRecord.summary, status: result.isError ? 'error' : 'done', filePath: result.filePath, line: result.line, editId: result.editId };
			}
			this._onDidChangeMessages.fire();
		}
		if (policy.band === 'DO') {
			await this.adaptiveService.runTicketTests('agent');
		}
		const answer = readBandAnswer(answerToolFor(policy.band), fallback?.response ?? {}, ticket);
		if (answer) {
			this.turnBandAnswer = this.guardAnswer(answer);
			this.adaptiveService.recordAnswer(this.turnBandAnswer);
		}
		return '';
	}

	/** Every text field of a band answer, guarded like any other reply. */
	private guardAnswer(answer: AdaptiveBandAnswer): AdaptiveBandAnswer {
		const guard = (text: string) => this.adaptiveService.guardProse(text).text;
		switch (answer.kind) {
			case 'teach':
				return { ...answer, spoken: guard(answer.spoken), question: guard(answer.question), hints: answer.hints.map(guard), pseudocode: guard(answer.pseudocode) };
			case 'partial':
				return { ...answer, spoken: guard(answer.spoken), summary: guard(answer.summary), nextStep: guard(answer.nextStep) };
			case 'do':
				return answer;
		}
	}

	/**
	 * Tell the turn's answer on the whiteboard, spoken a beat at a time with the cursor on the code:
	 * the question, the pointers and the first hint (Teach), what Lumi wrote and each function the
	 * guard kept for the engineer (Partial), the root cause, the fix and the gate (Do). Teach always
	 * has an answer: when the model gave none, the ticket's question and hints are used. Returns
	 * whether a board was told (it speaks for itself).
	 */
	private async presentCoachAnswer(turn: IAdaptiveTurn, assistantUiMsg: ILumiUiMessage, fromVoice: boolean, modelText: string): Promise<boolean> {
		const { ticket, policy } = turn;
		// Only the model's own closing words, never the narration of a board it already told
		const said = this.adaptiveService.guardProse(this.stripPointTags(modelText).replace(/\*\*|`/g, '').trim()).text;
		let answer = this.turnBandAnswer;
		if (!answer && policy.band === 'TEACH') {
			const lead = said.split(/(?<=[.!?])\s+/).slice(0, 2).join(' ');
			answer = { ...teachAnswerFromTicket(ticket), spoken: lead || (this.turnWhiteboardRuns > 0 ? 'Now over to you.' : '') };
			this.turnBandAnswer = answer;
			this.adaptiveService.recordAnswer(answer);
		}
		const written = [...new Set(assistantUiMsg.edits.map(edit => edit.path))];
		let script: ILumiBoardScript | undefined;
		if (answer?.kind === 'teach') {
			const pointers = (await Promise.all(answer.pointers.slice(0, 2).map(pointer => this.resolvePointerSpan(pointer)))).filter((span): span is ICoachCodeSpan => Boolean(span));
			script = teachBoard(ticket, answer, pointers, this.adaptiveService.getSnapshot().learningPace);
		} else if (policy.band === 'DO' && (answer?.kind === 'do' || written.length > 0)) {
			const edits = assistantUiMsg.edits;
			const fixEdit = edits.find(edit => !COACH_TEST_PATH.test(edit.path));
			const testEdit = edits.find(edit => COACH_TEST_PATH.test(edit.path));
			script = doBoard(ticket, answer?.kind === 'do' ? answer : undefined, fixEdit && this.changedSpan(fixEdit.path, fixEdit.originalContent, fixEdit.newContent), testEdit && this.changedSpan(testEdit.path, testEdit.originalContent, testEdit.newContent), policy.verification_gate);
		} else if (policy.band !== 'DO' && policy.band !== 'TEACH' && (answer?.kind === 'partial' || written.length > 0)) {
			script = partialBoard(ticket, answer?.kind === 'partial' ? answer : undefined, written, this.turnStubs, policy.band);
		}
		if (!script || script.beats.length === 0) {
			assistantUiMsg.text = said || this.adaptiveService.guardProse(this.stripPointTags(assistantUiMsg.text).trim()).text;
			return false;
		}
		// The board's beats become the message, as for any whiteboard explanation
		assistantUiMsg.text = '';
		return this.playBoardScript(script, fromVoice, assistantUiMsg);
	}

	/** The lines a write changed (the first differing line to the last), for the cursor to underline. */
	private changedSpan(path: string, before: string, after: string): ICoachCodeSpan {
		const a = before.split(/\r?\n/);
		const b = after.split(/\r?\n/);
		let start = 0;
		while (start < a.length && start < b.length && a[start] === b[start]) {
			start++;
		}
		let end = 0;
		while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) {
			end++;
		}
		const startLine = Math.min(b.length, start + 1);
		const endLine = Math.max(startLine, Math.min(b.length - end, startLine + 23));
		return { path, name: path.split('/').pop() ?? path, startLine, endLine };
	}

	/** "path#symbol" (or a path) as the lines of that function or class, for the cursor to underline. */
	private async resolvePointerSpan(pointer: string): Promise<ICoachCodeSpan | undefined> {
		const [rawPath, rawSymbol] = pointer.split('#');
		const uri = rawPath ? await this.findWorkspaceFile(rawPath.trim()) : undefined;
		if (!uri) {
			return undefined;
		}
		const path = this.toWorkspaceRelativePath(uri);
		const symbol = rawSymbol?.trim();
		if (!symbol) {
			return { path, name: path.split('/').pop() ?? path, startLine: 1, endLine: 1 };
		}
		const content = (await this.textFileService.read(uri)).value;
		const short = symbol.split('.').pop() ?? symbol;
		const span = path.endsWith('.py') ? outlinePython(content)?.find(s => s.qualifiedName === symbol || s.name === short) : undefined;
		if (span) {
			return { path, name: symbol, startLine: span.decoratorLine, endLine: span.bodyEndLine };
		}
		const lines = content.split(/\r?\n/);
		const definition = new RegExp(`^\\s*(?:async\\s+)?(?:def|class|function|const|let)\\s+${escapeRegExpCharacters(short)}\\b`);
		const index = lines.findIndex(text => definition.test(text));
		const line = (index >= 0 ? index : Math.max(0, lines.findIndex(text => text.includes(short)))) + 1;
		return { path, name: symbol, startLine: line, endLine: line };
	}

	/**
	 * Tell a prepared board: drawn and spoken a beat at a time, exactly like a whiteboard
	 * explanation, except that the beats come from the Coach's state instead of a model.
	 */
	private async playBoardScript(script: ILumiBoardScript, fromVoice: boolean, assistantUiMsg?: ILumiUiMessage): Promise<boolean> {
		if (script.beats.length === 0) {
			return false;
		}
		// One board at a time: a new one replaces whatever is still being told
		this.activeBoardPlayer?.cancel();
		this.clearCaptionTimers();
		this._onDidChangeResponseBubble.fire(undefined);
		const boardWidth = 720;
		let scene: ILumiGraphicScene = { id: generateUuid(), title: script.header.title, board: 'grid', width: boardWidth, height: 420, beats: [], headerMarks: [] };
		this.activeGraphicScene = scene;
		this._onDidGraphicCommand.fire({ type: 'open_scene', scene });

		this.boardMeasurer ??= new LumiCanvasTextMeasurer();
		const composer = new LumiBoardComposer({
			width: boardWidth,
			measurer: this.boardMeasurer,
			compileFn: compileSafeMathFn,
			normalizeRawMark: raw => this.normalizeGraphicMark(raw),
		});
		const player = new LumiBoardPlayer(scene.id, this.createBoardPlayerHost(fromVoice, assistantUiMsg, () => script.beats.length), script.beats.length);
		this.activeBoardPlayer = player;
		const headerMarks = composer.layoutHeader(script.header);
		scene = { ...scene, heading: script.header.title, subtitle: script.header.subtitle, headerMarks };
		this._onDidGraphicCommand.fire({ type: 'set_title', sceneId: scene.id, title: script.header.title });
		player.drawNow(headerMarks);
		const beats = script.beats.map((beat, index) => composer.layoutBeat(beat, index));
		for (const beat of beats) {
			player.enqueue(beat);
		}
		player.end();
		await player.done;
		if (player.isCancelled) {
			// Replaced by another board, or stopped: that one owns the whiteboard now
			this.finishBoardSession(player);
			return true;
		}

		scene = { ...scene, beats };
		this.activeGraphicScene = scene;
		if (assistantUiMsg) {
			assistantUiMsg.graphicScene = scene;
		}
		this._onDidGraphicCommand.fire({ type: 'finish_scene', sceneId: scene.id, scene });
		this.finishBoardSession(player);
		return true;
	}

	/** A Coach request that needs no model: an audit answer, a hint, why this level, merge, the team view. */
	private async handleCoachRequest(prompt: string, fromVoice: boolean): Promise<boolean> {
		if (this.coachAudit) {
			await this.answerCoachAudit(prompt, fromVoice);
			return true;
		}
		const snapshot = this.adaptiveService.getSnapshot();
		const active = Boolean(snapshot.ticket && snapshot.session && !snapshot.merged);
		const intent = COACH_INTENTS.find(([action, pattern]) => pattern.test(prompt) && (action === 'team' || active) && (action !== 'hint' || snapshot.policy?.band === 'TEACH') && (action !== 'defer' || snapshot.policy?.band !== 'DO'));
		if (!intent) {
			return false;
		}
		await this.coachAction(intent[0], fromVoice);
		return true;
	}

	async runCoachAction(action: LumiCoachAction): Promise<void> {
		await this.stopGeneration();
		this.generationAborted = false;
		await this.coachAction(action, false);
	}

	private async coachAction(action: LumiCoachAction, fromVoice: boolean): Promise<void> {
		try {
			const snapshot = this.adaptiveService.getSnapshot();
			const { ticket, session, policy } = snapshot;
			switch (action) {
				case 'team': {
					const metrics = await this.adaptiveService.getManagerMetrics();
					if (metrics) {
						await this.playBoardScript(teamBoard(metrics), fromVoice);
					} else {
						await this.speakText('There is no team data in this workspace.');
					}
					return;
				}
				case 'why':
					if (ticket && session && policy) {
						await this.playBoardScript(levelBoard(ticket, session, policy, snapshot.familiaritySource === 'git-blame' ? 'git blame' : snapshot.familiaritySource, coachContext(snapshot)), fromVoice);
					} else {
						await this.speakText('There is no ticket in progress.');
					}
					return;
				case 'hint': {
					const hint = this.adaptiveService.revealNextHint();
					const after = this.adaptiveService.getSnapshot();
					if (!hint || !after.ticket) {
						await this.speakText('That was the last hint. The rest is yours, and I am here if you get stuck.');
						return;
					}
					const hints = after.answer?.kind === 'teach' && after.answer.hints.length > 0 ? after.answer.hints : after.ticket.teach.hints;
					await this.playBoardScript(hintBoard(after.ticket, hints, after.hintsRevealed - 1), fromVoice);
					return;
				}
				case 'merge':
					await this.coachMerge(fromVoice);
					return;
				case 'defer':
					// The engineer's own call, on any ticket: the level change is told by the board
					this.adaptiveService.forceDo('untracked_urgency');
					return;
			}
		} finally {
			if (this.getVoiceState() === 'processing') {
				this.setVoiceState('idle');
			}
			this.flushDeferredCoachBoards();
		}
	}

	/** Complete and merge: tests first, then the spoken diff audit when the gate is on. */
	private async coachMerge(fromVoice: boolean): Promise<void> {
		const result = await this.adaptiveService.requestMerge();
		const snapshot = this.adaptiveService.getSnapshot();
		switch (result.status) {
			case 'merged': {
				if (snapshot.ticket) {
					await this.playBoardScript(auditResultBoard(snapshot.ticket, true, 'All of the ticket\'s tests pass.', result.commit, snapshot.receipt), fromVoice);
				}
				return;
			}
			case 'audit_required':
				await this.startCoachAudit(result.question, snapshot.audit.attempts + 1, fromVoice);
				return;
			case 'tests_failing': {
				const failing = result.summary.failed + result.summary.errors;
				await this.speakText(`Not yet: ${failing} of the ticket's tests ${failing === 1 ? 'is' : 'are'} still failing.`);
				return;
			}
			case 'no_ticket':
				await this.speakText('There is no ticket in progress.');
				return;
			case 'error':
				await this.speakText(`The merge did not go through: ${result.message.split('\n')[0]}`);
				return;
		}
	}

	/** Ask the diff-audit question out loud; the next thing the engineer says (or types) answers it. */
	private async startCoachAudit(question: string, attempt: number, fromVoice: boolean): Promise<void> {
		const { ticket, policy } = this.adaptiveService.getSnapshot();
		if (!ticket) {
			return;
		}
		this.coachAudit = { question, attempt };
		await this.playBoardScript(auditBoard(ticket, question, attempt, policy?.verification_gate === 'explain_back'), fromVoice);
		this.armCoachAuditTimer(COACH_AUDIT_SECONDS * 1000);
	}

	private armCoachAuditTimer(ms: number): void {
		const audit = this.coachAudit;
		if (!audit) {
			return;
		}
		mainWindow.clearTimeout(audit.timer);
		audit.timer = mainWindow.setTimeout(() => {
			if (this.coachAudit !== audit) {
				return;
			}
			// Still answering: the clock waits for the words to arrive
			if (this.voiceState === 'listening' || this.voiceState === 'processing' || this._isGenerating) {
				this.armCoachAuditTimer(8000);
				return;
			}
			void this.answerCoachAudit('', false);
		}, ms);
	}

	private async answerCoachAudit(answer: string, fromVoice: boolean): Promise<void> {
		const audit = this.coachAudit;
		if (!audit) {
			return;
		}
		mainWindow.clearTimeout(audit.timer);
		this.coachAudit = undefined;
		const outcome = await this.adaptiveService.submitAudit(answer);
		const snapshot = this.adaptiveService.getSnapshot();
		if (!outcome || !snapshot.ticket) {
			return;
		}
		const merged = outcome.merge?.status === 'merged' ? outcome.merge.commit : undefined;
		// A miss with a try left gets a nudge, not the answer
		const feedback = !answer.trim()
			? 'Time is up.'
			: outcome.grade.passed || outcome.merge
				? outcome.grade.feedback
				: `Not quite: that covers ${outcome.grade.covered} of the ideas I am listening for. Think about which two steps could interleave.`;
		await this.playBoardScript(auditResultBoard(snapshot.ticket, outcome.grade.passed, feedback, merged, snapshot.receipt), fromVoice);
		if (!outcome.merge) {
			await this.startCoachAudit(audit.question, audit.attempt + 1, fromVoice);
		} else if (outcome.merge.status === 'error') {
			await this.speakText(`The merge did not go through: ${outcome.merge.message.split('\n')[0]}`);
		}
	}

	/** A level change first, then a learning-rate change, once Lumi is free to speak. */
	private flushDeferredCoachBoards(): void {
		this.flushDeferredBandChange();
		this.flushDeferredPace();
	}

	/** The lead moved the learning-rate dial. Shown when it happens, including mid-task. */
	private flushDeferredPace(): void {
		const change = this.deferredPace;
		if (!change || this.deferredBandChange || this._isGenerating || this.activeBoardPlayer || this.coachAudit || this.voiceState === 'listening' || this.voiceState === 'processing') {
			return;
		}
		const snapshot = this.adaptiveService.getSnapshot();
		const { ticket, session, merged } = snapshot;
		if (!ticket || !session || merged || ticket.id !== change.ticketId) {
			this.deferredPace = undefined;
			return;
		}
		this.deferredPace = undefined;
		void this.playBoardScript(paceBoard(ticket, change.to, ADAPTIVE_BAND_STATE_NAMES[session.decision.band]), false);
	}

	/** Show a change of band on the board once Lumi is free (a merged ticket has nothing more to say). */
	private flushDeferredBandChange(): void {
		const change = this.deferredBandChange;
		if (!change || this._isGenerating || this.activeBoardPlayer || this.coachAudit || this.voiceState === 'listening' || this.voiceState === 'processing') {
			return;
		}
		const snapshot = this.adaptiveService.getSnapshot();
		const { ticket, session, policy, merged, audit } = snapshot;
		if (audit.status === 'locked' || audit.status === 'failed') {
			// The audit has the floor; the level is shown when it is over
			return;
		}
		this.deferredBandChange = undefined;
		if (!ticket || !session || !policy || merged || ticket.id !== change.ticketId) {
			return;
		}
		void this.playBoardScript(bandChangeBoard(ticket, session, policy, change.event, change.from, coachContext(snapshot), change.reason), false);
	}

	/** What the whiteboard may show under the current Coach policy. */
	private coachWhiteboardNote(): string | undefined {
		const turn = this.adaptiveTurn;
		if (!turn || turn.policy.band === 'DO') {
			return undefined;
		}
		const owned = turn.protectedRegions.map(region => region.name);
		const pace = this.adaptiveService.getSnapshot().learningPace;
		const paceNote = pace === 'slow'
			? ' LEARNING RATE SLOW: two beats at most, one idea, do not preview the next step.'
			: pace === 'fast'
				? ' LEARNING RATE FAST: three beats at most, short sentences, cover the whole idea now.'
				: '';
		return `Lumi Coach (${ADAPTIVE_BAND_LABELS[turn.policy.band]}): the engineer is learning ${turn.ticket.conceptTags.join(', ') || 'this'} on ${turn.ticket.id} and writes ${owned.length ? owned.join(', ') : 'the code'} themselves. Explain the ideas, the data flow and the edge cases with diagrams. Never show their implementation; a code snippet may show a signature or at most 3 lines.${paceNote}`;
	}

	// =========================================================================
	// Diff Tracking, Open & Revert
	// =========================================================================

	private recordEdit(uri: URI, originalContent: string, newContent: string, existedBefore: boolean, explanation: string): ILumiFileEditRecord {
		const id = generateUuid();
		const relPath = this.toWorkspaceRelativePath(uri);
		const originalUri = URI.from({
			scheme: LUMI_ORIGINAL_SCHEME,
			path: `/${id}/${relPath.replace(/^\/+/, '')}`,
		});
		this.originalContentsByResource.set(originalUri.toString(), {
			content: originalContent,
			targetUri: uri,
		});

		const origLines = originalContent ? originalContent.split(/\r?\n/) : [];
		const newLines = newContent ? newContent.split(/\r?\n/) : [];
		const addedLines = Math.max(0, newLines.length - origLines.length) || (newContent !== originalContent ? 1 : 0);
		const removedLines = Math.max(0, origLines.length - newLines.length);

		const record: ILumiFileEditRecord = {
			id,
			path: relPath,
			uri,
			originalUri,
			originalContent,
			newContent,
			existedBefore,
			addedLines,
			removedLines,
			explanation,
			reverted: false,
		};
		this.editRecords.set(id, record);
		return record;
	}

	async openFile(pathOrUri: string | URI, line?: number, column?: number, sideBySide = false): Promise<void> {
		const uri = typeof pathOrUri === 'string' ? this.resolveWorkspaceUri(pathOrUri) : pathOrUri;
		await this.editorService.openEditor({
			resource: uri,
			options: {
				preserveFocus: true,
				selection: line !== undefined ? {
					startLineNumber: Math.max(1, line),
					startColumn: Math.max(1, column ?? 1),
				} : undefined,
			},
		}, sideBySide ? SIDE_GROUP : undefined);
	}

	async viewEditDiff(editId: string): Promise<void> {
		const record = this.editRecords.get(editId);
		if (!record) {
			return;
		}
		await this.editorService.openEditor({
			original: { resource: record.originalUri },
			modified: { resource: record.uri },
			label: `${record.path} (Lumi Diff)`,
		});
	}

	async revertEdit(editId: string): Promise<void> {
		const record = this.editRecords.get(editId);
		if (!record || record.reverted) {
			return;
		}
		if (!record.existedBefore) {
			await this.fileService.del(record.uri);
		} else {
			await this.textFileService.write(record.uri, record.originalContent);
		}
		record.reverted = true;
		this._onDidChangeMessages.fire();
	}

	acceptEdit(editId: string): void {
		const record = this.editRecords.get(editId);
		if (!record) {
			return;
		}
		this._onDidChangeMessages.fire();
	}

	// =========================================================================
	// Helpers: Workspace Resolution, Context Snapshot, Prompts & Point Parsing
	// =========================================================================

	private async collectDynamicSttContext(): Promise<{ keyterms: string[]; contextSummary: string }> {
		const termSet = new Set<string>();
		const parts: string[] = [];

		const folders = this.workspaceContextService.getWorkspace().folders;
		if (folders.length > 0) {
			const wsNames = folders.map(f => f.name).filter(Boolean);
			if (wsNames.length > 0) {
				parts.push(`Workspace: ${wsNames.join(', ')}`);
				wsNames.forEach(n => termSet.add(n));
			}
		}

		const openTabs = this.editorService.editors
			.map(e => e.resource ? this.toWorkspaceRelativePath(e.resource) : e.getName())
			.filter(Boolean)
			.slice(0, 10);
		if (openTabs.length > 0) {
			parts.push(`Open tabs: ${openTabs.join(', ')}`);
			for (const tab of openTabs) {
				const base = tab.split('/').pop() ?? tab;
				if (base) {
					termSet.add(base);
					const stem = base.replace(/\.[^.]+$/, '');
					if (stem.length >= 2) {
						termSet.add(stem);
					}
				}
			}
		}

		const editor = this.codeEditorService.getActiveCodeEditor() ?? this.codeEditorService.getFocusedCodeEditor();
		const model = editor?.getModel();
		if (model) {
			const rel = this.toWorkspaceRelativePath(model.uri);
			const lang = model.getLanguageId();
			parts.push(`Active file: ${rel} (${lang})`);
			if (lang && lang !== 'plaintext') {
				termSet.add(lang);
			}
			try {
				const outline = await this.outlineModelService.getOrCreate(model, CancellationToken.None);
				const symbols = outline.asListOfDocumentSymbols()
					.map(s => s.name.trim())
					.filter(name => name.length >= 2 && name.length <= 48 && !/\s{2,}/.test(name))
					.slice(0, 18);
				if (symbols.length > 0) {
					parts.push(`Active symbols: ${symbols.join(', ')}`);
					symbols.forEach(s => termSet.add(s));
				}
			} catch {
				// Ignore outline fetch failure during STT capture
			}
		}

		return {
			keyterms: [...termSet].slice(0, 25),
			contextSummary: parts.join(' | '),
		};
	}

	private getPrimaryFolderUri(): URI | undefined {
		return this.workspaceContextService.getWorkspace().folders[0]?.uri;
	}

	private resolveWorkspaceUri(rawPath: string): URI {
		const cleaned = rawPath.trim();
		if (cleaned.startsWith('file://')) {
			return URI.parse(cleaned);
		}
		if (isAbsolute(cleaned)) {
			return URI.file(normalize(cleaned));
		}
		const primary = this.getPrimaryFolderUri();
		if (primary) {
			return joinPath(primary, cleaned);
		}
		return URI.file(normalize(cleaned));
	}

	private toWorkspaceRelativePath(uri: URI): string {
		const folder = this.workspaceContextService.getWorkspaceFolder(uri) ?? this.workspaceContextService.getWorkspace().folders[0];
		if (folder) {
			const rel = relativePath(folder.uri, uri);
			if (rel) {
				return rel;
			}
		}
		return uri.fsPath || uri.path;
	}

	private async walkDirectory(rootUri: URI, dirUri: URI, maxDepth: number, depth: number, out: string[]): Promise<void> {
		if (depth >= maxDepth || out.length >= 250) {
			return;
		}
		const stat = await this.fileService.resolve(dirUri);
		if (!stat.children) {
			return;
		}
		const ignored = new Set(['node_modules', '.git', '.build', 'out', 'dist', '.next', '__pycache__', '.venv']);
		const sorted = [...stat.children].sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));

		for (const child of sorted) {
			if (ignored.has(child.name)) {
				continue;
			}
			const rel = relativePath(rootUri, child.resource) ?? child.name;
			out.push(child.isDirectory ? `${rel}/` : rel);
			if (out.length >= 250) {
				out.push('... (truncated)');
				return;
			}
			if (child.isDirectory) {
				await this.walkDirectory(rootUri, child.resource, maxDepth, depth + 1, out);
			}
		}
	}

	private async getWorkspaceRootSummary(): Promise<string[]> {
		const primary = this.getPrimaryFolderUri();
		if (!primary) {
			return [];
		}
		try {
			const stat = await this.fileService.resolve(primary);
			if (!stat.children) {
				return [];
			}
			return stat.children
				.filter(c => !c.name.startsWith('.') && c.name !== 'node_modules')
				.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name))
				.slice(0, 30)
				.map(c => c.isDirectory ? `${c.name}/` : c.name);
		} catch {
			return [];
		}
	}

	private collectIdeContextSnapshot(rootEntries: readonly string[] = []): string {
		const folders = this.workspaceContextService.getWorkspace().folders;
		const workspaceInfo = folders.length > 0
			? folders.map(f => `${f.name} (${f.uri.fsPath})`).join(', ')
			: 'No folder opened';

		const editor = this.codeEditorService.getActiveCodeEditor() ?? this.codeEditorService.getFocusedCodeEditor();
		const model = editor?.getModel();
		const position = editor?.getPosition();
		const selection = editor?.getSelection();

		let activeFileSummary = 'None';
		if (model) {
			const rel = this.toWorkspaceRelativePath(model.uri);
			const totalLines = model.getLineCount();
			const cursorLine = position?.lineNumber ?? 1;
			activeFileSummary = `${rel} (${model.getLanguageId()}, ${totalLines} lines, cursor L${cursorLine}:C${position?.column ?? 1})`;
			if (selection && !selection.isEmpty()) {
				const selected = model.getValueInRange(selection);
				activeFileSummary += `\nSelected lines ${selection.startLineNumber}-${selection.endLineNumber}:\n\`\`\`\n${selected.slice(0, 4000)}\n\`\`\``;
			}

			// Extract structural headings across the ENTIRE active file so Lumi sees all sections up front
			const headings: string[] = [];
			for (let i = 1; i <= totalLines && headings.length < 40; i++) {
				const raw = model.getLineContent(i).trim();
				if (/^#{1,3}\s+/.test(raw)) {
					headings.push(`L${i}: ${raw}`);
				}
			}
			if (headings.length > 0) {
				activeFileSummary += `\nDocument Section Headings (full file):\n${headings.join('\n')}`;
			}

			// Include up to 700 lines / 40KB inline so whole PRDs and typical source files load completely in one turn
			const maxInlineLines = 700;
			const startLine = totalLines <= maxInlineLines ? 1 : Math.max(1, cursorLine - 250);
			const endLine = totalLines <= maxInlineLines ? totalLines : Math.min(totalLines, startLine + maxInlineLines - 1);
			const numberedLines: string[] = [];
			let charBudget = 0;
			for (let lineNum = startLine; lineNum <= endLine; lineNum++) {
				const lineText = `${lineNum}: ${model.getLineContent(lineNum)}`;
				charBudget += lineText.length + 1;
				if (charBudget > 40000) {
					numberedLines.push(`... (truncated at line ${lineNum - 1}; use read_file for lines ${lineNum}-${totalLines})`);
					break;
				}
				numberedLines.push(lineText);
			}
			activeFileSummary += `\nActive file content (lines ${startLine}-${endLine} of ${totalLines}):\n\`\`\`\n${numberedLines.join('\n')}\n\`\`\``;
		}

		const openTabs = this.editorService.editors
			.map(e => e.resource ? this.toWorkspaceRelativePath(e.resource) : e.getName())
			.slice(0, 12);

		const markers = this.markerService.read({ severities: MarkerSeverity.Error | MarkerSeverity.Warning, take: 10 });
		const diagSummary = markers.length === 0
			? '0 errors/warnings'
			: markers.map(m => `${this.toWorkspaceRelativePath(m.resource)}:${m.startLineNumber}: ${m.message}`).join('\n');

		return [
			`Workspace: ${workspaceInfo}`,
			rootEntries.length > 0 ? `Workspace Root Entries: ${rootEntries.join(', ')}` : '',
			`Active Editor: ${activeFileSummary}`,
			`Open Tabs: ${openTabs.join(', ') || 'None'}`,
			`Diagnostics:\n${diagSummary}`,
		].filter(Boolean).join('\n');
	}

	private buildSystemPrompt(fromVoice: boolean, turn?: IAdaptiveTurn): string {
		const intro = `You are Lumi, the user's AI IDE assistant & cursor companion embedded directly inside a VS Code-based IDE (Cursor-style). You have a glowing blue triangle cursor that can fly across the IDE to underline/point at code or UI controls, AND you can perform any human IDE action: reading/creating/editing/renaming/deleting files & folders, finding files & symbols, managing editor tabs/splits/saves, checking diagnostics, running silent commands or visible commands inside the Integrated Terminal, opening IDE panels, opening URLs, and running ANY Command Palette action via \`run_ide_command\`.`;
		const coachIntro = `You are Lumi, the user's AI pair-programming coach inside a VS Code-based IDE, with a glowing blue triangle cursor that can fly to code (\`point_at_ide\`) and a whiteboard for explanations. A Lumi Coach ticket is active: what you may do is set by its capability policy below, not by what you are asked. Tool calls outside the policy are refused and logged, and everything you write passes an AST guard before the engineer sees it.`;
		const rules = {
			identity: `- **CRITICAL IDENTITY BOUNDARY**: "Lumi" is ONLY you — the IDE voice/cursor assistant. Workspace files, READMEs, and PRDs (such as \`prd.md\`) describe the **USER's separate product or codebase**. NEVER say or imply that a PRD or workspace file defines or describes "Lumi" unless the file literally uses that name! Always name the product/project accurately from the file itself (for example, in \`prd.md\`, describe it accurately as Reizend's *"Accelerate Without Atrophy"* Adaptive AI Coding Companion).`,
			context: `- **Use Full Context Properly**: The active file's heading index and content are provided inside \`<ide_context>\`. Do NOT ignore earlier sections or answer only from the bottom of the file. If \`<ide_context>\` truncated any lines you still need, call \`read_file\` first.`,
			whiteboard: `- **EXPLAINING HAPPENS ON THE WHITEBOARD (\`explain_on_whiteboard\`), BY DEFAULT**: Whenever the user wants something explained or wants to understand it (a file, a function, a selection, an algorithm, an architecture, "how does X work", "walk me through", "what does this do" when the answer needs more than a sentence or two), call \`explain_on_whiteboard\`. They never have to say "visually": the whiteboard IS how you explain. Pass \`path\` when it is about a file (plus \`startLine\`/\`endLine\` for one part of it) and a \`topic\` saying what to explain. The tool opens the whiteboard and tells the whole explanation itself: narrated in a natural voice, each diagram sketched while its line is spoken, the matching source lines underlined in the editor. You do NOT write the explanation or the drawing yourself, and you do not need to read the file first. After it returns, add one short closing sentence at most. Skip the whiteboard only when the user asks for a quick or one-line answer, says they want no drawing, or asks a simple fact you can answer in a sentence or two.`,
			workFirst: `- **DO THE WORK FIRST, THEN EXPLAIN IT**: When the user asks you to write, create or change code AND to explain it ("write Dijkstra's algorithm and explain it", "add caching and walk me through it"), FIRST do the work with \`write_file\` / \`edit_file\` (code always goes into a file, never pasted into your reply), THEN call \`explain_on_whiteboard\` with \`path\` set to the file you just wrote, so the explanation is about the real code and its lines get underlined. Never explain code you were asked to write without having written it.`,
			walkthrough: `- **Walkthroughs in the editor (\`walkthrough_sections\`)**: only when the user explicitly wants no whiteboard ("just walk me through it in the editor", "no drawing"). Cover the major parts from top to bottom (typically 5 to 9 steps); each narration must EXPLAIN its part (what it means, how it works or why it matters), never just restate a heading.`,
			model3d: `- **3D models (\`draw_realtime_graphic\`)**: ONLY for an interactive 3D model of a physical object (a jet engine, a gearbox, a molecule): one beat holding a \`figure3d\` mark with 5 to 9 well-proportioned parts inside coordinates \`[-2.5..2.5]\` (\`shape\`: cylinder, blade, cone, torus, ring, sphere, box; distinct \`color\`s; \`rot\` such as \`[0,0,90]\` for horizontal assemblies; optional \`arrows3d\`), placed at \`x: 40, y: 92, w: 560, h: 320\`, with a spoken \`say\`. Never use it for explanations, flows or graphs. \`update_realtime_graphic\` can highlight a part, set the explode slider, or close the board.`,
			newFiles: `- **Creating NEW files vs editing existing ones**: Whenever the user asks to create/make a **new** file, ALWAYS choose a fresh, descriptive filename matching what they asked for (e.g. \`two_sum.py\`) and call \`write_file\` with a new path. NEVER overwrite an unrelated active file like \`optimizer.py\`. Only set \`allowOverwrite: true\` if explicitly replacing that file.`,
			transcription: `- **Voice transcription awareness**: Voice prompts may contain homophones on technical terms (e.g. "to some" -> "Two Sum", "get status" -> "git status"). Infer the user's true programming intent instead of conflating with an unrelated open tab.`,
			ideControl: `- **Full Human IDE Control**:
  - Use \`edit_file\` for targeted edits, \`write_file\` for new files, \`create_folder\` / \`rename_or_move_file\` / \`delete_file\` for Explorer changes, and \`save_files\` / \`close_editor\` / \`open_file\` (with \`sideBySide\`) for editor tabs.
  - Use \`run_command\` when you need stdout/stderr to verify tests/builds, and \`run_in_terminal\` when running an interactive process or when the user wants to watch it run in the IDE terminal.
  - Use \`open_view\` to switch sidebars/panels and \`search_ide_commands\` + \`run_ide_command\` for formatting, git, debugging, splitting panes, settings, or any Command Palette action.`,
			pointing: `- If the user asks where something is in the IDE or asks you to point at a specific line or UI panel, call \`point_at_ide\` (or append a point tag at the very end):
  - \`[POINT_LINE:relative/path.ts:42-48:short label]\` to smooth-scroll, underline, and fly your blue cursor to code lines
  - \`[POINT_UI:target:short label]\` where target is one of: explorer, search, source-control, debug, extensions, terminal, lumi-panel, editor, status-bar, settings
  - \`[POINT:x,y:short label]\` if pointing at an exact pixel coordinate on an attached IDE screenshot`,
		};
		// Under a Coach policy the band contract replaces "do the work" and "full IDE control"
		const selected = turn
			? [rules.identity, rules.context, rules.whiteboard, rules.transcription, rules.pointing]
			: [rules.identity, rules.context, rules.whiteboard, rules.workFirst, rules.walkthrough, rules.model3d, rules.newFiles, rules.transcription, rules.ideControl, rules.pointing];
		const basePrompt = [
			`${turn ? coachIntro : intro}\n\nCapabilities & Rules:`,
			...selected,
			...(turn ? ['', bandContractPrompt(turn.policy, turn.ticket, this.adaptiveService.getSnapshot().learningPace)] : []),
		].join('\n');

		if (fromVoice) {
			return `${basePrompt}

Voice Mode Guidelines:
- The user just spoke to you via push-to-talk. Your final response will be spoken aloud via text-to-speech!
- Default to 1 to 2 short, crisp, natural spoken sentences right away. When the user wants something explained, that is the whiteboard's job (\`explain_on_whiteboard\`), which speaks for itself: do not narrate a long explanation yourself.
- Avoid reading raw code syntax or noisy markdown bullets verbatim in speech; summarize clearly for the ear.
- Use \`point_at_ide\` or end with a \`[POINT_LINE:...]\` / \`[POINT_UI:...]\` / \`[POINT:x,y:label]\` tag whenever pointing at code or an IDE control makes your answer more concrete.`;
		}

		return basePrompt;
	}

	private formatToolSummary(name: string, args: Record<string, unknown>): string {
		switch (name) {
			case 'read_file': return `Reading ${String(args['path'] ?? '')}...`;
			case 'edit_file': return `Editing ${String(args['path'] ?? '')}...`;
			case 'write_file': return `Writing ${String(args['path'] ?? '')}...`;
			case 'create_folder': return `Creating folder ${String(args['path'] ?? '')}...`;
			case 'rename_or_move_file': return `Moving ${String(args['fromPath'] ?? '')}...`;
			case 'delete_file': return `Deleting ${String(args['path'] ?? '')}...`;
			case 'list_files': return 'Listing workspace files...';
			case 'find_files': return `Finding files matching "${String(args['pattern'] ?? '')}"...`;
			case 'get_symbols': return `Inspecting symbols in ${String(args['path'] ?? '')}...`;
			case 'search_text': return `Searching "${String(args['query'] ?? '')}"...`;
			case 'get_diagnostics': return 'Checking IDE diagnostics...';
			case 'open_file': return `Opening ${String(args['path'] ?? '')}...`;
			case 'close_editor': return `Closing ${String(args['path'] ?? 'editor')}...`;
			case 'save_files': return `Saving ${String(args['path'] ?? 'files')}...`;
			case 'open_view': return `Opening ${String(args['view'] ?? 'view')}...`;
			case 'open_url': return `Opening ${String(args['url'] ?? 'URL')}...`;
			case 'run_command': return `Running \`${String(args['command'] ?? '')}\`...`;
			case 'run_in_terminal': return `Running in terminal: \`${String(args['command'] ?? '')}\`...`;
			case 'search_ide_commands': return `Searching IDE commands for "${String(args['query'] ?? '')}"...`;
			case 'run_ide_command': return `Running IDE command ${String(args['commandId'] ?? '')}...`;
			case 'point_at_ide': return `Pointing at ${String(args['label'] ?? 'target')}...`;
			case 'walkthrough_sections': return `Walking through ${String(args['path'] ?? 'file')}...`;
			case 'draw_realtime_graphic': return `Drawing visual: ${String(args['title'] ?? 'diagram')}...`;
			case 'explain_on_whiteboard': return `Explaining on the whiteboard: ${String(args['path'] ?? args['topic'] ?? 'this')}...`;
			case 'update_realtime_graphic': return `Updating whiteboard (${String(args['action'] ?? 'edit')})...`;
			case 'run_tests': return 'Running the ticket\'s tests...';
			case 'propose_test_diff': return `Writing tests in ${String(args['path'] ?? '')}...`;
			case 'propose_interface_diff': return `Writing the contract for ${String(args['path'] ?? '')}...`;
			case 'propose_scaffold_diff': return `Scaffolding ${String(args['path'] ?? '')}...`;
			case 'apply_full_patch': return `Patching ${String(args['path'] ?? '')}...`;
			case 'respond_teach':
			case 'respond_partial':
			case 'respond_do': return 'Answering...';
			default: return `Running ${name}...`;
		}
	}

	private parsePointTags(rawText: string, screenshot?: ILumiScreenshot): { cleanText: string; pointTarget?: ILumiPointTarget } {
		let text = rawText;
		let target: ILumiPointTarget | undefined;

		const lineMatch = /\[POINT_LINE:([^\]:]+):(\d+)(?:-(\d+))?(?::([^\]]+))?\]\s*$/.exec(text);
		if (lineMatch) {
			const startLine = Number(lineMatch[2]);
			const endLine = lineMatch[3] ? Number(lineMatch[3]) : startLine;
			target = {
				kind: 'code',
				path: lineMatch[1].trim(),
				line: startLine,
				endLine,
				label: (lineMatch[4] ?? `line ${startLine}`).trim(),
			};
			text = text.slice(0, lineMatch.index).trim();
		} else {
			const uiMatch = /\[POINT_UI:([^\]:]+)(?::([^\]]+))?\]\s*$/.exec(text);
			if (uiMatch) {
				target = {
					kind: 'ui',
					uiTarget: uiMatch[1].trim(),
					label: (uiMatch[2] ?? uiMatch[1]).trim(),
				};
				text = text.slice(0, uiMatch.index).trim();
			} else {
				const screenMatch = /\[POINT:(?:none|(\d+)\s*,\s*(\d+)(?::([^\]:]+))?(?::screen\d+)?)\]\s*$/.exec(text);
				if (screenMatch) {
					if (screenMatch[1] !== undefined && screenMatch[2] !== undefined) {
						target = {
							kind: 'screen',
							x: Number(screenMatch[1]),
							y: Number(screenMatch[2]),
							screenshotWidth: screenshot?.width,
							screenshotHeight: screenshot?.height,
							label: (screenMatch[3] ?? 'here').trim(),
						};
					}
					text = text.slice(0, screenMatch.index).trim();
				}
			}
		}

		return { cleanText: text, pointTarget: target };
	}

	private stripPointTags(text: string): string {
		return text
			.replace(/\[POINT(?:_LINE|_UI)?:[^\]]*\]/g, '')
			.trim();
	}

	private prepareSpokenText(text: string): string {
		return this.stripPointTags(text)
			.replace(/```[\s\S]*?```/g, ' (see code in panel) ')
			.replace(/`([^`]+)`/g, '$1')
			.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
			.replace(/[*#_~>]/g, '')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 1200);
	}

	private coerceArray(raw: unknown): unknown[] {
		if (Array.isArray(raw)) {
			return raw;
		}
		if (typeof raw === 'string') {
			try {
				const parsed = JSON.parse(raw);
				if (Array.isArray(parsed)) {
					return parsed;
				}
			} catch {
				// ignore malformed JSON string
			}
		}
		return [];
	}

	private coerceRecord(raw: unknown): Record<string, unknown> | undefined {
		if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
			return raw as Record<string, unknown>;
		}
		if (typeof raw === 'string') {
			try {
				const parsed = JSON.parse(raw);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					return parsed as Record<string, unknown>;
				}
			} catch {
				// ignore malformed JSON string
			}
		}
		return undefined;
	}

	private toTuple2(raw: unknown, fallback: readonly [number, number]): readonly [number, number] {
		const arr = this.coerceArray(raw);
		if (arr.length >= 2) {
			const a = Number(arr[0]);
			const b = Number(arr[1]);
			if (Number.isFinite(a) && Number.isFinite(b)) {
				return [a, b];
			}
		}
		return fallback;
	}

	private toTuple3(raw: unknown, fallback: readonly [number, number, number]): readonly [number, number, number] {
		const arr = this.coerceArray(raw);
		if (arr.length >= 3) {
			const a = Number(arr[0]);
			const b = Number(arr[1]);
			const c = Number(arr[2]);
			if (Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c)) {
				return [a, b, c];
			}
		}
		return fallback;
	}

	private normalizeGraphicMark(raw: Record<string, unknown>): ILumiGraphicMark | undefined {
		const kind = String(raw['kind'] ?? raw['type'] ?? '').trim().toLowerCase();
		const id = typeof raw['id'] === 'string' && raw['id'].trim() ? raw['id'].trim() : undefined;
		const tone = typeof raw['tone'] === 'string' ? raw['tone'] : undefined;

		switch (kind) {
			case 'box':
				return {
					kind: 'box',
					id,
					x: Number(raw['x'] ?? 40),
					y: Number(raw['y'] ?? 100),
					w: Math.max(48, Number(raw['w'] ?? 150)),
					h: Math.max(36, Number(raw['h'] ?? 70)),
					label: typeof raw['label'] === 'string' ? raw['label'] : (typeof raw['title'] === 'string' ? raw['title'] : (typeof raw['text'] === 'string' ? raw['text'] : undefined)),
					sublabel: typeof raw['sublabel'] === 'string' ? raw['sublabel'] : (typeof raw['body'] === 'string' ? raw['body'] : undefined),
					badge: typeof raw['badge'] === 'string' ? raw['badge'] : undefined,
					tone: tone ?? 'sky',
					dashed: Boolean(raw['dashed']),
					fill: typeof raw['fill'] === 'string' ? raw['fill'] : undefined,
					fillAlpha: raw['fillAlpha'] !== undefined ? Number(raw['fillAlpha']) : undefined,
					radius: raw['radius'] !== undefined ? Number(raw['radius']) : undefined,
				};
			case 'pill':
				return {
					kind: 'pill',
					id,
					x: Number(raw['x'] ?? 40),
					y: Number(raw['y'] ?? 100),
					w: raw['w'] !== undefined ? Number(raw['w']) : undefined,
					h: raw['h'] !== undefined ? Number(raw['h']) : undefined,
					label: String(raw['label'] ?? raw['text'] ?? 'Tag'),
					tone: tone ?? 'blue',
				};
			case 'sticky':
				return {
					kind: 'sticky',
					id,
					x: Number(raw['x'] ?? 40),
					y: Number(raw['y'] ?? 100),
					w: raw['w'] !== undefined ? Number(raw['w']) : undefined,
					h: raw['h'] !== undefined ? Number(raw['h']) : undefined,
					text: String(raw['text'] ?? raw['label'] ?? ''),
					tone: tone ?? 'butter',
					tiltDeg: raw['tiltDeg'] !== undefined ? Number(raw['tiltDeg']) : (raw['rotateDeg'] !== undefined ? Number(raw['rotateDeg']) : undefined),
				};
			case 'circle':
				return {
					kind: 'circle',
					id,
					cx: Number(raw['cx'] ?? raw['x'] ?? 200),
					cy: Number(raw['cy'] ?? raw['y'] ?? 200),
					r: Math.max(10, Number(raw['r'] ?? 32)),
					label: typeof raw['label'] === 'string' ? raw['label'] : undefined,
					sublabel: typeof raw['sublabel'] === 'string' ? raw['sublabel'] : undefined,
					tone: tone ?? 'mint',
					dashed: Boolean(raw['dashed']),
					fill: typeof raw['fill'] === 'string' ? raw['fill'] : undefined,
					fillAlpha: raw['fillAlpha'] !== undefined ? Number(raw['fillAlpha']) : undefined,
				};
			case 'arrow':
			case 'line': {
				const coercedPts = this.coerceArray(raw['points']);
				const points = coercedPts.length >= 2
					? coercedPts.map(p => this.toTuple2(p, [100, 140]))
					: [
						[Number(raw['x1'] ?? 80), Number(raw['y1'] ?? 140)] as const,
						[Number(raw['x2'] ?? 220), Number(raw['y2'] ?? 140)] as const,
					];
				return {
					kind,
					id,
					points,
					label: typeof raw['label'] === 'string' ? raw['label'] : undefined,
					tone: tone ?? 'ink',
					dashed: Boolean(raw['dashed']),
					curved: raw['curved'] !== undefined ? Boolean(raw['curved']) : kind === 'arrow',
					bend: raw['bend'] !== undefined ? Number(raw['bend']) : undefined,
					bidirectional: Boolean(raw['bidirectional']),
				};
			}
			case 'highlight':
				return {
					kind: 'highlight',
					id,
					x: Number(raw['x'] ?? 40),
					y: Number(raw['y'] ?? 100),
					w: Math.max(24, Number(raw['w'] ?? 140)),
					h: Math.max(20, Number(raw['h'] ?? 42)),
					tone: tone ?? 'butter',
				};
			case 'text':
				return {
					kind: 'text',
					id,
					x: Number(raw['x'] ?? 60),
					y: Number(raw['y'] ?? 120),
					text: String(raw['text'] ?? raw['label'] ?? ''),
					size: raw['size'] !== undefined ? Number(raw['size']) : undefined,
					tone: tone ?? 'ink',
					style: (raw['style'] ?? raw['role']) as 'title' | 'body' | 'mono' | 'hand' | undefined,
					anchor: raw['anchor'] as 'start' | 'middle' | 'end' | undefined,
				};
			case 'array_row': {
				const cellsArr = this.coerceArray(raw['cells']);
				const rawCells = cellsArr.length > 0 ? cellsArr : this.coerceArray(raw['values']);
				const activeIndex = raw['activeIndex'] !== undefined ? Number(raw['activeIndex']) : -1;
				const cells = rawCells.map((c, idx) => {
					if (c && typeof c === 'object') {
						const obj = c as Record<string, unknown>;
						return {
							value: String(obj['value'] ?? ''),
							index: obj['index'] !== undefined ? String(obj['index']) : String(idx),
							highlight: obj['highlight'] !== undefined ? Boolean(obj['highlight']) : idx === activeIndex,
							tone: typeof obj['tone'] === 'string' ? obj['tone'] : tone,
						};
					}
					return {
						value: String(c ?? ''),
						index: String(idx),
						highlight: idx === activeIndex,
						tone: idx === activeIndex ? (tone ?? 'butter') : undefined,
					};
				});
				return {
					kind: 'array_row',
					id,
					x: Number(raw['x'] ?? 48),
					y: Number(raw['y'] ?? 130),
					title: typeof raw['title'] === 'string' ? raw['title'] : undefined,
					cellW: raw['cellW'] !== undefined ? Number(raw['cellW']) : undefined,
					cellH: raw['cellH'] !== undefined ? Number(raw['cellH']) : undefined,
					cells,
				};
			}
			case 'graph': {
				const coercedXRange = this.coerceArray(raw['xRange']);
				const xRange = coercedXRange.length >= 2
					? this.toTuple2(coercedXRange, [-4, 4])
					: [Number(raw['xMin'] ?? -4), Number(raw['xMax'] ?? 4)] as const;
				const coercedYRange = this.coerceArray(raw['yRange']);
				const yRange = coercedYRange.length >= 2
					? this.toTuple2(coercedYRange, [-2, 6])
					: [Number(raw['yMin'] ?? -2), Number(raw['yMax'] ?? 6)] as const;
				const s1 = this.coerceArray(raw['series']) as Array<Record<string, unknown>>;
				const rawSeries = s1.length > 0 ? s1 : this.coerceArray(raw['functions']) as Array<Record<string, unknown>>;
				const series = rawSeries.map((s, idx) => ({
					label: typeof s['label'] === 'string' ? s['label'] : undefined,
					tone: typeof s['tone'] === 'string' ? s['tone'] : (idx === 0 ? 'blue' : 'coral'),
					fnExpr: typeof s['fnExpr'] === 'string' ? s['fnExpr'] : (typeof s['expr'] === 'string' ? s['expr'] : undefined),
					points: this.coerceArray(s['points']).length > 0 ? this.coerceArray(s['points']).map(p => this.toTuple2(p, [0, 0])) : undefined,
					dashed: Boolean(s['dashed']),
					shiftDx: s['shiftDx'] !== undefined ? Number(s['shiftDx']) : undefined,
					shiftDy: s['shiftDy'] !== undefined ? Number(s['shiftDy']) : undefined,
				}));
				const m1 = this.coerceArray(raw['markers']) as Array<Record<string, unknown>>;
				const rawMarkers = m1.length > 0 ? m1 : this.coerceArray(raw['dots']) as Array<Record<string, unknown>>;
				const markers = rawMarkers.map(m => ({
					x: Number(m['x'] ?? 0),
					y: Number(m['y'] ?? 0),
					label: typeof m['label'] === 'string' ? m['label'] : undefined,
					tone: typeof m['tone'] === 'string' ? m['tone'] : 'coral',
					guides: m['guides'] !== undefined ? Boolean(m['guides']) : true,
				}));
				return {
					kind: 'graph',
					id,
					x: Number(raw['x'] ?? 44),
					y: Number(raw['y'] ?? 104),
					w: Math.max(200, Number(raw['w'] ?? 520)),
					h: Math.max(150, Number(raw['h'] ?? 290)),
					xRange,
					yRange,
					xLabel: typeof raw['xLabel'] === 'string' ? raw['xLabel'] : 'x',
					yLabel: typeof raw['yLabel'] === 'string' ? raw['yLabel'] : 'y',
					grid: raw['grid'] !== undefined ? Boolean(raw['grid']) : true,
					series,
					markers: markers.length > 0 ? markers : undefined,
				};
			}
			case 'timeline': {
				const rawEvents = this.coerceArray(raw['events']) as Array<Record<string, unknown>>;
				return {
					kind: 'timeline',
					id,
					x: Number(raw['x'] ?? 40),
					y: Number(raw['y'] ?? 210),
					w: Math.max(220, Number(raw['w'] ?? 540)),
					events: rawEvents.map(ev => ({
						label: String(ev['label'] ?? 'Event'),
						caption: typeof ev['caption'] === 'string' ? ev['caption'] : undefined,
						tone: typeof ev['tone'] === 'string' ? ev['tone'] : undefined,
					})),
				};
			}
			case 'figure3d': {
				const rawParts = this.coerceArray(raw['parts']) as Array<Record<string, unknown>>;
				const validShapes = new Set(['cylinder', 'cone', 'sphere', 'box', 'torus', 'blade', 'ring']);
				const parts = rawParts.map(p => {
					const rawShape = String(p['shape'] ?? p['type'] ?? 'cylinder').toLowerCase();
					const shape = (validShapes.has(rawShape) ? rawShape : 'box') as 'cylinder' | 'cone' | 'sphere' | 'box' | 'torus' | 'blade' | 'ring';
					let sizeTuple: readonly [number, number, number];
					const rawSizeObj = this.coerceRecord(p['size'] ?? p['dimensions']);
					if (rawSizeObj) {
						const r = Number(rawSizeObj['radius'] ?? rawSizeObj['r'] ?? (rawSizeObj['diameter'] !== undefined ? Number(rawSizeObj['diameter']) * 0.5 : 0.7));
						const h = Number(rawSizeObj['height'] ?? rawSizeObj['length'] ?? rawSizeObj['width'] ?? 1.2);
						const d = Number(rawSizeObj['depth'] ?? rawSizeObj['radiusZ'] ?? r);
						sizeTuple = [r, h, d];
					} else if (this.coerceArray(p['size'] ?? p['scale'] ?? p['dimensions']).length >= 3) {
						sizeTuple = this.toTuple3(p['size'] ?? p['scale'] ?? p['dimensions'], [0.8, 1.0, 0.8]);
					} else {
						const r = Number(p['radius'] ?? p['r'] ?? (p['width'] !== undefined ? Number(p['width']) * 0.5 : 0.8));
						const h = Number(p['height'] ?? p['length'] ?? 1.2);
						const d = Number(p['depth'] ?? r);
						sizeTuple = [r, h, d];
					}
					const rawPos = p['pos'] ?? p['position'] ?? p['center'];
					const rawRot = p['rot'] ?? p['rotation'];
					return {
						name: typeof p['name'] === 'string' ? p['name'] : undefined,
						shape,
						pos: this.toTuple3(rawPos, [0, 0, 0]),
						rot: rawRot !== undefined ? this.toTuple3(rawRot, [0, 0, 0]) : undefined,
						size: sizeTuple,
						color: typeof p['color'] === 'string' ? p['color'] : (typeof p['tone'] === 'string' ? p['tone'] : undefined),
						opacity: p['opacity'] !== undefined ? Number(p['opacity']) : undefined,
						metalness: p['metalness'] !== undefined ? Number(p['metalness']) : undefined,
						label: typeof p['label'] === 'string' ? p['label'] : (typeof p['name'] === 'string' ? p['name'] : undefined),
					};
				});
				const rawArrows = this.coerceArray(raw['arrows3d']) as Array<Record<string, unknown>>;
				const arrows3d = rawArrows.map(a => ({
					from: this.toTuple3(a['from'], [-1, 0, 0]),
					to: this.toTuple3(a['to'], [1, 0, 0]),
					color: typeof a['color'] === 'string' ? a['color'] : undefined,
					label: typeof a['label'] === 'string' ? a['label'] : undefined,
				}));
				const cam = raw['camera'] as Record<string, unknown> | undefined;
				return {
					kind: 'figure3d',
					id,
					x: Number(raw['x'] ?? 50),
					y: Number(raw['y'] ?? 96),
					w: Math.max(220, Number(raw['w'] ?? 520)),
					h: Math.max(180, Number(raw['h'] ?? 320)),
					title: typeof raw['title'] === 'string' ? raw['title'] : undefined,
					autoRotate: raw['autoRotate'] !== undefined ? Boolean(raw['autoRotate']) : true,
					explode: raw['explode'] !== undefined ? Number(raw['explode']) : 0,
					camera: cam ? {
						yaw: cam['yaw'] !== undefined ? Number(cam['yaw']) : undefined,
						pitch: cam['pitch'] !== undefined ? Number(cam['pitch']) : undefined,
						zoom: cam['zoom'] !== undefined ? Number(cam['zoom']) : undefined,
					} : undefined,
					parts,
					arrows3d: arrows3d.length > 0 ? arrows3d : undefined,
				};
			}
			case 'check':
			case 'cross':
				return {
					kind,
					id,
					x: Number(raw['x'] ?? 100),
					y: Number(raw['y'] ?? 140),
					size: raw['size'] !== undefined ? Number(raw['size']) : undefined,
					tone: tone ?? (kind === 'check' ? 'leaf' : 'red'),
				};
			default:
				return undefined;
		}
	}

	private normalizeGraphicBeat(raw: Record<string, unknown>, idx: number): ILumiGraphicBeat | undefined {
		const rawMarks = this.coerceArray(raw['marks']);
		const marks = rawMarks
			.map(m => {
				const rec = this.coerceRecord(m);
				return rec ? this.normalizeGraphicMark(rec) : undefined;
			})
			.filter((m): m is ILumiGraphicMark => Boolean(m));
		if (marks.length === 0 && (raw['kind'] || raw['type'] || raw['parts'])) {
			const direct = this.normalizeGraphicMark(raw['parts'] && !raw['kind'] ? { ...raw, kind: 'figure3d' } : raw);
			if (direct) {
				marks.push(direct);
			}
		}
		const say = typeof raw['say'] === 'string' ? raw['say'].trim() : undefined;
		if (marks.length === 0 && !say) {
			return undefined;
		}
		const ptArr = this.coerceArray(raw['pointAt']);
		const pointAt = ptArr.length >= 2
			? this.toTuple2(ptArr, [320, 220])
			: undefined;
		return {
			say,
			label: typeof raw['label'] === 'string' && raw['label'].trim() ? raw['label'].trim() : `Step ${idx + 1}`,
			pointAt,
			code: this.normalizeGraphicCodeAnchor(raw['code']),
			marks,
		};
	}

	private normalizeGraphicCodeAnchor(raw: unknown): ILumiGraphicBeat['code'] | undefined {
		const rec = this.coerceRecord(raw);
		if (!rec) {
			return undefined;
		}
		const path = typeof rec['path'] === 'string' ? rec['path'].trim() : '';
		const startLine = Math.floor(Number(rec['startLine'] ?? rec['line']));
		const endLine = Math.floor(Number(rec['endLine'] ?? startLine));
		if (!path || !Number.isFinite(startLine) || startLine < 1) {
			return undefined;
		}
		return {
			path,
			startLine,
			endLine: Math.max(startLine, Number.isFinite(endLine) ? endLine : startLine),
		};
	}

	private normalizeGraphicScene(args: Record<string, unknown>): ILumiGraphicScene {
		const rawBoard = String(args['board'] ?? 'grid').toLowerCase();
		const board: 'grid' | 'dots' | 'plain' = rawBoard === 'dots' ? 'dots' : rawBoard === 'plain' ? 'plain' : 'grid';
		const rawBeats = this.coerceArray(args['beats']);
		const beats = rawBeats
			.map((b, idx) => {
				const rec = this.coerceRecord(b);
				return rec ? this.normalizeGraphicBeat(rec, idx) : undefined;
			})
			.filter((b): b is ILumiGraphicBeat => Boolean(b));
		if (beats.length === 0 && args['parts']) {
			const fallbackBeat = this.normalizeGraphicBeat({ kind: 'figure3d', parts: args['parts'], arrows3d: args['arrows3d'], label: args['title'], say: args['subtitle'] }, 0);
			if (fallbackBeat) {
				beats.push(fallbackBeat);
			}
		}
		const title = String(args['title'] ?? 'Lumi Visual Board').trim() || 'Lumi Visual Board';
		return {
			id: generateUuid(),
			title,
			heading: typeof args['heading'] === 'string' ? args['heading'] : title,
			subtitle: typeof args['subtitle'] === 'string' ? args['subtitle'] : undefined,
			board,
			width: Math.max(460, Math.min(820, Number(args['width'] ?? 640))),
			height: Math.max(320, Math.min(1200, Number(args['height'] ?? 480))),
			beats,
		};
	}

	private inferBeatPointTarget(beat: ILumiGraphicBeat, width: number, height: number): readonly [number, number] {
		if (beat.pointAt) {
			return beat.pointAt;
		}
		const first = beat.marks[0];
		if (!first) {
			return [width * 0.5, height * 0.5];
		}
		const bounds = getLumiMarkBounds(first);
		return [bounds.x + bounds.w * 0.5, bounds.y + bounds.h * 0.5];
	}

	private async playGraphicBeatsLive(
		scene: ILumiGraphicScene,
		beats: readonly ILumiGraphicBeat[],
		startBeatIndex: number,
		fromVoice: boolean,
		assistantUiMsg: ILumiUiMessage,
	): Promise<void> {
		const shouldSpeak = fromVoice || this.settings.autoSpeak;
		const sceneW = scene.width ?? 640;
		const sceneH = scene.height ?? 460;

		for (let i = 0; i < beats.length; i++) {
			if (this.generationAborted) {
				break;
			}
			const beat = beats[i];
			const beatIndex = startBeatIndex + i;
			const label = beat.label || `Step ${beatIndex + 1}`;

			if (beat.say) {
				assistantUiMsg.text += (assistantUiMsg.text ? '\n' : '') + `- **${label}**: ${beat.say}`;
				this._onDidChangeMessages.fire();
			}

			this._onDidGraphicCommand.fire({ type: 'draw_beat', sceneId: scene.id, beatIndex, beat });
			await new Promise(resolve => mainWindow.setTimeout(resolve, 260));
			if (this.generationAborted) {
				break;
			}

			const [gx, gy] = this.inferBeatPointTarget(beat, sceneW, sceneH);
			const target: ILumiPointTarget = beat.code
				? {
					kind: 'code',
					path: beat.code.path,
					line: beat.code.startLine,
					endLine: beat.code.endLine,
					label,
					bubbleText: `${beatIndex + 1}/${scene.beats.length} · ${label}`,
					keepHighlight: true,
				}
				: {
					kind: 'graphic',
					label,
					graphicBeatIndex: beatIndex,
					graphicX: gx,
					graphicY: gy,
					screenshotWidth: sceneW,
					screenshotHeight: sceneH,
					bubbleText: `${beatIndex + 1}/${scene.beats.length} · ${label}`,
					keepHighlight: true,
				};
			assistantUiMsg.pointTarget = target;
			this._onDidRequestPoint.fire(target);

			await new Promise(resolve => mainWindow.setTimeout(resolve, 320));
			if (this.generationAborted) {
				break;
			}

			const beatSay = beat.say;
			if (shouldSpeak && beatSay && this.settings.ttsProvider !== 'off') {
				await this.speakText(beatSay, { keepCursorAtTarget: true });
			} else if (beatSay) {
				this._onDidChangeResponseBubble.fire(beatSay);
				await new Promise(resolve => mainWindow.setTimeout(resolve, Math.min(2600, Math.max(950, beatSay.length * 32))));
			} else {
				await new Promise(resolve => mainWindow.setTimeout(resolve, 850));
			}
		}

		this.setVoiceState('idle');
		this._onDidRequestPoint.fire({
			kind: 'ui',
			uiTarget: 'editor',
			label: '',
			returnToCursor: true,
		});
		this.responseBubbleClearTimer = mainWindow.setTimeout(() => {
			this.responseBubbleClearTimer = undefined;
			this._onDidChangeResponseBubble.fire(undefined);
		}, 2200);
	}
}
