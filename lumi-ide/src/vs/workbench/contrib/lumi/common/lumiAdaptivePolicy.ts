/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { LearningPace } from './lumiAdaptivePace.js';
import { ADAPTIVE_GATE_RISK } from './lumiAdaptiveParams.js';
import {
	ADAPTIVE_BAND_LABELS,
	AdaptiveBand,
	IAdaptiveDecision,
	IAdaptiveRegion,
	IAdaptiveTaskState,
	IAdaptiveTicket,
	ICapabilityPolicy,
	PRD_TOOL_NAMES,
	PrdToolName,
} from './lumiAdaptiveTypes.js';

/**
 * The policy compiler of PRD §4: from a* to hard capabilities. The model is never asked to
 * "help 47%"; it is given a filtered tool list and a contract, and the guard checks the result.
 */

/** PRD §4.1 tool allowlist per band (Partial bands follow the §4.2 example). */
const BAND_TOOLS: Readonly<Record<AdaptiveBand, readonly PrdToolName[]>> = {
	TEACH: ['read_file', 'search_repo', 'run_tests'],
	PARTIAL_CONTRACT_TESTS: ['read_file', 'search_repo', 'run_tests', 'propose_test_diff', 'propose_interface_diff'],
	PARTIAL_FADED_SCAFFOLD: ['read_file', 'search_repo', 'run_tests', 'propose_scaffold_diff'],
	PARTIAL_DRAFT_BLANKS: ['read_file', 'search_repo', 'run_tests', 'propose_scaffold_diff'],
	DO: ['read_file', 'search_repo', 'run_tests', 'propose_test_diff', 'propose_interface_diff', 'propose_scaffold_diff', 'apply_full_patch'],
};

/** Share of a file's lines the model may have written itself (PRD §4.2 max_generated_loc_ratio). */
const BAND_LOC_RATIO: Readonly<Record<AdaptiveBand, number>> = {
	TEACH: 0,
	PARTIAL_CONTRACT_TESTS: 0.30,
	PARTIAL_FADED_SCAFFOLD: 0.55,
	PARTIAL_DRAFT_BLANKS: 0.85,
	DO: 1,
};

/** The skill regions the engineer writes in each band. Teach and Contract & Tests protect all of them. */
export function protectedRegions(ticket: IAdaptiveTicket, band: AdaptiveBand): readonly IAdaptiveRegion[] {
	switch (band) {
		case 'TEACH':
		case 'PARTIAL_CONTRACT_TESTS':
			return [...ticket.regions.core, ...ticket.regions.edge];
		case 'PARTIAL_FADED_SCAFFOLD':
			return ticket.regions.core;
		case 'PARTIAL_DRAFT_BLANKS':
			return ticket.regions.edge;
		case 'DO':
			return [];
	}
}

/** Compile a decision into the PRD §4.2 capability policy. */
export function compilePolicy(ticket: IAdaptiveTicket, decision: IAdaptiveDecision, state: IAdaptiveTaskState): ICapabilityPolicy {
	const band = decision.band;
	const allowed = BAND_TOOLS[band];
	const regions = protectedRegions(ticket, band);
	const highRisk = state.risk >= ADAPTIVE_GATE_RISK;
	return {
		task_id: ticket.id,
		a_star: Math.round(decision.aStar * 100) / 100,
		band,
		rationale: decision.rationale,
		allowed_tools: allowed,
		blocked_tools: PRD_TOOL_NAMES.filter(tool => !allowed.includes(tool)),
		protected_skill_regions: regions.map(region => region.name),
		max_generated_loc_ratio: BAND_LOC_RATIO[band],
		required_todo_markers: band === 'TEACH' || band === 'DO' ? 0 : regions.length,
		verification_gate: band === 'TEACH' ? 'none' : band === 'DO' && highRisk ? 'diff_audit' : band === 'DO' && state.newConcept ? 'explain_back' : 'unit_tests_pass',
		require_diff_explanation: band === 'DO' && (highRisk || Boolean(state.newConcept)),
	};
}

// ---------------------------------------------------------------------------------------------
// From PRD tool names to the tools Lumi offers the model
// ---------------------------------------------------------------------------------------------

/** Lumi's own tools that each PRD capability stands for. */
const READ_TOOLS = ['read_file', 'get_active_editor', 'list_files', 'find_files', 'get_symbols', 'get_diagnostics', 'open_file', 'point_at_ide', 'open_view'];

/** Lumi tools never offered while a ticket is active: they could write code around the guard. */
export const ADAPTIVE_ALWAYS_BLOCKED_TOOLS: readonly string[] = [
	'write_file', 'edit_file', 'create_folder', 'rename_or_move_file', 'delete_file', 'close_editor', 'save_files',
	'run_command', 'run_in_terminal', 'run_ide_command', 'search_ide_commands', 'open_url',
	'walkthrough_sections', 'draw_realtime_graphic', 'update_realtime_graphic',
];

export type AdaptiveAnswerTool = 'respond_teach' | 'respond_partial' | 'respond_do';

/** The structured answer each band ends with (the band's output contract). */
export function answerToolFor(band: AdaptiveBand): AdaptiveAnswerTool {
	return band === 'TEACH' ? 'respond_teach' : band === 'DO' ? 'respond_do' : 'respond_partial';
}

