/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { cleanBoardText, cleanSpokenText } from './lumiBoardText.js';

/**
 * The whiteboard script: what the model writes when it explains something on the board.
 *
 * The model streams JSON objects, one per beat. Each beat is a line to say aloud plus the pieces
 * to draw while it is said. Pieces carry meaning only (a flow, a graph, a table); the composer
 * turns them into positioned marks. The parser here hands back each beat the moment its object
 * has fully arrived, so drawing and speech start while the model is still writing the rest.
 */

export interface ILumiBoardNode {
	readonly t: string;
	readonly d?: string;
	readonly tone?: string;
	readonly badge?: string;
}

export interface ILumiBoardTreeNode {
	readonly t: string;
	readonly tone?: string;
	readonly children: readonly ILumiBoardTreeNode[];
}

export interface ILumiBoardGraphSeries {
	readonly label?: string;
	readonly tone?: string;
	readonly fn?: string;
	readonly points?: ReadonlyArray<readonly [number, number]>;
	readonly dashed?: boolean;
}

export interface ILumiBoardGraphMarker {
	readonly x: number;
	readonly y: number;
	readonly label?: string;
	readonly tone?: string;
}

export type LumiBoardBulletStyle = 'dot' | 'check' | 'cross' | 'num';
export type LumiBoardMarkStyle = 'highlight' | 'ring' | 'underline';

export type ILumiBoardPiece =
	| { readonly kind: 'flow'; readonly nodes: readonly ILumiBoardNode[]; readonly loop: boolean; readonly loopLabel?: string; readonly edgeLabels: readonly string[]; readonly tone?: string }
	| { readonly kind: 'cycle'; readonly nodes: readonly ILumiBoardNode[]; readonly center?: string; readonly tone?: string }
	| { readonly kind: 'cards'; readonly cards: readonly ILumiBoardNode[]; readonly cols?: number }
	| { readonly kind: 'compare'; readonly columns: ReadonlyArray<{ readonly t: string; readonly items: readonly string[]; readonly tone?: string }> }
	| { readonly kind: 'bullets'; readonly items: readonly string[]; readonly title?: string; readonly style: LumiBoardBulletStyle; readonly tone?: string }
	| { readonly kind: 'formula'; readonly text: string; readonly caption?: string; readonly tone?: string }
	| {
		readonly kind: 'graph';
		readonly xLabel?: string;
		readonly yLabel?: string;
		readonly xRange: readonly [number, number];
		readonly yRange?: readonly [number, number];
		readonly series: readonly ILumiBoardGraphSeries[];
		readonly markers: readonly ILumiBoardGraphMarker[];
	}
	| { readonly kind: 'scale'; readonly from?: string; readonly to?: string; readonly bands: readonly ILumiBoardNode[]; readonly marker?: number | string; readonly markerLabel?: string }
	| { readonly kind: 'table'; readonly head: readonly string[]; readonly rows: ReadonlyArray<readonly string[]>; readonly tone?: string }
	| { readonly kind: 'timeline'; readonly events: readonly ILumiBoardNode[] }
	| { readonly kind: 'array'; readonly cells: ReadonlyArray<{ readonly value: string; readonly highlight: boolean; readonly tone?: string }>; readonly title?: string; readonly pointers: ReadonlyArray<{ readonly index: number; readonly label: string }> }
	| { readonly kind: 'snippet'; readonly lines: readonly string[]; readonly title?: string; readonly highlight: readonly number[] }
	| { readonly kind: 'note'; readonly text: string; readonly tone?: string }
	| { readonly kind: 'layers'; readonly layers: readonly ILumiBoardNode[] }
	| { readonly kind: 'tree'; readonly root: ILumiBoardTreeNode }
	| { readonly kind: 'text'; readonly text: string; readonly heading: boolean }
	| { readonly kind: 'mark'; readonly target: string; readonly style: LumiBoardMarkStyle; readonly tone?: string }
	| { readonly kind: 'figure3d'; readonly raw: Record<string, unknown> }
	| { readonly kind: 'raw'; readonly raw: Record<string, unknown> };

export interface ILumiBoardCodeAnchor {
	readonly path?: string;
	readonly startLine: number;
	readonly endLine: number;
}

export interface ILumiBoardBeat {
	readonly say: string;
	readonly label?: string;
	readonly code?: ILumiBoardCodeAnchor;
	readonly pieces: readonly ILumiBoardPiece[];
}

export interface ILumiBoardHeader {
	readonly title: string;
	readonly subtitle?: string;
}

export type LumiBoardScriptEvent =
	| { readonly type: 'header'; readonly header: ILumiBoardHeader }
	| { readonly type: 'beat'; readonly beat: ILumiBoardBeat };

