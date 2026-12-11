/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { getLumiMarkBounds } from '../common/lumiBoardComposer.js';
import { GROUP_STAGGER, naturalMarkTiming } from '../common/lumiBoardPacer.js';
import { BOARD_LINE_HEIGHT, LumiBoardTextStyle, ILumiBoardTextMeasurer, boardFontFamily, boardFontWeight, wrapBoardText } from '../common/lumiBoardText.js';
import { ILumiGraphicBeat, ILumiGraphicMark, ILumiGraphicScene } from '../common/lumiTypes.js';
import { LumiCanvasTextMeasurer } from './lumiBoardTextMeasurer.js';
import { LumiFigure3DRenderer } from './lumiGraphics3d.js';
import {
	Point2D,
	catmullRomSpline,
	compileSafeMathFn,
	createSeededRng,
	dist2D,
	handDrawnSegments,
	organicEllipsePoints,
	polylineLength,
	polylineToSvgPath,
	roundedRectPoints,
	taperedRibbonPath,
} from './lumiGraphicsMath.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const PAPER_TONES: Readonly<Record<string, string>> = {
	ink: '#242933',
	white: '#FFFFFF',
	grey: '#6B7280',
	butter: '#FFD84D',
	sun: '#FFB930',
	orange: '#FF9A3C',
	peach: '#FFB59A',
	coral: '#F2706B',
	red: '#E5484D',
	pink: '#F59AB5',
	lilac: '#A897F5',
	violet: '#6E5BD8',
	sky: '#5AA8F5',
	blue: '#3380FF',
	mint: '#7ED6A0',
	leaf: '#3E9E5C',
	cream: '#FFF3D6',
};

const WASH_FILLS: Readonly<Record<string, string>> = {
	ink: '#E5E7EB',
	white: '#FFFFFF',
	grey: '#F1F5F9',
	butter: '#FFF2B2',
	sun: '#FFE699',
	orange: '#FFE0C2',
	peach: '#FFE0D4',
	coral: '#FFD6D4',
	red: '#FAD2D2',
	pink: '#FCE1EA',
	lilac: '#EAE4FF',
	violet: '#E2DCFF',
	sky: '#DCEEFF',
	blue: '#DBEAFE',
	mint: '#D6F5E3',
	leaf: '#D9F2E1',
	cream: '#FFF8E6',
};

const SEMANTIC_TONE_ALIASES: Readonly<Record<string, string>> = {
	primary: 'blue',
	secondary: 'lilac',
	accent: 'coral',
	success: 'leaf',
	green: 'leaf',
	warning: 'butter',
	yellow: 'butter',
	danger: 'red',
	error: 'red',
	info: 'sky',
	teal: 'sky',
	cyan: 'sky',
	purple: 'violet',
	gold: 'sun',
	gray: 'grey',
	neutral: 'ink',
	muted: 'grey',
	default: 'ink',
};

const VALID_CSS_COLOR = /^(#[0-9a-f]{3,8}|rgba?\(|hsla?\()/i;

function normalizeToneKey(toneName?: string): string | undefined {
	if (!toneName) {
		return undefined;
	}
	const key = toneName.trim().toLowerCase();
	return SEMANTIC_TONE_ALIASES[key] ?? key;
}

const resolveStrokeTone = (toneName?: string): string => {
	const key = normalizeToneKey(toneName);
	if (!key) {
		return PAPER_TONES.ink;
	}
	if (PAPER_TONES[key]) {
		return PAPER_TONES[key];
	}
	return VALID_CSS_COLOR.test(toneName!.trim()) ? toneName!.trim() : PAPER_TONES.ink;
};

const resolveWashTone = (toneName?: string): string => {
	const key = normalizeToneKey(toneName);
	if (!key) {
		return WASH_FILLS.sky;
	}
	if (WASH_FILLS[key]) {
		return WASH_FILLS[key];
	}
	if (PAPER_TONES[key]) {
		return PAPER_TONES[key];
	}
	return VALID_CSS_COLOR.test(toneName!.trim()) ? toneName!.trim() : WASH_FILLS.sky;
};

/**
 * Gentle procedural Web Audio synthesizer for subtle whiteboard drawing feedback
 * (no external binary audio files required).
 */
export class LumiGraphicsSfx {
	private ctx: AudioContext | undefined;
	private noiseBuffer: AudioBuffer | undefined;
	public muted = false;

	private ensureCtx(): AudioContext | undefined {
		if (this.muted || typeof AudioContext === 'undefined') {
			return undefined;
		}
		if (!this.ctx) {
			try {
				this.ctx = new AudioContext();
			} catch {
				return undefined;
			}
		}
		if (this.ctx.state === 'suspended') {
			void this.ctx.resume().catch(() => undefined);
		}
		return this.ctx;
	}

	private noise(ctx: AudioContext): AudioBuffer {
		if (!this.noiseBuffer) {
			const buffer = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
			const data = buffer.getChannelData(0);
			for (let i = 0; i < data.length; i++) {
				data[i] = Math.random() * 2 - 1;
			}
			this.noiseBuffer = buffer;
		}
		return this.noiseBuffer;
	}

	/** A soft note when a new step of the explanation begins. */
	playBeatPop(stepIndex: number): void {
		const ctx = this.ensureCtx();
		if (!ctx) {
			return;
		}
		try {
			const now = ctx.currentTime;
			const osc = ctx.createOscillator();
			const gain = ctx.createGain();
			const freqs = [392, 440, 493.88, 523.25, 587.33, 659.25];
			osc.type = 'sine';
			osc.frequency.setValueAtTime(freqs[stepIndex % freqs.length], now);
			osc.frequency.exponentialRampToValueAtTime(freqs[stepIndex % freqs.length] * 1.18, now + 0.08);
			gain.gain.setValueAtTime(0.001, now);
			gain.gain.exponentialRampToValueAtTime(0.022, now + 0.015);
			gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);
			osc.connect(gain);
			gain.connect(ctx.destination);
			osc.start(now);
			osc.stop(now + 0.15);
		} catch {
			// ignore WebAudio failures
		}
	}

	/** A pen moving over paper for as long as a stroke takes: soft, band-limited noise that swells and fades. */
	playStroke(durationSec: number, kind: 'pen' | 'write' | 'marker' = 'pen'): void {
		const ctx = this.ensureCtx();
		if (!ctx || durationSec < 0.06) {
			return;
		}
		try {
			const now = ctx.currentTime;
			const length = Math.min(1.8, durationSec);
			const source = ctx.createBufferSource();
			source.buffer = this.noise(ctx);
			source.loop = true;
			source.playbackRate.value = 0.75 + Math.random() * 0.5;
			const band = ctx.createBiquadFilter();
			band.type = 'bandpass';
			band.frequency.value = kind === 'marker' ? 1100 : kind === 'write' ? 3400 : 2500;
			band.Q.value = kind === 'marker' ? 0.5 : 0.9;
			// The scratch of a moving nib: the loudness flutters a little
			const flutter = ctx.createOscillator();
			flutter.frequency.value = kind === 'write' ? 17 : 9;
			const flutterDepth = ctx.createGain();
			flutterDepth.gain.value = 0.004;
			const gain = ctx.createGain();
			const peak = kind === 'marker' ? 0.02 : 0.013;
			gain.gain.setValueAtTime(0.0001, now);
			gain.gain.exponentialRampToValueAtTime(peak, now + Math.min(0.05, length * 0.3));
			gain.gain.setValueAtTime(peak, now + length * 0.7);
			gain.gain.exponentialRampToValueAtTime(0.0001, now + length);
			flutter.connect(flutterDepth);
			flutterDepth.connect(gain.gain);
			source.connect(band);
			band.connect(gain);
			gain.connect(ctx.destination);
			source.start(now, Math.random() * 1.5);
			source.stop(now + length + 0.02);
			flutter.start(now);
			flutter.stop(now + length + 0.02);
		} catch {
			// ignore WebAudio failures
		}
	}

	/** A sheet of paper pressed onto the board. */
	playPaper(): void {
		const ctx = this.ensureCtx();
		if (!ctx) {
			return;
		}
		try {
			const now = ctx.currentTime;
			const source = ctx.createBufferSource();
			source.buffer = this.noise(ctx);
			const low = ctx.createBiquadFilter();
			low.type = 'lowpass';
			low.frequency.setValueAtTime(900, now);
			low.frequency.exponentialRampToValueAtTime(180, now + 0.16);
			const gain = ctx.createGain();
			gain.gain.setValueAtTime(0.05, now);
			gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);
			source.connect(low);
			low.connect(gain);
			gain.connect(ctx.destination);
			source.start(now, Math.random());
			source.stop(now + 0.2);
		} catch {
			// ignore WebAudio failures
		}
	}

	dispose(): void {
		if (this.ctx) {
			void this.ctx.close().catch(() => undefined);
			this.ctx = undefined;
		}
		this.noiseBuffer = undefined;
	}
}

