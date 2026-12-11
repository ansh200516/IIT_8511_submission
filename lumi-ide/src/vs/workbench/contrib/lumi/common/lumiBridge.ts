/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../base/common/event.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import {
	ILumiChatStreamRequest,
	ILumiCommandRequest,
	ILumiCommandResult,
	ILumiEnvKeyStatus,
	ILumiStreamEvent,
	ILumiSynthesizeRequest,
	ILumiSynthesizeResult,
	ILumiTranscribeRequest,
} from '../../../../platform/lumi/common/lumi.js';

export interface ILumiScreenshot {
	readonly base64Data: string;
	readonly mimeType: string;
	readonly width: number;
	readonly height: number;
}

export const ILumiBridgeService = createDecorator<ILumiBridgeService>('lumiBridgeService');

export interface ILumiBridgeService {
	readonly _serviceBrand: undefined;

	readonly onDidStreamEvent: Event<ILumiStreamEvent>;

	getEnvKeyStatus(): Promise<ILumiEnvKeyStatus>;
	startChatStream(request: ILumiChatStreamRequest): Promise<void>;
	cancelChatStream(requestId: string): Promise<void>;
	transcribeAudio(request: ILumiTranscribeRequest): Promise<string>;
	synthesizeSpeech(request: ILumiSynthesizeRequest): Promise<ILumiSynthesizeResult>;
	stopSpeech(): Promise<void>;
	runCommand(request: ILumiCommandRequest): Promise<ILumiCommandResult>;
	captureIdeWindowScreenshot(): Promise<ILumiScreenshot | undefined>;
}