// ---------------------------------------------------------------------------------------------
// Tolerant reading of what a model wrote
// ---------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

function firstString(source: Json, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = source[key];
		if (typeof value === 'string' && value.trim()) {
			return value;
		}
		if (typeof value === 'number' && Number.isFinite(value)) {
			return String(value);
		}
	}
	return undefined;
}

function toFiniteNumber(value: unknown): number | undefined {
	const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
	return Number.isFinite(n) ? n : undefined;
}

function toPair(value: unknown): readonly [number, number] | undefined {
	if (!Array.isArray(value) || value.length < 2) {
		return undefined;
	}
	const a = toFiniteNumber(value[0]);
	const b = toFiniteNumber(value[1]);
	return a !== undefined && b !== undefined ? [a, b] : undefined;
}

function toList(value: unknown): unknown[] {
	if (Array.isArray(value)) {
		return value;
	}
	return value === undefined || value === null ? [] : [value];
}

const TEXT_KEYS = ['t', 'title', 'label', 'name', 'text', 'step', 'value', 'head'] as const;
const DETAIL_KEYS = ['d', 'detail', 'details', 'desc', 'description', 'sub', 'sublabel', 'subtitle', 'caption', 'body', 'note'] as const;

function toTone(source: Json): string | undefined {
	const tone = firstString(source, ['tone', 'color', 'colour']);
	return tone ? tone.trim().toLowerCase() : undefined;
}

function toNode(value: unknown, titleLimit = 60, detailLimit = 110): ILumiBoardNode | undefined {
	if (typeof value === 'string' || typeof value === 'number') {
		const t = cleanBoardText(value, titleLimit);
		return t ? { t } : undefined;
	}
	if (!isRecord(value)) {
		return undefined;
	}
	const t = cleanBoardText(firstString(value, TEXT_KEYS), titleLimit);
	const d = detailLimit > 0 ? cleanBoardText(firstString(value, DETAIL_KEYS), detailLimit) : '';
	if (!t && !d) {
		return undefined;
	}
	const badge = cleanBoardText(firstString(value, ['badge', 'tag', 'n', 'num']), 8);
	return { t: t || d, d: t && d ? d : undefined, tone: toTone(value), badge: badge || undefined };
}

function toNodes(value: unknown, limit: number, titleLimit?: number, detailLimit?: number): ILumiBoardNode[] {
	return toList(value).map(v => toNode(v, titleLimit, detailLimit)).filter((n): n is ILumiBoardNode => Boolean(n)).slice(0, limit);
}

function toStrings(value: unknown, limit: number, maxLength = 140): string[] {
	return toList(value)
		.map(v => (isRecord(v) ? cleanBoardText(firstString(v, [...TEXT_KEYS, ...DETAIL_KEYS]), maxLength) : cleanBoardText(v, maxLength)))
		.filter(Boolean)
		.slice(0, limit);
}

function toTreeNode(value: unknown, depth: number, budget: { left: number }): ILumiBoardTreeNode | undefined {
	if (budget.left <= 0) {
		return undefined;
	}
	if (typeof value === 'string' || typeof value === 'number') {
		const t = cleanBoardText(value, 40);
		if (!t) {
			return undefined;
		}
		budget.left--;
		return { t, children: [] };
	}
	if (!isRecord(value)) {
		return undefined;
	}
	const t = cleanBoardText(firstString(value, TEXT_KEYS), 40);
	if (!t) {
		return undefined;
	}
	budget.left--;
	const children = depth >= 3 ? [] : toList(value['children'] ?? value['kids'] ?? value['nodes'])
		.map(child => toTreeNode(child, depth + 1, budget))
		.filter((n): n is ILumiBoardTreeNode => Boolean(n))
		.slice(0, 5);
	return { t, tone: toTone(value), children };
}

/** Piece names a model may use, mapped to the piece they mean. */
const PIECE_ALIASES: Readonly<Record<string, ILumiBoardPiece['kind']>> = {
	flow: 'flow', pipeline: 'flow', steps: 'flow', process: 'flow', sequence: 'flow',
	cycle: 'cycle', loop: 'cycle',
	cards: 'cards', card: 'cards', grid: 'cards', pillars: 'cards', boxes: 'cards',
	compare: 'compare', comparison: 'compare', versus: 'compare', vs: 'compare',
	bullets: 'bullets', list: 'bullets', checklist: 'bullets', points: 'bullets',
	formula: 'formula', equation: 'formula', math: 'formula',
	graph: 'graph', chart: 'graph', plot: 'graph',
	scale: 'scale', dial: 'scale', spectrum: 'scale', ladder: 'scale', levels: 'scale',
	table: 'table',
	timeline: 'timeline',
	array: 'array', array_row: 'array',
	snippet: 'snippet', codeblock: 'snippet', code_block: 'snippet',
	note: 'note', sticky: 'note', callout: 'note', aside: 'note',
	layers: 'layers', stack: 'layers',
	tree: 'tree', hierarchy: 'tree',
	text: 'text', paragraph: 'text', heading: 'text',
	mark: 'mark', highlight: 'mark', ring: 'mark', underline: 'mark', emphasize: 'mark',
	figure3d: 'figure3d', model3d: 'figure3d',
};

