/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ADAPTIVE_DAYS_PER_STORY_POINT } from './clickyAdaptiveParams.js';
import { outlinePython } from './clickyAdaptivePython.js';
import { computeRisk } from './clickyAdaptiveState.js';
import { IAdaptiveRegion, IAdaptiveTicket } from './clickyAdaptiveTypes.js';

/**
 * Inputs for tasks nobody wrote a full ticket for: a manager ticket with only a title, a file and a
 * deadline, or just the file open in the editor. Every value is a transparent heuristic from what
 * the IDE can see (path, code, git history, the clock), and every value says where it came from,
 * so the dashboard and the "why this level?" board can show it. Nothing here is learned.
 *
 *   concept tags, core and edge regions  <- path, function names and code keywords
 *   risk (blast radius, irreversibility, security) <- path criticality, code keywords, test gap, churn, size
 *   familiarity f   <- git blame share, else how much and how recently the engineer touched the file (git log)
 *   T_0             <- lines of code
 *   T_dead          <- a real deadline, re-read from the clock on every decision
 */

/** Where an input's value came from. */
export type InputSource =
	| 'manager'          // typed on the ticket by the manager
	| 'ticket'           // in a workspace ticket file
	| 'preset'           // PRD §6 demo preset
	| 'inferred'         // heuristics on the path and code (this module)
	| 'git-blame'        // share of the lines this engineer wrote
	| 'git-log'          // how much and how recently this engineer touched the files
	| 'bkt'              // per-tag mastery from earlier tickets
	| 'cold-start'       // 0.45: never seen these concept tags
	| 'boilerplate-prior'// mechanical code: assume fluency
	| 'clock'            // the deadline minus now
	| 'sprint'           // the team's learning budget
	| 'manager+inferred' // some risk factors given, the rest inferred
	| 'default';

// ---------------------------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------------------------

export const CONCEPT_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
	'pagination': ['paginate', 'pagination', 'page_size', 'per_page', 'offset', 'cursor'],
	'caching': ['cache', 'memoize', 'lru', 'ttl', 'redis', 'invalidate'],
	'jwt-auth': ['jwt', 'claims', 'bearer', 'verify_token', 'refresh_token', 'access_token'],
	'rbac': ['rbac', 'role', 'permission', 'authorize', 'acl', 'require_role'],
	'concurrency': ['lock', 'thread', 'mutex', 'race', 'atomic', 'semaphore', 'asyncio'],
	'database': ['sql', 'orm', 'transaction', 'migrate', 'cursor.execute', 'session.commit'],
	'payments': ['payment', 'charge', 'invoice', 'refund', 'stripe', 'checkout'],
	'inventory': ['inventory', 'stock', 'reserve', 'sku'],
	'crypto': ['encrypt', 'decrypt', 'hmac', 'bcrypt', 'sha256', 'signature'],
	'parsing': ['parse', 'tokenize', 'lexer', 'grammar'],
	'validation': ['validate', 'sanitize', 'schema', 'is_valid'],
	'config': ['settings', 'config', 'environ', 'getenv'],
};

const SECURITY_PATH = ['auth', 'security', 'crypto', 'secret', 'token', 'password', 'permission', 'rbac', 'login', 'session'];
const SECURITY_CODE = /\b(jwt|password|secret|hmac|bcrypt|encrypt|signature|token|authorize|permission)\b/i;
const IRREVERSIBLE_PATH = ['payment', 'billing', 'checkout', 'migration', 'order', 'ledger', 'refund', 'inventory'];
const IRREVERSIBLE_CODE = /\b(commit|delete|drop|charge|refund|transfer|withdraw|send_email|publish)\b/i;
const LOW_CRITICALITY_DIRS = ['test', 'tests', 'demo', 'docs', 'examples', 'scripts', 'fixtures'];
const BOILERPLATE_HINTS = ['dto', 'schema', 'serializer', 'mapper', 'constants', 'config', '__init__', 'types', 'models', 'settings'];
const GUARD_NAME = /^_?(is|has|can|check|validate|ensure|normalize|clamp)_|_(valid|matches|expired|allowed|bounds?|limit|size)$/i;
const PRIVATE_NAME = /^_(?!_)/;

