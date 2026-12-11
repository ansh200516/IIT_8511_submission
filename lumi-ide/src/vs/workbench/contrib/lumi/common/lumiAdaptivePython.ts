/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Where each Python function's body is, for the AST guard. The browser layer reads this from
 * tree-sitter; this pure reader gives the same answer and is used in tests and as the fallback.
 * Lines are 1-based.
 */
export interface IPythonFunctionSpan {
	readonly name: string;
	/** Dotted through enclosing classes and functions: `PageCache.get_page`. */
	readonly qualifiedName: string;
	/** Column of `def` / `async def`. */
	readonly indent: number;
	/** First decorator line, or the def line. */
	readonly decoratorLine: number;
	readonly defLine: number;
	/** The line holding the colon that ends the signature, and its column. */
	readonly headerEndLine: number;
	readonly headerColonColumn: number;
	/** `def f(): return 1`: the body is on the header line. */
	readonly oneLine: boolean;
	readonly bodyStartLine: number;
	readonly bodyEndLine: number;
	readonly bodyIndent: number;
	readonly docstringEndLine?: number;
	/** The body is only a docstring, `pass`, `...` or `raise NotImplementedError(...)`. */
	readonly isStub: boolean;
}

export interface IPythonOutlineProvider {
	/** Every function in the source, or undefined when it cannot be parsed. */
	outline(source: string): Promise<readonly IPythonFunctionSpan[] | undefined>;
}

interface ILine {
	readonly raw: string;
	/** -1 when the line continues a string, bracket or backslash from the previous line. */
	readonly indent: number;
	readonly startsLogical: boolean;
	readonly blank: boolean;
	readonly commentOnly: boolean;
	/** The code with string contents and comments removed (a string shows as one `"`). */
	readonly masked: string;
	readonly endsLogical: boolean;
}

function indentWidth(raw: string): number {
	let width = 0;
	for (const ch of raw) {
		if (ch === ' ') {
			width++;
		} else if (ch === '\t') {
			width = width + 8 - (width % 8);
		} else {
			break;
		}
	}
	return width;
}

/** Splits the source into physical lines that know whether they start a logical line. */
function scanLines(source: string): ILine[] | undefined {
	const out: ILine[] = [];
	let inString: { quote: string; triple: boolean } | undefined;
	let depth = 0;
	let continuation = false;
	for (const rawLine of source.split('\n')) {
		const raw = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
		const startsInside = inString !== undefined || depth > 0 || continuation;
		continuation = false;
		let masked = '';
		let comment = false;
		for (let j = 0; j < raw.length;) {
			const ch = raw[j];
			if (inString) {
				if (ch === '\\') {
					j += 2;
					continue;
				}
				if (inString.triple ? raw.startsWith(inString.quote.repeat(3), j) : ch === inString.quote) {
					j += inString.triple ? 3 : 1;
					inString = undefined;
					continue;
				}
				j++;
				continue;
			}
			if (ch === '#') {
				comment = true;
				break;
			}
			if (ch === '"' || ch === '\'') {
				const triple = raw.startsWith(ch.repeat(3), j);
				inString = { quote: ch, triple };
				masked += '"';
				j += triple ? 3 : 1;
				continue;
			}
			if (ch === '(' || ch === '[' || ch === '{') {
				depth++;
			} else if (ch === ')' || ch === ']' || ch === '}') {
				depth = Math.max(0, depth - 1);
			} else if (ch === '\\' && j === raw.length - 1) {
				continuation = true;
				j++;
				continue;
			}
			masked += ch;
			j++;
		}
		if (inString && !inString.triple) {
			// An unterminated short string ends at the line end (Python would reject it; we stay lenient)
			inString = undefined;
		}
		const trimmed = raw.trim();
		out.push({
			raw,
			indent: startsInside ? -1 : indentWidth(raw),
			startsLogical: !startsInside,
			blank: !startsInside && trimmed.length === 0,
			commentOnly: !startsInside && comment && masked.trim().length === 0,
			masked,
			endsLogical: inString === undefined && depth === 0 && !continuation,
		});
	}
	if (inString || depth > 0) {
		return undefined;
	}
	return out;
}