const PRIMARY_PIECE_NAMES = new Set(['flow', 'cycle', 'cards', 'compare', 'bullets', 'formula', 'graph', 'scale', 'table', 'timeline', 'array', 'snippet', 'note', 'layers', 'tree', 'figure3d', 'mark']);

/** Marks from the older positioned vocabulary. Only read as such when they carry coordinates. */
const POSITIONED_KINDS = new Set(['box', 'pill', 'sticky', 'circle', 'arrow', 'line', 'highlight', 'text', 'array_row', 'graph', 'timeline', 'check', 'cross', 'figure3d']);

function hasCoordinates(source: Json): boolean {
	return toFiniteNumber(source['x']) !== undefined && toFiniteNumber(source['y']) !== undefined
		|| toFiniteNumber(source['cx']) !== undefined
		|| Array.isArray(source['points']) && toPair((source['points'] as unknown[])[0]) !== undefined;
}

const GREEK_WORDS: Readonly<Record<string, string>> = { alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', Delta: 'Δ', epsilon: 'ε', theta: 'θ', lambda: 'λ', mu: 'μ', pi: 'π', sigma: 'σ', Sigma: 'Σ', tau: 'τ', phi: 'φ', omega: 'ω' };

/** In a formula, a Greek letter spelled out ("lambda_t", "Delta T") is written as the letter. */
function spellGreek(formula: string): string {
	return formula.replace(/(?<![A-Za-z])(?<word>alpha|beta|gamma|delta|Delta|epsilon|theta|lambda|mu|pi|sigma|Sigma|tau|phi|omega)(?![A-Za-z])/g, (_whole, word: string) => GREEK_WORDS[word]);
}

function normalizePiece(value: unknown): ILumiBoardPiece | undefined {
	if (typeof value === 'string') {
		const text = cleanBoardText(value, 200);
		return text ? { kind: 'text', text, heading: false } : undefined;
	}
	if (!isRecord(value)) {
		return undefined;
	}

	const declared = firstString(value, ['kind', 'type', 'piece'])?.trim().toLowerCase();
	if (declared && POSITIONED_KINDS.has(declared) && hasCoordinates(value)) {
		return declared === 'figure3d' ? { kind: 'figure3d', raw: value } : { kind: 'raw', raw: { ...value, kind: declared } };
	}

	// Either {"flow": [...], ...options} or {"kind": "flow", "nodes": [...], ...options}
	let alias = declared && Object.hasOwn(PIECE_ALIASES, declared) ? declared : undefined;
	let payload: unknown;
	if (!alias) {
		// A piece's own name wins over words that double as options ("loop", "highlight", "points")
		const carriesContent = (key: string) => typeof value[key] === 'string' || typeof value[key] === 'object' && value[key] !== null;
		const keys = Object.keys(value).filter(key => Object.hasOwn(PIECE_ALIASES, key.toLowerCase()) && carriesContent(key));
		const found = keys.find(key => PRIMARY_PIECE_NAMES.has(key.toLowerCase()))
			?? keys.find(key => key !== 'title' && key !== 'label' && key !== 'text')
			?? keys.find(key => key === 'text');
		if (!found) {
			return undefined;
		}
		payload = value[found];
		alias = found.toLowerCase();
	}
	const kind = PIECE_ALIASES[alias];
	// Options may sit beside the payload or inside it
	const options: Json = isRecord(payload) ? { ...value, ...payload } : value;
	const items = (...keys: string[]): unknown => {
		if (Array.isArray(payload)) {
			return payload;
		}
		for (const key of keys) {
			if (options[key] !== undefined) {
				return options[key];
			}
		}
		return typeof payload === 'string' || typeof payload === 'number' ? payload : undefined;
	};
	const tone = toTone(options);

	switch (kind) {
		case 'flow': {
			const nodes = toNodes(items('nodes', 'steps', 'items', 'stages'), 9, 44, 70);
			if (nodes.length < 2) {
				return nodes.length === 1 ? { kind: 'cards', cards: nodes } : undefined;
			}
			const loop = options['loop'] === true || options['closed'] === true || typeof options['loop'] === 'string';
			const loopLabel = cleanBoardText(typeof options['loop'] === 'string' ? options['loop'] : firstString(options, ['loopLabel', 'feedback']), 28);
			return { kind: 'flow', nodes, loop, loopLabel: loopLabel || undefined, edgeLabels: toStrings(options['edgeLabels'] ?? options['labels'] ?? options['edges'], 9, 22), tone };
		}
		case 'cycle': {
			const nodes = toNodes(items('nodes', 'steps', 'items', 'stages'), 8, 36, 0);
			if (nodes.length < 3) {
				return nodes.length === 2 ? { kind: 'flow', nodes, loop: true, edgeLabels: [], tone } : undefined;
			}
			return { kind: 'cycle', nodes, center: cleanBoardText(firstString(options, ['center', 'centre', 'around', 'hub']), 36) || undefined, tone };
		}
		case 'cards': {
			const cards = toNodes(items('cards', 'items', 'nodes'), 8, 44, 120);
			if (cards.length === 0) {
				return undefined;
			}
			const cols = toFiniteNumber(options['cols'] ?? options['columns']);
			return { kind: 'cards', cards, cols: cols !== undefined ? Math.max(1, Math.min(4, Math.round(cols))) : undefined };
		}
		case 'compare': {
			let rawColumns = toList(items('columns', 'sides', 'options', 'items'));
			if (rawColumns.length === 0 && (options['left'] !== undefined || options['right'] !== undefined)) {
				rawColumns = [options['left'], options['right']];
			}
			const columns = rawColumns
				.map(column => {
					if (!isRecord(column)) {
						return undefined;
					}
					const t = cleanBoardText(firstString(column, TEXT_KEYS), 40);
					const columnItems = toStrings(column['items'] ?? column['points'] ?? column['bullets'] ?? column['d'], 6, 90);
					return t || columnItems.length > 0 ? { t: t || 'Option', items: columnItems, tone: toTone(column) } : undefined;
				})
				.filter((c): c is { t: string; items: string[]; tone: string | undefined } => Boolean(c))
				.slice(0, 3);
			return columns.length >= 2 ? { kind: 'compare', columns } : undefined;
		}
		case 'bullets': {
			const list = toStrings(items('items', 'points', 'bullets'), 7, 130);
			if (list.length === 0) {
				return undefined;
			}
			const rawStyle = firstString(options, ['style', 'marker'])?.toLowerCase() ?? '';
			const style: LumiBoardBulletStyle = rawStyle.startsWith('check') || rawStyle === 'tick' ? 'check' : rawStyle.startsWith('cross') || rawStyle === 'x' ? 'cross' : rawStyle.startsWith('num') ? 'num' : 'dot';
			return { kind: 'bullets', items: list, title: cleanBoardText(options['title'] ?? options['heading'], 60) || undefined, style, tone };
		}
		case 'formula': {
			const text = spellGreek(cleanBoardText(typeof payload === 'string' ? payload : firstString(options, ['text', 'expr', 'expression', 'equation', 'formula', 'math']), 150));
			return text ? { kind: 'formula', text, caption: cleanBoardText(firstString(options, ['caption', 'note', 'meaning', 'd']), 150) || undefined, tone } : undefined;
		}
		case 'graph': {
			const series: ILumiBoardGraphSeries[] = [];
			for (const raw of toList(options['series'] ?? options['curves'] ?? options['functions'] ?? options['lines']).slice(0, 4)) {
				if (typeof raw === 'string') {
					series.push({ fn: raw });
					continue;
				}
				if (!isRecord(raw)) {
					continue;
				}
				const fn = firstString(raw, ['fn', 'fnExpr', 'expr', 'f', 'function', 'y']);
				const points = toList(raw['points'] ?? raw['data']).map(toPair).filter((p): p is readonly [number, number] => Boolean(p));
				if (!fn && points.length < 2) {
					continue;
				}
				series.push({
					label: cleanBoardText(firstString(raw, ['label', 'name', 't', 'title']), 30) || undefined,
					tone: toTone(raw),
					fn: fn?.replace(/\*\*/g, '^'),
					points: points.length >= 2 ? points : undefined,
					dashed: raw['dashed'] === true,
				});
			}
			if (series.length === 0) {
				return undefined;
			}
			const markers: ILumiBoardGraphMarker[] = [];
			for (const raw of toList(options['markers'] ?? options['points'] ?? options['dots']).slice(0, 4)) {
				if (!isRecord(raw)) {
					continue;
				}
				const x = toFiniteNumber(raw['x']);
				const y = toFiniteNumber(raw['y']);
				if (x !== undefined) {
					markers.push({ x, y: y ?? NaN, label: cleanBoardText(firstString(raw, ['label', 'name', 't']), 26) || undefined, tone: toTone(raw) });
				}
			}
			const xRange = toPair(options['xRange'] ?? options['xrange'] ?? options['domain']) ?? [0, 1];
			return {
				kind: 'graph',
				xLabel: cleanBoardText(firstString(options, ['x', 'xLabel', 'xlabel', 'xAxis']), 30) || undefined,
				yLabel: cleanBoardText(firstString(options, ['y', 'yLabel', 'ylabel', 'yAxis']), 30) || undefined,
				xRange: xRange[1] > xRange[0] ? xRange : [xRange[1], xRange[0] === xRange[1] ? xRange[0] + 1 : xRange[0]],
				yRange: toPair(options['yRange'] ?? options['yrange'] ?? options['range']),
				series,
				markers,
			};
		}
		case 'scale': {
			const bands = toNodes(items('bands', 'levels', 'steps', 'items', 'stops'), 7, 26, 44);
			if (bands.length < 2) {
				return undefined;
			}
			const rawMarker = options['marker'] ?? options['at'] ?? options['value'];
			const marker = typeof rawMarker === 'string' && toFiniteNumber(rawMarker) === undefined ? cleanBoardText(rawMarker, 30) : toFiniteNumber(rawMarker);
			return {
				kind: 'scale',
				from: cleanBoardText(firstString(options, ['from', 'low', 'min', 'start']), 22) || undefined,
				to: cleanBoardText(firstString(options, ['to', 'high', 'max', 'end']), 22) || undefined,
				bands,
				marker: marker === '' ? undefined : marker,
				markerLabel: cleanBoardText(firstString(options, ['markerLabel', 'markerText', 'pointer']), 30) || undefined,
			};
		}
		case 'table': {
			const head = toStrings(options['head'] ?? options['header'] ?? options['headers'] ?? options['columns'], 5, 28);
			const rows = toList(options['rows'] ?? options['body'] ?? (Array.isArray(payload) ? payload : undefined))
				.map(row => (Array.isArray(row) ? row : isRecord(row) ? Object.values(row) : []).map(cell => cleanBoardText(cell, 70)).slice(0, 5))
				.filter(row => row.some(Boolean))
				.slice(0, 6);
			return rows.length > 0 ? { kind: 'table', head, rows, tone } : undefined;
		}
		case 'timeline': {
			const events = toNodes(items('events', 'items', 'steps'), 6, 26, 48);
			return events.length >= 2 ? { kind: 'timeline', events } : undefined;
		}
		case 'array': {
			const highlighted = new Set(toList(options['highlight'] ?? options['active']).map(toFiniteNumber).filter((n): n is number => n !== undefined));
			const cells = toList(items('cells', 'values', 'items')).slice(0, 12).map((cell, index) => {
				if (isRecord(cell)) {
					return { value: cleanBoardText(firstString(cell, ['value', 'v', 't', 'label']), 8), highlight: cell['highlight'] === true || highlighted.has(index), tone: toTone(cell) };
				}
				return { value: cleanBoardText(cell, 8), highlight: highlighted.has(index), tone: undefined };
			});
			if (cells.length === 0) {
				return undefined;
			}
			const pointers: Array<{ index: number; label: string }> = [];
			if (isRecord(options['pointers'])) {
				for (const [key, label] of Object.entries(options['pointers'])) {
					const index = toFiniteNumber(key);
					const text = cleanBoardText(label, 14);
					if (index !== undefined && index >= 0 && index < cells.length && text) {
						pointers.push({ index, label: text });
					}
				}
			}
			return { kind: 'array', cells, title: cleanBoardText(options['title'] ?? options['name'], 40) || undefined, pointers };
		}
		case 'snippet': {
			const source = typeof payload === 'string' ? payload : Array.isArray(payload) ? payload.join('\n') : firstString(options, ['code', 'text', 'source', 'lines']) ?? (Array.isArray(options['lines']) ? (options['lines'] as unknown[]).join('\n') : '');
			const lines = String(source).replace(/\t/g, '  ').split('\n').map(line => line.replace(/\s+$/, '')).filter((line, index, all) => line || (index > 0 && index < all.length - 1)).slice(0, 10);
			if (lines.length === 0) {
				return undefined;
			}
			const highlight = toList(options['highlight'] ?? options['highlightLines']).map(toFiniteNumber).filter((n): n is number => n !== undefined);
			return { kind: 'snippet', lines, title: cleanBoardText(options['title'] ?? options['name'], 40) || undefined, highlight };
		}
		case 'note': {
			const text = cleanBoardText(typeof payload === 'string' ? payload : firstString(options, ['text', 'note', 't', 'label']), 130);
			return text ? { kind: 'note', text, tone } : undefined;
		}
		case 'layers': {
			const layers = toNodes(items('layers', 'items', 'levels'), 6, 44, 90);
			return layers.length >= 2 ? { kind: 'layers', layers } : undefined;
		}
		case 'tree': {
			const root = toTreeNode(isRecord(payload) ? payload : options['root'] ?? options, 0, { left: 24 });
			return root && root.children.length > 0 ? { kind: 'tree', root } : undefined;
		}
		case 'text': {
			const text = cleanBoardText(typeof payload === 'string' ? payload : firstString(options, ['text', 'heading', 't']), 220);
			return text ? { kind: 'text', text, heading: alias === 'heading' || options['style'] === 'heading' } : undefined;
		}
		case 'mark': {
			const target = cleanBoardText(typeof payload === 'string' ? payload : firstString(options, ['target', 'label', 'on', 't', 'text']), 60);
			if (!target) {
				return undefined;
			}
			const rawStyle = (firstString(options, ['style']) ?? alias).toLowerCase();
			const style: LumiBoardMarkStyle = rawStyle.startsWith('ring') || rawStyle.startsWith('circle') ? 'ring' : rawStyle.startsWith('under') ? 'underline' : 'highlight';
			return { kind: 'mark', target, style, tone };
		}
		case 'figure3d':
			return isRecord(payload) ? { kind: 'figure3d', raw: payload } : isRecord(options) && Array.isArray(options['parts']) ? { kind: 'figure3d', raw: options } : undefined;
		default:
			return undefined;
	}
}

function normalizeCodeAnchor(value: unknown, fallbackPath?: unknown): ILumiBoardCodeAnchor | undefined {
	let start: number | undefined;
	let end: number | undefined;
	let path: string | undefined = typeof fallbackPath === 'string' && fallbackPath.trim() ? fallbackPath.trim() : undefined;
	if (Array.isArray(value)) {
		start = toFiniteNumber(value[0]);
		end = toFiniteNumber(value[1]);
	} else if (typeof value === 'string') {
		const match = /(?<start>\d+)\s*(?:-|–|to|:)\s*(?<end>\d+)/.exec(value) ?? /(?<start>\d+)/.exec(value);
		start = toFiniteNumber(match?.groups?.['start']);
		end = toFiniteNumber(match?.groups?.['end']);
	} else if (typeof value === 'number') {
		start = value;
	} else if (isRecord(value)) {
		start = toFiniteNumber(value['start'] ?? value['startLine'] ?? value['from'] ?? value['line']);
		end = toFiniteNumber(value['end'] ?? value['endLine'] ?? value['to']);
		if (typeof value['path'] === 'string' && value['path'].trim()) {
			path = value['path'].trim();
		}
	}
	if (start === undefined || start < 1) {
		return undefined;
	}
	const startLine = Math.floor(start);
	return { path, startLine, endLine: Math.max(startLine, Math.floor(end ?? startLine)) };
}

const SAY_KEYS = ['say', 'narration', 'speak', 'voice', 'spoken'] as const;
const DRAW_KEYS = ['draw', 'pieces', 'visuals', 'marks', 'diagram'] as const;

/** One object of the stream, read as a header or a beat. Anything else is dropped. */
export function normalizeBoardObject(value: unknown): LumiBoardScriptEvent | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const say = cleanSpokenText(firstString(value, SAY_KEYS));
	const drawKey = DRAW_KEYS.find(key => value[key] !== undefined);
	let pieces = drawKey ? toList(value[drawKey]).map(normalizePiece).filter((p): p is ILumiBoardPiece => Boolean(p)) : [];
	if (!drawKey && !say) {
		// A bare piece outside any beat, or the header
		const piece = normalizePiece(value);
		if (!piece || piece.kind === 'text') {
			const title = cleanBoardText(firstString(value, ['title', 'heading', 'topic']), 70);
			return title ? { type: 'header', header: { title, subtitle: cleanBoardText(firstString(value, ['subtitle', 'summary', 'goal', 'd']), 150) || undefined } } : undefined;
		}
		pieces = [piece];
	} else if (!drawKey) {
		// {"say": "...", "flow": [...]}: the piece written straight on the beat
		const inline = normalizePiece(Object.fromEntries(Object.entries(value).filter(([key]) => !(SAY_KEYS as readonly string[]).includes(key) && key !== 'label' && key !== 'title' && key !== 'code')));
		if (inline && inline.kind !== 'text') {
			pieces = [inline];
		}
	}
	if (!say && pieces.length === 0) {
		return undefined;
	}
	const label = cleanBoardText(firstString(value, ['label', 'title', 'heading', 'name']), 48);
	return {
		type: 'beat',
		beat: {
			say,
			label: label || undefined,
			code: normalizeCodeAnchor(value['code'] ?? value['lines'] ?? value['anchor'], value['path']),
			pieces: pieces.slice(0, 4),
		},
	};
}

