/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ILumiToolDefinition } from '../../../../platform/lumi/common/lumi.js';
import { answerToolFor } from './lumiAdaptivePolicy.js';
import { IAdaptiveTicket, ICapabilityPolicy, PrdToolName } from './lumiAdaptiveTypes.js';

/**
 * The PRD's tool names (§4.1) as real tools, plus the structured answer each band ends with.
 * Write tools always go through the guard, whatever the band.
 */

export type AdaptiveWriteTool = Extract<PrdToolName, 'propose_test_diff' | 'propose_interface_diff' | 'propose_scaffold_diff' | 'apply_full_patch'>;

export const ADAPTIVE_WRITE_TOOLS: readonly AdaptiveWriteTool[] = ['propose_test_diff', 'propose_interface_diff', 'propose_scaffold_diff', 'apply_full_patch'];

export function isAdaptiveWriteTool(name: string): name is AdaptiveWriteTool {
	return (ADAPTIVE_WRITE_TOOLS as readonly string[]).includes(name);
}

const WRITE_PARAMETERS = {
	type: 'object',
	properties: {
		path: { type: 'string', description: 'Workspace-relative file path.' },
		content: { type: 'string', description: 'The complete new content of the file. Preferred.' },
		target: { type: 'string', description: 'Instead of content: an exact existing block to replace.' },
		replacement: { type: 'string', description: 'The text that replaces target.' },
		explanation: { type: 'string', description: 'One sentence on what this change does.' },
	},
	required: ['path'],
};

const WRITE_DESCRIPTIONS: Readonly<Record<AdaptiveWriteTool, string>> = {
	propose_test_diff: 'Create or change a TEST file only (tests/ or test_*.py): failing unit tests that pin the behaviour the engineer will implement.',
	propose_interface_diff: 'Change signatures, types, docstrings and TODO invariant comments. Function bodies you write outside tests are replaced with TODO stubs by the IDE.',
	propose_scaffold_diff: 'Write plumbing and boilerplate (routes, wiring, error handling, DTOs, tests). The protected skill regions are redacted to # USER_IMPLEMENT holes by the IDE.',
	apply_full_patch: 'Write the complete implementation (whole file content preferred).',
};

const ANSWER_TOOLS: Readonly<Record<ReturnType<typeof answerToolFor>, ILumiToolDefinition>> = {
	respond_teach: {
		name: 'respond_teach',
		description: 'End your turn with the coaching answer. Call it exactly once, last.',
		parameters: {
			type: 'object',
			properties: {
				spoken: { type: 'string', description: 'One or two warm sentences said aloud. No code.' },
				socratic_question: { type: 'string', description: 'One question that makes the engineer think about the key idea.' },
				file_pointers: { type: 'array', items: { type: 'string' }, description: '1-3 places to look, as "path#symbol".' },
				hint_1: { type: 'string', description: 'A gentle nudge, in words.' },
				hint_2: { type: 'string', description: 'A stronger hint, in words.' },
				hint_3: { type: 'string', description: 'Nearly the answer, still in words and not code.' },
				pseudocode: { type: 'string', description: 'Optional, at most 3 lines.' },
			},
			required: ['socratic_question', 'hint_1', 'hint_2', 'hint_3'],
		},
	},
	respond_partial: {
		name: 'respond_partial',
		description: 'End your turn with a summary of what you wrote and what the engineer owns. Call it exactly once, last.',
		parameters: {
			type: 'object',
			properties: {
				spoken: { type: 'string', description: 'One or two warm sentences said aloud.' },
				summary: { type: 'string', description: 'What you wrote.' },
				engineer_owns: { type: 'array', items: { type: 'string' }, description: 'The functions left for the engineer.' },
				next_step: { type: 'string', description: 'The engineer\'s next step.' },
			},
			required: ['summary', 'engineer_owns', 'next_step'],
		},
	},
	respond_do: {
		name: 'respond_do',
		description: 'End your turn after the patch is written and tests pass. Call it exactly once, last.',
		parameters: {
			type: 'object',
			properties: {
				spoken: { type: 'string', description: 'One or two sentences said aloud.' },
				summary: { type: 'string', description: 'What the patch does.' },
				root_cause: { type: 'string', description: 'The root cause it fixes.' },
				regression_test: { type: 'string', description: 'The test that pins the fix.' },
				verification_question: { type: 'string', description: 'ONE short question on why the patch fixes the root cause, for the 30-second diff audit.' },
			},
			required: ['summary', 'root_cause', 'verification_question'],
		},
	},
};

