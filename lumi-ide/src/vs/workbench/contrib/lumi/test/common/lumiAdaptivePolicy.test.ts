/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { CALIBRATED_PARAMS } from '../../common/lumiAdaptiveParams.js';
import { ADAPTIVE_ALWAYS_BLOCKED_TOOLS, answerToolFor, bandContractPrompt, lumiToolNamesFor, compilePolicy } from '../../common/lumiAdaptivePolicy.js';
import { decide, initialTaskState } from '../../common/lumiAdaptiveState.js';
import { adaptiveToolDefinitions, applyWriteArgs, readBandAnswer } from '../../common/lumiAdaptiveTools.js';
import { ADAPTIVE_BANDS, IAdaptiveTicket, ICapabilityPolicy } from '../../common/lumiAdaptiveTypes.js';
import { TICKET_401, TICKET_402, TICKET_403 } from './lumiAdaptiveFixtures.js';

suite('Lumi adaptive policy', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	function policyFor(ticket: IAdaptiveTicket): ICapabilityPolicy {
		const state = initialTaskState(ticket);
		return compilePolicy(ticket, decide(state, CALIBRATED_PARAMS, { kind: 'start' }, undefined, undefined, ticket), state);
	}

	test('compiles Scenario 2 into the PRD §4.2 policy', () => {
		assert.deepStrictEqual(policyFor(TICKET_402), {
			task_id: 'TICKET-402',
			a_star: 0.55,
			band: 'PARTIAL_FADED_SCAFFOLD',
			rationale: '1.80d of slack when doing it alone takes about 2.50d, held back by risk 0.85. Lumi scaffolds the plumbing and tests; you own verify_jwt_claims and rotate_refresh_token.',
			allowed_tools: ['read_file', 'search_repo', 'run_tests', 'propose_scaffold_diff'],
			blocked_tools: ['propose_test_diff', 'propose_interface_diff', 'apply_full_patch'],
			protected_skill_regions: ['verify_jwt_claims', 'rotate_refresh_token'],
			max_generated_loc_ratio: 0.55,
			required_todo_markers: 2,
			verification_gate: 'unit_tests_pass',
			require_diff_explanation: false,
		});
	});

	test('Teach protects every region with no write tools; the P0 hotfix is Do behind a diff audit', () => {
		const teach = policyFor(TICKET_401);
		const hotfix = policyFor(TICKET_403);
		const pick = (p: ICapabilityPolicy) => ({ band: p.band, allowed: p.allowed_tools, regions: p.protected_skill_regions, todo: p.required_todo_markers, gate: p.verification_gate, explain: p.require_diff_explanation });
		assert.deepStrictEqual({ teach: pick(teach), hotfix: pick(hotfix) }, {
			teach: { band: 'TEACH', allowed: ['read_file', 'search_repo', 'run_tests'], regions: ['paginate_with_cursor', 'decode_cursor', '_clamp_page_size'], todo: 0, gate: 'none', explain: false },
			hotfix: { band: 'DO', allowed: ['read_file', 'search_repo', 'run_tests', 'propose_test_diff', 'propose_interface_diff', 'propose_scaffold_diff', 'apply_full_patch'], regions: [], todo: 0, gate: 'diff_audit', explain: true },
		});
	});

	test('offers Lumi only the tools the policy allows, plus the band\'s answer tool', () => {
		const teach = policyFor(TICKET_401);
		const partial = policyFor(TICKET_402);
		const offered = [...lumiToolNamesFor(teach), ...lumiToolNamesFor(partial)];
		assert.deepStrictEqual({
			teach: [...lumiToolNamesFor(teach)].sort(),
			partialExtras: adaptiveToolDefinitions(partial).map(t => t.name),
			neverOffered: ADAPTIVE_ALWAYS_BLOCKED_TOOLS.filter(name => offered.includes(name)),
			answerTools: ADAPTIVE_BANDS.map(answerToolFor),
		}, {
			teach: ['explain_on_whiteboard', 'find_files', 'get_active_editor', 'get_diagnostics', 'get_symbols', 'list_files', 'open_file', 'open_view', 'point_at_ide', 'read_file', 'respond_teach', 'run_tests', 'search_text'],
			partialExtras: ['run_tests', 'propose_scaffold_diff', 'respond_partial'],
			neverOffered: [],
			answerTools: ['respond_teach', 'respond_partial', 'respond_partial', 'respond_partial', 'respond_do'],
		});
	});

	test('the band contract carries the policy and the band\'s rules', () => {
		const teach = bandContractPrompt(policyFor(TICKET_401), TICKET_401);
		const partial = bandContractPrompt(policyFor(TICKET_402), TICKET_402);
		const hotfix = bandContractPrompt(policyFor(TICKET_403), TICKET_403);
		assert.deepStrictEqual({
			teach: [teach.includes('"band": "TEACH"'), teach.includes('Never write code'), teach.includes('respond_teach')],
			partial: [partial.includes('`verify_jwt_claims` in shopcore/auth/jwt_tokens.py'), partial.includes('# USER_IMPLEMENT')],
			hotfix: [hotfix.includes('apply_full_patch'), hotfix.includes('30-second diff audit')],
		}, {
			teach: [true, true, true],
			partial: [true, true],
			hotfix: [true, true],
		});
	});

	test('reads band answers tolerantly and fills gaps from the ticket', () => {
		assert.deepStrictEqual([
			readBandAnswer('respond_teach', { socratic_question: 'What tells you a next page exists?', file_pointers: 'shopcore/catalog/repository.py#list_products; tests/test_pagination.py', hint_1: 'Look at limit.' }, TICKET_401),
			readBandAnswer('respond_do', { summary: 'Hold the lock', root_cause: 'check-then-act', engineer_owns: 3 }, TICKET_403),
			readBandAnswer('write_file', {}, TICKET_401),
		], [
			{
				kind: 'teach',
				spoken: '',
				question: 'What tells you a next page exists?',
				pointers: ['shopcore/catalog/repository.py#list_products', 'tests/test_pagination.py'],
				hints: ['Look at limit.', 'The extra row is never returned.', 'The cursor encodes the last returned id.'],
				pseudocode: '',
			},
			{
				kind: 'do',
				spoken: '',
				summary: 'Hold the lock',
				rootCause: 'check-then-act',
				regressionTest: '',
				verificationQuestion: 'Why does holding the lock across the check and the write fix the oversell?',
			},
			undefined,
		]);
	});

	test('write tools take a whole file or one exact replacement', () => {
		const original = 'a = 1\nb = 2\nb = 2\n';
		assert.deepStrictEqual([
			applyWriteArgs(original, { content: 'x = 1\n' }),
			applyWriteArgs(original, { target: 'a = 1', replacement: 'a = 3' }),
			applyWriteArgs(original, { target: 'b = 2', replacement: 'b = 3' }),
			applyWriteArgs(original, { target: 'c', replacement: 'd' }),
			applyWriteArgs(undefined, { target: 'a', replacement: 'b' }),
			applyWriteArgs(original, {}),
		], [
			{ content: 'x = 1\n' },
			{ content: 'a = 3\nb = 2\nb = 2\n' },
			{ error: 'target appears more than once; include more surrounding lines.' },
			{ error: 'target was not found verbatim; read the file and try again.' },
			{ error: 'The file does not exist yet: give its whole content.' },
			{ error: 'Give either content (the whole new file) or target and replacement.' },
		]);
	});
});
