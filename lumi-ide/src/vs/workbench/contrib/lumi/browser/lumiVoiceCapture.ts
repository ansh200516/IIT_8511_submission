/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../../../base/browser/window.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';

export interface ILumiRecordedAudio {
	readonly audioBase64: string;
	readonly mimeType: string;
	readonly durationMs: number;
}

export class LumiVoiceAudioController extends Disposable {

	private readonly _onDidChangeAudioLevel = this._register(new Emitter<number>());
	readonly onDidChangeAudioLevel: Event<number> = this._onDidChangeAudioLevel.event;

	private mediaStream: MediaStream | undefined;
	private mediaRecorder: MediaRecorder | undefined;
	private audioChunks: Blob[] = [];
	private recordStartTime = 0;
	private captureGeneration = 0;
	private isStartingCapture = false;
	private isCapturing = false;
	private cancelledDuringStart = false;

	private analyserCtx: AudioContext | undefined;
	private analyserNode: AnalyserNode | undefined;
	private meterRafId: number | undefined;

	private playbackCtx: AudioContext | undefined;
	private playbackSource: AudioBufferSourceNode | undefined;
	private isPlayingWebAudio = false;

	async startRecording(): Promise<boolean> {
		if (this.isCapturing || this.isStartingCapture) {
			return false;
		}

		const gen = ++this.captureGeneration;
		this.isStartingCapture = true;
		this.cancelledDuringStart = false;
		this.audioChunks = [];

		try {
			const stream = await mainWindow.navigator.mediaDevices.getUserMedia({
				audio: {
					echoCancellation: true,
					noiseSuppression: true,
					autoGainControl: true,
				},
				video: false,
			});

			if (this.cancelledDuringStart || gen !== this.captureGeneration || this._store.isDisposed) {
				this.stopStreamTracks(stream);
				this.isStartingCapture = false;
				return false;
			}

			this.mediaStream = stream;
			this.startAudioMeter(stream);

			const preferredMimeTypes = [
				'audio/webm;codecs=opus',
				'audio/webm',
				'audio/mp4',
			];
			const chosenMimeType = preferredMimeTypes.find(type => MediaRecorder.isTypeSupported(type));
			const recorder = chosenMimeType
				? new MediaRecorder(stream, { mimeType: chosenMimeType })
				: new MediaRecorder(stream);

			this.mediaRecorder = recorder;
			recorder.ondataavailable = (event) => {
				if (event.data && event.data.size > 0) {
					this.audioChunks.push(event.data);
				}
			};

			this.recordStartTime = Date.now();
			recorder.start(100);
			this.isStartingCapture = false;
			this.isCapturing = true;
			return true;
		} catch (error) {
			this.isStartingCapture = false;
			this.isCapturing = false;
			throw error;
		}
	}

	async stopRecording(): Promise<ILumiRecordedAudio | undefined> {
		if (this.isStartingCapture) {
			this.cancelledDuringStart = true;
			this.isStartingCapture = false;
			return undefined;
		}

		const recorder = this.mediaRecorder;
		if (!this.isCapturing || !recorder) {
			this.cleanupCaptureResources();
			return undefined;
		}

		this.isCapturing = false;
		const durationMs = Date.now() - this.recordStartTime;

		const blob = await new Promise<Blob>((resolve) => {
			if (recorder.state === 'inactive') {
				resolve(new Blob(this.audioChunks, { type: recorder.mimeType || 'audio/webm' }));
				return;
			}
			recorder.onstop = () => {
				resolve(new Blob(this.audioChunks, { type: recorder.mimeType || 'audio/webm' }));
			};
			try {
				recorder.stop();
			} catch {
				resolve(new Blob(this.audioChunks, { type: recorder.mimeType || 'audio/webm' }));
			}
		});

		this.cleanupCaptureResources();

		if (durationMs < 180 || blob.size < 256) {
			return undefined;
		}

		const arrayBuffer = await blob.arrayBuffer();
		const audioBase64 = this.arrayBufferToBase64(arrayBuffer);
		return {
			audioBase64,
			mimeType: (blob.type || 'audio/webm').split(';')[0],
			durationMs,
		};
	}