const DEF_RE = /^(?:async\s+)?def\s+(?<name>[A-Za-z_]\w*)\s*\(/;
const CLASS_RE = /^class\s+(?<name>[A-Za-z_]\w*)/;
const STUB_STATEMENT_RE = /^(?:pass|\.\.\.|raise\s+NotImplementedError\b.*)$/;
const STRING_ONLY_RE = /^[rRbBuUfF]{0,2}"$/;

/** The last physical line of the logical line that starts at `start`. */
function logicalEnd(lines: readonly ILine[], start: number): number {
	let end = start;
	while (end < lines.length - 1 && !lines[end].endsLogical) {
		end++;
	}
	return end;
}

/** Every function in a Python source, or undefined when it cannot be parsed. */
export function outlinePython(source: string): IPythonFunctionSpan[] | undefined {
	const lines = scanLines(source);
	if (!lines) {
		return undefined;
	}
	const spans: IPythonFunctionSpan[] = [];
	const scope: Array<{ name: string; indent: number }> = [];
	let decoratorLine: number | undefined;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line.startsLogical || line.blank || line.commentOnly) {
			continue;
		}
		while (scope.length > 0 && scope[scope.length - 1].indent >= line.indent) {
			scope.pop();
		}
		const code = line.masked.trim();
		if (code.startsWith('@')) {
			decoratorLine ??= i;
			continue;
		}
		const cls = CLASS_RE.exec(code);
		if (cls?.groups) {
			scope.push({ name: cls.groups.name, indent: line.indent });
			decoratorLine = undefined;
			continue;
		}
		const def = DEF_RE.exec(code);
		if (!def?.groups) {
			decoratorLine = undefined;
			continue;
		}
		const name = def.groups.name;

		// The colon that ends the signature: the first one outside brackets after the parameters open
		const headerLast = logicalEnd(lines, i);
		let colonLine = -1;
		let colonColumn = -1;
		let depth = 0;
		let seenParen = false;
		for (let k = i; k <= headerLast && colonLine < 0; k++) {
			const raw = lines[k].raw;
			let inStr: { quote: string; triple: boolean } | undefined;
			for (let j = 0; j < raw.length; j++) {
				const ch = raw[j];
				if (inStr) {
					if (ch === '\\') {
						j++;
					} else if (inStr.triple ? raw.startsWith(inStr.quote.repeat(3), j) : ch === inStr.quote) {
						j += inStr.triple ? 2 : 0;
						inStr = undefined;
					}
					continue;
				}
				if (ch === '#') {
					break;
				}
				if (ch === '"' || ch === '\'') {
					const triple = raw.startsWith(ch.repeat(3), j);
					inStr = { quote: ch, triple };
					j += triple ? 2 : 0;
					continue;
				}
				if (ch === '(' || ch === '[' || ch === '{') {
					depth++;
					seenParen = true;
				} else if (ch === ')' || ch === ']' || ch === '}') {
					depth--;
				} else if (ch === ':' && depth === 0 && seenParen) {
					colonLine = k;
					colonColumn = j;
					break;
				}
			}
		}
		if (colonLine < 0) {
			return undefined;
		}
		const afterColon = lines[colonLine].raw.slice(colonColumn + 1).replace(/#.*$/, '').trim();
		const qualifiedName = [...scope.map(s => s.name), name].join('.');
		const firstLine = decoratorLine ?? i;
		decoratorLine = undefined;

		if (afterColon.length > 0) {
			const isStub = STUB_STATEMENT_RE.test(afterColon) || STRING_ONLY_RE.test(lines[colonLine].masked.slice(lines[colonLine].masked.lastIndexOf(':') + 1).trim());
			spans.push({
				name, qualifiedName, indent: line.indent, decoratorLine: firstLine + 1, defLine: i + 1,
				headerEndLine: colonLine + 1, headerColonColumn: colonColumn, oneLine: true,
				bodyStartLine: colonLine + 1, bodyEndLine: headerLast + 1, bodyIndent: line.indent + 4, docstringEndLine: undefined, isStub,
			});
			scope.push({ name, indent: line.indent });
			continue;
		}

		// The body: the following lines indented deeper than the def
		let bodyStart = -1;
		for (let k = headerLast + 1; k < lines.length; k++) {
			if (lines[k].startsLogical && !lines[k].blank && !lines[k].commentOnly) {
				bodyStart = k;
				break;
			}
		}
		if (bodyStart < 0 || lines[bodyStart].indent <= line.indent) {
			return undefined;
		}
		let bodyEnd = bodyStart;
		for (let k = bodyStart; k < lines.length; k++) {
			const l = lines[k];
			if (l.startsLogical && !l.blank && !l.commentOnly && l.indent <= line.indent) {
				break;
			}
			if (!l.blank && !(l.commentOnly && l.indent <= line.indent)) {
				bodyEnd = k;
			}
		}

		// Docstring, then whether every remaining statement is a stub
		let docstringEnd: number | undefined;
		const firstEnd = logicalEnd(lines, bodyStart);
		const firstCode = lines.slice(bodyStart, firstEnd + 1).map(l => l.masked).join('').trim();
		if (STRING_ONLY_RE.test(firstCode)) {
			docstringEnd = firstEnd;
		}
		let isStub = true;
		for (let k = (docstringEnd ?? bodyStart - 1) + 1; k <= bodyEnd; k++) {
			const l = lines[k];
			if (!l.startsLogical || l.blank || l.commentOnly) {
				continue;
			}
			if (!STUB_STATEMENT_RE.test(l.masked.trim())) {
				isStub = false;
				break;
			}
		}
		spans.push({
			name, qualifiedName, indent: line.indent, decoratorLine: firstLine + 1, defLine: i + 1,
			headerEndLine: colonLine + 1, headerColonColumn: colonColumn, oneLine: false,
			bodyStartLine: bodyStart + 1, bodyEndLine: bodyEnd + 1, bodyIndent: lines[bodyStart].indent,
			docstringEndLine: docstringEnd !== undefined ? docstringEnd + 1 : undefined, isStub,
		});
		scope.push({ name, indent: line.indent });
	}
	return spans;
}

/** The body of a function as text (after its docstring), for comparing two versions of it. */
export function pythonBodyText(source: string, span: IPythonFunctionSpan): string {
	const lines = source.split('\n');
	if (span.oneLine) {
		return lines[span.headerEndLine - 1].slice(span.headerColonColumn + 1).trim();
	}
	const from = span.docstringEndLine ?? span.bodyStartLine - 1;
	return lines.slice(from, span.bodyEndLine).map(l => l.trim()).filter(Boolean).join('\n');
}
