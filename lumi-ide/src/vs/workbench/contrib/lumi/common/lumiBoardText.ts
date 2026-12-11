/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Text helpers shared by the whiteboard composer (which sizes shapes around words) and the
 * renderer (which writes them): one set of fonts, one word-wrap, one clean-up of model text.
 */

export type LumiBoardTextStyle = 'title' | 'body' | 'mono' | 'hand';

/** One handwriting for everything written on the board, so headings, labels and notes read as one hand. */
const HAND_FONT_FAMILY = '"Patrick Hand", "Chalkboard SE", "Chalkboard", "Comic Neue", "Segoe Print", "Bradley Hand", "Comic Sans MS", cursive';
const MONO_FONT_FAMILY = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

export function boardFontFamily(style: LumiBoardTextStyle): string {
	return style === 'mono' ? MONO_FONT_FAMILY : HAND_FONT_FAMILY;
}

export function boardFontWeight(style: LumiBoardTextStyle, weight?: number): number {
	if (weight !== undefined) {
		return weight;
	}
	return style === 'title' ? 700 : style === 'mono' ? 500 : 400;
}

/** Line height as a multiple of the font size. */
export const BOARD_LINE_HEIGHT = 1.28;

export interface ILumiBoardTextMeasurer {
	/** Width in board units of one line of text. */
	measure(text: string, size: number, style: LumiBoardTextStyle, weight?: number): number;
}

