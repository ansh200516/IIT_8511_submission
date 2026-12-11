/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Clean-room CSP-safe math expression evaluator & organic hand-drawn SVG geometry math
 * for Lumi IDE's Real-Time Graphics engine. Zero `eval` / `new Function` usage.
 */

export type Point2D = readonly [number, number];

// ============================================================================
// Safe Recursive-Descent Math Expression Evaluator (no eval / no unsafe-eval)
// ============================================================================

const MATH_CONSTS: Readonly<Record<string, number>> = {
	pi: Math.PI,
	PI: Math.PI,
	e: Math.E,
	E: Math.E,
	tau: Math.PI * 2,
};

const MATH_FUNCS: Readonly<Record<string, (...args: number[]) => number>> = {
	sin: x => Math.sin(x),
	cos: x => Math.cos(x),
	tan: x => Math.tan(x),
	asin: x => Math.asin(x),
	acos: x => Math.acos(x),
	atan: x => Math.atan(x),
	sinh: x => Math.sinh(x),
	cosh: x => Math.cosh(x),
	tanh: x => Math.tanh(x),
	exp: x => Math.exp(x),
	ln: x => Math.log(x),
	log: (x, b) => (b !== undefined ? Math.log(x) / Math.log(b) : Math.log(x)),
	log10: x => Math.log10(x),
	log2: x => Math.log2(x),
	sqrt: x => Math.sqrt(x),
	abs: x => Math.abs(x),
	floor: x => Math.floor(x),
	ceil: x => Math.ceil(x),
	round: x => Math.round(x),
	min: (...xs) => Math.min(...xs),
	max: (...xs) => Math.max(...xs),
	pow: (a, b) => Math.pow(a, b),
	clip: (v, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v)),
	clamp: (v, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v)),
	softplus: (x, tau = 1) => tau * Math.log(1 + Math.exp(x / (tau || 1))),
};

interface Token {
	readonly kind: 'num' | 'id' | 'op' | 'lparen' | 'rparen' | 'comma';
	readonly val: string;
}

function tokenizeMath(expr: string): Token[] {
	const out: Token[] = [];
	let i = 0;
	while (i < expr.length) {
		const ch = expr[i];
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (/[0-9.]/.test(ch)) {
			let j = i;
			while (j < expr.length && /[0-9.eE]/.test(expr[j])) {
				if ((expr[j] === 'e' || expr[j] === 'E') && (expr[j + 1] === '+' || expr[j + 1] === '-')) {
					j += 2;
					continue;
				}
				j++;
			}
			out.push({ kind: 'num', val: expr.slice(i, j) });
			i = j;
			continue;
		}
		if (/[a-zA-Z_]/.test(ch)) {
			let j = i;
			while (j < expr.length && /[a-zA-Z0-9_]/.test(expr[j])) {
				j++;
			}
			out.push({ kind: 'id', val: expr.slice(i, j) });
			i = j;
			continue;
		}
		if (ch === '(') {
			out.push({ kind: 'lparen', val: ch });
		} else if (ch === ')') {
			out.push({ kind: 'rparen', val: ch });
		} else if (ch === ',') {
			out.push({ kind: 'comma', val: ch });
		} else if ('+-*/^'.includes(ch)) {
			if (ch === '*' && expr[i + 1] === '*') {
				out.push({ kind: 'op', val: '^' });
				i += 2;
				continue;
			}
			out.push({ kind: 'op', val: ch });
		}
		i++;
	}
	return out;
}