/**
 * Puts back the brackets a model dropped or doubled: an array left open before the next key
 * ("draw": [{...}, "code": ...), a closer of the wrong kind, closers with nothing to close,
 * and whatever is still open at the end.
 */
function repairJsonStructure(text: string): string {
	let out = '';
	const open: string[] = [];
	const n = text.length;
	let i = 0;
	while (i < n) {
		const ch = text[i];
		if (ch === '"') {
			let j = i + 1;
			while (j < n && text[j] !== '"') {
				j += text[j] === '\\' ? 2 : 1;
			}
			let next = j + 1;
			while (next < n && /\s/.test(text[next])) {
				next++;
			}
			if (text[next] === ':' && open[open.length - 1] === ']') {
				// A key where an array element should be: the array was never closed
				out = `${out.replace(/,\s*$/, '')}],`;
				open.pop();
			}
			out += j >= n ? `${text.slice(i)}"` : text.slice(i, j + 1);
			i = j + 1;
			continue;
		}
		if (ch === '{') {
			open.push('}');
		} else if (ch === '[') {
			open.push(']');
		} else if (ch === '}' || ch === ']') {
			if (!open.includes(ch)) {
				i++;
				continue;
			}
			while (open[open.length - 1] !== ch) {
				out += open.pop();
			}
			open.pop();
		}
		out += ch;
		i++;
	}
	while (open.length > 0) {
		out += open.pop();
	}
	return out;
}

