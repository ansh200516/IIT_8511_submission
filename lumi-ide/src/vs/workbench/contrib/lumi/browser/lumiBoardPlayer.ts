/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../../../base/browser/window.js';
import { estimateSpokenSeconds, naturalMarkTiming, paceMarksToSpeech } from '../common/lumiBoardPacer.js';
import { ILumiGraphicBeat, ILumiGraphicCodeAnchor, ILumiGraphicCommand, ILumiGraphicMark } from '../common/lumiTypes.js';

/** What the player needs from the service that owns the voice and the board. */
export interface ILumiBoardPlayerHost {
	/** Whether lines are spoken aloud (otherwise the caption is paced for reading). */
	readonly speak: boolean;
	fireGraphic(command: ILumiGraphicCommand): void;
	/** Underlines the source lines a beat is about; undefined clears the underline. */
	underlineCode(anchor: ILumiGraphicCodeAnchor | undefined): void;
	/** Speech for a line, made ahead of time. Undefined when no audio can be had in advance. */
	prepareSpeech(text: string): Promise<AudioBuffer | undefined>;
	playSpeech(audio: AudioBuffer): Promise<void>;
	/** Speaks a line with whatever voice works right now; resolves when it has been said. */
	speakLive(text: string): Promise<void>;
	beatStarted(beat: ILumiGraphicBeat, beatIndex: number): void;
}

interface IQueuedBeat {
	readonly beat: ILumiGraphicBeat;
	speech?: Promise<AudioBuffer | undefined>;
}

/** How many lines ahead of the one being told have their speech made in advance. */
const SPEECH_LOOKAHEAD = 2;

/**
 * Tells a whiteboard explanation: one beat after another, each line spoken while its marks are
 * drawn across it.
 *
 * Beats can keep arriving while earlier ones are being told (the model is still writing). The
 * speech of the next lines is made while the current one plays, so one line follows the other
 * without a gap, and each line's exact length is known before its first stroke is drawn.
 */
export class LumiBoardPlayer {
	private readonly queue: IQueuedBeat[] = [];
	private readonly pendingSleeps = new Set<() => void>();
	private cursor = 0;
	private ended = false;
	private cancelled = false;
	private wake: (() => void) | undefined;
	private waitingText: string | undefined;

	/** Resolves when every beat has been told, or the telling was cancelled. */
	readonly done: Promise<void>;

	constructor(
		private readonly sceneId: string,
		private readonly host: ILumiBoardPlayerHost,
		/** Known up front for a replay; unknown while the model is still writing. */
		private readonly totalBeats?: number,
	) {
		this.done = this.run();
	}

	get isCancelled(): boolean {
		return this.cancelled;
	}

	/** Beats whose telling has started. */
	get toldBeats(): number {
		return Math.min(this.queue.length, this.cursor + 1);
	}

	/** What the board says while it waits for the next beat. */
	setWaitingText(text: string): void {
		this.waitingText = text;
	}

	/** Marks drawn right away, outside any spoken line (the title block). */
	drawNow(marks: readonly ILumiGraphicMark[]): void {
		if (!this.cancelled && marks.length > 0) {
			this.host.fireGraphic({ type: 'draw_marks', sceneId: this.sceneId, beatIndex: -1, markIndex: 0, marks, pace: 1, follow: false });
		}
	}

	enqueue(beat: ILumiGraphicBeat): void {
		if (this.cancelled || this.ended) {
			return;
		}
		this.queue.push({ beat });
		this.prefetchSpeech();
		this.wake?.();
	}

	/** No more beats will come. */
	end(): void {
		this.ended = true;
		this.wake?.();
	}

	cancel(): void {
		this.cancelled = true;
		this.wake?.();
		for (const resolve of [...this.pendingSleeps]) {
			resolve();
		}
	}

	private sleep(ms: number): Promise<void> {
		if (this.cancelled || ms <= 0) {
			return Promise.resolve();
		}
		return new Promise<void>(resolve => {
			const finish = () => {
				mainWindow.clearTimeout(timer);
				this.pendingSleeps.delete(finish);
				resolve();
			};
			const timer = mainWindow.setTimeout(finish, ms);
			this.pendingSleeps.add(finish);
		});
	}

	private prefetchSpeech(): void {
		if (!this.host.speak) {
			return;
		}
		const upTo = Math.min(this.queue.length, this.cursor + 1 + SPEECH_LOOKAHEAD);
		for (let i = this.cursor; i < upTo; i++) {
			const item = this.queue[i];
			if (!item.speech && item.beat.say) {
				item.speech = this.host.prepareSpeech(item.beat.say).catch(() => undefined);
			}
		}
	}

	private async run(): Promise<void> {
		// Let the constructor return before anything is fired
		await Promise.resolve();
		while (!this.cancelled) {
			const item = this.queue[this.cursor];
			if (!item) {
				if (this.ended) {
					break;
				}
				this.host.fireGraphic({ type: 'thinking', sceneId: this.sceneId, active: true, text: this.waitingText });
				await new Promise<void>(resolve => { this.wake = resolve; });
				this.wake = undefined;
				continue;
			}
			this.prefetchSpeech();
			await this.tellBeat(item, this.cursor);
			this.cursor++;
		}
		this.host.fireGraphic({ type: 'thinking', sceneId: this.sceneId, active: false });
	}

	private async tellBeat(item: IQueuedBeat, beatIndex: number): Promise<void> {
		const { beat } = item;
		const marks = beat.marks;
		const timings = marks.map(naturalMarkTiming);
		const speaks = this.host.speak && Boolean(beat.say);

		let audio: AudioBuffer | undefined;
		if (speaks && item.speech) {
			audio = await item.speech;
			if (this.cancelled) {
				return;
			}
		}

		// How long the line lasts: measured when there is audio, estimated otherwise
		// (a little quicker for the system voice, slower when the caption is only read)
		const spokenSeconds = audio
			? audio.duration
			: beat.say
				? estimateSpokenSeconds(beat.say, speaks ? 3.2 : 3.6)
				: timings.reduce((sum, timing) => sum + timing.advance, 0) + 0.6;
		const paced = paceMarksToSpeech(timings, spokenSeconds);

		this.host.fireGraphic({ type: 'begin_beat', sceneId: this.sceneId, beatIndex, totalBeats: this.totalBeats, beat });
		this.host.beatStarted(beat, beatIndex);
		this.host.underlineCode(beat.code);

		const startedAt = performance.now();
		const elapsed = () => performance.now() - startedAt;
		const speech = audio
			? this.host.playSpeech(audio)
			: speaks
				? this.host.speakLive(beat.say!)
				: this.sleep(spokenSeconds * 1000);
		// A failed voice never stops the drawing
		const spoken = speech.catch(() => undefined);

		for (let i = 0; i < marks.length; i++) {
			await this.sleep(paced[i].startAt * 1000 - elapsed());
			if (this.cancelled) {
				return;
			}
			this.host.fireGraphic({ type: 'draw_marks', sceneId: this.sceneId, beatIndex, markIndex: i, marks: [marks[i]], pace: paced[i].pace, follow: true });
		}

		await spoken;
		if (this.cancelled) {
			return;
		}
		// The last stroke finishes, then a breath before the next line
		if (paced.length > 0) {
			const last = paced.length - 1;
			await this.sleep((paced[last].startAt + timings[last].duration * paced[last].pace) * 1000 - elapsed());
		}
		await this.sleep(240);
	}
}