export function compileSafeMathFn(expr: string): (x: number) => number {
	const tokens = tokenizeMath(expr.trim());
	if (tokens.length === 0) {
		return () => NaN;
	}

	return (xVal: number): number => {
		let pos = 0;
		const peek = () => tokens[pos];
		const take = () => tokens[pos++];

		const parseExpr = (): number => parseAdd();

		const parseAdd = (): number => {
			let left = parseMul();
			while (peek()?.kind === 'op' && (peek()!.val === '+' || peek()!.val === '-')) {
				const op = take().val;
				const right = parseMul();
				left = op === '+' ? left + right : left - right;
			}
			return left;
		};

		const parseMul = (): number => {
			let left = parsePow();
			while (
				(peek()?.kind === 'op' && (peek()!.val === '*' || peek()!.val === '/')) ||
				peek()?.kind === 'lparen' ||
				peek()?.kind === 'id'
			) {
				if (peek()?.kind === 'op') {
					const op = take().val;
					const right = parsePow();
					left = op === '*' ? left * right : left / right;
				} else {
					// Implicit multiplication: e.g. 2x or 2(x+1)
					const right = parsePow();
					left = left * right;
				}
			}
			return left;
		};

		const parsePow = (): number => {
			const base = parseUnary();
			if (peek()?.kind === 'op' && peek()!.val === '^') {
				take();
				return Math.pow(base, parsePow());
			}
			return base;
		};

		const parseUnary = (): number => {
			if (peek()?.kind === 'op' && (peek()!.val === '+' || peek()!.val === '-')) {
				const op = take().val;
				const val = parseUnary();
				return op === '-' ? -val : val;
			}
			return parsePrimary();
		};

		const parsePrimary = (): number => {
			const tok = peek();
			if (!tok) {
				return NaN;
			}
			if (tok.kind === 'num') {
				take();
				return Number(tok.val);
			}
			if (tok.kind === 'lparen') {
				take();
				const v = parseExpr();
				if (peek()?.kind === 'rparen') {
					take();
				}
				return v;
			}
			if (tok.kind === 'id') {
				take();
				if (peek()?.kind === 'lparen') {
					take();
					const args: number[] = [];
					if (peek()?.kind !== 'rparen') {
						args.push(parseExpr());
						while (peek()?.kind === 'comma') {
							take();
							args.push(parseExpr());
						}
					}
					if (peek()?.kind === 'rparen') {
						take();
					}
					const fn = MATH_FUNCS[tok.val.toLowerCase()];
					return fn ? fn(...args) : NaN;
				}
				if (tok.val === 'x' || tok.val === 't' || tok.val === 'a') {
					return xVal;
				}
				if (tok.val in MATH_CONSTS) {
					return MATH_CONSTS[tok.val];
				}
				return NaN;
			}
			take();
			return NaN;
		};

		try {
			const res = parseExpr();
			return Number.isFinite(res) ? res : NaN;
		} catch {
			return NaN;
		}
	};
}

// ============================================================================
// Seeded Organic Hand-Drawn Geometry & Calligraphic Stroke Ribbon Builder
// ============================================================================

export function createSeededRng(seed: string): () => number {
	let state = 2166136261;
	for (let i = 0; i < seed.length; i++) {
		state ^= seed.charCodeAt(i);
		state = Math.imul(state, 16777619) >>> 0;
	}
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 4294967296;
	};
}