/** JSON.parse that survives the slips models make; undefined when nothing can be recovered. */
export function parseTolerantJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		// Models slip in trailing commas, typographic quotes, comments and lost brackets
	}
	const tidy = (source: string) => source
		.replace(/[“”]/g, '"')
		.replace(/^\s*\/\/.*$/gm, '')
		.replace(/,\s*(?<close>[}\]])/g, '$<close>');
	for (const candidate of [tidy(text), tidy(repairJsonStructure(text))]) {
		try {
			return JSON.parse(candidate);
		} catch {
			// try the next repair
		}
	}
	return undefined;
}

/**
 * Finds complete JSON objects in text that is still arriving.
 *
 * Beats are top-level objects, one after another. Some models wrap them anyway, in an array
 * (handled for free: brackets outside objects are ignored) or in {"title": ..., "beats": [...]}.
 * In that second shape the outer object only closes at the very end, so its inner objects are
 * handed out as they close instead.
 */
export class LumiBoardScriptParser {
	private buffer = '';
	private scanned = 0;
	private depth = 0;
	private inString = false;
	private escaped = false;
	private objectStart = -1;
	private wrapperStart = -1;
	private wrapped = false;
	private emittedBeats = 0;
	private headerSeen = false;

	/** Beats handed out so far. */
	get beatCount(): number {
		return this.emittedBeats;
	}