/** The tools a policy adds to Lumi's read tools. */
export function adaptiveToolDefinitions(policy: ICapabilityPolicy): ILumiToolDefinition[] {
	const tools: ILumiToolDefinition[] = [];
	if (policy.allowed_tools.includes('run_tests')) {
		tools.push({
			name: 'run_tests',
			description: 'Run this ticket\'s tests and get the summary. A run counts as telemetry only when the engineer runs it.',
			parameters: { type: 'object', properties: { reason: { type: 'string', description: 'Why you are running them.' } } },
		});
	}
	for (const tool of ADAPTIVE_WRITE_TOOLS) {
		if (policy.allowed_tools.includes(tool)) {
			tools.push({ name: tool, description: WRITE_DESCRIPTIONS[tool], parameters: WRITE_PARAMETERS });
		}
	}
	tools.push(ANSWER_TOOLS[answerToolFor(policy.band)]);
	return tools;
}

// ---------------------------------------------------------------------------------------------
// Reading the structured answer
// ---------------------------------------------------------------------------------------------

export type AdaptiveBandAnswer =
	| { readonly kind: 'teach'; readonly spoken: string; readonly question: string; readonly pointers: readonly string[]; readonly hints: readonly string[]; readonly pseudocode: string }
	| { readonly kind: 'partial'; readonly spoken: string; readonly summary: string; readonly engineerOwns: readonly string[]; readonly nextStep: string }
	| { readonly kind: 'do'; readonly spoken: string; readonly summary: string; readonly rootCause: string; readonly regressionTest: string; readonly verificationQuestion: string };

type Json = Record<string, unknown>;
const text = (value: unknown) => (typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '');
const texts = (value: unknown): string[] => {
	if (Array.isArray(value)) {
		return value.map(text).filter(Boolean);
	}
	const single = text(value);
	return single ? single.split(/\n|;\s*/).map(s => s.trim()).filter(Boolean) : [];
};

/** The answer a respond_* call carries. Missing parts are filled from the ticket, so an answer always works. */
export function readBandAnswer(toolName: string, args: Json, ticket: IAdaptiveTicket): AdaptiveBandAnswer | undefined {
	switch (toolName) {
		case 'respond_teach': {
			const hints = [text(args.hint_1), text(args.hint_2), text(args.hint_3)];
			return {
				kind: 'teach',
				spoken: text(args.spoken),
				question: text(args.socratic_question) || ticket.teach.question,
				pointers: texts(args.file_pointers).slice(0, 3).length > 0 ? texts(args.file_pointers).slice(0, 3) : ticket.teach.pointers.map(p => p.symbol ? `${p.path}#${p.symbol}` : p.path),
				hints: hints.map((hint, i) => hint || ticket.teach.hints[i] || '').filter(Boolean),
				pseudocode: text(args.pseudocode).split('\n').slice(0, 3).join('\n'),
			};
		}
		case 'respond_partial':
			return {
				kind: 'partial',
				spoken: text(args.spoken),
				summary: text(args.summary),
				engineerOwns: texts(args.engineer_owns),
				nextStep: text(args.next_step),
			};
		case 'respond_do':
			return {
				kind: 'do',
				spoken: text(args.spoken),
				summary: text(args.summary),
				rootCause: text(args.root_cause),
				regressionTest: text(args.regression_test),
				verificationQuestion: text(args.verification_question) || ticket.audit.question,
			};
		default:
			return undefined;
	}
}

/** The coaching answer straight from the ticket, used when the model is unavailable. */
export function teachAnswerFromTicket(ticket: IAdaptiveTicket): Extract<AdaptiveBandAnswer, { kind: 'teach' }> {
	return {
		kind: 'teach',
		spoken: '',
		question: ticket.teach.question,
		pointers: ticket.teach.pointers.map(p => p.symbol ? `${p.path}#${p.symbol}` : p.path),
		hints: ticket.teach.hints,
		pseudocode: ticket.teach.pseudocode,
	};
}

/** The file a write tool call produces: whole content, or the target replaced once. */
export function applyWriteArgs(original: string | undefined, args: Json): { readonly content?: string; readonly error?: string } {
	const content = args.content;
	if (typeof content === 'string') {
		return { content };
	}
	const target = typeof args.target === 'string' ? args.target : undefined;
	const replacement = typeof args.replacement === 'string' ? args.replacement : undefined;
	if (target === undefined || replacement === undefined) {
		return { error: 'Give either content (the whole new file) or target and replacement.' };
	}
	if (original === undefined) {
		return { error: 'The file does not exist yet: give its whole content.' };
	}
	const first = original.indexOf(target);
	if (first < 0) {
		return { error: 'target was not found verbatim; read the file and try again.' };
	}
	if (original.indexOf(target, first + target.length) >= 0) {
		return { error: 'target appears more than once; include more surrounding lines.' };
	}
	return { content: original.slice(0, first) + replacement + original.slice(first + target.length) };
}
