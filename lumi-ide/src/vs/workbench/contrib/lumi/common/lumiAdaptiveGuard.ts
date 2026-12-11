/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ILumiBoardBeat, ILumiBoardPiece } from './lumiBoardScript.js';
import { IPythonFunctionSpan, outlinePython, pythonBodyText } from './lumiAdaptivePython.js';
import { AdaptiveBand, IAdaptiveRegion, ICapabilityPolicy } from './lumiAdaptiveTypes.js';

/**
 * The deterministic AST output guard of PRD §4.3. Everything the model writes passes through here
 * before it reaches the editor, the voice or the whiteboard; nothing depends on the model obeying.
 */

export const GUARD_STUB_MESSAGE = 'Complete this core step to pass unit tests';

export interface IGuardRegion {
	readonly name: string;
	readonly path: string;
	readonly tag: string;
	/** stubbed: the model's body was replaced; restored: the engineer's own body was put back. */
	readonly action: 'stubbed' | 'restored';
	/** Where the region is in the guarded file (1-based). */
	readonly startLine: number;
	readonly endLine: number;
}

export interface IWriteGuardResult {
	/** What may be written. Equals the original file when the write is rejected. */
	readonly content: string;
	readonly redactionApplied: boolean;
	readonly regions: readonly IGuardRegion[];
	readonly todoMarkers: number;
	readonly requiredTodoMarkers: number;
	readonly generatedLocRatio: number;
	readonly maxGeneratedLocRatio: number;
	/** Set when the write must not happen at all. */
	readonly rejection?: string;
	readonly notes: readonly string[];
}

export interface IWriteGuardInput {
	/** Workspace-relative path. */
	readonly path: string;
	readonly original: string | undefined;
	readonly proposed: string;
	readonly originalOutline: readonly IPythonFunctionSpan[] | undefined;
	readonly proposedOutline: readonly IPythonFunctionSpan[] | undefined;
	readonly isTestFile: boolean;
	readonly policy: ICapabilityPolicy;
	/** The regions this band protects (see protectedRegions). */
	readonly protectedRegions: readonly IAdaptiveRegion[];
	/** Every region of the ticket, for the tags of other stubbed functions. */
	readonly ticketRegions: readonly IAdaptiveRegion[];
}