const TEST_PATH = /(^|\/)tests?\/|(^|\/)test_[^/]+\.py$|_test\.py$|\.(test|spec)\.[jt]sx?$/;

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
const round3 = (value: number) => Math.round(value * 1000) / 1000;
const lower = (text: string) => text.toLowerCase();

export function isTestPath(path: string): boolean {
	return TEST_PATH.test(path.replace(/\\/g, '/'));
}

export function isBoilerplate(path: string): boolean {
	const p = lower(path);
	return BOILERPLATE_HINTS.some(hint => p.includes(hint));
}

export function languageOf(path: string): 'python' | 'javascript' | 'other' {
	return /\.py$/i.test(path) ? 'python' : /\.[cm]?[jt]sx?$/i.test(path) ? 'javascript' : 'other';
}

// ---------------------------------------------------------------------------------------------
// Functions in a file
// ---------------------------------------------------------------------------------------------

export interface IFunctionInfo {
	readonly name: string;
	/** Body length in lines (0 when unknown). */
	readonly lines: number;
	readonly isStub: boolean;
}

export function functionsIn(path: string, code: string): IFunctionInfo[] {
	if (languageOf(path) === 'python') {
		const spans = outlinePython(code);
		if (spans) {
			// Methods are named Class.method so the guard finds them
			return spans.map(s => ({ name: s.qualifiedName, lines: Math.max(0, s.bodyEndLine - s.bodyStartLine + 1), isStub: s.isStub }));
		}
	}
	const names = new Set<string>();
	for (const match of code.matchAll(/(?:function\s+|def\s+)([A-Za-z_]\w*)|(?:const|let|var)\s+([A-Za-z_]\w*)\s*=\s*(?:async\s*)?\(/g)) {
		names.add(match[1] ?? match[2]);
	}
	return [...names].map(name => ({ name, lines: 0, isStub: false }));
}

const shortName = (qualified: string) => qualified.slice(qualified.lastIndexOf('.') + 1);
const squash = (text: string) => lower(text).replace(/[_.]/g, '');

// ---------------------------------------------------------------------------------------------
// Concept tags and regions
// ---------------------------------------------------------------------------------------------

/** Up to `limit` concept tags, strongest first: path hits weigh 3, function-name hits 2, code hits 1. */
export function inferTags(path: string, code: string, limit = 4): string[] {
	const p = lower(path);
	const c = lower(code);
	const names = functionsIn(path, code).map(f => squash(f.name)).join(' ');
	const scored: Array<{ tag: string; score: number }> = [];
	for (const [tag, words] of Object.entries(CONCEPT_KEYWORDS)) {
		let inPath = 0, inNames = 0, inCode = 0;
		for (const word of words) {
			inPath += p.includes(word) ? 1 : 0;
			inNames += names.includes(squash(word)) ? 1 : 0;
			inCode += c.split(word).length - 1;
		}
		if (inPath || inNames || inCode >= 2) {
			scored.push({ tag, score: inPath * 3 + inNames * 2 + inCode });
		}
	}
	return scored.sort((a, b) => b.score - a.score || a.tag.localeCompare(b.tag)).slice(0, limit).map(s => s.tag);
}

function tagFor(name: string, tags: readonly string[]): string {
	const n = squash(name);
	return tags.find(tag => (CONCEPT_KEYWORDS[tag] ?? []).some(word => n.includes(squash(word)))) ?? tags[0] ?? 'core-skill';
}

/**
 * Core regions (the engineer writes them at Partial-Mid) are the functions whose names carry the
 * file's concepts, else its largest public functions. Edge regions (left blank at Partial-Heavy)
 * are guard-like or private helpers.
 */
export function inferRegions(path: string, code: string, tags: readonly string[]): { core: IAdaptiveRegion[]; edge: IAdaptiveRegion[] } {
	const fns = functionsIn(path, code).filter(f => !/^__\w+__$/.test(shortName(f.name)) && !/^test_/.test(shortName(f.name)));
	const words = tags.flatMap(tag => CONCEPT_KEYWORDS[tag] ?? []).map(squash);
	// Unwritten functions (stubs) are what the ticket is about; concept keywords in the name come next
	const scoreOf = (f: IFunctionInfo) => words.filter(w => squash(f.name).includes(w)).length + (f.isStub ? 2 : 0);
	const edgeScore = (f: IFunctionInfo) => (GUARD_NAME.test(shortName(f.name)) ? 2 : 0) + (PRIVATE_NAME.test(shortName(f.name)) ? 1 : 0);
	const isEdge = (f: IFunctionInfo) => edgeScore(f) > 0;

	let core = fns.filter(f => !isEdge(f) && scoreOf(f) > 0).sort((a, b) => scoreOf(b) - scoreOf(a) || b.lines - a.lines).slice(0, 2);
	if (core.length === 0) {
		core = fns.filter(f => !isEdge(f)).sort((a, b) => b.lines - a.lines).slice(0, 2);
	}
	const coreNames = new Set(core.map(f => f.name));
	const edge = fns.filter(f => !coreNames.has(f.name) && isEdge(f)).sort((a, b) => edgeScore(b) - edgeScore(a) || b.lines - a.lines).slice(0, 2);

	const region = (f: IFunctionInfo, todo: string): IAdaptiveRegion => ({ name: f.name, path, tag: tagFor(f.name, tags), todo });
	return {
		core: core.map(f => region(f, `Implement ${shortName(f.name)}`)),
		edge: edge.map(f => region(f, `Handle the edge case in ${shortName(f.name)}`)),
	};
}

// ---------------------------------------------------------------------------------------------
// Risk
// ---------------------------------------------------------------------------------------------

export interface IRiskEvidence {
	/** Line coverage of the files, when CI knows it. */
	readonly coverage?: number;
	/** Commits to the files in the last 30 days. */
	readonly churn30d?: number;
	readonly loc?: number;
	/** Test files exist for these files. */
	readonly hasTests?: boolean;
}

export interface IInferredRisk {
	readonly blastRadius: number;
	readonly irreversibility: number;
	readonly security: number;
	readonly risk: number;
	readonly notes: string[];
}

/** The three risk factors of the ticket schema, from the paths, the code and git/CI metadata. */
export function inferRisk(paths: readonly string[], code: string, evidence: IRiskEvidence = {}): IInferredRisk {
	const p = lower(paths.join(' '));
	const notes: string[] = [];
	const lowDir = paths.length > 0 && paths.every(path => LOW_CRITICALITY_DIRS.some(d => lower(path).startsWith(`${d}/`) || lower(path).includes(`/${d}/`)));

	let security = 0.15;
	const secPath = SECURITY_PATH.find(word => p.includes(word));
	if (secPath) {
		security = 0.9;
		notes.push(`path mentions "${secPath}": security-sensitive`);
	} else if (SECURITY_CODE.test(code)) {
		security = 0.55;
		notes.push('code handles credentials or signatures');
	}

	let irreversibility = 0.2;
	const irrPath = IRREVERSIBLE_PATH.find(word => p.includes(word));
	if (irrPath) {
		irreversibility = 0.8;
		notes.push(`path mentions "${irrPath}": mistakes are hard to undo`);
	} else if (IRREVERSIBLE_CODE.test(code)) {
		irreversibility = 0.5;
		notes.push('code commits, deletes or sends something');
	}

	const testGap = evidence.coverage !== undefined ? clamp01(1 - evidence.coverage) : evidence.hasTests === false ? 0.9 : evidence.hasTests ? 0.35 : 0.5;
	const churn = evidence.churn30d === undefined ? 0.3 : clamp01(evidence.churn30d / 10);
	const size = evidence.loc ? clamp01(evidence.loc / 400) : 0.3;
	let blastRadius = clamp01(0.2 + 0.8 * (0.55 * testGap + 0.30 * churn + 0.15 * size));
	if (evidence.hasTests === false) {
		notes.push('no tests cover these files');
	}
	if (churn >= 0.5) {
		notes.push(`${evidence.churn30d} commits in the last 30 days`);
	}

	if (lowDir) {
		security *= 0.5;
		irreversibility *= 0.5;
		blastRadius *= 0.6;
		notes.push('only test, demo or script files');
	}
	const factors = { blastRadius: round3(blastRadius), irreversibility: round3(irreversibility), security: round3(security) };
	return { ...factors, risk: computeRisk({ ...factors, notes: [] }), notes };
}

// ---------------------------------------------------------------------------------------------
// Familiarity from git
// ---------------------------------------------------------------------------------------------

export interface IGitFileStats {
	readonly myCommits: number;
	readonly totalCommits: number;
	/** Days since this engineer last committed to the files (undefined: never). */
	readonly daysSinceMyLastTouch?: number;
	readonly churn30d: number;
}

/**
 * Stats from `git log --format=%an%x09%ae%x09%ct -- <files>`. "Me" matches the author name or
 * the email, case-insensitively.
 */
export function parseGitLog(output: string, me: { readonly name?: string; readonly email?: string }, now: number): IGitFileStats {
	const name = lower(me.name?.trim() ?? '');
	const email = lower(me.email?.trim() ?? '');
	let myCommits = 0, totalCommits = 0, churn30d = 0;
	let lastMine: number | undefined;
	for (const line of output.split('\n')) {
		const [author, mail, ct] = line.trim().split('\t');
		const at = Number(ct) * 1000;
		if (!author || !Number.isFinite(at)) {
			continue;
		}
		totalCommits++;
		if (now - at <= 30 * 86_400_000) {
			churn30d++;
		}
		if ((name && lower(author) === name) || (email && lower(mail ?? '') === email)) {
			myCommits++;
			lastMine = Math.max(lastMine ?? 0, at);
		}
	}
	return { myCommits, totalCommits, churn30d, daysSinceMyLastTouch: lastMine === undefined ? undefined : Math.max(0, (now - lastMine) / 86_400_000) };
}

/** f from git log: how much (1 − e^(−commits/3)) and how recently (half-life 60 days) I touched it. */
export function familiarityFromLog(stats: IGitFileStats | undefined): number | undefined {
	if (!stats) {
		return undefined;
	}
	if (stats.totalCommits === 0) {
		return 0.1;
	}
	const touch = 1 - Math.exp(-stats.myCommits / 3);
	const recency = Math.pow(0.5, (stats.daysSinceMyLastTouch ?? 365) / 60);
	return round3(Math.min(0.95, Math.max(0.05, touch * (0.4 + 0.6 * recency))));
}

/** Blame share when there is one (what fraction of these lines are mine), else git log. */
export function chooseFamiliarity(blame: number | undefined, log: IGitFileStats | undefined): { value: number | undefined; source: InputSource } {
	if (blame !== undefined) {
		return { value: blame, source: 'git-blame' };
	}
	const fromLog = familiarityFromLog(log);
	return fromLog === undefined ? { value: undefined, source: 'default' } : { value: fromLog, source: 'git-log' };
}

// ---------------------------------------------------------------------------------------------
// Size and deadline
// ---------------------------------------------------------------------------------------------

/** Story points from size: T_0 = 0.3 + LOC/250 days (capped at 3), over the team's days per point. */
export function inferStoryPoints(loc: number): number {
	const days = loc > 0 ? Math.min(3, Math.max(0.3, 0.3 + loc / 250)) : 1;
	return Math.max(0.5, Math.round((days / ADAPTIVE_DAYS_PER_STORY_POINT) * 10) / 10);
}

/** "2d", "6h", "90m" (from now) or anything Date.parse reads, as epoch ms. */
export function parseDeadline(text: string, now: number): number | undefined {
	const t = text.trim().toLowerCase();
	const rel = /^(\d+(?:\.\d+)?)\s*(d|h|m)$/.exec(t);
	if (rel) {
		return now + parseFloat(rel[1]) * (rel[2] === 'd' ? 86_400_000 : rel[2] === 'h' ? 3_600_000 : 60_000);
	}
	const at = Date.parse(text.trim());
	return Number.isFinite(at) ? at : undefined;
}

/** T_dead from a real deadline (never below 0.1 day, the optimizer's floor). */
export function daysLeft(deadline: number, now: number): number {
	return Math.max(0.1, round3((deadline - now) / 86_400_000));
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

/** The test files that probably cover `path`, among the files that exist. */
export function testFilesFor(path: string, existing: readonly string[]): string[] {
	const file = path.slice(path.lastIndexOf('/') + 1);
	const stem = file.replace(/\.[^.]+$/, '');
	const ext = file.slice(stem.length);
	const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
	const candidates = ext === '.py'
		? [`tests/test_${stem}.py`, `test/test_${stem}.py`, `${dir}test_${stem}.py`, `${dir}tests/test_${stem}.py`, `test_${stem}.py`, `${dir}${stem}_test.py`]
		: [`${dir}${stem}.test${ext}`, `${dir}${stem}.spec${ext}`, `test/${stem}.test${ext}`, `tests/${stem}.test${ext}`];
	const have = new Set(existing.map(e => e.replace(/^\.\//, '')));
	return [...new Set(candidates)].filter(c => have.has(c));
}

export function testCommandFor(testFiles: readonly string[], language: ReturnType<typeof languageOf>): string {
	if (language === 'python') {
		return testFiles.length ? `pytest ${testFiles.join(' ')}` : 'pytest';
	}
	return testFiles.length ? `npx vitest run ${testFiles.join(' ')}` : 'npm test';
}

// ---------------------------------------------------------------------------------------------
// Completing a partial ticket
// ---------------------------------------------------------------------------------------------

/** What a manager (or the open file) gives: only an id and at least one file are required. */
export interface IPartialTicket {
	readonly id: string;
	readonly files: readonly string[];
	readonly title?: string;
	readonly summary?: string;
	readonly assignee?: string;
	readonly origin?: 'workspace' | 'manager' | 'file';
	/** Epoch ms or ISO. */
	readonly deadline?: number | string;
	readonly storyPoints?: number;
	readonly urgency?: 'normal' | 'p0';
	readonly conceptTags?: readonly string[];
	readonly risk?: { readonly blastRadius?: number; readonly irreversibility?: number; readonly security?: number; readonly notes?: readonly string[] };
	readonly testFiles?: readonly string[];
	readonly testCommand?: string;
	readonly regions?: { readonly core?: readonly IAdaptiveRegion[]; readonly edge?: readonly IAdaptiveRegion[] };
	/** Fallback slack when there is no deadline (days). */
	readonly slackDays?: number;
}

/** What the IDE (or the team server, when it can see the repo) observed about the files. */
export interface ITicketObservations {
	/** Contents of the ticket's files that could be read. */
	readonly code: Readonly<Record<string, string>>;
	/** Every file path in the repository (for finding tests), when known. */
	readonly repoFiles?: readonly string[];
	readonly git?: IGitFileStats;
	readonly coverage?: number;
	readonly now: number;
}

export interface ICompletedTicket {
	readonly ticket: IAdaptiveTicket;
	/** Field -> where its value came from (given by the manager, or inferred). */
	readonly provenance: Readonly<Record<string, InputSource>>;
	readonly riskNotes: readonly string[];
}

/** Fill every input the manager left out, with the same heuristics everywhere (IDE and server). */
export function completeTicket(partial: IPartialTicket, obs: ITicketObservations): ICompletedTicket {
	const given: InputSource = partial.origin === 'workspace' ? 'ticket' : 'manager';
	const provenance: Record<string, InputSource> = {};
	const files = partial.files.map(f => f.trim().replace(/^\.\//, '')).filter(Boolean);
	const sourceFiles = files.filter(f => !isTestPath(f));
	const mainFile = sourceFiles[0] ?? files[0];
	const allCode = sourceFiles.map(f => obs.code[f] ?? '').join('\n');
	const loc = allCode ? allCode.split('\n').filter(l => l.trim()).length : 0;
	const language = languageOf(mainFile);

	const tags = partial.conceptTags?.length ? [...partial.conceptTags] : [...new Set(sourceFiles.flatMap(f => inferTags(f, obs.code[f] ?? '')))].slice(0, 4);
	provenance.conceptTags = partial.conceptTags?.length ? given : 'inferred';

	let core: IAdaptiveRegion[] = [...(partial.regions?.core ?? [])];
	let edge: IAdaptiveRegion[] = [...(partial.regions?.edge ?? [])];
	if (core.length === 0 && edge.length === 0) {
		for (const f of sourceFiles) {
			const r = inferRegions(f, obs.code[f] ?? '', tags);
			core.push(...r.core);
			edge.push(...r.edge);
		}
		core = core.slice(0, 4);
		edge = edge.slice(0, 4);
		provenance.regions = 'inferred';
	} else {
		provenance.regions = given;
	}

	const existingTests = files.filter(isTestPath);
	const foundTests = obs.repoFiles ? [...new Set(sourceFiles.flatMap(f => testFilesFor(f, obs.repoFiles ?? [])))] : [];
	const testFiles = partial.testFiles?.length ? [...partial.testFiles] : [...new Set([...existingTests, ...foundTests])];
	provenance.testFiles = partial.testFiles?.length ? given : 'inferred';
	const testCommand = partial.testCommand?.trim() || testCommandFor(testFiles, language);
	provenance.testCommand = partial.testCommand?.trim() ? given : 'inferred';

	const inferredRisk = inferRisk(sourceFiles.length ? sourceFiles : files, allCode, {
		coverage: obs.coverage,
		churn30d: obs.git?.churn30d,
		loc,
		hasTests: obs.repoFiles ? testFiles.length > 0 : undefined,
	});
	const r = partial.risk ?? {};
	const risk = {
		blastRadius: r.blastRadius ?? inferredRisk.blastRadius,
		irreversibility: r.irreversibility ?? inferredRisk.irreversibility,
		security: r.security ?? inferredRisk.security,
		notes: r.notes?.length ? [...r.notes] : inferredRisk.notes,
	};
	provenance.risk = r.blastRadius !== undefined && r.irreversibility !== undefined && r.security !== undefined ? given
		: r.blastRadius !== undefined || r.irreversibility !== undefined || r.security !== undefined ? 'manager+inferred' : 'inferred';

	const storyPoints = partial.storyPoints ?? inferStoryPoints(loc);
	provenance.storyPoints = partial.storyPoints !== undefined ? given : 'inferred';

	const deadline = typeof partial.deadline === 'number' ? partial.deadline : typeof partial.deadline === 'string' ? parseDeadline(partial.deadline, obs.now) : undefined;
	const slackDays = deadline !== undefined ? daysLeft(deadline, obs.now) : partial.slackDays ?? 3;
	provenance.deadline = deadline !== undefined ? 'clock' : partial.slackDays !== undefined ? given : 'default';

	const names = core.map(region => region.name.slice(region.name.lastIndexOf('.') + 1));
	const fileName = mainFile.slice(mainFile.lastIndexOf('/') + 1);
	const title = partial.title?.trim() || `Work on ${fileName}`;
	const ticket: IAdaptiveTicket = {
		id: partial.id,
		title,
		summary: partial.summary?.trim() || `${title}${tags.length ? ` (${tags.join(', ')})` : ''}.`,
		storyPoints,
		slackDays,
		urgency: partial.urgency === 'p0' ? 'p0' : 'normal',
		conceptTags: tags,
		files,
		testFiles,
		testCommand,
		risk,
		regions: { core, edge },
		teach: {
			question: names.length
				? `Before you write ${names.map(n => `\`${n}\``).join(' and ')}, what must be true of its inputs, and which case will break it first?`
				: `What is the smallest test that would show ${fileName} does what the ticket asks?`,
			pointers: core.slice(0, 2).map(region => ({ path: region.path, symbol: region.name, why: `the function you will write (${region.tag})` })),
			hints: [
				'List the cases it must handle, then write one failing test for the simplest one.',
				`Read how the callers of ${names[0] ? `\`${names[0]}\`` : 'this code'} use its result: that is the contract.`,
				'Handle the edge cases first (empty, missing, out of range), then the main path.',
			],
			pseudocode: '',
		},
		audit: {
			question: `In a sentence or two: what does this change fix in ${fileName}, and what would break if it were reverted?`,
			rubric: {
				groups: [
					[...names.map(lower), ...names.map(n => lower(n).replace(/_/g, ' '))].filter(Boolean),
					tags.flatMap(tag => CONCEPT_KEYWORDS[tag] ?? [tag]).map(lower),
					['because', 'so that', 'otherwise', 'prevent', 'fix', 'break', 'instead'],
				].filter(group => group.length > 0),
				minGroups: 2,
			},
			explanation: 'A good answer names what changed, the case it now handles, and why reverting it would break that case.',
		},
		origin: partial.origin ?? 'manager',
		assignee: partial.assignee,
		deadline,
		provenance,
	};
	return { ticket, provenance, riskNotes: inferredRisk.notes };
}