export interface ILumiBeatDrawOutcome {
	readonly durationSec: number;
	readonly focusY: number;
	readonly canvasHeight: number;
}

interface OccupiedRect {
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
}

function rectsOverlap(a: OccupiedRect, b: OccupiedRect, pad = 10): boolean {
	return (
		a.x < b.x + b.w + pad &&
		a.x + a.w + pad > b.x &&
		a.y < b.y + b.h + pad &&
		a.y + a.h + pad > b.y
	);
}

let SURFACE_COUNTER = 0;

/** The board grows downward as beats arrive; this is as far as it goes. */
const MAX_CANVAS_HEIGHT = 9000;
const INK = '#1C1E24';
const lineHeightOf = (size: number) => size * BOARD_LINE_HEIGHT;

export class LumiGraphicsCanvasRenderer {
	private readonly uid = `cg${++SURFACE_COUNTER}_`;
	private readonly svg: SVGSVGElement;
	private readonly defsEl: SVGDefsElement;
	private readonly underLayer: SVGGElement;
	private readonly mainLayer: SVGGElement;
	private readonly hlLayer: SVGGElement;
	private readonly wordsLayer: SVGGElement;
	private readonly overlayContainer: HTMLElement;
	private readonly figures3d: Array<{ id?: string; renderer: LumiFigure3DRenderer }> = [];
	private readonly nodesByPartId = new Map<string, SVGElement[]>();
	private readonly occupiedRects: OccupiedRect[] = [];
	private readonly measurer: ILumiBoardTextMeasurer;
	private maskCounter = 0;
	/** How fast the pen moves for the marks being painted (1 is natural; below 1 hurries). */
	private pace = 1;

	public readonly width: number;
	public height: number;
	public contentBottomY = 76;

	constructor(
		private readonly stageHost: HTMLElement,
		scene: ILumiGraphicScene,
		measurer?: ILumiBoardTextMeasurer,
	) {
		this.measurer = measurer ?? new LumiCanvasTextMeasurer();
		this.width = Math.max(460, Math.min(820, scene.width || 640));
		this.height = Math.max(320, Math.min(MAX_CANVAS_HEIGHT, scene.height || 460));

		this.svg = document.createElementNS(SVG_NS, 'svg');
		this.svg.setAttribute('class', 'lumi-gfx-svg');
		this.svg.setAttribute('viewBox', `0 0 ${this.width} ${this.height}`);
		this.svg.setAttribute('width', String(this.width));
		this.svg.setAttribute('height', String(this.height));

		this.defsEl = document.createElementNS(SVG_NS, 'defs');
		this.buildWatercolorFilter();
		this.svg.appendChild(this.defsEl);

		this.underLayer = this.makeGroup('lumi-gfx-under');
		this.hlLayer = this.makeGroup('lumi-gfx-hl');
		this.mainLayer = this.makeGroup('lumi-gfx-main');
		this.wordsLayer = this.makeGroup('lumi-gfx-words');

		this.svg.appendChild(this.underLayer);
		this.svg.appendChild(this.hlLayer);
		this.svg.appendChild(this.mainLayer);
		this.svg.appendChild(this.wordsLayer);

		this.stageHost.appendChild(this.svg);

		this.overlayContainer = document.createElement('div');
		this.overlayContainer.className = 'lumi-gfx-html-overlay';
		this.stageHost.appendChild(this.overlayContainer);

		this.drawHeader(scene);
	}

	private makeGroup(cls: string): SVGGElement {
		const g = document.createElementNS(SVG_NS, 'g');
		g.setAttribute('class', cls);
		return g;
	}

	private buildWatercolorFilter(): void {
		const filter = document.createElementNS(SVG_NS, 'filter');
		filter.setAttribute('id', `${this.uid}wash`);
		filter.setAttribute('x', '-8%');
		filter.setAttribute('y', '-8%');
		filter.setAttribute('width', '116%');
		filter.setAttribute('height', '116%');

		const turb = document.createElementNS(SVG_NS, 'feTurbulence');
		turb.setAttribute('type', 'fractalNoise');
		turb.setAttribute('baseFrequency', '0.032');
		turb.setAttribute('numOctaves', '2');
		turb.setAttribute('seed', '3');

		const disp = document.createElementNS(SVG_NS, 'feDisplacementMap');
		disp.setAttribute('in', 'SourceGraphic');
		disp.setAttribute('scale', '2.8');

		filter.appendChild(turb);
		filter.appendChild(disp);
		this.defsEl.appendChild(filter);
	}

	private drawHeader(scene: ILumiGraphicScene): void {
		if (scene.headerMarks) {
			// The composer writes the title block itself, as marks
			this.contentBottomY = 20;
			return;
		}
		let y = 34;
		if (scene.heading) {
			const el = this.createSvgText(24, y, scene.heading, 21, INK, 'title', 'start');
			this.animate(el, 'lumi-write', 0.4, 0);
			this.wordsLayer.appendChild(el);
			y += 23;
		}
		if (scene.subtitle) {
			const el = this.createSvgText(24, y, scene.subtitle, 13.5, '#6B7280', 'body', 'start');
			this.animate(el, 'lumi-write', 0.4, 0.15);
			this.wordsLayer.appendChild(el);
			y += 18;
		}
		this.contentBottomY = y;
		this.occupiedRects.push({ x: 0, y: 0, w: this.width, h: this.contentBottomY + 6 });
	}

	/** Starts an element's reveal after a natural delay, both scaled by the current pace. */
	private animate(el: SVGElement | HTMLElement, name: string, naturalDurationSec: number, naturalDelaySec: number, easing = 'ease-out'): void {
		el.style.animation = `${name} ${(naturalDurationSec * this.pace).toFixed(2)}s ${easing} ${(naturalDelaySec * this.pace).toFixed(2)}s both`;
	}

	private growCanvasHeight(neededHeight: number): void {
		const clamped = Math.min(MAX_CANVAS_HEIGHT, Math.ceil(neededHeight));
		if (clamped <= this.height) {
			return;
		}
		this.height = clamped;
		this.svg.setAttribute('viewBox', `0 0 ${this.width} ${this.height}`);
		this.svg.setAttribute('height', String(this.height));
	}