	/** Starts over (another model is answering from the top). */
	reset(): void {
		this.buffer = '';
		this.scanned = 0;
		this.depth = 0;
		this.inString = false;
		this.escaped = false;
		this.objectStart = -1;
		this.wrapperStart = -1;
		this.wrapped = false;
		this.emittedBeats = 0;
		this.headerSeen = false;
	}

	push(delta: string): LumiBoardScriptEvent[] {
		this.buffer += delta;
		const events: LumiBoardScriptEvent[] = [];
		const beatDepth = () => (this.wrapped ? 2 : 1);

		for (; this.scanned < this.buffer.length; this.scanned++) {
			const ch = this.buffer[this.scanned];
			if (ch === '\n') {
				// A JSON string cannot hold a raw line break, so one that is still open was never closed
				this.inString = false;
				this.escaped = false;
				this.resyncAtLineEnd(events);
				continue;
			}
			if (this.inString) {
				if (this.escaped) {
					this.escaped = false;
				} else if (ch === '\\') {
					this.escaped = true;
				} else if (ch === '"') {
					this.inString = false;
				}
				continue;
			}
			if (ch === '"') {
				if (this.depth > 0) {
					this.inString = true;
				}
				continue;
			}
			if (ch === '{') {
				this.depth++;
				if (this.depth === 1) {
					this.wrapperStart = this.scanned;
					this.objectStart = this.scanned;
				} else if (this.depth === 2 && this.wrapped) {
					this.objectStart = this.scanned;
				}
				continue;
			}
			if (ch === '[' && this.depth === 1 && !this.wrapped) {
				// {"title": "...", "beats": [ ... — from here on, inner objects are the beats
				const prefix = this.buffer.slice(this.wrapperStart, this.scanned);
				const key = /"(?<key>[A-Za-z_]+)"\s*:\s*$/.exec(prefix)?.groups?.['key']?.toLowerCase();
				if (key && ['beats', 'steps', 'scenes', 'script', 'board', 'lines', 'frames'].includes(key)) {
					this.wrapped = true;
					const header = normalizeBoardObject(parseTolerantJson(`${prefix}[]}`));
					if (header?.type === 'header' && !this.headerSeen) {
						this.headerSeen = true;
						events.push(header);
					}
				}
				continue;
			}
			if (ch === '}' && this.depth > 0) {
				const closing = this.depth;
				this.depth--;
				if (closing === beatDepth() && this.objectStart >= 0) {
					const event = normalizeBoardObject(parseTolerantJson(this.buffer.slice(this.objectStart, this.scanned + 1)));
					this.objectStart = -1;
					if (event?.type === 'beat') {
						this.emittedBeats++;
						events.push(event);
					} else if (event?.type === 'header' && !this.headerSeen && this.emittedBeats === 0) {
						this.headerSeen = true;
						events.push(event);
					}
				}
				if (this.depth === 0) {
					this.wrapped = false;
					this.wrapperStart = -1;
				}
			}
		}
		return events;
	}

