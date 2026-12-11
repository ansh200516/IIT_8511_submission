/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ILumiBoardBeat, ILumiBoardHeader, ILumiBoardNode, ILumiBoardPiece, ILumiBoardTreeNode } from './lumiBoardScript.js';
import { BOARD_LINE_HEIGHT, LumiBoardTextStyle, ILumiBoardTextMeasurer, clipBoardLine, widestBoardLine, wrapBoardText } from './lumiBoardText.js';
import { ILumiGraphicBeat, ILumiGraphicMark } from './lumiTypes.js';

/**
 * Lays the whiteboard out. The model says what to draw (a flow of five steps, a graph of two
 * curves); this decides where every box, arrow and word goes, so nothing overlaps and nothing
 * depends on a model guessing pixel coordinates.
 *
 * Layout is causal: each beat is placed when it arrives, below what is already there, and never
 * moves afterwards. That is what lets the board be drawn while the model is still writing.
 */

export interface ILumiBoardRect {
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
}

export interface ILumiBoardComposerOptions {
	readonly width: number;
	readonly measurer: ILumiBoardTextMeasurer;
	/** Compiles a formula in x for graph pieces. */
	readonly compileFn: (expression: string) => (x: number) => number;
	/** Reads a mark from the older positioned vocabulary (and 3D figures). */
	readonly normalizeRawMark?: (raw: Record<string, unknown>) => ILumiGraphicMark | undefined;
}

interface IPieceLayout {
	readonly marks: ILumiGraphicMark[];
	readonly height: number;
	/** The part of the row the piece really covers (a sticky note may sit beside it). */
	readonly rect: ILumiBoardRect;
}

const MARGIN = 28;
const PIECE_GAP = 18;
const BEAT_GAP = 34;
const NOTE_WIDTH = 172;
const TONE_CYCLE = ['sky', 'mint', 'butter', 'peach', 'lilac', 'coral'] as const;
const SCALE_RAMP = ['sky', 'mint', 'butter', 'peach', 'coral', 'pink', 'lilac'] as const;
const SERIES_TONES = ['blue', 'coral', 'leaf', 'violet'] as const;

const lineHeight = (size: number) => size * BOARD_LINE_HEIGHT;

function textMark(x: number, y: number, text: string, size: number, o: { style?: LumiBoardTextStyle; anchor?: 'start' | 'middle' | 'end'; tone?: string; weight?: number } = {}): ILumiGraphicMark {
	return { kind: 'text', x, y, text, size, style: o.style ?? 'body', anchor: o.anchor ?? 'start', tone: o.tone ?? 'ink', weight: o.weight };
}

const group = (marks: ILumiGraphicMark[]): ILumiGraphicMark => (marks.length === 1 ? marks[0] : { kind: 'group', marks });

/** The box a mark covers on the board. Words are estimated: only the renderer knows their true width. */
export function getLumiMarkBounds(mark: ILumiGraphicMark): ILumiBoardRect {
	switch (mark.kind) {
		case 'box':
			return { x: mark.x, y: mark.y - (mark.badge ? 10 : 0), w: mark.w, h: mark.h + (mark.badge ? 10 : 0) };
		case 'pill':
			return { x: mark.x, y: mark.y, w: mark.w ?? Math.max(64, mark.label.length * 8 + 26), h: mark.h ?? 28 };
		case 'sticky':
			return { x: mark.x, y: mark.y - 6, w: mark.w ?? 156, h: (mark.h ?? 86) + 8 };
		case 'circle': {
			const rx = mark.rx ?? mark.r;
			const ry = mark.ry ?? mark.r;
			return { x: mark.cx - rx, y: mark.cy - ry, w: rx * 2, h: ry * 2 };
		}
		case 'arrow':
		case 'line': {
			const xs = mark.points.map(p => p[0]);
			const ys = mark.points.map(p => p[1]);
			const x = Math.min(...xs);
			const y = Math.min(...ys);
			return { x: x - 3, y: y - 3, w: Math.max(...xs) - x + 6, h: Math.max(...ys) - y + 6 };
		}
		case 'highlight':
		case 'figure3d':
			return { x: mark.x, y: mark.y, w: mark.w, h: mark.h };
		case 'text': {
			const size = mark.size ?? 14;
			const lines = mark.text.split('\n');
			const w = mark.w ?? Math.max(...lines.map(line => line.length)) * size * 0.5;
			const x = mark.anchor === 'middle' ? mark.x - w / 2 : mark.anchor === 'end' ? mark.x - w : mark.x;
			return { x, y: mark.y - size, w, h: lineHeight(size) * lines.length };
		}
		case 'dot': {
			const r = mark.r ?? 3;
			return { x: mark.x - r, y: mark.y - r, w: r * 2, h: r * 2 };
		}
		case 'group': {
			const boxes = mark.marks.map(getLumiMarkBounds);
			if (boxes.length === 0) {
				return { x: 0, y: 0, w: 0, h: 0 };
			}
			const x = Math.min(...boxes.map(b => b.x));
			const y = Math.min(...boxes.map(b => b.y));
			return { x, y, w: Math.max(...boxes.map(b => b.x + b.w)) - x, h: Math.max(...boxes.map(b => b.y + b.h)) - y };
		}
		case 'array_row':
			return { x: mark.x, y: mark.y - (mark.title ? 20 : 0), w: Math.max(1, mark.cells.length) * ((mark.cellW ?? 48) + 8) - 8, h: (mark.cellH ?? 38) + (mark.title ? 40 : 20) };
		case 'graph':
			return { x: mark.x - 36, y: mark.y - 28, w: mark.w + 72, h: mark.h + 78 };
		case 'timeline':
			return { x: mark.x, y: mark.y - 58, w: mark.w, h: 132 };
		case 'check':
		case 'cross': {
			const s = mark.size ?? 13;
			return { x: mark.x - s, y: mark.y - s, w: s * 2, h: s * 2 };
		}
	}
}

/** Moves a mark down the board (older positioned marks arrive in their own coordinates). */
function shiftMark(mark: ILumiGraphicMark, dx: number, dy: number): ILumiGraphicMark {
	switch (mark.kind) {
		case 'circle':
			return { ...mark, cx: mark.cx + dx, cy: mark.cy + dy };
		case 'arrow':
		case 'line':
			return { ...mark, points: mark.points.map(([px, py]) => [px + dx, py + dy] as const) };
		case 'group':
			return { ...mark, marks: mark.marks.map(child => shiftMark(child, dx, dy)) };
		default:
			return { ...mark, x: mark.x + dx, y: mark.y + dy };
	}
}

/** The nearest round number at or beyond a value, for the end of an axis. */
function niceBound(value: number, up: boolean): number {
	if (value === 0 || !Number.isFinite(value)) {
		return 0;
	}
	const magnitude = Math.pow(10, Math.floor(Math.log10(Math.abs(value))));
	const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
	const scaled = Math.abs(value) / magnitude;
	const outward = up === value > 0;
	const step = outward ? steps.find(s => s >= scaled - 1e-9) ?? 10 : [...steps].reverse().find(s => s <= scaled + 1e-9) ?? 1;
	return Math.sign(value) * step * magnitude;
}

