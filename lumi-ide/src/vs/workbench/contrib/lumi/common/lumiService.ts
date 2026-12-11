/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../base/common/event.js';
import { URI } from '../../../../base/common/uri.js';
import { ILumiEnvKeyStatus } from '../../../../platform/lumi/common/lumi.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import {
	LumiVoiceState,
	ILumiGraphicCommand,
	ILumiGraphicScene,
	ILumiPointTarget,
	ILumiSettings,
	ILumiUiMessage,
} from './lumiTypes.js';

export type LumiSecretKeyName =
	| 'geminiApiKey'
	| 'groqApiKey'
	| 'openrouterApiKey'
	| 'cerebrasApiKey'
	| 'sambanovaApiKey'
	| 'nvidiaApiKey'
	| 'mistralApiKey'
	| 'huggingfaceApiKey'
	| 'cohereApiKey'
	| 'cloudflareApiKey'
	| 'cloudflareAccountId'
	| 'pollinationsApiKey'
	| 'anthropicApiKey'
	| 'openaiApiKey'
	| 'deepgramApiKey'
	| 'deepgramVoiceModel'
	| 'assemblyaiApiKey'
	| 'elevenlabsApiKey'
	| 'elevenlabsVoiceId'
	| 'lumiWorkerUrl';

export const ILumiService = createDecorator<ILumiService>('lumiService');

/** Why this level, the team view, the next hint, and complete-and-merge (with its spoken diff audit). */
export type LumiCoachAction = 'why' | 'team' | 'hint' | 'merge' | 'defer';

export interface ILumiService {
	readonly _serviceBrand: undefined;

	readonly onDidChangeMessages: Event<void>;
	readonly onDidChangeVoiceState: Event<LumiVoiceState>;
	readonly onDidChangeAudioLevel: Event<number>;
	readonly onDidChangeSettings: Event<ILumiSettings>;
	readonly onDidRequestPoint: Event<ILumiPointTarget>;
	readonly onDidChangeResponseBubble: Event<string | undefined>;
	readonly onDidRequestReplayIntro: Event<void>;
	readonly onDidGraphicCommand: Event<ILumiGraphicCommand>;

	readonly isGenerating: boolean;

	getMessages(): readonly ILumiUiMessage[];
	getVoiceState(): LumiVoiceState;
	getSettings(): ILumiSettings;
	getEnvKeyStatus(): Promise<ILumiEnvKeyStatus>;
	getSecretKeyStatus(): Promise<Record<LumiSecretKeyName, boolean>>;
	getSecretKeyPreview(keyName: LumiSecretKeyName): Promise<string | undefined>;
	setSecretKey(keyName: LumiSecretKeyName, value: string): Promise<void>;
	updateSettings(patch: Partial<ILumiSettings>): void;

	sendMessage(prompt: string, options?: { fromVoice?: boolean; attachScreenshot?: boolean; extraContext?: string }): Promise<void>;
	stopGeneration(): Promise<void>;
	clearChat(): void;

	explainActiveSelection(): Promise<void>;
	explainActiveFile(): Promise<void>;
	explainDiagnostics(): Promise<void>;

	openFile(pathOrUri: string | URI, line?: number, column?: number): Promise<void>;
	viewEditDiff(editId: string): Promise<void>;
	revertEdit(editId: string): Promise<void>;
	acceptEdit(editId: string): void;
	pointAt(target: ILumiPointTarget): void;
	/** Lumi Coach, told on the whiteboard and by voice (the same as saying it to Lumi). */
	runCoachAction(action: LumiCoachAction): Promise<void>;
	openGraphicScene(scene: ILumiGraphicScene): void;

	toggleVoiceCapture(): Promise<void>;
	startVoiceCapture(): Promise<void>;
	stopVoiceCaptureAndSubmit(): Promise<void>;
	speakText(text: string): Promise<void>;
	stopSpeaking(): Promise<void>;
	replayIntro(): void;
}
