/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ILumiGraphicMark } from './lumiTypes.js';

/**
 * Pacing the pen to the voice.
 *
 * Every mark has a natural time: how long a hand would take to draw it, and how soon after it
 * starts the next mark may begin. A spoken line owns the marks of its beat. They are released
 * while the line is heard and spread across it: a crowded line hurries its strokes so the
 * drawing still ends with the words, a sparse one slows the pen a little and lets the gaps
 * between marks grow instead of dumping everything at once and leaving the voice to talk over
 * a finished picture.
 */

export interface ILumiMarkTiming {
	/** Seconds the pen spends on the mark at natural speed. */
	readonly duration: number;
	/** Seconds after the mark starts before the next one may start. */
	readonly advance: number;
}

export interface ILumiPacedMark {
	/** Seconds after the line starts being spoken. */
	readonly startAt: number;
	/** Multiplier on the mark's natural drawing time (below 1 is faster). */
	readonly pace: number;
}

/** Board units the pen covers in a second, and the shortest and longest a single stroke may take. */
const PEN_SPEED = 600;
const STROKE_MIN = 0.14;
const STROKE_MAX = 0.7;

/** Within a group, how much of a mark's advance passes before the next part starts. */
export const GROUP_STAGGER = 0.55;

const strokeSeconds = (length: number) => Math.max(STROKE_MIN, Math.min(STROKE_MAX, length / PEN_SPEED));
const writeSeconds = (text: string | undefined) => (text ? 0.3 + Math.min(70, text.length) * 0.014 : 0);

function polylineLength(points: ReadonlyArray<readonly [number, number]>): number {
	let length = 0;
	for (let i = 1; i < points.length; i++) {
		length += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
	}
	return length;
}

/** How long a mark takes to draw by hand. */
export function naturalMarkTiming(mark: ILumiGraphicMark): ILumiMarkTiming {
	let duration: number;
	switch (mark.kind) {
		case 'box':
			duration = strokeSeconds(2 * (mark.w + mark.h)) + writeSeconds(mark.label) * 0.8 + writeSeconds(mark.sublabel) * 0.5;
			break;
		case 'circle':
			duration = strokeSeconds(Math.PI * ((mark.rx ?? mark.r) + (mark.ry ?? mark.r))) + writeSeconds(mark.label) * 0.6;
			break;
		case 'arrow':
			duration = strokeSeconds(polylineLength(mark.points)) + 0.16;
			break;
		case 'line':
			duration = strokeSeconds(polylineLength(mark.points));
			break;
		case 'text':
			duration = 0.1 + writeSeconds(mark.text);
			break;
		case 'sticky':
			duration = 0.35 + writeSeconds(mark.text) * 0.6;
			break;
		case 'pill':
			duration = 0.28;
			break;
		case 'highlight':
			duration = 0.35;
			break;
		case 'dot':
			return { duration: 0.2, advance: 0.07 };
		case 'check':
			duration = 0.25;
			break;
		case 'cross':
			duration = 0.36;
			break;
		case 'array_row':
			duration = 0.35 + mark.cells.length * 0.07;
			break;
		case 'timeline':
			duration = 0.5 + mark.events.length * 0.12;
			break;
		case 'graph':
			duration = mark.frame === false ? (mark.series.length > 0 ? 0.85 : 0.5) : 0.75;
			break;
		case 'figure3d':
			duration = 0.6;
			break;
		case 'group': {
			// The parts of one object follow each other closely
			let clock = 0;
			let end = 0;
			for (const child of mark.marks) {
				const timing = naturalMarkTiming(child);
				end = Math.max(end, clock + timing.duration);
				clock += timing.advance * GROUP_STAGGER;
			}
			duration = Math.min(2.2, end);
			break;
		}
	}
	return { duration, advance: duration * 0.7 };
}

/** How long a line takes to say when there is no audio to measure. */
export function estimateSpokenSeconds(text: string, wordsPerSecond = 2.7): number {
	const words = text.trim().split(/\s+/).filter(Boolean).length;
	return Math.max(1.4, 0.35 + words / wordsPerSecond);
}

export interface ILumiPacingOptions {
	/** A beat after the line starts before the first mark. */
	readonly lead?: number;
	/** The share of the line by which the drawing should be finished (the rest is for looking). */
	readonly finishBy?: number;
	/** The fastest the pen may go to fit a crowded line, and the slowest for a sparse one. */
	readonly fastest?: number;
	readonly slowest?: number;
	/** How far the gaps between marks may stretch, as a multiple of their natural length. */
	readonly maxSpread?: number;
}

/**
 * When each mark of a line starts and how fast it is drawn, so that the marks span the line.
 */
export function paceMarksToSpeech(timings: readonly ILumiMarkTiming[], spokenSeconds: number, options: ILumiPacingOptions = {}): ILumiPacedMark[] {
	if (timings.length === 0) {
		return [];
	}
	const lead = options.lead ?? 0.1;
	const fastest = options.fastest ?? 0.4;
	const slowest = options.slowest ?? 1.5;
	const maxSpread = options.maxSpread ?? 4;
	const available = Math.max(0.4, spokenSeconds * (options.finishBy ?? 0.82) - lead);

	const last = timings[timings.length - 1];
	const gaps = timings.slice(0, -1).reduce((sum, timing) => sum + timing.advance, 0);
	const natural = gaps + last.duration;
	const fit = available / (natural || 0.1);

	let pace: number;
	let spread: number;
	if (fit < 1) {
		// More to draw than the line has time for: strokes and gaps shrink together
		pace = spread = Math.max(fastest, fit);
	} else {
		pace = Math.min(fit, slowest);
		spread = gaps > 0 ? Math.min(maxSpread, (available - last.duration * pace) / gaps) : 1;
	}

	const paced: ILumiPacedMark[] = [];
	let clock = lead;
	for (const timing of timings) {
		paced.push({ startAt: clock, pace });
		clock += timing.advance * spread;
	}
	return paced;
}
