/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../base/common/event.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';

export const LUMI_CHANNEL_NAME = 'lumi';

export type LumiProviderId =
	| 'auto'
	| 'groq'
	| 'openrouter'
	| 'gemini'
	| 'cerebras'
	| 'sambanova'
	| 'nvidia'
	| 'mistral'
	| 'huggingface'
	| 'cohere'
	| 'cloudflare'
	| 'pollinations'
	| 'anthropic'
	| 'openai';
export type LumiSttProviderId = 'auto' | 'gemini' | 'deepgram' | 'groq' | 'assemblyai' | 'openai';
export type LumiTtsProviderId = 'deepgram' | 'elevenlabs' | 'system' | 'off';

export interface ILumiEnvKeyStatus {
	readonly gemini: boolean;
	readonly groq: boolean;
	readonly openrouter: boolean;
	readonly cerebras: boolean;
	readonly sambanova: boolean;
	readonly nvidia: boolean;
	readonly mistral: boolean;
	readonly huggingface: boolean;
	readonly cohere: boolean;
	readonly cloudflare: boolean;
	readonly pollinations: boolean;
	readonly anthropic: boolean;
	readonly openai: boolean;
	readonly deepgram: boolean;
	readonly assemblyai: boolean;
	readonly elevenlabs: boolean;
	readonly elevenLabsVoiceId?: string;
}

export interface ILumiApiCredentials {
	readonly geminiApiKey?: string;
	readonly groqApiKey?: string;
	readonly openrouterApiKey?: string;
	readonly cerebrasApiKey?: string;
	readonly sambanovaApiKey?: string;
	readonly nvidiaApiKey?: string;
	readonly mistralApiKey?: string;
	readonly huggingfaceApiKey?: string;
	readonly cohereApiKey?: string;
	readonly cloudflareApiKey?: string;
	readonly cloudflareAccountId?: string;
	readonly pollinationsApiKey?: string;
	readonly anthropicApiKey?: string;
	readonly openaiApiKey?: string;
	readonly deepgramApiKey?: string;
	readonly deepgramVoiceModel?: string;
	readonly assemblyaiApiKey?: string;
	readonly elevenlabsApiKey?: string;
	readonly elevenlabsVoiceId?: string;
	readonly lumiWorkerUrl?: string;
}

export interface ILumiToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
}

export type ILumiChatMessagePart =
	| { readonly type: 'text'; readonly text: string }
	| { readonly type: 'image'; readonly mimeType: string; readonly base64Data: string; readonly label?: string }
	| { readonly type: 'tool_call'; readonly id: string; readonly name: string; readonly args: Record<string, unknown>; readonly thoughtSignature?: string }
	| { readonly type: 'tool_result'; readonly id: string; readonly name: string; readonly result: string; readonly isError?: boolean };

export interface ILumiChatMessage {
	readonly role: 'user' | 'assistant' | 'tool';
	readonly parts: readonly ILumiChatMessagePart[];
}

export interface ILumiChatStreamRequest {
	readonly requestId: string;
	readonly provider: LumiProviderId;
	readonly model: string;
	/**
	 * The answer is narrated live as it streams (a whiteboard explanation): in the free pool, try
	 * the models that write well AND start answering soonest first.
	 */
	readonly forLiveNarration?: boolean;
	readonly systemPrompt: string;
	readonly messages: readonly ILumiChatMessage[];
	readonly tools: readonly ILumiToolDefinition[];
	readonly credentials?: ILumiApiCredentials;
	readonly maxTokens?: number;
}

export interface ILumiToolCallPayload {
	readonly id: string;
	readonly name: string;
	readonly args: Record<string, unknown>;
	readonly thoughtSignature?: string;
}

export type ILumiStreamEvent =
	| { readonly requestId: string; readonly type: 'text_delta'; readonly delta: string }
	| { readonly requestId: string; readonly type: 'retry_reset'; readonly providerLabel: string }
	| { readonly requestId: string; readonly type: 'tool_calls'; readonly toolCalls: readonly ILumiToolCallPayload[] }
	| { readonly requestId: string; readonly type: 'done'; readonly fullText: string; readonly providerLabel?: string }
	| { readonly requestId: string; readonly type: 'error'; readonly message: string };

export interface ILumiTranscribeRequest {
	readonly provider: LumiSttProviderId;
	readonly audioBase64: string;
	readonly mimeType: string;
	readonly credentials?: ILumiApiCredentials;
	readonly keyterms?: readonly string[];
	readonly contextSummary?: string;
}

export interface ILumiSynthesizeRequest {
	readonly provider: LumiTtsProviderId;
	readonly text: string;
	readonly credentials?: ILumiApiCredentials;
	/**
	 * The audio is wanted ahead of time, to be played later: nothing that is speaking now is
	 * stopped, and when no provider returns audio the result is empty instead of the system
	 * voice speaking right away.
	 */
	readonly prefetch?: boolean;
}

export interface ILumiSynthesizeResult {
	readonly audioBase64?: string;
	readonly mimeType?: string;
	readonly spokenBySystem?: boolean;
}

export interface ILumiCommandRequest {
	readonly command: string;
	readonly cwd: string;
	readonly timeoutMs?: number;
}

export interface ILumiCommandResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
}

export const ILumiMainService = createDecorator<ILumiMainService>('lumiMainService');

export interface ILumiMainService {
	readonly _serviceBrand: undefined;

	readonly onDidStreamEvent: Event<ILumiStreamEvent>;

	getEnvKeyStatus(): Promise<ILumiEnvKeyStatus>;
	startChatStream(request: ILumiChatStreamRequest): Promise<void>;
	cancelChatStream(requestId: string): Promise<void>;
	transcribeAudio(request: ILumiTranscribeRequest): Promise<string>;
	synthesizeSpeech(request: ILumiSynthesizeRequest): Promise<ILumiSynthesizeResult>;
	stopSpeech(): Promise<void>;
	runCommand(request: ILumiCommandRequest): Promise<ILumiCommandResult>;
}