/** Every Lumi tool name the model may call under a policy. */
export function lumiToolNamesFor(policy: ICapabilityPolicy): ReadonlySet<string> {
	const names = new Set<string>(['explain_on_whiteboard', answerToolFor(policy.band)]);
	for (const tool of policy.allowed_tools) {
		switch (tool) {
			case 'read_file':
				READ_TOOLS.forEach(name => names.add(name));
				break;
			case 'search_repo':
				names.add('search_text');
				break;
			default:
				names.add(tool);
		}
	}
	return names;
}

// ---------------------------------------------------------------------------------------------
// The band contract given to the model
// ---------------------------------------------------------------------------------------------

function list(regions: readonly IAdaptiveRegion[]): string {
	return regions.map(region => `\`${region.name}\` in ${region.path}`).join(', ');
}

/** How the lead's learning-rate dial changes this turn. The level (a*) is unchanged. */
function paceInstruction(pace: LearningPace): string {
	switch (pace) {
		case 'slow':
			return 'LEARNING RATE — SLOW, set by the lead and already in effect, including mid-task. Teach ONE idea only: the question, and at most one place to look. Do not give the approach, the later hints, or pseudocode. Leave the engineer something to think about.';
		case 'fast':
			return 'LEARNING RATE — FAST, set by the lead and already in effect, including mid-task. Cover the WHOLE step in this turn: the question, every place to look, and all three hints, in short sentences. Still write none of their code.';
		default:
			return 'LEARNING RATE — STEADY. One question, where to look, and the first hint. Later hints stay hidden until the engineer asks.';
	}
}

/** Instructions for one request under a policy. The guard enforces them whatever the model does. */
export function bandContractPrompt(policy: ICapabilityPolicy, ticket: IAdaptiveTicket, pace: LearningPace = 'steady'): string {
	const regions = protectedRegions(ticket, policy.band);
	const lines = [
		`ADAPTIVE COMPANION — ${ADAPTIVE_BAND_LABELS[policy.band]} (a* = ${policy.a_star.toFixed(2)}) on ${ticket.id}: ${ticket.title}`,
		`Ticket: ${ticket.summary}`,
		`Files: ${ticket.files.join(', ')}. Tests: \`${ticket.testCommand}\`. Concepts: ${ticket.conceptTags.join(', ')}.`,
		`Why this level: ${policy.rationale}`,
		'Capability policy (enforced by the IDE; calls outside it are refused):',
		'```json',
		JSON.stringify(policy, null, 2),
		'```',
	];
	switch (policy.band) {
		case 'TEACH':
			lines.push(
				'You are COACHING. The engineer writes all of the code and learns by doing it.',
				'- Never write code: no function bodies, no code blocks longer than 3 lines. Code you write is removed before the engineer sees it.',
				'- Look at the code first (read_file, search_text, get_symbols) so your pointers are real places in this repository.',
				'- End by calling respond_teach exactly once: one Socratic question that makes the engineer think about the key idea; 1–3 file pointers written as "path#symbol"; three progressive hints (hint_1 a gentle nudge, hint_3 nearly the answer but still in words); optional pseudocode of at most 3 lines.',
			);
			break;
		case 'PARTIAL_CONTRACT_TESTS':
			lines.push(
				'You write the CONTRACT, the engineer writes the implementation.',
				'- Use propose_test_diff for failing unit tests and propose_interface_diff for types, signatures, docstrings and TODO invariant comments.',
				`- Do not implement function bodies outside test files: the IDE replaces any body you write with a TODO stub. The engineer owns ${list(regions) || 'every function body'}.`,
				'- End by calling respond_partial: what you wrote, which functions the engineer owns, and their next step.',
			);
			break;
		case 'PARTIAL_FADED_SCAFFOLD':
			lines.push(
				'You SCAFFOLD the plumbing; the engineer writes the core logic.',
				'- Use propose_scaffold_diff with the whole new file content: routes, wiring, error handling, DTOs and tests are yours.',
				`- Leave these as \`# USER_IMPLEMENT\` holes for the engineer: ${list(regions)}. If you fill them, the AST guard redacts them.`,
				'- Run run_tests when you are done, then call respond_partial.',
			);
			break;
		case 'PARTIAL_DRAFT_BLANKS':
			lines.push(
				'You DRAFT nearly everything; the engineer finishes the edge cases.',
				`- Use propose_scaffold_diff with the whole new file content. Leave these deliberate blanks: ${list(regions)}.`,
				'- Run run_tests, then call respond_partial naming the blanks the engineer owns.',
			);
			break;
		case 'DO':
			lines.push(
				'You DO the task: a complete implementation plus a regression test.',
				'- Use apply_full_patch with whole file contents, then run_tests until they pass.',
				policy.verification_gate === 'diff_audit'
					? '- The risk is high: merge stays locked until the engineer passes a 30-second diff audit. In respond_do, give the root cause and ONE short verification_question about why the patch fixes it.'
					: policy.verification_gate === 'explain_back'
						? '- The concept is new to the engineer and there is no time to teach it now. In respond_do, explain in plain words the ONE idea the patch rests on, and give ONE short verification_question about that idea.'
						: '- End with respond_do (summary, root cause, regression test).',
			);
			break;
	}
	lines.push(paceInstruction(pace));
	lines.push('Do not call explain_on_whiteboard. The IDE puts your structured answer on the whiteboard.');
	lines.push('Speak to the engineer in one or two short, warm sentences; the structured answer carries the details.');
	return lines.join('\n');
}