	private splitWrappedLines(text: string, maxWidth: number, size: number, style: LumiBoardTextStyle, weight?: number): string[] {
		return wrapBoardText(this.measurer, text, maxWidth, size, style, weight);
	}

	// =========================================================================
	// Older positioned marks: the model gave coordinates, so shapes are fitted
	// around their words and shoved apart where they pile up
	// =========================================================================

	private fitMarkGeometry(mark: ILumiGraphicMark, beatMarkCount: number): ILumiGraphicMark {
		const padX = 20;
		const maxAvailW = this.width - padX * 2;
		switch (mark.kind) {
			case 'box': {
				const w = Math.min(maxAvailW, Math.max(76, mark.w));
				const x = Math.max(padX, Math.min(this.width - padX - w, mark.x));
				const titleSize = mark.labelSize ?? 14.5;
				const subSize = mark.sublabelSize ?? 12.5;
				const titleLines = mark.label ? this.splitWrappedLines(mark.label, Math.max(44, w - 18), titleSize, 'title').length : 0;
				const subLines = mark.sublabel ? this.splitWrappedLines(mark.sublabel, Math.max(44, w - 18), subSize, 'body').length : 0;
				const gap = titleLines > 0 && subLines > 0 ? 4 : 0;
				const minH = (mark.badge ? 28 : 22) + titleLines * lineHeightOf(titleSize) + gap + subLines * lineHeightOf(subSize);
				return { ...mark, x, w, h: Math.max(mark.h, Math.ceil(minH)) };
			}
			case 'sticky': {
				const w = Math.min(maxAvailW, Math.max(120, mark.w ?? 156));
				const x = Math.max(padX, Math.min(this.width - padX - w, mark.x));
				const txtLines = this.splitWrappedLines(mark.text, Math.max(60, w - 20), 14, 'hand').length;
				const h = Math.max(mark.h ?? 86, 30 + txtLines * lineHeightOf(14));
				return { ...mark, x, w, h };
			}
			case 'graph': {
				const w = Math.min(maxAvailW, Math.max(240, mark.w));
				const x = Math.max(padX, Math.min(this.width - padX - w, mark.x));
				return { ...mark, x, w, h: Math.max(170, mark.h) };
			}
			case 'timeline': {
				const w = Math.min(maxAvailW, Math.max(260, mark.w));
				const x = Math.max(padX, Math.min(this.width - padX - w, mark.x));
				return { ...mark, x, w };
			}
			case 'figure3d': {
				const soloScale = beatMarkCount === 1;
				const w = Math.min(maxAvailW, Math.max(soloScale ? 520 : 280, mark.w));
				const h = Math.max(soloScale ? 320 : 220, mark.h);
				const x = soloScale ? Math.round((this.width - w) / 2) : Math.max(padX, Math.min(this.width - padX - w, mark.x));
				return { ...mark, x, w, h };
			}
			default:
				return mark;
		}
	}

	private shiftMarkY(mark: ILumiGraphicMark, dy: number): ILumiGraphicMark {
		if (Math.abs(dy) < 1) {
			return mark;
		}
		switch (mark.kind) {
			case 'circle':
				return { ...mark, cy: mark.cy + dy };
			case 'arrow':
			case 'line':
				return { ...mark, points: mark.points.map(([px, py]) => [px, py + dy] as const) };
			case 'group':
				return { ...mark, marks: mark.marks.map(child => this.shiftMarkY(child, dy)) };
			default:
				return { ...mark, y: mark.y + dy };
		}
	}

	private getMarkBounds(mark: ILumiGraphicMark): { rect: OccupiedRect; isSolid: boolean } {
		switch (mark.kind) {
			case 'box':
			case 'pill':
			case 'sticky':
			case 'circle':
			case 'array_row':
			case 'graph':
			case 'timeline':
			case 'figure3d':
				return { rect: getLumiMarkBounds(mark), isSolid: true };
			default:
				return { rect: getLumiMarkBounds(mark), isSolid: false };
		}
	}

	private resolveBeatLayout(rawMarks: readonly ILumiGraphicMark[]): { marks: ILumiGraphicMark[]; focusY: number; anchorX: number; anchorY: number } {
		let marks = rawMarks.map(m => this.fitMarkGeometry(m, rawMarks.length));

		// Pass 1: Resolve overlaps among solid shapes inside the SAME beat
		const intraSolids: OccupiedRect[] = [];
		marks = marks.map(m => {
			let cur = m;
			const info = this.getMarkBounds(cur);
			if (!info.isSolid) {
				return cur;
			}
			let rect = info.rect;
			for (const placed of intraSolids) {
				// Real intersection only. A 10px gutter between cards in a row is not a collision.
				if (rectsOverlap(rect, placed, 0)) {
					const dy = (placed.y + placed.h + 18) - rect.y;
					if (dy > 0) {
						cur = this.shiftMarkY(cur, dy);
						rect = this.getMarkBounds(cur).rect;
					}
				}
			}
			intraSolids.push(rect);
			return cur;
		});

		// Pass 2: Check collision of this beat's solid shapes against all previously drawn elements
		const solidBounds = marks.map(m => this.getMarkBounds(m)).filter(b => b.isSolid).map(b => b.rect);
		const collidesWithPrior = solidBounds.some(r => this.occupiedRects.some(prev => rectsOverlap(r, prev, 2)));
		if (collidesWithPrior && solidBounds.length > 0) {
			const beatMinY = Math.min(...solidBounds.map(r => r.y));
			const maxPriorBottom = Math.max(this.contentBottomY, ...this.occupiedRects.map(r => r.y + r.h));
			const clusterDy = (maxPriorBottom + 22) - beatMinY;
			if (clusterDy > 0) {
				marks = marks.map(m => this.shiftMarkY(m, clusterDy));
			}
		}

		const finalBounds = marks.map(m => this.getMarkBounds(m));
		const finalSolids = finalBounds.filter(b => b.isSolid).map(b => b.rect);
		for (const r of finalSolids) {
			this.occupiedRects.push(r);
		}
		const allRects = finalSolids.length > 0 ? finalSolids : finalBounds.map(b => b.rect);
		const minX = allRects.length > 0 ? Math.min(...allRects.map(r => r.x)) : this.width * 0.5;
		const maxX = allRects.length > 0 ? Math.max(...allRects.map(r => r.x + r.w)) : this.width * 0.5;
		const minY = allRects.length > 0 ? Math.min(...allRects.map(r => r.y)) : this.contentBottomY + 24;
		const maxY = allRects.length > 0 ? Math.max(...allRects.map(r => r.y + r.h)) : this.contentBottomY + 80;

		if (maxY + 32 > this.height) {
			this.growCanvasHeight(maxY + 32);
		}
		this.contentBottomY = Math.max(this.contentBottomY, maxY);

		return {
			marks,
			focusY: (minY + maxY) * 0.5,
			anchorX: (minX + maxX) * 0.5,
			anchorY: (minY + maxY) * 0.5,
		};
	}

	// =========================================================================
	// Painting
	// =========================================================================