export function dist2D(a: Point2D, b: Point2D): number {
	return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

export function densifyPolyline(pts: readonly Point2D[], step = 6): Point2D[] {
	if (pts.length === 0) {
		return [];
	}
	const out: Point2D[] = [pts[0]];
	for (let i = 1; i < pts.length; i++) {
		const a = pts[i - 1];
		const b = pts[i];
		const len = dist2D(a, b);
		const segs = Math.max(1, Math.ceil(len / step));
		for (let s = 1; s <= segs; s++) {
			const t = s / segs;
			out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
		}
	}
	return out;
}

export function catmullRomSpline(pts: readonly Point2D[], closed = false, subSteps = 10): Point2D[] {
	if (pts.length < 2) {
		return [...pts];
	}
	if (pts.length === 2 && !closed) {
		return densifyPolyline(pts, 10);
	}
	const padded = closed
		? [pts[pts.length - 1], ...pts, pts[0], pts[1]]
		: [pts[0], ...pts, pts[pts.length - 1]];
	const out: Point2D[] = [];
	for (let i = 1; i < padded.length - 2; i++) {
		const [p0, p1, p2, p3] = [padded[i - 1], padded[i], padded[i + 1], padded[i + 2]];
		const count = Math.max(2, Math.min(subSteps * 3, Math.ceil(dist2D(p1, p2) / 4)));
		for (let s = 0; s < count; s++) {
			const t = s / count;
			const t2 = t * t;
			const t3 = t2 * t;
			const x = 0.5 * (
				2 * p1[0] +
				(-p0[0] + p2[0]) * t +
				(2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
				(-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3
			);
			const y = 0.5 * (
				2 * p1[1] +
				(-p0[1] + p2[1]) * t +
				(2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
				(-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3
			);
			out.push([x, y]);
		}
	}
	out.push(closed ? pts[0] : pts[pts.length - 1]);
	return out;
}

/**
 * Generates subtly bowed hand-drawn segments between consecutive vertices
 * so boxes, connectors, and polygons feel warm and sketch-drawn rather than rigid DOM rects.
 */
export function handDrawnSegments(
	pts: readonly Point2D[],
	closed: boolean,
	rng: () => number,
	wobbleAmount = 1.0,
): Point2D[] {
	if (pts.length < 2) {
		return [...pts];
	}
	const src = closed ? [...pts, pts[0]] : pts;
	const out: Point2D[] = [src[0]];
	for (let i = 1; i < src.length; i++) {
		const a = src[i - 1];
		const b = src[i];
		const len = dist2D(a, b);
		const segs = Math.max(2, Math.ceil(len / 7));
		const maxBow = Math.min(2.6, len * 0.025) * wobbleAmount;
		const bow = (rng() - 0.5) * maxBow * 2;
		const nx = -(b[1] - a[1]) / (len || 1);
		const ny = (b[0] - a[0]) / (len || 1);
		for (let s = 1; s <= segs; s++) {
			const t = s / segs;
			const offset = Math.sin(Math.PI * t) * bow;
			out.push([a[0] + (b[0] - a[0]) * t + nx * offset, a[1] + (b[1] - a[1]) * t + ny * offset]);
		}
	}
	return out;
}

export function roundedRectPoints(x: number, y: number, w: number, h: number, radius = 10): Point2D[] {
	const r = Math.max(0, Math.min(radius, Math.abs(w) / 2, Math.abs(h) / 2));
	if (r < 1) {
		return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
	}
	const pts: Point2D[] = [];
	const corner = (cx: number, cy: number, startAngle: number) => {
		for (let i = 0; i <= 4; i++) {
			const ang = startAngle + (i * Math.PI) / 8;
			pts.push([cx + Math.cos(ang) * r, cy + Math.sin(ang) * r]);
		}
	};
	corner(x + r, y + r, Math.PI);
	corner(x + w - r, y + r, -Math.PI / 2);
	corner(x + w - r, y + h - r, 0);
	corner(x + r, y + h - r, Math.PI / 2);
	return pts;
}

export function organicEllipsePoints(
	cx: number,
	cy: number,
	rx: number,
	ry: number,
	rng: () => number,
	wobble = 1.0,
	overshoot = true,
): Point2D[] {
	const steps = Math.max(28, Math.round((rx + ry) / 2.2));
	const startAng = rng() * Math.PI * 2;
	const span = Math.PI * 2 * (overshoot ? 1.04 : 1.0);
	const p1 = rng() * 6;
	const p2 = rng() * 6;
	const pts: Point2D[] = [];
	for (let i = 0; i <= steps; i++) {
		const a = startAng + (span * i) / steps;
		const k = 1 + wobble * (0.016 * Math.sin(a * 2 + p1) + 0.011 * Math.sin(a * 3 + p2)) + (overshoot ? (0.015 * wobble * i) / steps : 0);
		pts.push([cx + Math.cos(a) * rx * k, cy + Math.sin(a) * ry * k]);
	}
	return pts;
}

export function polylineToSvgPath(pts: readonly Point2D[], closed = false): string {
	if (pts.length === 0) {
		return '';
	}
	const f = (n: number) => n.toFixed(1);
	const head = `M${f(pts[0][0])} ${f(pts[0][1])}`;
	const rest = pts.slice(1).map(p => `L${f(p[0])} ${f(p[1])}`).join(' ');
	return `${head}${rest ? ' ' + rest : ''}${closed ? ' Z' : ''}`;
}

export function polylineLength(pts: readonly Point2D[]): number {
	let sum = 0;
	for (let i = 1; i < pts.length; i++) {
		sum += dist2D(pts[i - 1], pts[i]);
	}
	return sum;
}

/**
 * Converts a centerline into a smooth tapered calligraphic polygon SVG path.
 */
export function taperedRibbonPath(pts: readonly Point2D[], strokeWidth: number, taper = 0.85): string {
	const n = pts.length;
	if (n < 2) {
		return '';
	}
	const cumulative: number[] = [0];
	for (let i = 1; i < n; i++) {
		cumulative.push(cumulative[i - 1] + dist2D(pts[i - 1], pts[i]));
	}
	const total = cumulative[n - 1] || 1;
	const ramp = Math.max(1e-3, Math.min(total * 0.28, strokeWidth * 5) * taper);
	const left: Point2D[] = [];
	const right: Point2D[] = [];

	for (let i = 0; i < n; i++) {
		const prev = pts[Math.max(0, i - 1)];
		const next = pts[Math.min(n - 1, i + 1)];
		const d = dist2D(prev, next) || 1;
		const nx = -(next[1] - prev[1]) / d;
		const ny = (next[0] - prev[0]) / d;
		const u = cumulative[i];
		const press = taper <= 0.01 ? 1.0 : Math.min(1, 0.4 + 0.6 * (Math.min(u, total - u) / ramp));
		const halfW = (strokeWidth / 2) * press * (0.94 + 0.06 * Math.sin(u / 7));
		left.push([pts[i][0] + nx * halfW, pts[i][1] + ny * halfW]);
		right.push([pts[i][0] - nx * halfW, pts[i][1] - ny * halfW]);
	}

	const f = (v: number) => v.toFixed(1);
	const leftStr = left.map(p => `${f(p[0])} ${f(p[1])}`).join(' L');
	const rightStr = right.reverse().map(p => `${f(p[0])} ${f(p[1])}`).join(' L');
	return `M${leftStr} L${rightStr} Z`;
}