	/**
	 * A beat that lost a closing brace swallows the beats after it. When the line that just ended
	 * is a whole beat by itself while an earlier object is still open, that earlier object is
	 * closed by hand and both are handed out.
	 */
	private resyncAtLineEnd(events: LumiBoardScriptEvent[]): void {
		const beatDepth = this.wrapped ? 2 : 1;
		if (this.objectStart < 0 || this.depth < beatDepth) {
			return;
		}
		const segment = this.buffer.slice(this.objectStart, this.scanned);
		const lastBreak = segment.lastIndexOf('\n');
		if (lastBreak < 0) {
			return;
		}
		const lastLine = segment.slice(lastBreak + 1).trim().replace(/,$/, '');
		if (!lastLine.startsWith('{') || !lastLine.endsWith('}')) {
			return;
		}
		const whole = normalizeBoardObject(parseTolerantJson(lastLine));
		if (whole?.type !== 'beat' || !whole.beat.say) {
			return;
		}
		const earlier = normalizeBoardObject(parseTolerantJson(repairJsonStructure(segment.slice(0, lastBreak).trim().replace(/,$/, ''))));
		for (const event of [earlier, whole]) {
			if (event?.type === 'beat') {
				this.emittedBeats++;
				events.push(event);
			}
		}
		this.objectStart = -1;
		this.depth = beatDepth - 1;
	}

