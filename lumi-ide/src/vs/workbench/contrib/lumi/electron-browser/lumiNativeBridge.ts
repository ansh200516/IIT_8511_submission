/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../../../base/browser/window.js';
import { encodeBase64 } from '../../../../base/common/buffer.js';
import { Event } from '../../../../base/common/event.js';
import { readImageDimensions } from '../../../../base/common/image.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { ProxyChannel } from '../../../../base/parts/ipc/common/ipc.js';
import {
	LUMI_CHANNEL_NAME,
	ILumiChatStreamRequest,
	ILumiCommandRequest,
	ILumiCommandResult,
	ILumiEnvKeyStatus,
	ILumiMainService,
	ILumiStreamEvent,
	ILumiSynthesizeRequest,
	ILumiSynthesizeResult,
	ILumiTranscribeRequest,
} from '../../../../platform/lumi/common/lumi.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';
import { INativeHostService } from '../../../../platform/native/common/native.js';
import { ILumiBridgeService, ILumiScreenshot } from '../common/lumiBridge.js';

export class LumiNativeBridgeService extends Disposable implements ILumiBridgeService {
	declare readonly _serviceBrand: undefined;

	private readonly proxy: ILumiMainService;
	readonly onDidStreamEvent: Event<ILumiStreamEvent>;

	constructor(
		@IMainProcessService mainProcessService: IMainProcessService,
		@INativeHostService private readonly nativeHostService: INativeHostService,
	) {
		super();
		const channel = mainProcessService.getChannel(LUMI_CHANNEL_NAME);
		this.proxy = ProxyChannel.toService<ILumiMainService>(channel);
		this.onDidStreamEvent = this.proxy.onDidStreamEvent;
	}

	getEnvKeyStatus(): Promise<ILumiEnvKeyStatus> {
		return this.proxy.getEnvKeyStatus();
	}

	startChatStream(request: ILumiChatStreamRequest): Promise<void> {
		return this.proxy.startChatStream(request);
	}

	cancelChatStream(requestId: string): Promise<void> {
		return this.proxy.cancelChatStream(requestId);
	}

	transcribeAudio(request: ILumiTranscribeRequest): Promise<string> {
		return this.proxy.transcribeAudio(request);
	}

	synthesizeSpeech(request: ILumiSynthesizeRequest): Promise<ILumiSynthesizeResult> {
		return this.proxy.synthesizeSpeech(request);
	}

	stopSpeech(): Promise<void> {
		return this.proxy.stopSpeech();
	}

	runCommand(request: ILumiCommandRequest): Promise<ILumiCommandResult> {
		return this.proxy.runCommand(request);
	}

	async captureIdeWindowScreenshot(): Promise<ILumiScreenshot | undefined> {
		const buffer = await this.nativeHostService.getScreenshot(undefined, {
			targetWindowId: mainWindow.vscodeWindowId,
		});
		if (!buffer) {
			return undefined;
		}
		const dimensions = readImageDimensions(buffer);
		const origWidth = dimensions?.width || Math.round(mainWindow.innerWidth * mainWindow.devicePixelRatio);
		const origHeight = dimensions?.height || Math.round(mainWindow.innerHeight * mainWindow.devicePixelRatio);

		// Downscale Retina screenshots to max 1024px wide so vision upload & encoding stay fast
		const maxDim = 1024;
		if (origWidth > maxDim) {
			try {
				const rawBytes = new Uint8Array(buffer.buffer.byteLength);
				rawBytes.set(buffer.buffer);
				const blob = new Blob([rawBytes], { type: 'image/jpeg' });
				const bitmap = await mainWindow.createImageBitmap(blob);
				const scale = maxDim / bitmap.width;
				const targetWidth = maxDim;
				const targetHeight = Math.max(1, Math.round(bitmap.height * scale));
				const canvas = mainWindow.document.createElement('canvas');
				canvas.width = targetWidth;
				canvas.height = targetHeight;
				const ctx = canvas.getContext('2d');
				if (ctx) {
					ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
					bitmap.close();
					const resizedBlob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.72));
					if (resizedBlob) {
						const arr = new Uint8Array(await resizedBlob.arrayBuffer());
						let binary = '';
						const chunkSize = 0x8000;
						for (let i = 0; i < arr.length; i += chunkSize) {
							binary += String.fromCharCode(...arr.subarray(i, i + chunkSize));
						}
						return {
							base64Data: mainWindow.btoa(binary),
							mimeType: 'image/jpeg',
							width: targetWidth,
							height: targetHeight,
						};
					}
				} else {
					bitmap.close();
				}
			} catch {
				// Fall back to original buffer if canvas resize fails
			}
		}

		return {
			base64Data: encodeBase64(buffer),
			mimeType: 'image/jpeg',
			width: origWidth,
			height: origHeight,
		};
	}
}

registerSingleton(ILumiBridgeService, LumiNativeBridgeService, InstantiationType.Delayed);