	cancelRecording(): void {
		this.captureGeneration++;
		if (this.isStartingCapture) {
			this.cancelledDuringStart = true;
			this.isStartingCapture = false;
		}
		if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
			try {
				this.mediaRecorder.stop();
			} catch {
				// ignore
			}
		}
		this.isCapturing = false;
		this.cleanupCaptureResources();
	}

	async playBase64Audio(audioBase64: string): Promise<void> {
		this.stopPlayback();
		const audioBuffer = await this.decodeBase64Audio(audioBase64);
		await this.playAudioBuffer(audioBuffer);
	}

	/**
	 * Decodes speech without playing it. A line decoded ahead of time has a known length, so
	 * the whiteboard can pace its drawing to it and start it the instant the line before ends.
	 */
	async decodeBase64Audio(audioBase64: string): Promise<AudioBuffer> {
		const binary = mainWindow.atob(audioBase64);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) {
			bytes[i] = binary.charCodeAt(i);
		}

		if (!this.playbackCtx) {
			this.playbackCtx = new mainWindow.AudioContext();
		}
		return this.playbackCtx.decodeAudioData(bytes.buffer.slice(0));
	}

	/** Plays decoded speech; resolves when it has been heard to the end or was stopped. */
	async playAudioBuffer(audioBuffer: AudioBuffer): Promise<void> {
		this.stopPlayback();
		if (!this.playbackCtx) {
			this.playbackCtx = new mainWindow.AudioContext();
		}
		if (this.playbackCtx.state === 'suspended') {
			await this.playbackCtx.resume().catch(() => { });
		}

		const source = this.playbackCtx.createBufferSource();
		source.buffer = audioBuffer;
		source.connect(this.playbackCtx.destination);
		this.playbackSource = source;
		this.isPlayingWebAudio = true;

		await new Promise<void>((resolve) => {
			source.onended = () => {
				if (this.playbackSource === source) {
					this.playbackSource = undefined;
					this.isPlayingWebAudio = false;
				}
				resolve();
			};
			source.start(0);
		});
	}

	speakWithWebSpeechFallback(text: string): Promise<void> {
		this.stopPlayback();
		if (!('speechSynthesis' in mainWindow)) {
			return Promise.resolve();
		}
		return new Promise<void>((resolve) => {
			try {
				mainWindow.speechSynthesis.cancel();
				const utterance = new SpeechSynthesisUtterance(text);
				utterance.rate = 1.05;
				utterance.onend = () => resolve();
				utterance.onerror = () => resolve();
				mainWindow.speechSynthesis.speak(utterance);
			} catch {
				resolve();
			}
		});
	}

	stopPlayback(): void {
		if (this.playbackSource) {
			try {
				this.playbackSource.stop();
			} catch {
				// ignore
			}
			this.playbackSource = undefined;
		}
		this.isPlayingWebAudio = false;
		if ('speechSynthesis' in mainWindow) {
			try {
				mainWindow.speechSynthesis.cancel();
			} catch {
				// ignore
			}
		}
	}

	get isPlaying(): boolean {
		return this.isPlayingWebAudio;
	}

	private startAudioMeter(stream: MediaStream): void {
		this.stopAudioMeter();
		try {
			const ctx = new mainWindow.AudioContext();
			const source = ctx.createMediaStreamSource(stream);
			const analyser = ctx.createAnalyser();
			analyser.fftSize = 256;
			source.connect(analyser);
			this.analyserCtx = ctx;
			this.analyserNode = analyser;

			const data = new Uint8Array(analyser.fftSize);
			const tick = () => {
				if (!this.analyserNode || !this.isCapturing) {
					return;
				}
				this.analyserNode.getByteTimeDomainData(data);
				let sumSquares = 0;
				for (let i = 0; i < data.length; i++) {
					const centered = (data[i] - 128) / 128;
					sumSquares += centered * centered;
				}
				const rms = Math.sqrt(sumSquares / data.length);
				this._onDidChangeAudioLevel.fire(Math.min(1, rms * 2.5));
				this.meterRafId = mainWindow.requestAnimationFrame(tick);
			};
			this.meterRafId = mainWindow.requestAnimationFrame(tick);
		} catch {
			// Ignore meter failure if audio context restricted
		}
	}

	private stopAudioMeter(): void {
		if (this.meterRafId !== undefined) {
			mainWindow.cancelAnimationFrame(this.meterRafId);
			this.meterRafId = undefined;
		}
		this.analyserNode = undefined;
		if (this.analyserCtx) {
			void this.analyserCtx.close().catch(() => { });
			this.analyserCtx = undefined;
		}
		this._onDidChangeAudioLevel.fire(0);
	}

	private cleanupCaptureResources(): void {
		this.stopAudioMeter();
		if (this.mediaStream) {
			this.stopStreamTracks(this.mediaStream);
			this.mediaStream = undefined;
		}
		this.mediaRecorder = undefined;
		this.audioChunks = [];
	}

	private stopStreamTracks(stream: MediaStream): void {
		for (const track of stream.getTracks()) {
			try {
				track.stop();
			} catch {
				// ignore
			}
		}
	}

	private arrayBufferToBase64(buffer: ArrayBuffer): string {
		const bytes = new Uint8Array(buffer);
		let binary = '';
		const chunkSize = 0x8000;
		for (let i = 0; i < bytes.length; i += chunkSize) {
			const slice = bytes.subarray(i, i + chunkSize);
			binary += String.fromCharCode(...slice);
		}
		return mainWindow.btoa(binary);
	}

	override dispose(): void {
		this.cancelRecording();
		this.stopPlayback();
		if (this.playbackCtx) {
			void this.playbackCtx.close().catch(() => { });
			this.playbackCtx = undefined;
		}
		super.dispose();
	}
}