	/**
	 * Paints marks now, at a pace the pacer chose (1 is the pen's natural speed). The marks carry
	 * their final place on the board. Several marks given together follow each other closely.
	 */
	paintMarks(marks: readonly ILumiGraphicMark[], seedKey: string, pace: number): void {
		this.pace = Math.max(0.2, Math.min(1.6, pace));
		try {
			let clockSec = 0;
			marks.forEach((mark, i) => {
				const bounds = getLumiMarkBounds(mark);
				this.growCanvasHeight(bounds.y + bounds.h + 56);
				this.contentBottomY = Math.max(this.contentBottomY, bounds.y + bounds.h);
				this.drawMark(mark, `${seedKey}_${i}`, clockSec);
				clockSec += naturalMarkTiming(mark).advance;
			});
		} finally {
			this.pace = 1;
		}
	}

	drawBeat(beat: ILumiGraphicBeat, beatIndex: number): ILumiBeatDrawOutcome {
		if (beat.laidOut) {
			this.paintMarks(beat.marks, `b${beatIndex}`, 1);
			return { durationSec: 0.6, focusY: ((beat.top ?? 0) + (beat.bottom ?? this.contentBottomY)) / 2, canvasHeight: this.height };
		}
		const { marks, focusY, anchorX, anchorY } = this.resolveBeatLayout(beat.marks);
		let clockSec = 0.04;
		for (let i = 0; i < marks.length; i++) {
			const dur = this.drawMark(marks[i], `${beatIndex}_${i}`, clockSec);
			clockSec += Math.min(0.24, Math.max(0.06, dur * 0.45));
		}

		// Pin post-reflow anchor node for Lumi's cursor overlay
		const anchorDot = document.createElementNS(SVG_NS, 'circle');
		anchorDot.setAttribute('class', 'lumi-gfx-beat-anchor');
		anchorDot.setAttribute('data-beat-index', String(beatIndex));
		anchorDot.setAttribute('cx', anchorX.toFixed(1));
		anchorDot.setAttribute('cy', anchorY.toFixed(1));
		anchorDot.setAttribute('r', '1');
		anchorDot.setAttribute('fill', 'none');
		this.wordsLayer.appendChild(anchorDot);

		return {
			durationSec: clockSec,
			focusY,
			canvasHeight: this.height,
		};
	}

	highlightPart(partId: string, toneName = 'blue'): void {
		const nodes = this.nodesByPartId.get(partId);
		if (!nodes) {
			return;
		}
		const hex = resolveStrokeTone(toneName);
		for (const el of nodes) {
			el.style.filter = `drop-shadow(0 0 8px ${hex})`;
			el.style.transition = 'filter 0.25s ease';
		}
	}

	setAll3DExplode(value: number): void {
		for (const fig of this.figures3d) {
			fig.renderer.setExplode(value);
		}
	}

	private registerPartNode(partId: string | undefined, el: SVGElement): void {
		if (!partId) {
			return;
		}
		let list = this.nodesByPartId.get(partId);
		if (!list) {
			list = [];
			this.nodesByPartId.set(partId, list);
		}
		list.push(el);
	}

	private paintCalligraphicStroke(
		centre: readonly Point2D[],
		strokeHex: string,
		strokeWidth: number,
		delaySec: number,
		dashed = false,
		taper = 0.85,
		partId?: string,
	): number {
		if (centre.length < 2) {
			return 0;
		}
		const len = polylineLength(centre);
		const durSec = Math.min(0.7, Math.max(0.14, len / 600));

		if (dashed) {
			const p = document.createElementNS(SVG_NS, 'path');
			p.setAttribute('d', polylineToSvgPath(centre, false));
			p.setAttribute('fill', 'none');
			p.setAttribute('stroke', strokeHex);
			p.setAttribute('stroke-width', strokeWidth.toFixed(1));
			p.setAttribute('stroke-linecap', 'round');
			p.setAttribute('stroke-dasharray', `${Math.max(5, strokeWidth * 2.4)} ${Math.max(4, strokeWidth * 1.8)}`);
			this.animate(p, 'lumi-fade-in', durSec, delaySec);
			this.mainLayer.appendChild(p);
			this.registerPartNode(partId, p);
			return durSec;
		}

		const ribbon = taperedRibbonPath(centre, strokeWidth, taper);
		if (!ribbon) {
			return 0;
		}

		// The pen reveal: the stroke's outline is uncovered along its centreline by a mask.
		// The mask is only as big as the stroke (a board-sized mask per stroke is costly to raster).
		const pad = strokeWidth * 2.5 + 6;
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const [px, py] of centre) {
			minX = Math.min(minX, px);
			minY = Math.min(minY, py);
			maxX = Math.max(maxX, px);
			maxY = Math.max(maxY, py);
		}
		const maskId = `${this.uid}m${++this.maskCounter}`;
		const mask = document.createElementNS(SVG_NS, 'mask');
		mask.setAttribute('id', maskId);
		mask.setAttribute('maskUnits', 'userSpaceOnUse');
		mask.setAttribute('x', (minX - pad).toFixed(1));
		mask.setAttribute('y', (minY - pad).toFixed(1));
		mask.setAttribute('width', (maxX - minX + pad * 2).toFixed(1));
		mask.setAttribute('height', (maxY - minY + pad * 2).toFixed(1));

		const guide = document.createElementNS(SVG_NS, 'path');
		guide.setAttribute('d', polylineToSvgPath(centre, false));
		guide.setAttribute('fill', 'none');
		guide.setAttribute('stroke', '#ffffff');
		guide.setAttribute('stroke-width', String(strokeWidth * 2.5 + 4));
		guide.setAttribute('stroke-linecap', 'round');
		guide.setAttribute('stroke-linejoin', 'round');
		guide.setAttribute('pathLength', '1');
		guide.setAttribute('stroke-dasharray', '1 1');
		this.animate(guide, 'lumi-pen-draw', durSec, delaySec, 'cubic-bezier(.4,.1,.3,1)');
		mask.appendChild(guide);
		this.defsEl.appendChild(mask);

		const strokePath = document.createElementNS(SVG_NS, 'path');
		strokePath.setAttribute('d', ribbon);
		strokePath.setAttribute('fill', strokeHex);
		strokePath.setAttribute('mask', `url(#${maskId})`);
		this.mainLayer.appendChild(strokePath);
		this.registerPartNode(partId, strokePath);

