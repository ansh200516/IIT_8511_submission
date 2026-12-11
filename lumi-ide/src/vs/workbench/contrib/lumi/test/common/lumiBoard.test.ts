/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { LumiBoardComposer, ILumiBoardRect, getLumiMarkBounds } from '../../common/lumiBoardComposer.js';
import { asksForWork, goesStraightToWhiteboard, wantsResultExplained } from '../../common/lumiBoardIntent.js';
import { paceMarksToSpeech } from '../../common/lumiBoardPacer.js';
import { LumiBoardScriptParser, ILumiBoardBeat } from '../../common/lumiBoardScript.js';
import { EstimatingBoardTextMeasurer, cleanBoardText, cleanSpokenText } from '../../common/lumiBoardText.js';

suite('Lumi whiteboard', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	/** Feeds a script to the parser a few characters at a time, the way a model streams it. */
	function stream(text: string, chunkSize = 7): string[] {
		const parser = new LumiBoardScriptParser();
		const seen: string[] = [];
		const note = (events: ReturnType<LumiBoardScriptParser['push']>) => {
			for (const event of events) {
				seen.push(event.type === 'header' ? `header:${event.header.title}` : `beat:${event.beat.label ?? ''}[${event.beat.pieces.map(piece => piece.kind).join(',')}]`);
			}
		};
		for (let i = 0; i < text.length; i += chunkSize) {
			note(parser.push(text.slice(i, i + chunkSize)));
		}
		note(parser.finish());
		return seen;
	}

	suite('script parser', () => {
		test('hands out each beat once its object has arrived, whatever wraps it', () => {
			assert.deepStrictEqual({
				jsonLines: stream('{"title": "T", "subtitle": "s"}\n{"label": "A", "say": "one", "draw": [{"flow": ["a", "b"]}]}\n{"label": "B", "say": "two", "draw": [{"note": "n"}]}'),
				fencedWithProse: stream('Sure, here you go:\n```json\n{"title": "T"}\n{"label": "A", "say": "one", "draw": [{"cards": [{"t": "x", "d": "y"}]}]}\n```\nHope that {helps}.'),
				prettyArray: stream('[\n  {"title": "T"},\n  {\n    "label": "A",\n    "say": "one",\n    "draw": [\n      {"table": {"head": ["h"], "rows": [["r"]]}}\n    ]\n  }\n]'),
				wrapperObject: stream('{"title": "T", "beats": [{"label": "A", "say": "one", "draw": [{"note": "n"}]}, {"label": "B", "say": "two", "draw": [{"formula": "x = 1"}]}]}'),
				pieceOnTheBeat: stream('{"label": "A", "say": "one", "graph": {"x": "t", "series": [{"fn": "x^2"}]}}'),
				namedByKind: stream('{"label": "A", "say": "one", "draw": [{"loop": true, "flow": ["a", "b", "c"]}, {"type": "bullets", "items": ["p"]}, {"highlight": [1], "array": [1, 2, 3]}]}'),
			}, {
				jsonLines: ['header:T', 'beat:A[flow]', 'beat:B[note]'],
				fencedWithProse: ['header:T', 'beat:A[cards]'],
				prettyArray: ['header:T', 'beat:A[table]'],
				wrapperObject: ['header:T', 'beat:A[note]', 'beat:B[formula]'],
				pieceOnTheBeat: ['beat:A[graph]'],
				namedByKind: ['beat:A[flow,bullets,array]'],
			});
		});

		test('recovers from the JSON slips models make', () => {
			assert.deepStrictEqual({
				arrayLeftOpen: stream('{"label": "A", "say": "one", "draw": [{"table": {"head": ["h"], "rows": [["r"]]}}, "code": {"start": 3, "end": 9}}'),
				trailingCommas: stream('{"label": "A", "say": "one", "draw": [{"bullets": ["a", "b",], "style": "check",},],}'),
				lostClosingBrace: stream('{"title": "T"}\n{"label": "A", "say": "one", "draw": [{"flow": ["a", "b"]}]\n{"label": "B", "say": "two", "draw": [{"note": "n"}]}\n{"label": "C", "say": "three", "draw": []}'),
				unclosedString: stream('{"label": "A", "say": "one, "draw": [{"flow": ["a", "b"]}]}\n{"label": "B", "say": "two", "draw": [{"note": "n"}]}'),
				cutOffAtTheEnd: stream('{"label": "A", "say": "one", "draw": [{"flow": ["a", "b"]}]}\n{"label": "B", "say": "two", "draw": [{"cards": [{"t": "x"}, {"t": "y"'),
			}, {
				arrayLeftOpen: ['beat:A[table]'],
				trailingCommas: ['beat:A[bullets]'],
				lostClosingBrace: ['header:T', 'beat:A[flow]', 'beat:B[note]', 'beat:C[]'],
				unclosedString: ['beat:B[note]'],
				cutOffAtTheEnd: ['beat:A[flow]', 'beat:B[cards]'],
			});
		});
	});

	suite('intent', () => {
		test('explaining is visual by default; work that was asked for comes first', () => {
			const route = (prompts: string[]) => Object.fromEntries(prompts.map(prompt => [prompt, goesStraightToWhiteboard(prompt) ? 'whiteboard' : 'agent']));
			assert.deepStrictEqual(route([
				// Only wants to understand: no "visually" needed
				'explain the merge_sort.py file',
				'explain this',
				'open prd.md and explain it visually',
				'walk me through this function',
				'how does merge sort work?',
				'explain how to implement a trie',
				'help me understand the optimizer',
				'Explain quick sort',
				'make me understand this file',
				// Wants something made or changed as well: the agent does that first
				'write the code for dijkstra\'s algorithm and explain it visually',
				'Write Dijkstra\'s algorithm and explain it.',
				'can you create a binary search function and walk me through it',
				'explain this and then fix it',
				// Needs looking into, or asked for words only
				'explain why the build is failing',
				'briefly explain this file',
				'explain this in one sentence',
				'walk me through merge_sort.py without the whiteboard',
				// Not an explanation at all
				'how do I get this to work?',
				'rename this variable',
				'what is the time complexity?',
			]), {
				'explain the merge_sort.py file': 'whiteboard',
				'explain this': 'whiteboard',
				'open prd.md and explain it visually': 'whiteboard',
				'walk me through this function': 'whiteboard',
				'how does merge sort work?': 'whiteboard',
				'explain how to implement a trie': 'whiteboard',
				'help me understand the optimizer': 'whiteboard',
				'Explain quick sort': 'whiteboard',
				'make me understand this file': 'whiteboard',
				'write the code for dijkstra\'s algorithm and explain it visually': 'agent',
				'Write Dijkstra\'s algorithm and explain it.': 'agent',
				'can you create a binary search function and walk me through it': 'agent',
				'explain this and then fix it': 'agent',
				'explain why the build is failing': 'agent',
				'briefly explain this file': 'agent',
				'explain this in one sentence': 'agent',
				'walk me through merge_sort.py without the whiteboard': 'agent',
				'how do I get this to work?': 'agent',
				'rename this variable': 'agent',
				'what is the time complexity?': 'agent',
			});
		});

		test('knows when work was asked for, and whether its result should be explained', () => {
			const read = (prompt: string) => ({ work: asksForWork(prompt), explainResult: wantsResultExplained(prompt) });
			assert.deepStrictEqual({
				writeAndExplain: read('write the code for dijkstra\'s algorithm and explain it visually'),
				voiceStyle: read('Hey Lumi, please write Dijkstra\'s algorithm and explain it.'),
				writeOnly: read('write a function that reverses a linked list'),
				fixAndQuickNote: read('fix this bug and briefly explain what was wrong'),
				explainOnly: read('explain how to implement a trie'),
			}, {
				writeAndExplain: { work: true, explainResult: true },
				voiceStyle: { work: true, explainResult: true },
				writeOnly: { work: true, explainResult: false },
				fixAndQuickNote: { work: true, explainResult: false },
				explainOnly: { work: false, explainResult: true },
			});
		});
	});

	suite('text', () => {
		test('model text is cleaned for the board and for the voice', () => {
			assert.deepStrictEqual({
				latex: cleanBoardText('$J(a) = \\lambda \\cdot T_{\\text{dead}} + x^{2}$'),
				markdown: cleanBoardText('**Bold** and `code` and [a link](https://example.com)'),
				hyphens: cleanBoardText('Closed‑Loop Pipeline'),
				spoken: cleanSpokenText('`a*` ≈ 0.5 → Partial, cost is n² over log₂ n'),
			}, {
				latex: 'J(a) = λ · T_dead + x²',
				markdown: 'Bold and code and a link',
				hyphens: 'Closed-Loop Pipeline',
				spoken: 'a* about 0.5 to Partial, cost is n squared over log 2 n',
			});
		});
	});

	suite('pacer', () => {
		const round = (paced: ReturnType<typeof paceMarksToSpeech>) => paced.map(mark => [Number(mark.startAt.toFixed(2)), Number(mark.pace.toFixed(2))]);

		test('marks span the spoken line: a sparse line spreads out, a crowded one hurries', () => {
			assert.deepStrictEqual({
				sparse: round(paceMarksToSpeech(Array.from({ length: 4 }, () => ({ duration: 0.5, advance: 0.35 })), 8)),
				crowded: round(paceMarksToSpeech(Array.from({ length: 5 }, () => ({ duration: 0.6, advance: 0.42 })), 2)),
				none: paceMarksToSpeech([], 5),
			}, {
				sparse: [[0.1, 1.5], [1.5, 1.5], [2.9, 1.5], [4.3, 1.5]],
				crowded: [[0.1, 0.68], [0.38, 0.68], [0.67, 0.68], [0.95, 0.68], [1.23, 0.68]],
				none: [],
			});
		});
	});

	suite('composer', () => {
		const overlap = (a: ILumiBoardRect, b: ILumiBoardRect) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

		test('pieces are placed without piling up, inside the board, each beat below the last', () => {
			const width = 720;
			const composer = new LumiBoardComposer({ width, measurer: new EstimatingBoardTextMeasurer(), compileFn: () => x => x * x });
			const node = (t: string, d?: string) => ({ t, d });
			const beats: ILumiBoardBeat[] = [
				{ say: 'one', label: 'Pipeline', pieces: [{ kind: 'flow', nodes: ['Telemetry', 'State update', 'Optimizer', 'Policy compiler', 'Guarded model', 'Skill loop'].map(t => node(t)), loop: true, edgeLabels: [] }] },
				{ say: 'two', label: 'Trade-off', pieces: [{ kind: 'graph', xRange: [0, 1], series: [{ fn: 'x^2', label: 'risk' }], markers: [{ x: 0.5, y: 0.25, label: 'here' }] }, { kind: 'note', text: 'the sweet spot moves with the deadline' }] },
				{ say: 'three', label: 'Parts', pieces: [{ kind: 'cards', cards: [node('Optimizer', 'solves for the level'), node('Compiler', 'turns it into rules'), node('Guard', 'removes leaked code'), node('Tracker', 'updates the skill')] }, { kind: 'compare', columns: [{ t: 'Engineer', items: ['own skill graph', 'override'] }, { t: 'Manager', items: ['team budget only'] }] }] },
				{ say: 'four', label: 'Levels', pieces: [{ kind: 'scale', bands: [node('Teach', 'hints'), node('Assist'), node('Do', 'full patch')], marker: 0.55, markerLabel: 'this task' }, { kind: 'table', head: ['Case', 'Level'], rows: [['Pagination', '0.18'], ['Auth refactor', '0.55']] }] },
			];
			composer.layoutHeader({ title: 'How it adapts', subtitle: 'Why the level changes task by task' });
			const laidOut = beats.map((beat, i) => composer.layoutBeat(beat, i));

			const problems: string[] = [];
			laidOut.forEach((beat, i) => {
				// A graph is several marks on one frame: only the frame takes up room
				const boxes = beat.marks.filter(mark => mark.kind === 'box' || mark.kind === 'sticky' || mark.kind === 'graph' && mark.frame !== false).map(getLumiMarkBounds);
				boxes.forEach((box, a) => {
					if (box.x < 0 || box.x + box.w > width) {
						problems.push(`beat ${i}: a shape runs off the board`);
					}
					for (let b = a + 1; b < boxes.length; b++) {
						if (overlap(box, boxes[b])) {
							problems.push(`beat ${i}: shapes ${a} and ${b} overlap`);
						}
					}
				});
				if (i > 0 && (beat.top ?? 0) < (laidOut[i - 1].bottom ?? 0)) {
					problems.push(`beat ${i} starts above the end of beat ${i - 1}`);
				}
			});
			assert.deepStrictEqual(problems, []);
		});
	});
});