const normalizePath = (path: string) => path.replace(/\\/g, '/').replace(/^\.?\//, '');
const samePath = (a: string, b: string) => {
	const x = normalizePath(a);
	const y = normalizePath(b);
	return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
};

function regionMatches(region: IAdaptiveRegion, span: IPythonFunctionSpan, path: string): boolean {
	const nameMatches = region.name.includes('.') ? span.qualifiedName === region.name : span.name === region.name || span.qualifiedName === region.name;
	return nameMatches && samePath(region.path, path);
}

function isGuardLine(line: string): boolean {
	return line.includes('# USER_IMPLEMENT') || line.includes('# TODO(learn:') || line.includes(GUARD_STUB_MESSAGE);
}

/** Share of the file's non-blank lines the model wrote (lines the guard inserted do not count). */
export function generatedLocRatio(original: string | undefined, result: string): number {
	const pool = new Map<string, number>();
	for (const line of (original ?? '').split('\n')) {
		const key = line.trim();
		if (key) {
			pool.set(key, (pool.get(key) ?? 0) + 1);
		}
	}
	let total = 0;
	let generated = 0;
	for (const line of result.split('\n')) {
		const key = line.trim();
		if (!key) {
			continue;
		}
		total++;
		const left = pool.get(key) ?? 0;
		if (left > 0) {
			pool.set(key, left - 1);
		} else if (!isGuardLine(line)) {
			generated++;
		}
	}
	return total === 0 ? 0 : Math.round((generated / total) * 1000) / 1000;
}

/** Replace a function's body (after its docstring) with the PRD §4.3 stub, or with other lines. */
function replaceBody(lines: string[], span: IPythonFunctionSpan, bodyLines: readonly string[]): void {
	if (span.oneLine) {
		const headerIndex = span.headerEndLine - 1;
		const header = lines[headerIndex].slice(0, span.headerColonColumn + 1);
		lines.splice(headerIndex, span.bodyEndLine - span.headerEndLine + 1, header, ...bodyLines);
		return;
	}
	const from = span.docstringEndLine ?? span.bodyStartLine - 1;
	lines.splice(from, span.bodyEndLine - from, ...bodyLines);
}

function stubLines(indent: number, tag: string, todo: string): string[] {
	const pad = ' '.repeat(indent);
	return [
		`${pad}# USER_IMPLEMENT`,
		`${pad}# TODO(learn: ${tag}): ${todo}`,
		`${pad}raise NotImplementedError("${GUARD_STUB_MESSAGE}")`,
	];
}

function originalBodyLines(source: string, span: IPythonFunctionSpan, indent: number): string[] {
	const lines = source.split('\n');
	if (span.oneLine) {
		return [`${' '.repeat(indent)}${lines[span.headerEndLine - 1].slice(span.headerColonColumn + 1).trim()}`];
	}
	const from = span.docstringEndLine ?? span.bodyStartLine - 1;
	return lines.slice(from, span.bodyEndLine);
}

/**
 * Guard one file write (Python). Teach rejects every write. Partial bands stub the bodies the
 * engineer owns: Contract & Tests every changed function outside tests, Faded Scaffold the core
 * regions, Draft + Blanks the edge regions. Do writes as proposed.
 */
export function guardPythonWrite(input: IWriteGuardInput): IWriteGuardResult {
	const { policy } = input;
	const band: AdaptiveBand = policy.band;
	const base = {
		requiredTodoMarkers: policy.required_todo_markers,
		maxGeneratedLocRatio: policy.max_generated_loc_ratio,
	};
	const reject = (reason: string): IWriteGuardResult => ({
		...base, content: input.original ?? '', redactionApplied: false, regions: [], todoMarkers: 0,
		generatedLocRatio: 0, rejection: reason, notes: [reason],
	});
	const accept = (notes: string[]): IWriteGuardResult => ({
		...base, content: input.proposed, redactionApplied: false, regions: [],
		todoMarkers: countTodoMarkers(input.proposed), generatedLocRatio: generatedLocRatio(input.original, input.proposed), notes,
	});

	if (band === 'TEACH') {
		return reject('Teach mode: the engineer writes this code, so nothing was written.');
	}
	if (band === 'DO' || !input.path.endsWith('.py')) {
		return accept([]);
	}
	if (input.isTestFile) {
		return accept(['Tests are part of the contract, so they were written as proposed.']);
	}
	if (!input.proposedOutline) {
		return reject('The proposed Python could not be parsed, so it was not written (the guard fails closed).');
	}

	const originalByName = new Map((input.originalOutline ?? []).map(span => [span.qualifiedName, span] as const));
	/** Whether the model changed this function's body (`span` is a span of `source`). */
	const changed = (span: IPythonFunctionSpan, source: string) => {
		const before = originalByName.get(span.qualifiedName);
		return !before || pythonBodyText(input.original ?? '', before) !== pythonBodyText(source, span);
	};

	// A protected region that already existed may not be deleted.
	if (band !== 'PARTIAL_CONTRACT_TESTS') {
		for (const region of input.protectedRegions.filter(r => samePath(r.path, input.path))) {
			const existed = (input.originalOutline ?? []).some(span => regionMatches(region, span, input.path));
			const stillThere = input.proposedOutline.some(span => regionMatches(region, span, input.path));
			if (existed && !stillThere) {
				return reject(`The change would delete ${region.name}, which the engineer owns, so it was not written.`);
			}
		}
	}

	const regionFor = (span: IPythonFunctionSpan) =>
		input.protectedRegions.find(r => regionMatches(r, span, input.path)) ?? input.ticketRegions.find(r => regionMatches(r, span, input.path));
	const targets = input.proposedOutline.filter(span => {
		if (span.isStub || !changed(span, input.proposed)) {
			return false;
		}
		return band === 'PARTIAL_CONTRACT_TESTS' ? true : input.protectedRegions.some(r => regionMatches(r, span, input.path));
	});

	const handled: Array<{ name: string; tag: string; action: 'stubbed' | 'restored' }> = [];
	const notes: string[] = [];
	/** Replace the bodies of `spans` (spans of `source`), bottom-up so line numbers stay valid. */
	const redact = (source: string, spans: readonly IPythonFunctionSpan[]) => {
		const lines = source.split('\n');
		for (const span of [...spans].sort((x, y) => y.defLine - x.defLine)) {
			const region = regionFor(span);
			const tag = region?.tag ?? 'core-skill';
			const before = originalByName.get(span.qualifiedName);
			const bodyIndent = span.oneLine ? span.indent + 4 : span.bodyIndent;
			if (before && !before.isStub) {
				// The engineer had written this body: put their version back
				replaceBody(lines, span, originalBodyLines(input.original ?? '', before, bodyIndent));
				handled.push({ name: span.qualifiedName, tag, action: 'restored' });
			} else {
				replaceBody(lines, span, stubLines(bodyIndent, tag, region?.todo ?? 'Implement this step'));
				handled.push({ name: span.qualifiedName, tag, action: 'stubbed' });
			}
		}
		return lines.join('\n');
	};
	let content = redact(input.proposed, targets);

	// Too much generated code for this band: stub the largest remaining generated bodies
	let ratio = generatedLocRatio(input.original, content);
	if (ratio > policy.max_generated_loc_ratio) {
		const size = (span: IPythonFunctionSpan) => span.bodyEndLine - span.bodyStartLine;
		const candidates = (outlinePython(content) ?? [])
			.filter(span => !span.isStub && changed(span, content) && !handled.some(h => h.name === span.qualifiedName))
			.sort((x, y) => size(y) - size(x))
			.map(span => span.qualifiedName);
		for (const name of candidates) {
			// Line numbers move after each redaction, so find the function again in the current text
			const span = (outlinePython(content) ?? []).find(s => s.qualifiedName === name);
			if (span) {
				content = redact(content, [span]);
				ratio = generatedLocRatio(input.original, content);
			}
			if (ratio <= policy.max_generated_loc_ratio) {
				break;
			}
		}
		notes.push(`The model wrote more than ${Math.round(policy.max_generated_loc_ratio * 100)}% of the file, so extra bodies were left for the engineer.`);
	}

	const finalOutline = outlinePython(content) ?? [];
	const regions: IGuardRegion[] = handled.map(h => {
		const span = finalOutline.find(s => s.qualifiedName === h.name);
		return {
			name: h.name,
			path: normalizePath(input.path),
			tag: h.tag,
			action: h.action,
			startLine: span?.defLine ?? 1,
			endLine: span?.bodyEndLine ?? 1,
		};
	}).sort((x, y) => x.startLine - y.startLine);
	return {
		...base,
		content,
		redactionApplied: regions.length > 0,
		regions,
		todoMarkers: countTodoMarkers(content),
		generatedLocRatio: ratio,
		notes,
	};
}

export function countTodoMarkers(source: string): number {
	return (source.match(/#\s*TODO\(learn:/g) ?? []).length;
}

// ---------------------------------------------------------------------------------------------
// Prose (chat text, speech) and whiteboard snippets
// ---------------------------------------------------------------------------------------------

export interface IProseGuardResult {
	readonly text: string;
	readonly redactions: number;
}

const HELD_BACK = (lines: number) => `[Lumi held back ${lines} line${lines === 1 ? '' : 's'} of code here: this part is yours to write.]`;

const CODE_LINE_RE = /^\s*(?:def |async def |class |return\b|import |from \S+ import |(?:if|elif|for|while|with)\b.*:\s*$|else:\s*$|try:\s*$|except\b.*:\s*$|raise |yield\b|[A-Za-z_][\w.[\]'"]*\s*[+\-*/]?=\s*\S|[A-Za-z_][\w.]*\(.*\)\s*$|\}\s*$|function\s+\w+\s*\(|const |let |var )/;

/** A block of code that implements a function (Python or JavaScript), rather than sketching it. */
export function containsCompleteFunction(code: string): boolean {
	const lines = code.split('\n');
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const pyDef = /^(\s*)(?:async\s+)?def\s+\w+\s*\(.*\)\s*(?:->[^:]+)?:\s*(?<inline>\S.*)?$/.exec(line);
		if (pyDef) {
			if (pyDef.groups?.inline && !pyDef.groups.inline.startsWith('#')) {
				return true;
			}
			const indent = pyDef[1].length;
			const next = lines.slice(i + 1).find(l => l.trim().length > 0);
			if (next && next.length - next.trimStart().length > indent && !/^\s*(?:pass|\.\.\.|#)/.test(next)) {
				return true;
			}
		}
		if (/\bfunction\s+\w*\s*\([^)]*\)\s*\{\s*\S/.test(line) || (/\bfunction\b|=>\s*\{/.test(line) && lines.slice(i + 1).some(l => l.trim() && !l.trim().startsWith('}')))) {
			return true;
		}
	}
	return false;
}

function guardPythonSnippet(code: string, protectedNames: readonly string[]): string | undefined {
	const outline = outlinePython(code);
	if (!outline) {
		return undefined;
	}
	const targets = outline.filter(span => !span.isStub && protectedNames.some(name => span.name === name || span.qualifiedName === name));
	if (targets.length === 0) {
		return undefined;
	}
	const lines = code.split('\n');
	for (const span of [...targets].sort((x, y) => y.defLine - x.defLine)) {
		replaceBody(lines, span, [`${' '.repeat(span.oneLine ? span.indent + 4 : span.bodyIndent)}...  # yours to write`]);
	}
	return lines.join('\n');
}

/**
 * Guard text the engineer will read or hear. Teach removes code blocks over 3 lines, complete
 * functions and unfenced runs of code; Partial bands cut the bodies of protected functions.
 */
export function guardProse(text: string, band: AdaptiveBand, protectedNames: readonly string[]): IProseGuardResult {
	if (band === 'DO' || !text) {
		return { text, redactions: 0 };
	}
	let redactions = 0;
	let out = text.replace(/```[^\n]*\n([\s\S]*?)```/g, (whole, body: string) => {
		const nonBlank = body.split('\n').filter(l => l.trim()).length;
		if (band === 'TEACH') {
			if (nonBlank > 3 || containsCompleteFunction(body)) {
				redactions++;
				return HELD_BACK(nonBlank);
			}
			return whole;
		}
		const guarded = guardPythonSnippet(body, protectedNames);
		if (guarded !== undefined) {
			redactions++;
			return whole.replace(body, guarded.endsWith('\n') ? guarded : `${guarded}\n`);
		}
		return whole;
	});

	if (band === 'TEACH') {
		// Unfenced code: three or more code-looking lines in a row
		const lines = out.split('\n');
		const kept: string[] = [];
		for (let i = 0; i < lines.length;) {
			let j = i;
			while (j < lines.length && CODE_LINE_RE.test(lines[j]) && !lines[j].includes('[Lumi held back')) {
				j++;
			}
			if (j - i >= 3) {
				kept.push(HELD_BACK(j - i));
				redactions++;
				i = j;
			} else {
				kept.push(lines[i]);
				i++;
			}
		}
		out = kept.join('\n');
	}
	return { text: out, redactions };
}

/** Guard one whiteboard beat: snippets follow the same rules as prose, and so does the spoken line. */
export function guardBoardBeat(beat: ILumiBoardBeat, band: AdaptiveBand, protectedNames: readonly string[]): { readonly beat: ILumiBoardBeat; readonly redactions: number } {
	if (band === 'DO') {
		return { beat, redactions: 0 };
	}
	let redactions = 0;
	const pieces: ILumiBoardPiece[] = beat.pieces.map(piece => {
		if (piece.kind !== 'snippet') {
			return piece;
		}
		const code = piece.lines.join('\n');
		if (band === 'TEACH') {
			if (piece.lines.filter(l => l.trim()).length > 3 || containsCompleteFunction(code)) {
				redactions++;
				return { kind: 'note', text: `The code for ${piece.title ?? 'this part'} is yours to write.`, tone: 'butter' };
			}
			return piece;
		}
		const guarded = guardPythonSnippet(code, protectedNames);
		if (guarded === undefined) {
			return piece;
		}
		redactions++;
		const lines = guarded.split('\n').slice(0, 10);
		// Highlights are 1-based line numbers; drop the ones that pointed into the removed body
		return { ...piece, lines, highlight: piece.highlight.filter(line => line >= 1 && line <= lines.length) };
	});
	const say = guardProse(beat.say, band, protectedNames);
	redactions += say.redactions;
	return { beat: { ...beat, say: say.text, pieces }, redactions };
}