	/** The stream ended. A last object cut off mid-way is closed and read if that makes it whole. */
	finish(): LumiBoardScriptEvent[] {
		const recovered: LumiBoardScriptEvent[] = [];
		this.resyncAtLineEnd(recovered);
		if (recovered.length > 0 || this.depth === 0 || this.objectStart < 0) {
			return recovered;
		}
		let tail = this.buffer.slice(this.objectStart);
		if (this.inString) {
			tail += '"';
		}
		// Close what is still open, innermost first
		const closers: string[] = [];
		let inString = false;
		let escaped = false;
		for (const ch of tail) {
			if (inString) {
				if (escaped) {
					escaped = false;
				} else if (ch === '\\') {
					escaped = true;
				} else if (ch === '"') {
					inString = false;
				}
			} else if (ch === '"') {
				inString = true;
			} else if (ch === '{') {
				closers.push('}');
			} else if (ch === '[') {
				closers.push(']');
			} else if (ch === '}' || ch === ']') {
				closers.pop();
			}
		}
		const event = normalizeBoardObject(parseTolerantJson(tail.replace(/[,:]\s*$/, '') + closers.reverse().join('')))
			?? normalizeBoardObject(parseTolerantJson(repairJsonStructure(tail)));
		this.objectStart = -1;
		this.depth = 0;
		if (event?.type === 'beat' && event.beat.say) {
			this.emittedBeats++;
			return [event];
		}
		return [];
	}
}
