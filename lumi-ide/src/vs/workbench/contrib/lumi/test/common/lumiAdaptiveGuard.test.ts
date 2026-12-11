/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { guardBoardBeat, guardProse, guardPythonWrite, IWriteGuardResult } from '../../common/lumiAdaptiveGuard.js';
import { CALIBRATED_PARAMS } from '../../common/lumiAdaptiveParams.js';
import { compilePolicy, protectedRegions } from '../../common/lumiAdaptivePolicy.js';
import { outlinePython } from '../../common/lumiAdaptivePython.js';
import { decide, initialTaskState } from '../../common/lumiAdaptiveState.js';
import { AdaptiveBand, IAdaptiveRegion, ICapabilityPolicy } from '../../common/lumiAdaptiveTypes.js';
import { ILumiBoardBeat } from '../../common/lumiBoardScript.js';
import { TICKET_402 } from './lumiAdaptiveFixtures.js';

suite('Lumi adaptive guard', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const ORIGINAL = [
		'import functools',
		'',
		'class Cache:',
		'    @functools.lru_cache',
		'    def get(self, key):',
		'        """Look up key."""',
		'        raise NotImplementedError("TICKET")',
		'',
		'    async def fetch(self, key): ...',
		'',
		'def mine(x):',
		'    return x * 2  # the engineer wrote this',
		'',
		'def helper(x):',
		'    pass',
		'',
	].join('\n');

	const PROPOSED = [
		'import functools',
		'',
		'class Cache:',
		'    @functools.lru_cache',
		'    def get(self, key):',
		'        """Look up key."""',
		'        value = self.store.get(key)',
		'        if value is None:',
		'            raise KeyError(key)',
		'        return value',
		'',
		'    async def fetch(self, key): return await self.backend.read(key)',
		'',
		'def mine(x):',
		'    return x * 3  # the model rewrote it',
		'',
		'def helper(x):',
		'    return [x,',
		'            x + 1]',
		'',
	].join('\n');

	const REGIONS: IAdaptiveRegion[] = [
		{ name: 'Cache.get', path: 'pkg/mod.py', tag: 'caching', todo: 'Return the cached value' },
		{ name: 'fetch', path: 'pkg/mod.py', tag: 'async-io', todo: 'Read through the backend' },
		{ name: 'helper', path: 'pkg/mod.py', tag: 'lists', todo: 'Return x and its successor' },
	];

	const LOC_RATIO: Record<AdaptiveBand, number> = { TEACH: 0, PARTIAL_CONTRACT_TESTS: 0.30, PARTIAL_FADED_SCAFFOLD: 0.55, PARTIAL_DRAFT_BLANKS: 0.85, DO: 1 };

	function policy(band: AdaptiveBand, regions: readonly IAdaptiveRegion[]): ICapabilityPolicy {
		return {
			task_id: 'T', a_star: 0.5, band, rationale: '', allowed_tools: [], blocked_tools: [],
			protected_skill_regions: regions.map(r => r.name), max_generated_loc_ratio: LOC_RATIO[band],
			required_todo_markers: regions.length, verification_gate: 'unit_tests_pass', require_diff_explanation: false,
		};
	}

	function guard(band: AdaptiveBand, protect: readonly string[], proposed = PROPOSED, original = ORIGINAL, isTestFile = false): IWriteGuardResult {
		const regions = REGIONS.filter(r => protect.includes(r.name));
		return guardPythonWrite({
			path: 'pkg/mod.py', original, proposed, isTestFile,
			originalOutline: outlinePython(original), proposedOutline: outlinePython(proposed),
			policy: policy(band, regions), protectedRegions: regions, ticketRegions: REGIONS,
		});
	}

	const summary = (r: IWriteGuardResult) => ({
		regions: r.regions.map(x => `${x.name}:${x.action}:${x.startLine}-${x.endLine}`),
		todo: r.todoMarkers,
		ratio: r.generatedLocRatio,
		rejection: r.rejection,
	});

	suite('python outline', () => {
		test('finds methods, decorators, docstrings, async and one-line defs', () => {
			assert.deepStrictEqual(outlinePython(ORIGINAL)?.map(s => [s.qualifiedName, s.decoratorLine, s.defLine, s.bodyStartLine, s.bodyEndLine, s.docstringEndLine, s.oneLine, s.isStub]), [
				['Cache.get', 4, 5, 6, 7, 6, false, true],
				['Cache.fetch', 9, 9, 9, 9, undefined, true, true],
				['mine', 11, 11, 12, 12, undefined, false, false],
				['helper', 14, 14, 15, 15, undefined, false, true],
			]);
		});

		test('is not fooled by multi-line signatures, strings or nesting', () => {
			const source = [
				'def outer(a,',
				'          b: str = "x:y") -> dict[str, int]:',
				'    text = """',
				'def fake():',
				'    pass',
				'"""',
				'    def inner():',
				'        return 1  # nested',
				'    return inner()',
				'',
				'x = \'def nope(): pass\'',
			].join('\n');
			assert.deepStrictEqual({
				spans: outlinePython(source)?.map(s => [s.qualifiedName, s.defLine, s.headerEndLine, s.bodyStartLine, s.bodyEndLine, s.isStub]),
				unterminated: outlinePython('def f():\n    s = """never closed\n'),
			}, {
				spans: [['outer', 1, 2, 3, 9, false], ['outer.inner', 7, 7, 8, 8, false]],
				unterminated: undefined,
			});
		});
	});

	suite('file writes', () => {
		test('Contract & Tests stubs every changed body and restores the engineer\'s own', () => {
			const result = guard('PARTIAL_CONTRACT_TESTS', []);
			assert.deepStrictEqual({ ...summary(result), content: result.content }, {
				regions: ['Cache.get:stubbed:5-9', 'Cache.fetch:stubbed:11-14', 'mine:restored:16-17', 'helper:stubbed:19-22'],
				todo: 3,
				ratio: 0.056,
				rejection: undefined,
				content: [
					'import functools',
					'',
					'class Cache:',
					'    @functools.lru_cache',
					'    def get(self, key):',
					'        """Look up key."""',
					'        # USER_IMPLEMENT',
					'        # TODO(learn: caching): Return the cached value',
					'        raise NotImplementedError("Complete this core step to pass unit tests")',
					'',
					'    async def fetch(self, key):',
					'        # USER_IMPLEMENT',
					'        # TODO(learn: async-io): Read through the backend',
					'        raise NotImplementedError("Complete this core step to pass unit tests")',
					'',
					'def mine(x):',
					'    return x * 2  # the engineer wrote this',
					'',
					'def helper(x):',
					'    # USER_IMPLEMENT',
					'    # TODO(learn: lists): Return x and its successor',
					'    raise NotImplementedError("Complete this core step to pass unit tests")',
					'',
				].join('\n'),
			});
		});

		test('Faded Scaffold stubs the core regions; Draft + Blanks only the edge ones', () => {
			assert.deepStrictEqual({
				faded: summary(guard('PARTIAL_FADED_SCAFFOLD', ['Cache.get', 'fetch'])),
				blanks: summary(guard('PARTIAL_DRAFT_BLANKS', ['helper'])),
			}, {
				faded: { regions: ['Cache.get:stubbed:5-9', 'Cache.fetch:stubbed:11-14'], todo: 2, ratio: 0.235, rejection: undefined },
				blanks: { regions: ['helper:stubbed:17-20'], todo: 1, ratio: 0.375, rejection: undefined },
			});
		});

		test('fails closed: Teach, unparseable code and deleted regions are not written; Do and tests are', () => {
			const withoutGet = PROPOSED.replace(/ {4}@functools[\s\S]*?return value\n/, '');
			assert.deepStrictEqual({
				teach: guard('TEACH', []).rejection,
				unparseable: guard('PARTIAL_FADED_SCAFFOLD', ['Cache.get'], 'def broken(:\n    pass\n').rejection,
				deleted: guard('PARTIAL_FADED_SCAFFOLD', ['Cache.get'], withoutGet).rejection,
				doWritesAsProposed: guard('DO', []).content === PROPOSED,
				testsWrittenAsProposed: guard('PARTIAL_CONTRACT_TESTS', [], PROPOSED, ORIGINAL, true).content === PROPOSED,
				rejectedKeepsOriginal: guard('TEACH', []).content === ORIGINAL,
			}, {
				teach: 'Teach mode: the engineer writes this code, so nothing was written.',
				unparseable: 'The proposed Python could not be parsed, so it was not written (the guard fails closed).',
				deleted: 'The change would delete Cache.get, which the engineer owns, so it was not written.',
				doWritesAsProposed: true,
				testsWrittenAsProposed: true,
				rejectedKeepsOriginal: true,
			});
		});

		test('leaves extra bodies to the engineer when the model writes too much of the file', () => {
			const original = 'def core():\n    raise NotImplementedError()\n';
			const big = (name: string, lines: number) => [`def ${name}(x):`, ...Array.from({ length: lines }, (_, i) => `    x = x + ${name.length + i}`), '    return x', ''];
			const proposed = ['def core():', '    return 1', '', ...big('small', 1), ...big('large', 6), ...big('medium', 3)].join('\n');
			const result = guardPythonWrite({
				path: 'pkg/mod.py', original, proposed, isTestFile: false,
				originalOutline: outlinePython(original), proposedOutline: outlinePython(proposed),
				policy: policy('PARTIAL_FADED_SCAFFOLD', [{ name: 'core', path: 'pkg/mod.py', tag: 'core', todo: 'Write core' }]),
				protectedRegions: [{ name: 'core', path: 'pkg/mod.py', tag: 'core', todo: 'Write core' }], ticketRegions: [],
			});
			assert.deepStrictEqual({ ...summary(result), withinLimit: result.generatedLocRatio <= 0.55, notes: result.notes.length }, {
				// After `large`, 9 of 16 lines (0.56) are still generated, so `medium` goes too
				regions: ['core:stubbed:1-4', 'large:stubbed:10-13', 'medium:stubbed:15-18'],
				todo: 3,
				ratio: 0.333,
				rejection: undefined,
				withinLimit: true,
				notes: 1,
			});
		});

		test('Scenario 2: the TICKET-402 scaffold keeps both core regions for the engineer', () => {
			const state = initialTaskState(TICKET_402);
			const scenarioPolicy = compilePolicy(TICKET_402, decide(state, CALIBRATED_PARAMS, { kind: 'start' }), state);
			const stub = '    raise NotImplementedError("TICKET-402")';
			const original = ['def _is_expired(claims, now):', stub, '', 'def verify_jwt_claims(token, key, *, now):', '    """Check signature, expiry, audience."""', stub, '', 'def rotate_refresh_token(store, token, key, *, now):', stub, ''].join('\n');
			const leaky = [
				'def _is_expired(claims, now):', '    return now > claims["exp"]', '',
				'def verify_jwt_claims(token, key, *, now):', '    """Check signature, expiry, audience."""', '    claims = decode(token, key)', '    if _is_expired(claims, now):', '        raise TokenExpired()', '    return claims', '',
				'def rotate_refresh_token(store, token, key, *, now):', '    claims = verify_jwt_claims(token, key, now=now)', '    store.revoke(claims["jti"])', '    return issue(claims)', '',
			].join('\n');
			const result = guardPythonWrite({
				path: 'shopcore/auth/jwt_tokens.py', original, proposed: leaky, isTestFile: false,
				originalOutline: outlinePython(original), proposedOutline: outlinePython(leaky),
				policy: scenarioPolicy, protectedRegions: protectedRegions(TICKET_402, scenarioPolicy.band), ticketRegions: [...TICKET_402.regions.core, ...TICKET_402.regions.edge],
			});
			assert.deepStrictEqual({
				redactionApplied: result.redactionApplied,
				regions: result.regions.map(r => [r.name, r.tag, r.action]),
				markers: `${result.todoMarkers}/${scenarioPolicy.required_todo_markers}`,
				edgeKept: result.content.includes('return now > claims["exp"]'),
			}, {
				redactionApplied: true,
				regions: [['verify_jwt_claims', 'jwt-validation', 'stubbed'], ['rotate_refresh_token', 'token-rotation', 'stubbed']],
				markers: '2/2',
				edgeKept: true,
			});
		});
	});

	suite('prose and whiteboard', () => {
		const TEACH_TEXT = [
			'Think about the cursor.',
			'```python', 'after = decode(cursor)', 'rows = list_products(after, n + 1)', 'has_more = len(rows) > n', 'return rows[:n]', '```',
			'And a sketch:',
			'```', 'fetch n+1', 'trim', 'encode last id', '```',
			'short def:',
			'```python', 'def f(x):', '    return x + 1', '```',
			'Unfenced:',
			'rows = list_products(after, limit + 1)', 'has_more = len(rows) > limit', 'return Page(rows[:limit])',
			'Done.',
		].join('\n');

		test('Teach removes code over 3 lines, complete functions and unfenced runs; Do keeps everything', () => {
			assert.deepStrictEqual({ teach: guardProse(TEACH_TEXT, 'TEACH', []), doRedactions: guardProse(TEACH_TEXT, 'DO', []).redactions }, {
				teach: {
					text: [
						'Think about the cursor.',
						'[Lumi held back 4 lines of code here: this part is yours to write.]',
						'And a sketch:',
						'```', 'fetch n+1', 'trim', 'encode last id', '```',
						'short def:',
						'[Lumi held back 2 lines of code here: this part is yours to write.]',
						'Unfenced:',
						'[Lumi held back 3 lines of code here: this part is yours to write.]',
						'Done.',
					].join('\n'),
					redactions: 3,
				},
				doRedactions: 0,
			});
		});

		test('Partial bands cut only the protected bodies, in prose and on the board', () => {
			const beat: ILumiBoardBeat = {
				label: 'Code',
				say: 'Here is how',
				pieces: [
					{ kind: 'snippet', title: 'paginate', lines: ['def paginate_with_cursor(c):', '    rows = q(c)', '    more = len(rows) > 20', '    return rows'], highlight: [1, 3] },
					{ kind: 'note', text: 'n' },
				],
			};
			assert.deepStrictEqual({
				prose: guardProse('Here:\n```python\ndef paginate_with_cursor(cursor, limit):\n    rows = fetch(cursor)\n    return rows\n\ndef other():\n    return 1\n```', 'PARTIAL_FADED_SCAFFOLD', ['paginate_with_cursor']),
				boardPartial: guardBoardBeat(beat, 'PARTIAL_FADED_SCAFFOLD', ['paginate_with_cursor']).beat.pieces[0],
				boardTeach: guardBoardBeat(beat, 'TEACH', []).beat.pieces[0],
			}, {
				prose: { text: 'Here:\n```python\ndef paginate_with_cursor(cursor, limit):\n    ...  # yours to write\n\ndef other():\n    return 1\n```', redactions: 1 },
				boardPartial: { kind: 'snippet', title: 'paginate', lines: ['def paginate_with_cursor(c):', '    ...  # yours to write'], highlight: [1] },
				boardTeach: { kind: 'note', text: 'The code for paginate is yours to write.', tone: 'butter' },
			});
		});
	});
});