		// Once the stroke is fully drawn the mask has nothing left to hide
		guide.addEventListener('animationend', () => {
			strokePath.removeAttribute('mask');
			mask.remove();
		}, { once: true });
		return durSec;
	}

	private paintWashFill(svgPathD: string, fillHex: string, fillAlpha: number, delaySec: number, layer: SVGGElement, useFilter = true, partId?: string): void {
		const wash = document.createElementNS(SVG_NS, 'path');
		wash.setAttribute('d', svgPathD);
		wash.setAttribute('fill', fillHex);
		wash.setAttribute('fill-opacity', String(fillAlpha));
		if (useFilter) {
			wash.setAttribute('filter', `url(#${this.uid}wash)`);
		}
		this.animate(wash, 'lumi-fade-in', 0.34, delaySec + 0.08);
		layer.appendChild(wash);
		this.registerPartNode(partId, wash);
	}

	/** A filled shape that pops in (a pill, a dot, a badge). */
	private paintPopFill(svgPathD: string, fillHex: string, delaySec: number, layer: SVGGElement, partId?: string): void {
		const shape = document.createElementNS(SVG_NS, 'path');
		shape.setAttribute('d', svgPathD);
		shape.setAttribute('fill', fillHex);
		shape.style.transformBox = 'fill-box';
		shape.style.transformOrigin = 'center';
		this.animate(shape, 'lumi-pop', 0.26, delaySec, 'cubic-bezier(.3,1.4,.5,1)');
		layer.appendChild(shape);
		this.registerPartNode(partId, shape);
	}

	/** Words written from left to right, the way a hand writes them. */
	private writeText(el: SVGTextElement, delaySec: number, partId?: string): void {
		const length = (el.textContent ?? '').length;
		this.animate(el, 'lumi-write', 0.28 + Math.min(60, length) * 0.012, delaySec, 'cubic-bezier(.3,.2,.4,1)');
		this.wordsLayer.appendChild(el);
		this.registerPartNode(partId, el);
	}

	private createSvgText(
		x: number,
		y: number,
		text: string,
		size: number,
		fill: string,
		style: LumiBoardTextStyle = 'body',
		anchor: 'start' | 'middle' | 'end' = 'start',
		weight?: number,
	): SVGTextElement {
		const el = document.createElementNS(SVG_NS, 'text');
		el.setAttribute('x', x.toFixed(1));
		el.setAttribute('y', y.toFixed(1));
		el.setAttribute('fill', fill);
		el.setAttribute('text-anchor', anchor);
		el.setAttribute('font-size', String(size));
		el.setAttribute('font-family', boardFontFamily(style));
		el.setAttribute('font-weight', String(boardFontWeight(style, weight)));
		if (style === 'mono') {
			el.style.whiteSpace = 'pre';
		}
		el.textContent = text;
		return el;
	}

	private drawWrappedText(
		x: number,
		y: number,
		maxWidth: number,
		text: string,
		size: number,
		fill: string,
		style: LumiBoardTextStyle,
		anchor: 'start' | 'middle' | 'end',
		delaySec: number,
		partId?: string,
		weight?: number,
	): void {
		const lines = this.splitWrappedLines(text, maxWidth, size, style, weight);
		const lh = lineHeightOf(size);
		const startY = y - ((lines.length - 1) * lh) / 2;
		lines.forEach((line, idx) => {
			const el = this.createSvgText(x, startY + idx * lh, line, size, fill, style, anchor, weight);
			this.writeText(el, delaySec + 0.1 + idx * 0.09, partId);
		});
	}

	/** A box's title and detail, centred in it as one block. */
	private drawBoxText(mark: Extract<ILumiGraphicMark, { kind: 'box' }>, delaySec: number): void {
		const titleSize = mark.labelSize ?? 14.5;
		const subSize = mark.sublabelSize ?? 12.5;
		const innerWidth = Math.max(40, mark.w - 18);
		const titleLines = mark.label ? this.splitWrappedLines(mark.label, innerWidth, titleSize, 'title') : [];
		const subLines = mark.sublabel ? this.splitWrappedLines(mark.sublabel, innerWidth, subSize, 'body') : [];
		const gap = titleLines.length > 0 && subLines.length > 0 ? 4 : 0;
		const block = titleLines.length * lineHeightOf(titleSize) + gap + subLines.length * lineHeightOf(subSize);
		const cx = mark.x + mark.w / 2;
		let top = mark.y + (mark.h - block) / 2 + (mark.badge ? 4 : 0);
		let delay = delaySec + 0.14;
		for (const line of titleLines) {
			this.writeText(this.createSvgText(cx, top + titleSize * 0.98, line, titleSize, INK, 'title', 'middle'), delay, mark.id);
			top += lineHeightOf(titleSize);
			delay += 0.1;
		}
		top += gap;
		for (const line of subLines) {
			this.writeText(this.createSvgText(cx, top + subSize * 0.98, line, subSize, '#4B5563', 'body', 'middle'), delay, mark.id);
			top += lineHeightOf(subSize);
			delay += 0.09;
		}
	}

	private drawMark(mark: ILumiGraphicMark, seedKey: string, delaySec: number): number {
		const rng = createSeededRng(this.uid + seedKey);

		switch (mark.kind) {
			case 'highlight': {
				// A highlighter swiped across, left to right
				const fill = resolveWashTone(mark.tone || 'butter');
				const pts = handDrawnSegments(roundedRectPoints(mark.x, mark.y, mark.w, mark.h, 5), true, rng, 0.8);
				const swipe = document.createElementNS(SVG_NS, 'path');
				swipe.setAttribute('d', polylineToSvgPath(pts, true));
				swipe.setAttribute('fill', fill);
				swipe.setAttribute('fill-opacity', '0.78');
				swipe.style.mixBlendMode = 'multiply';
				swipe.style.transformBox = 'fill-box';
				swipe.style.transformOrigin = '0% 50%';
				this.animate(swipe, 'lumi-swipe', 0.35, delaySec, 'cubic-bezier(.3,.6,.4,1)');
				this.hlLayer.appendChild(swipe);
				this.registerPartNode(mark.id, swipe);
				return 0.35;
			}
			case 'box': {
				const strokeCol = resolveStrokeTone(mark.tone || 'ink');
				const fillCol = mark.fill ? resolveWashTone(mark.fill) : resolveWashTone(mark.tone || 'sky');
				const fillAlpha = mark.fillAlpha ?? (mark.tone ? 0.85 : 0.9);
				const rectPts = roundedRectPoints(mark.x, mark.y, mark.w, mark.h, mark.radius ?? 10);
				const handPts = handDrawnSegments(rectPts, true, rng, 0.85);
				const svgD = polylineToSvgPath(handPts, true);
				this.paintWashFill(svgD, fillCol, fillAlpha, delaySec, this.underLayer, false, mark.id);
				const dur = this.paintCalligraphicStroke(handPts, strokeCol, 2.2, delaySec, Boolean(mark.dashed), 0.75, mark.id);

				if (mark.badge) {
					const bw = Math.max(22, this.measurer.measure(mark.badge, 11.5, 'title') + 16);
					const bPts = roundedRectPoints(mark.x + 10, mark.y - 10, bw, 20, 10);
					this.paintPopFill(polylineToSvgPath(bPts, true), strokeCol === PAPER_TONES.ink ? '#475569' : strokeCol, delaySec + 0.05, this.wordsLayer, mark.id);
					const bTxt = this.createSvgText(mark.x + 10 + bw / 2, mark.y + 4, mark.badge, 11.5, '#FFFFFF', 'title', 'middle');
					this.animate(bTxt, 'lumi-fade-in', 0.25, delaySec + 0.1);
					this.wordsLayer.appendChild(bTxt);
				}

				this.drawBoxText(mark, delaySec);
				return dur;
			}
			case 'pill': {
				const size = mark.size ?? 12;
				const w = mark.w ?? Math.max(64, this.measurer.measure(mark.label, size, 'title') + 26);
				const h = mark.h ?? 28;
				const fillCol = resolveStrokeTone(mark.tone || 'blue');
				const pts = roundedRectPoints(mark.x, mark.y, w, h, h / 2);
				this.paintPopFill(polylineToSvgPath(pts, true), fillCol, delaySec, this.wordsLayer, mark.id);
				const txt = this.createSvgText(mark.x + w / 2, mark.y + h / 2 + size * 0.36, mark.label, size, '#FFFFFF', 'title', 'middle');
				this.animate(txt, 'lumi-fade-in', 0.22, delaySec + 0.1);
				this.wordsLayer.appendChild(txt);
				this.registerPartNode(mark.id, txt);
				return 0.26;
			}
			case 'sticky': {
				const w = mark.w ?? 148;
				const h = mark.h ?? 86;
				const cx = mark.x + w / 2;
				const cy = mark.y + h / 2;
				const rad = ((mark.tiltDeg ?? -2.2) * Math.PI) / 180;
				const rotPt = ([px, py]: Point2D): Point2D => [
					cx + (px - cx) * Math.cos(rad) - (py - cy) * Math.sin(rad),
					cy + (px - cx) * Math.sin(rad) + (py - cy) * Math.cos(rad),
				];
				const sheetPts = handDrawnSegments(roundedRectPoints(mark.x, mark.y, w, h, 4).map(rotPt), true, rng, 0.55);
				const shadowPts = sheetPts.map(([px, py]): Point2D => [px + 2, py + 4]);
				this.paintWashFill(polylineToSvgPath(shadowPts, true), '#111827', 0.14, delaySec, this.underLayer, false);
				this.paintWashFill(polylineToSvgPath(sheetPts, true), resolveWashTone(mark.tone || 'butter'), 1, delaySec, this.underLayer, false, mark.id);
				this.paintCalligraphicStroke(sheetPts, '#D1D5DB', 1.2, delaySec, false, 0.4, mark.id);

				// Subtle translucent tape strip at top
				const tapePts = roundedRectPoints(cx - 18, mark.y - 6, 36, 12, 2).map(rotPt);
				this.paintWashFill(polylineToSvgPath(tapePts, true), '#FFFFFF', 0.68, delaySec + 0.05, this.hlLayer, false);

				this.drawWrappedText(cx, cy + 5, w - 18, mark.text, 14, '#1F2937', 'hand', 'middle', delaySec + 0.1, mark.id);
				return 0.35;
			}
			case 'circle': {
				const strokeCol = resolveStrokeTone(mark.tone || 'blue');
				const fillCol = mark.fill ? resolveWashTone(mark.fill) : resolveWashTone(mark.tone || 'sky');
				const rx = mark.rx ?? mark.r;
				const ry = mark.ry ?? mark.r;
				const filled = (mark.fillAlpha ?? 0.85) > 0;
				const pts = organicEllipsePoints(mark.cx, mark.cy, rx, ry, rng, 0.9, true);
				if (filled) {
					this.paintWashFill(polylineToSvgPath(pts, true), fillCol, mark.fillAlpha ?? 0.85, delaySec, this.underLayer, true, mark.id);
				}
				const dur = this.paintCalligraphicStroke(pts, strokeCol, filled ? 2.3 : 2.8, delaySec, Boolean(mark.dashed), 0.7, mark.id);
				if (mark.label) {
					const ly = mark.sublabel ? mark.cy - 4 : mark.cy + 5;
					this.drawWrappedText(mark.cx, ly, rx * 1.7, mark.label, 13.5, INK, 'title', 'middle', delaySec, mark.id);
				}
				if (mark.sublabel) {
					this.drawWrappedText(mark.cx, mark.cy + 15, rx * 1.7, mark.sublabel, 11.5, '#4B5563', 'body', 'middle', delaySec + 0.06, mark.id);
				}
				return dur;
			}
			case 'line':
			case 'arrow': {
				const rawPts = mark.points;
				if (!rawPts || rawPts.length < 2) {
					return 0;
				}
				let pts: Point2D[];
				if (rawPts.length === 2 && (mark.curved || mark.bend)) {
					const a = rawPts[0];
					const b = rawPts[1];
					const mid: Point2D = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
					const len = dist2D(a, b) || 1;
					const nx = -(b[1] - a[1]) / len;
					const ny = (b[0] - a[0]) / len;
					const arcPx = mark.bend !== undefined
						? len * mark.bend
						: Math.max(-16, Math.min(16, len * 0.09));
					const ctrl: Point2D = [mid[0] + nx * arcPx, mid[1] + ny * arcPx];
					pts = catmullRomSpline([a, ctrl, b], false, 12);
				} else if (rawPts.length > 2 && mark.curved !== false) {
					pts = catmullRomSpline(rawPts, false, 10);
				} else {
					pts = handDrawnSegments(rawPts, false, rng, 0.7);
				}

				const col = resolveStrokeTone(mark.tone || 'ink');
				const sz = mark.size ?? 2.3;
				const dur = this.paintCalligraphicStroke(pts, col, sz, delaySec, Boolean(mark.dashed), 0.75, mark.id);

				if (mark.kind === 'arrow') {
					const end = pts[pts.length - 1];
					const prev = pts[Math.max(0, pts.length - 4)];
					const headSize = Math.max(7, sz * 3.4);
					const ang = Math.atan2(end[1] - prev[1], end[0] - prev[0]);
					const wing1: Point2D = [end[0] - Math.cos(ang - 0.45) * headSize, end[1] - Math.sin(ang - 0.45) * headSize];
					const wing2: Point2D = [end[0] - Math.cos(ang + 0.45) * headSize, end[1] - Math.sin(ang + 0.45) * headSize];
					this.paintCalligraphicStroke([wing1, end, wing2], col, sz, delaySec + Math.max(0.08, dur * 0.75), false, 0.6, mark.id);

					if (mark.bidirectional) {
						const start = pts[0];
						const next = pts[Math.min(pts.length - 1, 3)];
						const bAng = Math.atan2(start[1] - next[1], start[0] - next[0]);
						const bw1: Point2D = [start[0] - Math.cos(bAng - 0.45) * headSize, start[1] - Math.sin(bAng - 0.45) * headSize];
						const bw2: Point2D = [start[0] - Math.cos(bAng + 0.45) * headSize, start[1] - Math.sin(bAng + 0.45) * headSize];
						this.paintCalligraphicStroke([bw1, start, bw2], col, sz, delaySec + 0.08, false, 0.6, mark.id);
					}
				}

				if (mark.label) {
					// The label rides just above the middle of the line, on a patch of paper
					const mPt = pts[Math.floor(pts.length / 2)];
					const pillW = Math.max(36, this.measurer.measure(mark.label, 12, 'body') + 14);
					const bg = roundedRectPoints(mPt[0] - pillW / 2, mPt[1] - 21, pillW, 18, 6);
					this.paintWashFill(polylineToSvgPath(bg, true), '#FAF5EA', 0.94, delaySec + dur * 0.4, this.wordsLayer, false, mark.id);
					const lbl = this.createSvgText(mPt[0], mPt[1] - 8, mark.label, 12, col === PAPER_TONES.ink ? '#4B5563' : col, 'body', 'middle');
					this.writeText(lbl, delaySec + dur * 0.45, mark.id);
				}
				return dur;
			}
			case 'text': {
				const col = resolveStrokeTone(mark.tone || 'ink');
				const size = mark.size ?? 14;
				const style = mark.style ?? 'body';
				if (mark.w === undefined && !mark.text.includes('\n') && this.measurer.measure(mark.text, size, style, mark.weight) <= this.width - 24) {
					// One line, written where it was placed (x is its anchor, y its baseline)
					this.writeText(this.createSvgText(mark.x, mark.y, mark.text, size, col, style, mark.anchor ?? 'start', mark.weight), delaySec, mark.id);
					return 0.2;
				}
				this.drawWrappedText(mark.x, mark.y, mark.w ?? this.width - 40, mark.text, size, col, style, mark.anchor ?? 'start', delaySec, mark.id, mark.weight);
				return 0.2;
			}
			case 'dot': {
				const r = mark.r ?? 3.5;
				const dotPts = organicEllipsePoints(mark.x, mark.y, r, r, rng, 0.3, false);
				this.paintPopFill(polylineToSvgPath(dotPts, true), resolveStrokeTone(mark.tone || 'ink'), delaySec, this.wordsLayer, mark.id);
				return 0.2;
			}
			case 'group': {
				// The parts of one object follow each other closely
				let clock = delaySec;
				let end = delaySec;
				mark.marks.forEach((child, i) => {
					const dur = this.drawMark(child, `${seedKey}g${i}`, clock);
					const timing = naturalMarkTiming(child);
					end = Math.max(end, clock + Math.max(dur, timing.duration));
					clock += timing.advance * GROUP_STAGGER;
				});
				return end - delaySec;
			}
			case 'array_row': {
				const cellW = mark.cellW ?? 48;
				const cellH = mark.cellH ?? 38;
				const gap = 8;
				let curY = mark.y;
				if (mark.title) {
					this.writeText(this.createSvgText(mark.x, curY, mark.title, 13.5, '#4B5563', 'title', 'start'), delaySec);
					curY += 12;
				}
				mark.cells.forEach((cell, idx) => {
					const cx = mark.x + idx * (cellW + gap);
					const cellDelay = delaySec + idx * 0.06;
					const toneKey = cell.highlight ? (cell.tone || 'butter') : (cell.tone || 'white');
					const strokeHex = cell.highlight ? resolveStrokeTone(cell.tone || 'blue') : '#30333A';
					const rPts = handDrawnSegments(roundedRectPoints(cx, curY, cellW, cellH, 7), true, rng, 0.7);
					this.paintWashFill(polylineToSvgPath(rPts, true), resolveWashTone(toneKey), 1, cellDelay, this.underLayer, false, mark.id);
					this.paintCalligraphicStroke(rPts, strokeHex, cell.highlight ? 2.5 : 1.8, cellDelay, false, 0.6, mark.id);
					const valueSize = cell.value.length > 3 ? 12 : 15;
					const valEl = this.createSvgText(cx + cellW / 2, curY + cellH * 0.62 + (valueSize - 14) * 0.2, cell.value, valueSize, '#111827', 'title', 'middle');
					this.animate(valEl, 'lumi-fade-in', 0.24, cellDelay + 0.05);
					this.wordsLayer.appendChild(valEl);
					if (cell.index !== undefined) {
						const idxEl = this.createSvgText(cx + cellW / 2, curY + cellH + 14, cell.index, 10.5, '#6B7280', 'mono', 'middle');
						this.animate(idxEl, 'lumi-fade-in', 0.24, cellDelay + 0.07);
						this.wordsLayer.appendChild(idxEl);
					}
				});
				return 0.35;
			}
			case 'graph': {
				return this.drawGraphMark(mark, rng, delaySec);
			}
			case 'timeline': {
				return this.drawTimelineMark(mark, rng, delaySec);
			}
			case 'figure3d': {
				return this.drawFigure3DMark(mark, delaySec);
			}
			case 'check': {
				const s = mark.size ?? 14;
				const col = resolveStrokeTone(mark.tone || 'leaf');
				return this.paintCalligraphicStroke([[mark.x - s * 0.55, mark.y], [mark.x - s * 0.1, mark.y + s * 0.45], [mark.x + s * 0.65, mark.y - s * 0.55]], col, 2.8, delaySec, false, 0.4, mark.id);
			}
			case 'cross': {
				const s = mark.size ?? 12;
				const col = resolveStrokeTone(mark.tone || 'red');
				const d1 = this.paintCalligraphicStroke([[mark.x - s / 2, mark.y - s / 2], [mark.x + s / 2, mark.y + s / 2]], col, 2.6, delaySec, false, 0.4, mark.id);
				const d2 = this.paintCalligraphicStroke([[mark.x + s / 2, mark.y - s / 2], [mark.x - s / 2, mark.y + s / 2]], col, 2.6, delaySec + 0.08, false, 0.4, mark.id);
				return d1 + d2;
			}
		}
	}

	private drawGraphMark(mark: Extract<ILumiGraphicMark, { kind: 'graph' }>, rng: () => number, delaySec: number): number {
		const { x: gx, y: gy, w: gw, h: gh, xRange, yRange } = mark;
		const mapX = (v: number) => gx + ((v - xRange[0]) / ((xRange[1] - xRange[0]) || 1)) * gw;
		const mapY = (v: number) => gy + gh - ((v - yRange[0]) / ((yRange[1] - yRange[0]) || 1)) * gh;
		const axisY = yRange[0] < 0 && yRange[1] > 0 ? mapY(0) : gy + gh;
		const axisX = xRange[0] < 0 && xRange[1] > 0 ? mapX(0) : gx;
		const hasFrame = mark.frame !== false;
		const fadeIn = (el: SVGTextElement, delay: number) => {
			this.animate(el, 'lumi-fade-in', 0.25, delay);
			this.wordsLayer.appendChild(el);
		};
		let maxDur = 0.35;

		if (hasFrame) {
			// Card includes axis titles so they never sit on the plot or the tick numbers
			const backing = roundedRectPoints(gx - 34, gy - 26, gw + 68, gh + 70, 8);
			this.paintWashFill(polylineToSvgPath(backing, true), '#FFFFFF', 0.72, delaySec, this.underLayer, false, mark.id);

			if (mark.grid !== false) {
				for (let step = 1; step <= 4; step++) {
					const tx = gx + (gw * step) / 4;
					const ty = gy + (gh * step) / 4;
					this.paintCalligraphicStroke([[tx, gy], [tx, gy + gh]], '#E5E7EB', 1, delaySec, false, 0, mark.id);
					this.paintCalligraphicStroke([[gx, ty], [gx + gw, ty]], '#E5E7EB', 1, delaySec, false, 0, mark.id);
				}
			}

			// X & Y Axes
			this.paintCalligraphicStroke(handDrawnSegments([[gx - 4, axisY], [gx + gw + 8, axisY]], false, rng, 0.5), '#374151', 1.9, delaySec + 0.1, false, 0.2, mark.id);
			this.paintCalligraphicStroke(handDrawnSegments([[axisX, gy + gh + 4], [axisX, gy - 8]], false, rng, 0.5), '#374151', 1.9, delaySec + 0.25, false, 0.2, mark.id);

			// Axis end ticks + labels
			const tick = (v: number) => String(Number(v.toPrecision(3)));
			fadeIn(this.createSvgText(gx, gy + gh + 16, tick(xRange[0]), 10.5, '#6B7280', 'mono', 'middle'), delaySec + 0.3);
			fadeIn(this.createSvgText(gx + gw, gy + gh + 16, tick(xRange[1]), 10.5, '#6B7280', 'mono', 'middle'), delaySec + 0.3);
			fadeIn(this.createSvgText(gx - 6, gy + gh + 4, tick(yRange[0]), 10.5, '#6B7280', 'mono', 'end'), delaySec + 0.3);
			fadeIn(this.createSvgText(gx - 6, gy + 6, tick(yRange[1]), 10.5, '#6B7280', 'mono', 'end'), delaySec + 0.3);

			if (mark.xLabel) {
				this.writeText(this.createSvgText(gx + gw / 2, gy + gh + 35, mark.xLabel, 13, '#374151', 'title', 'middle'), delaySec + 0.3, mark.id);
			}
			if (mark.yLabel) {
				this.writeText(this.createSvgText(gx + 4, gy - 10, mark.yLabel, 13, '#374151', 'title', 'start'), delaySec + 0.4, mark.id);
			}
			maxDur = 0.75;
		}

		// Plot series
		mark.series.forEach((s, idx) => {
			const sDelay = delaySec + (hasFrame ? 0.45 : 0) + idx * 0.14;
			const col = resolveStrokeTone(s.tone || (idx === 0 ? 'blue' : idx === 1 ? 'coral' : 'leaf'));
			const rawPts: Point2D[] = [];
			const dx = s.shiftDx ?? 0;
			const dy = s.shiftDy ?? 0;

			if (s.fnExpr) {
				const fn = compileSafeMathFn(s.fnExpr);
				const samples = 72;
				for (let k = 0; k <= samples; k++) {
					const u = xRange[0] + ((xRange[1] - xRange[0]) * k) / samples;
					const v = fn(u) + dy;
					if (Number.isFinite(v)) {
						const clampedY = Math.max(yRange[0], Math.min(yRange[1], v));
						rawPts.push([mapX(u + dx), mapY(clampedY)]);
					}
				}
			} else if (s.points) {
				for (const [u, v] of s.points) {
					rawPts.push([mapX(u + dx), mapY(Math.max(yRange[0], Math.min(yRange[1], v + dy)))]);
				}
			}

			if (rawPts.length >= 2) {
				const d = this.paintCalligraphicStroke(rawPts, col, 2.8, sDelay, Boolean(s.dashed), 0.3, mark.id);
				maxDur = Math.max(maxDur, d + idx * 0.14);
				if (s.label) {
					const endPt = rawPts[Math.floor(rawPts.length * 0.85)];
					fadeIn(this.createSvgText(Math.min(gx + gw - 10, endPt[0] + 4), Math.max(gy + 12, endPt[1] - 8), s.label, 12.5, col, 'title', 'end'), sDelay + d * 0.6);
				}
			}
		});

		// Plot markers / critical points
		const markerBase = delaySec + (hasFrame ? 0.25 : 0);
		for (const pt of mark.markers ?? []) {
			const px = mapX(pt.x);
			const py = mapY(Math.max(yRange[0], Math.min(yRange[1], pt.y)));
			const col = resolveStrokeTone(pt.tone || 'coral');
			if (pt.guides !== false) {
				this.paintCalligraphicStroke([[px, py], [px, axisY]], '#9CA3AF', 1.5, markerBase, true, 0, mark.id);
				this.paintCalligraphicStroke([[px, py], [axisX, py]], '#9CA3AF', 1.5, markerBase, true, 0, mark.id);
			}
			const dotPts = organicEllipsePoints(px, py, 5.5, 5.5, rng, 0.3, false);
			this.paintPopFill(polylineToSvgPath(dotPts, true), col, markerBase + 0.1, this.wordsLayer, mark.id);
			if (pt.label) {
				// Kept inside the plot: written to the left of a point near the right edge
				const flip = px > gx + gw * 0.7;
				const lbl = this.createSvgText(px + (flip ? -9 : 9), Math.max(gy + 14, py - 9), pt.label, 13, col, 'title', flip ? 'end' : 'start');
				lbl.setAttribute('paint-order', 'stroke');
				lbl.setAttribute('stroke', '#FFFFFF');
				lbl.setAttribute('stroke-width', '4');
				lbl.setAttribute('stroke-linejoin', 'round');
				this.writeText(lbl, markerBase + 0.18, mark.id);
			}
		}

		return maxDur;
	}

	private drawTimelineMark(mark: Extract<ILumiGraphicMark, { kind: 'timeline' }>, rng: () => number, delaySec: number): number {
		const { x, y, w, events } = mark;
		if (events.length === 0) {
			return 0;
		}
		this.paintCalligraphicStroke(handDrawnSegments([[x, y], [x + w, y]], false, rng, 0.5), '#374151', 2.4, delaySec, false, 0.3, mark.id);
		const head: Point2D = [x + w, y];
		this.paintCalligraphicStroke([[head[0] - 8, head[1] - 5], head, [head[0] - 8, head[1] + 5]], '#374151', 2.4, delaySec + 0.15, false, 0.4, mark.id);

		const inset = Math.min(60, w / (events.length + 1));
		const span = Math.max(40, w - inset * 2);
		// Labels alternate above and below the line, so each has two slots of width to itself
		const slot = Math.max(76, (span / Math.max(1, events.length - 1)) * 1.7);
		events.forEach((ev, idx) => {
			const ex = events.length === 1 ? x + w / 2 : x + inset + (span * idx) / (events.length - 1);
			const col = resolveStrokeTone(ev.tone || (idx === events.length - 1 ? 'blue' : 'coral'));
			const dly = delaySec + 0.2 + idx * 0.22;
			const dot = organicEllipsePoints(ex, y, 5.5, 5.5, rng, 0.3, false);
			this.paintPopFill(polylineToSvgPath(dot, true), col, dly, this.wordsLayer, mark.id);
			const above = idx % 2 === 1;
			const lblY = above ? y - 18 : y + 24;
			this.drawWrappedText(ex, lblY, slot, ev.label, 13.5, '#111827', 'title', 'middle', dly, mark.id);
			if (ev.caption) {
				const capY = above ? y - 38 : y + 43;
				this.drawWrappedText(ex, capY, slot, ev.caption, 11.5, '#6B7280', 'body', 'middle', dly + 0.05, mark.id);
			}
		});
		return 0.45;
	}

	private drawFigure3DMark(mark: Extract<ILumiGraphicMark, { kind: 'figure3d' }>, delaySec: number): number {
		const stage = document.createElement('div');
		stage.className = 'lumi-3d-stage';
		stage.style.left = `${mark.x}px`;
		stage.style.top = `${mark.y}px`;
		stage.style.width = `${mark.w}px`;
		stage.style.height = `${mark.h}px`;
		this.animate(stage, 'lumi-fade-in', 0.35, delaySec);

		const canvas = document.createElement('canvas');
		canvas.className = 'lumi-3d-canvas';
		stage.appendChild(canvas);

		const calloutLayer = document.createElement('div');
		calloutLayer.className = 'lumi-3d-callout-layer';
		stage.appendChild(calloutLayer);

		const controls = document.createElement('div');
		controls.className = 'lumi-3d-controls';

		const explodeLabel = document.createElement('span');
		explodeLabel.textContent = 'Explode';
		controls.appendChild(explodeLabel);

		const slider = document.createElement('input');
		slider.type = 'range';
		slider.min = '0';
		slider.max = '100';
		slider.value = String(Math.round((mark.explode ?? 0) * 100));
		slider.className = 'lumi-3d-slider';
		controls.appendChild(slider);

		const spinBtn = document.createElement('button');
		spinBtn.className = 'lumi-3d-spin-btn';
		spinBtn.textContent = mark.autoRotate !== false ? 'Pause' : 'Spin';
		controls.appendChild(spinBtn);

		stage.appendChild(controls);
		this.overlayContainer.appendChild(stage);

		const renderer = new LumiFigure3DRenderer(canvas, calloutLayer, mark, mark.w, mark.h);
		this.figures3d.push({ id: mark.id, renderer });

		let spinning = mark.autoRotate !== false;
		slider.addEventListener('input', () => renderer.setExplode(Number(slider.value) / 100));
		spinBtn.addEventListener('click', () => {
			spinning = !spinning;
			renderer.setAutoRotate(spinning);
			spinBtn.textContent = spinning ? 'Pause' : 'Spin';
		});

		return 0.35;
	}

	dispose(): void {
		for (const fig of this.figures3d) {
			fig.renderer.dispose();
		}
		this.figures3d.length = 0;
		this.svg.remove();
		this.overlayContainer.remove();
	}
}