const regionKey = (label: string) => label.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export class LumiBoardComposer {
	private readonly width: number;
	private readonly measurer: ILumiBoardTextMeasurer;
	private readonly regions = new Map<string, ILumiBoardRect>();
	private cursorY = 26;
	private toneIndex = 0;

	constructor(private readonly options: ILumiBoardComposerOptions) {
		this.width = options.width;
		this.measurer = options.measurer;
	}

	/** Where the next beat will start. */
	get bottom(): number {
		return this.cursorY;
	}

	private get contentWidth(): number {
		return this.width - MARGIN * 2;
	}

	private wrap(text: string, maxWidth: number, size: number, style: LumiBoardTextStyle, weight?: number): string[] {
		return wrapBoardText(this.measurer, text, maxWidth, size, style, weight);
	}

	private widest(lines: readonly string[], size: number, style: LumiBoardTextStyle, weight?: number): number {
		return widestBoardLine(this.measurer, lines, size, style, weight);
	}

	private nextTone(): string {
		return TONE_CYCLE[this.toneIndex++ % TONE_CYCLE.length];
	}

	private remember(label: string | undefined, rect: ILumiBoardRect): void {
		const key = label ? regionKey(label) : '';
		if (key) {
			this.regions.set(key, rect);
		}
	}

	private findRegion(label: string): ILumiBoardRect | undefined {
		const key = regionKey(label);
		if (!key) {
			return undefined;
		}
		const exact = this.regions.get(key);
		if (exact) {
			return exact;
		}
		// The model rarely repeats a label letter for letter: take the best overlap of words
		const wanted = new Set(key.split(' '));
		let best: ILumiBoardRect | undefined;
		let bestScore = 0;
		for (const [candidate, rect] of this.regions) {
			if (candidate.includes(key) || key.includes(candidate)) {
				return rect;
			}
			const words = candidate.split(' ');
			const shared = words.filter(word => wanted.has(word)).length;
			const score = shared / Math.max(words.length, wanted.size);
			if (score > bestScore) {
				bestScore = score;
				best = rect;
			}
		}
		return bestScore >= 0.5 ? best : undefined;
	}

	// -----------------------------------------------------------------------------------------
	// Header and beats
	// -----------------------------------------------------------------------------------------

	layoutHeader(header: ILumiBoardHeader): ILumiGraphicMark[] {
		const marks: ILumiGraphicMark[] = [];
		let y = 22;
		const titleLines = this.wrap(header.title, this.contentWidth, 23, 'title').slice(0, 2);
		for (const line of titleLines) {
			y += lineHeight(23);
			marks.push(textMark(MARGIN, y - 6, line, 23, { style: 'title' }));
		}
		if (header.subtitle) {
			const subLines = this.wrap(header.subtitle, this.contentWidth, 14.5, 'body').slice(0, 2);
			const lines: ILumiGraphicMark[] = [];
			for (const line of subLines) {
				y += lineHeight(14.5);
				lines.push(textMark(MARGIN, y - 4, line, 14.5, { tone: 'grey' }));
			}
			marks.push(group(lines));
		}
		// A pen line under the title block
		marks.push({ kind: 'line', points: [[MARGIN, y + 8], [MARGIN + Math.min(this.contentWidth, 200), y + 9]], tone: 'blue', size: 2.6, curved: false });
		this.cursorY = y + 34;
		return marks;
	}

	layoutBeat(beat: ILumiBoardBeat, beatIndex: number): ILumiGraphicBeat {
		const top = this.cursorY;
		const marks: ILumiGraphicMark[] = [];
		let y = top;

		if (beat.label) {
			const badge: ILumiGraphicMark = { kind: 'pill', x: MARGIN, y, w: 26, h: 24, label: String(beatIndex + 1), tone: 'blue', size: 13 };
			const label = clipBoardLine(this.measurer, beat.label, this.contentWidth - 40, 18, 'title');
			marks.push({ kind: 'group', marks: [badge, textMark(MARGIN + 36, y + 18, label, 18, { style: 'title' })] });
			y += 40;
		}

		let occupiedBottom = y;
		for (let i = 0; i < beat.pieces.length; i++) {
			const piece = beat.pieces[i];
			if (piece.kind === 'mark') {
				marks.push(...this.layoutMarkBack(piece));
				continue;
			}
			// A note right after a compact piece sits beside it, the way a sticky is slapped next to a sketch
			const next = beat.pieces[i + 1];
			const sideNote = next?.kind === 'note' && this.canShareRow(piece) ? next : undefined;
			const available = sideNote ? this.contentWidth - NOTE_WIDTH - 20 : this.contentWidth;
			const layout = this.layoutPiece(piece, MARGIN, y, available);
			marks.push(...layout.marks);
			let rowBottom = y + layout.height;
			if (sideNote) {
				const note = this.layoutNote(sideNote, MARGIN + available + 20, y, NOTE_WIDTH, layout.height);
				marks.push(...note.marks);
				rowBottom = Math.max(rowBottom, y + note.height);
				i++;
			}
			occupiedBottom = rowBottom;
			y = rowBottom + PIECE_GAP;
		}

		this.cursorY = occupiedBottom + BEAT_GAP;
		const first = marks[0] ? getLumiMarkBounds(marks[0]) : undefined;
		return {
			say: beat.say || undefined,
			label: beat.label,
			code: beat.code?.path ? { path: beat.code.path, startLine: beat.code.startLine, endLine: beat.code.endLine } : undefined,
			marks,
			laidOut: true,
			top,
			bottom: occupiedBottom,
			pointAt: first ? [first.x + first.w / 2, first.y + first.h / 2] : undefined,
		};
	}

	private canShareRow(piece: ILumiBoardPiece): boolean {
		switch (piece.kind) {
			case 'graph':
			case 'snippet':
			case 'array':
			case 'formula':
			case 'bullets':
			case 'tree':
			case 'cycle':
			case 'layers':
				return true;
			case 'flow':
				return piece.nodes.length <= 3;
			default:
				return false;
		}
	}

	private layoutPiece(piece: ILumiBoardPiece, x: number, y: number, available: number): IPieceLayout {
		switch (piece.kind) {
			case 'flow': return this.layoutFlow(piece, x, y, available);
			case 'cycle': return this.layoutCycle(piece, x, y, available);
			case 'cards': return this.layoutCards(piece, x, y, available);
			case 'compare': return this.layoutCompare(piece, x, y, available);
			case 'bullets': return this.layoutBullets(piece, x, y, available);
			case 'formula': return this.layoutFormula(piece, x, y, available);
			case 'graph': return this.layoutGraph(piece, x, y, available);
			case 'scale': return this.layoutScale(piece, x, y, available);
			case 'table': return this.layoutTable(piece, x, y, available);
			case 'timeline': return this.layoutTimeline(piece, x, y, available);
			case 'array': return this.layoutArray(piece, x, y, available);
			case 'snippet': return this.layoutSnippet(piece, x, y, available);
			case 'note': return this.layoutNote(piece, x + Math.max(0, (available - 280) / 2), y, Math.min(280, available), 0);
			case 'layers': return this.layoutLayers(piece, x, y, available);
			case 'tree': return this.layoutTree(piece, x, y, available);
			case 'text': return this.layoutText(piece, x, y, available);
			case 'figure3d': return this.layoutFigure3d(piece, x, y, available);
			case 'raw': return this.layoutRaw(piece, x, y, available);
			case 'mark': return { marks: this.layoutMarkBack(piece), height: 0, rect: { x, y, w: 0, h: 0 } };
		}
	}

	// -----------------------------------------------------------------------------------------
	// Shared sizing
	// -----------------------------------------------------------------------------------------

	/** A labelled box sized around its words; the label comes back already wrapped. */
	private sizeNode(node: ILumiBoardNode, maxTextWidth: number, titleSize = 14.5, detailSize = 12.5, padX = 13, padY = 10): { w: number; h: number; label: string; sublabel: string | undefined } {
		const titleLines = this.wrap(node.t, maxTextWidth, titleSize, 'title');
		const detailLines = node.d ? this.wrap(node.d, maxTextWidth, detailSize, 'body') : [];
		const textWidth = Math.max(this.widest(titleLines, titleSize, 'title'), this.widest(detailLines, detailSize, 'body'));
		return {
			w: Math.ceil(textWidth + padX * 2),
			h: Math.ceil(padY * 2 + titleLines.length * lineHeight(titleSize) + (detailLines.length > 0 ? 4 + detailLines.length * lineHeight(detailSize) : 0)),
			label: titleLines.join('\n'),
			sublabel: detailLines.length > 0 ? detailLines.join('\n') : undefined,
		};
	}

	private nodeBox(node: ILumiBoardNode, sized: { label: string; sublabel: string | undefined }, rect: ILumiBoardRect, tone: string, labelSize = 14.5, sublabelSize = 12.5): ILumiGraphicMark {
		this.remember(node.t, rect);
		return { kind: 'box', x: rect.x, y: rect.y, w: rect.w, h: rect.h, label: sized.label, sublabel: sized.sublabel, tone: node.tone ?? tone, badge: node.badge, labelSize, sublabelSize };
	}

	// -----------------------------------------------------------------------------------------
	// Pieces
	// -----------------------------------------------------------------------------------------

	private layoutFlow(piece: Extract<ILumiBoardPiece, { kind: 'flow' }>, x0: number, y0: number, available: number): IPieceLayout {
		const tone = piece.tone ?? this.nextTone();
		const gap = piece.edgeLabels.length > 0 ? 64 : 38;
		const n = piece.nodes.length;
		let sized = piece.nodes.map(node => this.sizeNode(node, 132));
		const marks: ILumiGraphicMark[] = [];
		const rects: ILumiBoardRect[] = [];

		const naturalWidth = sized.reduce((sum, s) => sum + Math.max(84, s.w), 0) + (n - 1) * gap;
		let perRow = n;
		let uniformWidth = 0;
		if (naturalWidth > available) {
			// Too long for one row: equal boxes on a snake (left to right, then back right to left)
			uniformWidth = Math.min(170, Math.max(96, ...sized.map(s => s.w)));
			const fit = Math.max(1, Math.floor((available + gap) / (uniformWidth + gap)));
			const rows = Math.ceil(n / fit);
			perRow = Math.ceil(n / rows);
			if (perRow * uniformWidth + (perRow - 1) * gap > available) {
				uniformWidth = Math.floor((available - (perRow - 1) * gap) / perRow);
				sized = piece.nodes.map(node => this.sizeNode(node, uniformWidth - 26));
			}
		}
		const rows = Math.ceil(n / perRow);
		const loopGutter = piece.loop && rows > 1 ? 30 : 0;

		let y = y0;
		for (let r = 0; r < rows; r++) {
			const indices = Array.from({ length: Math.min(perRow, n - r * perRow) }, (_, c) => r * perRow + c);
			const rowHeight = Math.max(...indices.map(i => sized[i].h));
			const widths = indices.map(i => (uniformWidth > 0 ? uniformWidth : Math.max(84, sized[i].w)));
			const rowWidth = (uniformWidth > 0 ? perRow * uniformWidth + (perRow - 1) * gap : widths.reduce((a, b) => a + b, 0) + (indices.length - 1) * gap);
			const startX = x0 + loopGutter + Math.max(0, (available - loopGutter - rowWidth) / 2);
			let cursor = startX;
			indices.forEach((nodeIndex, c) => {
				const w = widths[c];
				// Odd rows run right to left, so each row starts under the end of the one above
				const column = r % 2 === 1 ? perRow - 1 - c : c;
				const x = uniformWidth > 0 ? startX + column * (uniformWidth + gap) : cursor;
				cursor += w + gap;
				rects[nodeIndex] = { x, y, w, h: rowHeight };
			});
			y += rowHeight + (r < rows - 1 ? 44 : 0);
		}

		for (let i = 0; i < n; i++) {
			marks.push(this.nodeBox(piece.nodes[i], sized[i], rects[i], tone));
			if (i === n - 1) {
				break;
			}
			const a = rects[i];
			const b = rects[i + 1];
			const sameRow = Math.abs(a.y - b.y) < 1;
			const points: Array<readonly [number, number]> = sameRow
				? (b.x > a.x ? [[a.x + a.w + 5, a.y + a.h / 2], [b.x - 6, b.y + b.h / 2]] : [[a.x - 5, a.y + a.h / 2], [b.x + b.w + 6, b.y + b.h / 2]])
				: [[a.x + a.w / 2, a.y + a.h + 5], [b.x + b.w / 2, b.y - 6]];
			marks.push({ kind: 'arrow', points, tone: 'ink', curved: false, label: sameRow ? piece.edgeLabels[i] : undefined });
		}

		let bottom = y;
		if (piece.loop && n >= 2) {
			const first = rects[0];
			const last = rects[n - 1];
			let points: Array<readonly [number, number]>;
			if (rows === 1) {
				const dip = bottom + 26;
				points = [[last.x + last.w / 2, last.y + last.h + 5], [last.x + last.w / 2 - 10, dip], [first.x + first.w / 2 + 10, dip], [first.x + first.w / 2, first.y + first.h + 7]];
				if (piece.loopLabel) {
					marks.push({ kind: 'group', marks: [{ kind: 'arrow', points, tone: 'coral', dashed: true, curved: true }, textMark((first.x + last.x + last.w) / 2, dip + 18, piece.loopLabel, 12.5, { anchor: 'middle', tone: 'coral' })] });
				} else {
					marks.push({ kind: 'arrow', points, tone: 'coral', dashed: true, curved: true });
				}
				bottom = dip + (piece.loopLabel ? 24 : 8);
			} else {
				// Around the left side, back up to the first step
				const left = Math.min(...rects.map(rect => rect.x)) - 20;
				const dip = bottom + 18;
				points = [[last.x + last.w / 2, last.y + last.h + 5], [last.x + last.w / 2, dip], [left, dip], [left, first.y + first.h / 2], [first.x - 6, first.y + first.h / 2]];
				marks.push({ kind: 'arrow', points, tone: 'coral', dashed: true, curved: false });
				if (piece.loopLabel) {
					marks.push(textMark((left + last.x + last.w / 2) / 2, dip + 16, piece.loopLabel, 12.5, { anchor: 'middle', tone: 'coral' }));
				}
				bottom = dip + (piece.loopLabel ? 22 : 6);
			}
		}

		const left = Math.min(...rects.map(rect => rect.x));
		const right = Math.max(...rects.map(rect => rect.x + rect.w));
		return { marks, height: bottom - y0, rect: { x: left, y: y0, w: right - left, h: bottom - y0 } };
	}

	private layoutCycle(piece: Extract<ILumiBoardPiece, { kind: 'cycle' }>, x0: number, y0: number, available: number): IPieceLayout {
		const tone = piece.tone ?? this.nextTone();
		const n = piece.nodes.length;
		const sized = piece.nodes.map(node => this.sizeNode(node, 112, 14, 12, 11, 8));
		const nodeW = Math.min(150, Math.max(88, ...sized.map(s => s.w)));
		const nodeH = Math.max(...sized.map(s => s.h));
		const rx = Math.min((available - nodeW) / 2 - 6, 70 + n * 30);
		const ry = Math.max(70, Math.min(128, 40 + n * 15));
		const cx = x0 + available / 2;
		const cy = y0 + ry + nodeH / 2 + 2;
		const marks: ILumiGraphicMark[] = [];
		const rects = piece.nodes.map((_node, i) => {
			const angle = -Math.PI / 2 + (i * Math.PI * 2) / n;
			return { x: cx + Math.cos(angle) * rx - nodeW / 2, y: cy + Math.sin(angle) * ry - nodeH / 2, w: nodeW, h: nodeH };
		});

		// Where the straight line between two box centres leaves a box
		const edgePoint = (from: ILumiBoardRect, to: ILumiBoardRect): readonly [number, number] => {
			const fx = from.x + from.w / 2;
			const fy = from.y + from.h / 2;
			const dx = to.x + to.w / 2 - fx;
			const dy = to.y + to.h / 2 - fy;
			const scale = Math.min(dx !== 0 ? (from.w / 2 + 6) / Math.abs(dx) : Infinity, dy !== 0 ? (from.h / 2 + 6) / Math.abs(dy) : Infinity);
			return [fx + dx * scale, fy + dy * scale];
		};

		for (let i = 0; i < n; i++) {
			marks.push(this.nodeBox(piece.nodes[i], sized[i], rects[i], tone, 14, 12));
			const from = rects[i];
			const to = rects[(i + 1) % n];
			const start = edgePoint(from, to);
			const end = edgePoint(to, from);
			// Bow each arrow away from the middle so the ring reads as a ring
			const mid = [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2];
			const length = Math.hypot(end[0] - start[0], end[1] - start[1]) || 1;
			const normal = [-(end[1] - start[1]) / length, (end[0] - start[0]) / length];
			const outward = (mid[0] + normal[0] - cx) ** 2 + (mid[1] + normal[1] - cy) ** 2 > (mid[0] - cx) ** 2 + (mid[1] - cy) ** 2 ? 1 : -1;
			marks.push({ kind: 'arrow', points: [start, end], tone: 'ink', curved: true, bend: 0.14 * outward });
		}

		if (piece.center) {
			const lines = this.wrap(piece.center, Math.max(80, rx * 1.1), 13.5, 'body').slice(0, 3);
			const startY = cy - ((lines.length - 1) * lineHeight(13.5)) / 2 + 4;
			marks.push(group(lines.map((line, i) => textMark(cx, startY + i * lineHeight(13.5), line, 13.5, { anchor: 'middle', tone: 'grey' }))));
		}

		const height = ry * 2 + nodeH + 6;
		return { marks, height, rect: { x: cx - rx - nodeW / 2, y: y0, w: rx * 2 + nodeW, h: height } };
	}

	private layoutCards(piece: Extract<ILumiBoardPiece, { kind: 'cards' }>, x0: number, y0: number, available: number): IPieceLayout {
		const n = piece.cards.length;
		const cols = Math.min(n, piece.cols ?? (n <= 3 ? n : n === 4 ? 2 : 3));
		const gap = 14;
		const cardW = Math.min(280, Math.floor((available - gap * (cols - 1)) / cols));
		const sized = piece.cards.map(card => this.sizeNode(card, cardW - 28, 15, 13, 14, card.badge ? 14 : 11));
		const marks: ILumiGraphicMark[] = [];
		let y = y0 + (piece.cards.some(card => card.badge) ? 8 : 0);
		for (let r = 0; r * cols < n; r++) {
			const indices = Array.from({ length: Math.min(cols, n - r * cols) }, (_, c) => r * cols + c);
			const rowHeight = Math.max(...indices.map(i => sized[i].h));
			const rowWidth = indices.length * cardW + (indices.length - 1) * gap;
			const startX = x0 + (available - rowWidth) / 2;
			indices.forEach((cardIndex, c) => {
				const rect = { x: startX + c * (cardW + gap), y, w: cardW, h: rowHeight };
				marks.push(this.nodeBox(piece.cards[cardIndex], sized[cardIndex], rect, TONE_CYCLE[(this.toneIndex + cardIndex) % TONE_CYCLE.length], 15, 13));
			});
			y += rowHeight + 16;
		}
		this.toneIndex += n;
		const height = y - 16 - y0;
		return { marks, height, rect: { x: x0, y: y0, w: available, h: height } };
	}

	private layoutCompare(piece: Extract<ILumiBoardPiece, { kind: 'compare' }>, x0: number, y0: number, available: number): IPieceLayout {
		const k = piece.columns.length;
		const gap = k === 2 ? 46 : 18;
		const colW = Math.floor((available - gap * (k - 1)) / k);
		const itemSize = 13.5;
		const wrapped = piece.columns.map(column => column.items.map(item => this.wrap(item, colW - 46, itemSize, 'body')));
		const heights = wrapped.map(items => 46 + items.reduce((sum, lines) => sum + lines.length * lineHeight(itemSize) + 7, 0) + 8);
		const height = Math.max(96, ...heights);
		const marks: ILumiGraphicMark[] = [];

		piece.columns.forEach((column, c) => {
			const x = x0 + c * (colW + gap);
			const tone = column.tone ?? (c === 0 ? 'coral' : c === 1 ? 'mint' : 'sky');
			const rect = { x, y: y0, w: colW, h: height };
			this.remember(column.t, rect);
			const title = clipBoardLine(this.measurer, column.t, colW - 24, 16, 'title');
			marks.push({
				kind: 'group',
				marks: [
					{ kind: 'box', x, y: y0, w: colW, h: height, tone, fillAlpha: 0.5 },
					textMark(x + colW / 2, y0 + 26, title, 16, { style: 'title', anchor: 'middle' }),
					{ kind: 'line', points: [[x + 16, y0 + 36], [x + colW - 16, y0 + 37]], tone, size: 2, curved: false },
				],
			});
			let y = y0 + 46;
			wrapped[c].forEach(lines => {
				const row: ILumiGraphicMark[] = [{ kind: 'dot', x: x + 20, y: y + lineHeight(itemSize) * 0.55, r: 3.2, tone }];
				lines.forEach((line, i) => row.push(textMark(x + 32, y + itemSize + i * lineHeight(itemSize), line, itemSize)));
				marks.push(group(row));
				y += lines.length * lineHeight(itemSize) + 7;
			});
			if (k === 2 && c === 0) {
				marks.push(textMark(x + colW + gap / 2, y0 + height / 2 + 5, 'vs', 15, { style: 'title', anchor: 'middle', tone: 'grey' }));
			}
		});
		return { marks, height, rect: { x: x0, y: y0, w: available, h: height } };
	}

	private layoutBullets(piece: Extract<ILumiBoardPiece, { kind: 'bullets' }>, x0: number, y0: number, available: number): IPieceLayout {
		const size = 14.5;
		const marks: ILumiGraphicMark[] = [];
		let y = y0;
		let widest = 0;
		if (piece.title) {
			const title = clipBoardLine(this.measurer, piece.title, available - 8, 15.5, 'title');
			marks.push(textMark(x0 + 4, y + 16, title, 15.5, { style: 'title' }));
			y += 28;
		}
		const tone = piece.tone ?? (piece.style === 'cross' ? 'red' : piece.style === 'check' ? 'leaf' : 'blue');
		piece.items.forEach((item, index) => {
			const lines = this.wrap(item, available - 40, size, 'body');
			widest = Math.max(widest, this.widest(lines, size, 'body') + 40);
			const markerY = y + lineHeight(size) * 0.52;
			const row: ILumiGraphicMark[] = [];
			if (piece.style === 'check') {
				row.push({ kind: 'check', x: x0 + 16, y: markerY, size: 11, tone });
			} else if (piece.style === 'cross') {
				row.push({ kind: 'cross', x: x0 + 16, y: markerY, size: 10, tone });
			} else if (piece.style === 'num') {
				row.push({ kind: 'pill', x: x0 + 5, y: markerY - 10, w: 21, h: 20, label: String(index + 1), tone, size: 11.5 });
			} else {
				row.push({ kind: 'dot', x: x0 + 16, y: markerY, r: 3.6, tone });
			}
			lines.forEach((line, i) => row.push(textMark(x0 + 36, y + size + i * lineHeight(size), line, size)));
			this.remember(item, { x: x0 + 32, y, w: this.widest(lines, size, 'body') + 8, h: lines.length * lineHeight(size) });
			marks.push(group(row));
			y += lines.length * lineHeight(size) + 8;
		});
		const height = y - 8 - y0;
		return { marks, height, rect: { x: x0, y: y0, w: Math.min(available, widest), h: height } };
	}

	private layoutFormula(piece: Extract<ILumiBoardPiece, { kind: 'formula' }>, x0: number, y0: number, available: number): IPieceLayout {
		let size = 22;
		while (size > 15 && this.measurer.measure(piece.text, size, 'title') > available - 56) {
			size -= 1;
		}
		const lines = this.wrap(piece.text, available - 56, size, 'title').slice(0, 3);
		const textWidth = this.widest(lines, size, 'title');
		const cx = x0 + available / 2;
		const bandH = lines.length * lineHeight(size) + 18;
		const band = { x: cx - textWidth / 2 - 22, y: y0, w: textWidth + 44, h: bandH };
		this.remember(piece.text, band);
		this.remember('formula', band);
		const marks: ILumiGraphicMark[] = [{ kind: 'highlight', x: band.x, y: band.y + 4, w: band.w, h: band.h - 8, tone: piece.tone ?? 'butter' }];
		marks.push(group(lines.map((line, i) => textMark(cx, y0 + 9 + size + i * lineHeight(size), line, size, { style: 'title', anchor: 'middle' }))));
		let y = y0 + bandH;
		if (piece.caption) {
			const captionLines = this.wrap(piece.caption, Math.min(available - 20, 520), 13.5, 'body').slice(0, 3);
			y += 6;
			marks.push(group(captionLines.map((line, i) => textMark(cx, y + 13.5 + i * lineHeight(13.5), line, 13.5, { anchor: 'middle', tone: 'grey' }))));
			y += captionLines.length * lineHeight(13.5);
		}
		return { marks, height: y - y0, rect: { x: band.x, y: y0, w: band.w, h: y - y0 } };
	}

	private layoutGraph(piece: Extract<ILumiBoardPiece, { kind: 'graph' }>, x0: number, y0: number, available: number): IPieceLayout {
		const gw = Math.max(220, Math.min(available - 84, 460));
		const gh = 200;
		const gx = x0 + (available - gw) / 2;
		const gy = y0 + 28;
		const [xMin, xMax] = piece.xRange;

		// Sample every curve once: the y range comes from what the curves really do
		const samples = 64;
		const sampled = piece.series.map(series => {
			if (series.fn) {
				const fn = this.options.compileFn(series.fn);
				const points: Array<readonly [number, number]> = [];
				for (let i = 0; i <= samples; i++) {
					const x = xMin + ((xMax - xMin) * i) / samples;
					const y = fn(x);
					if (Number.isFinite(y)) {
						points.push([x, y]);
					}
				}
				return points;
			}
			return [...(series.points ?? [])];
		});
		const allY = sampled.flat().map(point => point[1]);
		let yRange = piece.yRange;
		if (allY.length > 0) {
			const clipped = yRange ? allY.filter(v => v < yRange![0] || v > yRange![1]).length / allY.length : 1;
			if (!yRange || yRange[1] <= yRange[0] || clipped > 0.25) {
				const lo = Math.min(...allY);
				const hi = Math.max(...allY);
				yRange = [lo >= 0 && lo < hi * 0.5 ? 0 : niceBound(lo, false), niceBound(hi, true)];
				if (yRange[1] <= yRange[0]) {
					yRange = [yRange[0], yRange[0] + 1];
				}
			}
		}
		const range = yRange ?? [0, 1];
		const tidy = (v: number) => Number(v.toPrecision(3));
		const frame = { kind: 'graph' as const, x: gx, y: gy, w: gw, h: gh, xRange: piece.xRange, yRange: [tidy(range[0]), tidy(range[1])] as const, xLabel: piece.xLabel, yLabel: piece.yLabel, grid: true };
		const marks: ILumiGraphicMark[] = [{ ...frame, series: [] }];
		this.remember('graph', { x: gx, y: gy, w: gw, h: gh });

		const legend: ILumiGraphicMark[] = [];
		let legendX = 0;
		const legendEntries: Array<{ label: string; tone: string; width: number }> = [];
		piece.series.forEach((series, i) => {
			const tone = series.tone ?? SERIES_TONES[i % SERIES_TONES.length];
			if (sampled[i].length >= 2) {
				marks.push({ ...frame, frame: false, series: [{ points: sampled[i], tone, dashed: series.dashed }] });
			}
			if (series.label) {
				legendEntries.push({ label: series.label, tone, width: 30 + this.measurer.measure(series.label, 13, 'body') + 18 });
				this.remember(series.label, { x: gx, y: gy, w: gw, h: gh });
			}
		});

		const markers = piece.markers.map(marker => {
			let y = marker.y;
			if (!Number.isFinite(y) && piece.series[0]?.fn) {
				y = this.options.compileFn(piece.series[0].fn)(marker.x);
			}
			return { x: marker.x, y, label: marker.label, tone: marker.tone ?? 'orange', guides: true };
		}).filter(marker => Number.isFinite(marker.y) && marker.x >= xMin && marker.x <= xMax);
		if (markers.length > 0) {
			marks.push({ ...frame, frame: false, series: [], markers });
		}

		let bottom = gy + gh + 46;
		if (legendEntries.length > 0) {
			const total = legendEntries.reduce((sum, entry) => sum + entry.width, 0);
			legendX = gx + (gw - total) / 2;
			const ly = bottom + 12;
			for (const entry of legendEntries) {
				legend.push({ kind: 'line', points: [[legendX, ly - 4], [legendX + 22, ly - 4]], tone: entry.tone, size: 3, curved: false });
				legend.push(textMark(legendX + 28, ly, entry.label, 13, { tone: entry.tone }));
				legendX += entry.width;
			}
			marks.splice(1, 0, { kind: 'group', marks: legend });
			bottom = ly + 10;
		}
		return { marks, height: bottom - y0, rect: { x: gx - 36, y: y0, w: gw + 72, h: bottom - y0 } };
	}

	private layoutScale(piece: Extract<ILumiBoardPiece, { kind: 'scale' }>, x0: number, y0: number, available: number): IPieceLayout {
		const k = piece.bands.length;
		const barX = x0 + 14;
		const barW = available - 28;
		const bandW = barW / k;
		const sized = piece.bands.map(band => this.sizeNode(band, bandW - 16, 14, 11.5, 8, 9));
		const barH = Math.max(46, ...sized.map(s => s.h));

		let markerPosition: number | undefined;
		if (typeof piece.marker === 'number') {
			markerPosition = piece.marker > 1 ? (Math.min(k, piece.marker) - 0.5) / k : Math.max(0, piece.marker);
		} else if (typeof piece.marker === 'string') {
			const index = piece.bands.findIndex(band => regionKey(band.t).includes(regionKey(piece.marker as string)) || regionKey(piece.marker as string).includes(regionKey(band.t)));
			markerPosition = index >= 0 ? (index + 0.5) / k : undefined;
		}

		const marks: ILumiGraphicMark[] = [];
		const barY = y0 + (markerPosition !== undefined ? 44 : 0);
		piece.bands.forEach((band, i) => {
			const rect = { x: barX + i * bandW, y: barY, w: bandW - 3, h: barH };
			const ramp = SCALE_RAMP[Math.round((i * (SCALE_RAMP.length - 3)) / Math.max(1, k - 1))];
			marks.push(this.nodeBox(band, sized[i], rect, ramp, 14, 11.5));
		});

		let bottom = barY + barH;
		if (piece.from || piece.to) {
			const ends: ILumiGraphicMark[] = [];
			if (piece.from) {
				ends.push(textMark(barX, bottom + 18, piece.from, 12.5, { tone: 'grey' }));
			}
			if (piece.to) {
				ends.push(textMark(barX + barW, bottom + 18, piece.to, 12.5, { tone: 'grey', anchor: 'end' }));
			}
			// The direction of the scale, drawn between its two ends
			ends.push({ kind: 'arrow', points: [[barX + (piece.from ? this.measurer.measure(piece.from, 12.5, 'body') + 10 : 0), bottom + 14], [barX + barW - (piece.to ? this.measurer.measure(piece.to, 12.5, 'body') + 10 : 0), bottom + 14]], tone: 'grey', size: 1.6, curved: false });
			marks.push({ kind: 'group', marks: ends });
			bottom += 26;
		}

		if (markerPosition !== undefined) {
			const mx = barX + Math.min(1, markerPosition) * barW;
			const label = piece.markerLabel ?? 'here';
			const pillW = Math.ceil(this.measurer.measure(label, 12.5, 'title') + 24);
			const pillX = Math.max(barX, Math.min(barX + barW - pillW, mx - pillW / 2));
			marks.push({
				kind: 'group',
				marks: [
					{ kind: 'pill', x: pillX, y: y0, w: pillW, h: 24, label, tone: 'orange', size: 12.5 },
					{ kind: 'arrow', points: [[mx, y0 + 26], [mx, barY - 3]], tone: 'orange', curved: false, size: 2.6 },
				],
			});
			this.remember(label, { x: pillX, y: y0, w: pillW, h: 24 });
		}
		return { marks, height: bottom - y0, rect: { x: x0, y: y0, w: available, h: bottom - y0 } };
	}

	private layoutTable(piece: Extract<ILumiBoardPiece, { kind: 'table' }>, x0: number, y0: number, available: number): IPieceLayout {
		const cols = Math.max(piece.head.length, ...piece.rows.map(row => row.length));
		const size = 13.5;
		const padX = 11;
		const cell = (row: readonly string[], c: number) => row[c] ?? '';
		// Each column wants the width of its widest cell; a table too wide is squeezed in proportion
		const wanted = Array.from({ length: cols }, (_, c) => Math.min(230, Math.max(
			this.measurer.measure(cell(piece.head, c), size, 'title'),
			...piece.rows.map(row => this.measurer.measure(cell(row, c), size, c === 0 ? 'title' : 'body')),
		)) + padX * 2 + 2);
		const total = wanted.reduce((a, b) => a + b, 0);
		const scale = total > available ? available / total : 1;
		const widths = wanted.map(w => Math.max(54, Math.floor(w * scale)));
		const tableW = widths.reduce((a, b) => a + b, 0);
		const tableX = x0 + Math.max(0, (available - tableW) / 2);
		const columnX = widths.map((_w, c) => tableX + widths.slice(0, c).reduce((a, b) => a + b, 0));
		const tone = piece.tone ?? 'sky';
		const marks: ILumiGraphicMark[] = [];
		let y = y0;

		const writeRow = (row: readonly string[], isHead: boolean): { marks: ILumiGraphicMark[]; height: number } => {
			const style: LumiBoardTextStyle = isHead ? 'title' : 'body';
			const wrapped = Array.from({ length: cols }, (_, c) => this.wrap(cell(row, c), widths[c] - padX * 2, size, c === 0 && !isHead ? 'title' : style).slice(0, 4));
			const height = Math.max(...wrapped.map(lines => lines.length)) * lineHeight(size) + 13;
			const rowMarks: ILumiGraphicMark[] = [];
			wrapped.forEach((lines, c) => lines.forEach((line, i) => {
				if (line) {
					rowMarks.push(textMark(columnX[c] + padX, y + 6 + size + i * lineHeight(size), line, size, { style: c === 0 && !isHead ? 'title' : style }));
				}
			}));
			return { marks: rowMarks, height };
		};

		if (piece.head.length > 0) {
			const head = writeRow(piece.head, true);
			marks.push({ kind: 'group', marks: [{ kind: 'highlight', x: tableX, y: y + 2, w: tableW, h: head.height - 3, tone }, ...head.marks, { kind: 'line', points: [[tableX, y + head.height], [tableX + tableW, y + head.height + 1]], tone: 'ink', size: 2.2, curved: false }] });
			y += head.height + 3;
		}
		piece.rows.forEach((row, r) => {
			const written = writeRow(row, false);
			this.remember(cell(row, 0), { x: tableX, y, w: tableW, h: written.height });
			const rowMarks = [...written.marks];
			if (r < piece.rows.length - 1) {
				rowMarks.push({ kind: 'line', points: [[tableX, y + written.height], [tableX + tableW, y + written.height]], tone: 'grey', size: 1, curved: false });
			}
			if (rowMarks.length > 0) {
				marks.push(group(rowMarks));
			}
			y += written.height + 1;
		});
		return { marks, height: y - y0, rect: { x: tableX, y: y0, w: tableW, h: y - y0 } };
	}

	private layoutTimeline(piece: Extract<ILumiBoardPiece, { kind: 'timeline' }>, x0: number, y0: number, available: number): IPieceLayout {
		const mark: ILumiGraphicMark = {
			kind: 'timeline',
			x: x0 + 8,
			y: y0 + 60,
			w: available - 16,
			events: piece.events.map(event => ({ label: event.t, caption: event.d, tone: event.tone })),
		};
		return { marks: [mark], height: 124, rect: { x: x0, y: y0, w: available, h: 124 } };
	}

	private layoutArray(piece: Extract<ILumiBoardPiece, { kind: 'array' }>, x0: number, y0: number, available: number): IPieceLayout {
		const n = piece.cells.length;
		const gap = 8;
		const cellW = Math.max(30, Math.min(50, Math.floor((available - 8 + gap) / n) - gap));
		const cellH = 38;
		const rowW = n * (cellW + gap) - gap;
		const x = x0 + (available - rowW) / 2;
		const y = y0 + (piece.title ? 22 : 0);
		const marks: ILumiGraphicMark[] = [{
			kind: 'array_row',
			x,
			y,
			title: piece.title,
			cellW,
			cellH,
			cells: piece.cells.map((cell, index) => ({ value: cell.value, index: String(index), highlight: cell.highlight, tone: cell.tone })),
		}];
		// array_row writes its title above the cells and each index under its cell
		let bottom = y + (piece.title ? 12 : 0) + cellH + 20;
		if (piece.pointers.length > 0) {
			const pointers: ILumiGraphicMark[] = [];
			for (const pointer of piece.pointers) {
				const px = x + pointer.index * (cellW + gap) + cellW / 2;
				pointers.push({ kind: 'arrow', points: [[px, bottom + 24], [px, bottom + 4]], tone: 'orange', curved: false, size: 2.4 });
				pointers.push(textMark(px, bottom + 40, pointer.label, 13.5, { style: 'title', anchor: 'middle', tone: 'orange' }));
			}
			marks.push({ kind: 'group', marks: pointers });
			bottom += 46;
		}
		return { marks, height: bottom - y0, rect: { x, y: y0, w: rowW, h: bottom - y0 } };
	}

	private layoutSnippet(piece: Extract<ILumiBoardPiece, { kind: 'snippet' }>, x0: number, y0: number, available: number): IPieceLayout {
		const size = 12.5;
		const lineH = 18;
		const maxLineWidth = available - 40;
		const lines = piece.lines.map(line => clipBoardLine(this.measurer, line, maxLineWidth, size, 'mono'));
		const w = Math.min(available, Math.max(240, this.widest(lines, size, 'mono') + 40));
		const x = x0 + (available - w) / 2;
		const top = y0 + (piece.title ? 10 : 0);
		const h = lines.length * lineH + 22;
		const marks: ILumiGraphicMark[] = [{ kind: 'box', x, y: top, w, h, tone: 'ink', fill: 'white', fillAlpha: 0.92, badge: piece.title, radius: 8 }];
		this.remember(piece.title ?? 'code', { x, y: top, w, h });
		for (const lineNumber of piece.highlight) {
			if (lineNumber >= 1 && lineNumber <= lines.length) {
				marks.push({ kind: 'highlight', x: x + 8, y: top + 12 + (lineNumber - 1) * lineH, w: w - 16, h: lineH - 1, tone: 'butter' });
			}
		}
		// Code is typed out a few lines at a time
		for (let i = 0; i < lines.length; i += 3) {
			marks.push(group(lines.slice(i, i + 3).map((line, k) => textMark(x + 18, top + 13 + size + (i + k) * lineH, line, size, { style: 'mono' }))));
		}
		const height = top + h - y0;
		return { marks, height, rect: { x, y: y0, w, h: height } };
	}

	private layoutNote(piece: Extract<ILumiBoardPiece, { kind: 'note' }>, x: number, y0: number, w: number, besideHeight: number): IPieceLayout {
		const lines = this.wrap(piece.text, w - 26, 14, 'hand');
		const h = Math.max(62, lines.length * lineHeight(14) + 30);
		// Beside a taller piece the note sits around its middle
		const y = y0 + 8 + Math.max(0, Math.min(40, (besideHeight - h) / 2));
		const tilt = (this.toneIndex % 2 === 0 ? -1 : 1) * 1.8;
		this.remember(piece.text, { x, y, w, h });
		return {
			marks: [{ kind: 'sticky', x, y, w, h, text: lines.join('\n'), tone: piece.tone ?? 'butter', tiltDeg: tilt }],
			height: y + h + 6 - y0,
			rect: { x, y: y0, w, h: y + h + 6 - y0 },
		};
	}

	private layoutLayers(piece: Extract<ILumiBoardPiece, { kind: 'layers' }>, x0: number, y0: number, available: number): IPieceLayout {
		const w = Math.min(available, 470);
		const x = x0 + (available - w) / 2;
		const sized = piece.layers.map(layer => this.sizeNode(layer, w - 32, 15, 13, 16, 9));
		const marks: ILumiGraphicMark[] = [];
		let y = y0;
		piece.layers.forEach((layer, i) => {
			const rect = { x, y, w, h: sized[i].h };
			marks.push(this.nodeBox(layer, sized[i], rect, TONE_CYCLE[(this.toneIndex + i) % TONE_CYCLE.length], 15, 13));
			y += sized[i].h + 7;
		});
		this.toneIndex += piece.layers.length;
		const height = y - 7 - y0;
		return { marks, height, rect: { x, y: y0, w, h: height } };
	}

	private layoutTree(piece: Extract<ILumiBoardPiece, { kind: 'tree' }>, x0: number, y0: number, available: number): IPieceLayout {
		interface IPlaced { node: ILumiBoardTreeNode; depth: number; w: number; h: number; label: string; span: number; x: number; children: IPlaced[] }
		const gapX = 14;
		const measure = (node: ILumiBoardTreeNode, depth: number): IPlaced => {
			const sized = this.sizeNode({ t: node.t }, 112, 13.5, 12, 10, 8);
			const children = node.children.map(child => measure(child, depth + 1));
			const childSpan = children.reduce((sum, child) => sum + child.span, 0) + Math.max(0, children.length - 1) * gapX;
			const w = Math.max(54, sized.w);
			return { node, depth, w, h: sized.h, label: sized.label, span: Math.max(w, childSpan), x: 0, children };
		};
		const root = measure(piece.root, 0);
		const squeeze = root.span > available ? available / root.span : 1;
		const levelHeights: number[] = [];
		const place = (placed: IPlaced, left: number): void => {
			placed.x = left + placed.span / 2;
			levelHeights[placed.depth] = Math.max(levelHeights[placed.depth] ?? 0, placed.h);
			const childSpan = placed.children.reduce((sum, child) => sum + child.span, 0) + Math.max(0, placed.children.length - 1) * gapX;
			let cursor = left + (placed.span - childSpan) / 2;
			for (const child of placed.children) {
				place(child, cursor);
				cursor += child.span + gapX;
			}
		};
		place(root, 0);
		const offsetX = x0 + (available - root.span * squeeze) / 2;
		const levelY = (depth: number) => y0 + levelHeights.slice(0, depth).reduce((sum, h) => sum + h + 38, 0);
		const tones = ['sky', 'mint', 'butter', 'peach'];
		const marks: ILumiGraphicMark[] = [];
		const draw = (placed: IPlaced, parent?: ILumiBoardRect): void => {
			const w = Math.max(40, placed.w * Math.min(1, squeeze * 1.04));
			const rect = { x: offsetX + placed.x * squeeze - w / 2, y: levelY(placed.depth), w, h: levelHeights[placed.depth] };
			if (parent) {
				marks.push({ kind: 'line', points: [[parent.x + parent.w / 2, parent.y + parent.h + 3], [rect.x + rect.w / 2, rect.y - 3]], tone: 'ink', size: 1.9, curved: false });
			}
			const label = squeeze < 0.85 ? this.wrap(placed.node.t, w - 12, 12.5, 'title').slice(0, 3).join('\n') : placed.label;
			this.remember(placed.node.t, rect);
			marks.push({ kind: 'box', x: rect.x, y: rect.y, w: rect.w, h: rect.h, label, tone: placed.node.tone ?? tones[placed.depth % tones.length], labelSize: squeeze < 0.85 ? 12.5 : 13.5, radius: 9 });
			for (const child of placed.children) {
				draw(child, rect);
			}
		};
		draw(root);
		const height = levelY(levelHeights.length - 1) + levelHeights[levelHeights.length - 1] - y0;
		return { marks, height, rect: { x: offsetX, y: y0, w: root.span * squeeze, h: height } };
	}

	private layoutText(piece: Extract<ILumiBoardPiece, { kind: 'text' }>, x0: number, y0: number, available: number): IPieceLayout {
		const size = piece.heading ? 17 : 15;
		const style: LumiBoardTextStyle = piece.heading ? 'title' : 'hand';
		const lines = this.wrap(piece.text, available - 12, size, style).slice(0, 6);
		const marks: ILumiGraphicMark[] = [];
		for (let i = 0; i < lines.length; i += 2) {
			marks.push(group(lines.slice(i, i + 2).map((line, k) => textMark(x0 + 6, y0 + size + (i + k) * lineHeight(size), line, size, { style }))));
		}
		const height = lines.length * lineHeight(size) + 2;
		return { marks, height, rect: { x: x0, y: y0, w: Math.min(available, this.widest(lines, size, style) + 12), h: height } };
	}

	private layoutFigure3d(piece: Extract<ILumiBoardPiece, { kind: 'figure3d' }>, x0: number, y0: number, available: number): IPieceLayout {
		const mark = this.options.normalizeRawMark?.({ ...piece.raw, kind: 'figure3d' });
		if (!mark || mark.kind !== 'figure3d') {
			return { marks: [], height: 0, rect: { x: x0, y: y0, w: 0, h: 0 } };
		}
		const w = Math.min(available, 560);
		const h = 320;
		const x = x0 + (available - w) / 2;
		return { marks: [{ ...mark, x, y: y0, w, h }], height: h, rect: { x, y: y0, w, h } };
	}

	private layoutRaw(piece: Extract<ILumiBoardPiece, { kind: 'raw' }>, x0: number, y0: number, available: number): IPieceLayout {
		const mark = this.options.normalizeRawMark?.(piece.raw);
		if (!mark) {
			return { marks: [], height: 0, rect: { x: x0, y: y0, w: 0, h: 0 } };
		}
		// The model placed it on a board of its own imagining: keep its x, bring it to this row
		const bounds = getLumiMarkBounds(mark);
		const dx = bounds.x < x0 ? x0 - bounds.x : bounds.x + bounds.w > x0 + available ? x0 + available - (bounds.x + bounds.w) : 0;
		const moved = shiftMark(mark, dx, y0 - bounds.y);
		return { marks: [moved], height: bounds.h, rect: { x: bounds.x + dx, y: y0, w: bounds.w, h: bounds.h } };
	}

	/** Emphasis on something already on the board. Takes no room of its own. */
	private layoutMarkBack(piece: Extract<ILumiBoardPiece, { kind: 'mark' }>): ILumiGraphicMark[] {
		const rect = this.findRegion(piece.target);
		if (!rect) {
			return [];
		}
		if (piece.style === 'ring') {
			return [{ kind: 'circle', cx: rect.x + rect.w / 2, cy: rect.y + rect.h / 2, r: Math.max(rect.w, rect.h) / 2, rx: rect.w / 2 + 12, ry: rect.h / 2 + 10, tone: piece.tone ?? 'coral', fillAlpha: 0 }];
		}
		if (piece.style === 'underline') {
			return [{ kind: 'line', points: [[rect.x + 4, rect.y + rect.h + 5], [rect.x + rect.w / 2, rect.y + rect.h + 7], [rect.x + rect.w - 4, rect.y + rect.h + 5]], tone: piece.tone ?? 'coral', size: 3, curved: true }];
		}
		return [{ kind: 'highlight', x: rect.x - 4, y: rect.y - 3, w: rect.w + 8, h: rect.h + 6, tone: piece.tone ?? 'butter' }];
	}
}