/** Used where there is no canvas (tests) and as the fallback when a canvas cannot measure. */
export class EstimatingBoardTextMeasurer implements ILumiBoardTextMeasurer {
	measure(text: string, size: number, style: LumiBoardTextStyle, weight?: number): number {
		const perChar = style === 'mono' ? 0.602 : boardFontWeight(style, weight) >= 600 ? 0.56 : 0.52;
		let units = 0;
		for (const ch of text) {
			units += ch === ' ' ? 0.6 : /[ilI.,:;'|!]/.test(ch) ? 0.55 : /[mwMW@]/.test(ch) ? 1.45 : 1;
		}
		return style === 'mono' ? text.length * size * perChar : units * size * perChar;
	}
}

/**
 * Greedy word wrap using real widths. Explicit line breaks are kept. A single word wider than
 * the limit stays on its own line (the caller sized the shape around the widest line).
 */
export function wrapBoardText(
	measurer: ILumiBoardTextMeasurer,
	text: string,
	maxWidth: number,
	size: number,
	style: LumiBoardTextStyle,
	weight?: number,
): string[] {
	const lines: string[] = [];
	for (const raw of String(text ?? '').split('\n')) {
		const words = raw.trim().split(/\s+/).filter(Boolean);
		if (words.length === 0) {
			continue;
		}
		let current = '';
		for (const word of words) {
			const candidate = current ? `${current} ${word}` : word;
			if (current && measurer.measure(candidate, size, style, weight) > maxWidth + 0.5) {
				lines.push(current);
				current = word;
			} else {
				current = candidate;
			}
		}
		if (current) {
			lines.push(current);
		}
	}
	return lines.length > 0 ? lines : [''];
}

/** The widest line of a wrapped block. */
export function widestBoardLine(
	measurer: ILumiBoardTextMeasurer,
	lines: readonly string[],
	size: number,
	style: LumiBoardTextStyle,
	weight?: number,
): number {
	let widest = 0;
	for (const line of lines) {
		widest = Math.max(widest, measurer.measure(line, size, style, weight));
	}
	return widest;
}

/** Cuts a line to fit a width, ending it with an ellipsis. */
export function clipBoardLine(
	measurer: ILumiBoardTextMeasurer,
	text: string,
	maxWidth: number,
	size: number,
	style: LumiBoardTextStyle,
	weight?: number,
): string {
	if (measurer.measure(text, size, style, weight) <= maxWidth) {
		return text;
	}
	let clipped = text;
	while (clipped.length > 1 && measurer.measure(`${clipped}…`, size, style, weight) > maxWidth) {
		clipped = clipped.slice(0, -1);
	}
	return `${clipped.trimEnd()}…`;
}

const LATEX_SYMBOLS: Readonly<Record<string, string>> = {
	alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', theta: 'θ', lambda: 'λ', mu: 'μ', pi: 'π', rho: 'ρ',
	sigma: 'σ', tau: 'τ', phi: 'φ', omega: 'ω', Delta: 'Δ', Sigma: 'Σ', Omega: 'Ω',
	cdot: '·', times: '×', approx: '≈', neq: '≠', ne: '≠', leq: '≤', le: '≤', geq: '≥', ge: '≥', pm: '±', infty: '∞',
	rightarrow: '→', to: '→', leftarrow: '←', Rightarrow: '⇒', leftrightarrow: '↔', in: '∈', notin: '∉', sum: 'Σ', prod: 'Π',
	partial: '∂', nabla: '∇', forall: '∀', exists: '∃', ldots: '…', dots: '…', cdots: '⋯', quad: ' ', qquad: ' ',
	left: '', right: '', big: '', Big: '', displaystyle: '', star: '*', ast: '*', cup: '∪', cap: '∩', subset: '⊂',
	arg: 'arg', min: 'min', max: 'max', log: 'log', exp: 'exp', sin: 'sin', cos: 'cos',
};

const SUPERSCRIPTS: Readonly<Record<string, string>> = { '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹', '+': '⁺', '-': '⁻', 'n': 'ⁿ', '*': '*' };

/** LaTeX the way models (and markdown sources) write it, turned into plain Unicode a pen could write. */
function latexToUnicode(text: string): string {
	let out = text;
	for (let pass = 0; pass < 3; pass++) {
		out = out
			.replace(/\\(?:text|mathrm|mathbf|mathit|mathcal|operatorname|textbf|textit)\s*\{([^{}]*)\}/g, '$1')
			.replace(/\\(?:hat|tilde|bar|vec)\s*\{([^{}]*)\}/g, '$1̂')
			.replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '($1)/($2)')
			.replace(/\\sqrt\s*\{([^{}]*)\}/g, '√($1)');
	}
	out = out
		.replace(/\\hat\s*([A-Za-z])/g, '$1̂')
		.replace(/\\([A-Za-z]+)/g, (whole, name: string) => (Object.hasOwn(LATEX_SYMBOLS, name) ? LATEX_SYMBOLS[name] : whole.slice(1)))
		.replace(/\\([{}%&_#$ ,;!])/g, (_whole, ch: string) => (ch === ',' || ch === ';' || ch === '!' ? ' ' : ch))
		.replace(/\^\{([^{}]*)\}/g, (_whole, inner: string) => ([...inner].every(c => Object.hasOwn(SUPERSCRIPTS, c)) ? [...inner].map(c => SUPERSCRIPTS[c]).join('') : `^${inner}`))
		.replace(/\^([0-9n])/g, (_whole, ch: string) => SUPERSCRIPTS[ch] ?? ch)
		.replace(/_\{([^{}]*)\}/g, '_$1')
		.replace(/\$\$?/g, '')
		.replace(/[{}]/g, '');
	return out;
}

/** Text a model wrote for the board: no markdown marks, no LaTeX, single spaces. Line breaks survive. */
export function cleanBoardText(raw: unknown, maxLength = 220): string {
	if (raw === undefined || raw === null) {
		return '';
	}
	let text = typeof raw === 'string' ? raw : typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : '';
	if (!text) {
		return '';
	}
	if (/[\\$]|\^\{|_\{/.test(text)) {
		text = latexToUnicode(text);
	}
	// Typographic hyphens and spaces that a handwriting font may lack
	text = text.replace(/[\u2010\u2011\u2012\u2212]/g, '-').replace(/[\u00A0\u2007\u202F]/g, ' ').replace(/[\u200B-\u200D\uFEFF]/g, '');
	text = text
		.replace(/\*\*([^*]+)\*\*/g, '$1')
		.replace(/__([^_]+)__/g, '$1')
		.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1$2')
		.replace(/`([^`]+)`/g, '$1')
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
		.replace(/^\s{0,3}#{1,6}\s+/gm, '')
		.replace(/[ \t]+/g, ' ')
		.replace(/ ?\n ?/g, '\n')
		.trim();
	if (text.length > maxLength) {
		const cut = text.lastIndexOf(' ', maxLength - 1);
		text = `${text.slice(0, cut > maxLength * 0.6 ? cut : maxLength - 1).trimEnd()}…`;
	}
	return text;
}

/** Text meant for the voice: everything the board clean-up does, plus symbols a voice would stumble on. */
export function cleanSpokenText(raw: unknown): string {
	return cleanBoardText(raw, 900)
		.replace(/\n+/g, ' ')
		.replace(/→|⇒/g, ' to ')
		.replace(/≈/g, ' about ')
		.replace(/≤/g, ' at most ')
		.replace(/≥/g, ' at least ')
		.replace(/×|·/g, ' times ')
		.replace(/²/g, ' squared').replace(/³/g, ' cubed')
		.replace(/[₀-₉]/g, digit => ` ${digit.charCodeAt(0) - 0x2080}`)
		.replace(/[\[\]{}]/g, ' ')
		.replace(/[_~|<>]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}
