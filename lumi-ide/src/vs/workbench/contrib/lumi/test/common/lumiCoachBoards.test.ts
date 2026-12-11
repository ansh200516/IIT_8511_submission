/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { computeManagerMetrics, readTeamSeed } from '../../common/lumiAdaptiveManager.js';
import { CALIBRATED_PARAMS } from '../../common/lumiAdaptiveParams.js';
import { compilePolicy } from '../../common/lumiAdaptivePolicy.js';
import { eventFor, initialTaskState, reduceSession, startSession } from '../../common/lumiAdaptiveState.js';
import { teachAnswerFromTicket } from '../../common/lumiAdaptiveTools.js';
import { auditBoard, auditResultBoard, bandChangeBoard, ILumiBoardScript, ladderPosition, levelBoard, paceBoard, partialBoard, teachBoard, teamBoard } from '../../common/lumiCoachBoards.js';
import { TICKET_401, TICKET_402, TICKET_403 } from './lumiAdaptiveFixtures.js';

suite('Lumi Coach boards', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	/** What a board tells, beat by beat: its label, which piece kinds it draws and the code it underlines. */
	const outline = (script: ILumiBoardScript) => ({
		title: script.header.title,
		beats: script.beats.map(beat => [beat.label, beat.pieces.map(piece => piece.kind).join('+'), beat.code ? `${beat.code.path}:${beat.code.startLine}-${beat.code.endLine}` : '']),
	});

	test('places a* on the five-band ladder by its own band', () => {
		assert.deepStrictEqual([0, 0.196, 0.30, 0.42, 0.549, 0.616, 0.75, 1].map(a => Number(ladderPosition(a).toFixed(3))), [0, 0.131, 0.2, 0.36, 0.532, 0.621, 0.8, 1]);
	});

	test('shows the level and a change of band as the ladder and the curve', () => {
		let session = startSession(TICKET_401, initialTaskState(TICKET_401), CALIBRATED_PARAMS, 0);
		session = reduceSession(session, eventFor('fail'), CALIBRATED_PARAMS, TICKET_401, 'terminal', 0);
		const policy = compilePolicy(TICKET_401, session.decision, session.state);
		const change = bandChangeBoard(TICKET_401, session, policy, 'fail', 'TEACH');
		const ladder = change.beats[0].pieces[0];
		assert.deepStrictEqual({
			level: outline(levelBoard(TICKET_401, session, policy, 'preset')),
			change: { ...outline(change), say: change.beats[0].say, marker: ladder.kind === 'scale' ? ladder.markerLabel : '' },
		}, {
			level: { title: 'Why Partial-Light', beats: [['The level', 'scale', ''], ['The trade-off', 'graph', ''], ['What it is based on', 'table', '']] },
			change: {
				title: 'Teach → Partial-Light',
				beats: [['Partial-Light', 'scale', ''], ['Why', 'graph', '']],
				say: 'That failed run moved us to Partial-Light, a star 0.31. I write the tests and the interfaces; the function bodies are yours.',
				marker: 'a* = 0.31',
			},
		});
	});

	test('tells answers with the cursor on the code: Teach pointers, Partial stubs', () => {
		const teach = teachBoard(TICKET_401, teachAnswerFromTicket(TICKET_401), [{ path: 'shopcore/catalog/repository.py', name: 'list_products', startLine: 40, endLine: 52 }]);
		const partial = partialBoard(TICKET_402, undefined, ['shopcore/auth/jwt_tokens.py', 'shopcore/auth/rbac.py'], [
			{ path: 'shopcore/auth/jwt_tokens.py', name: 'verify_jwt_claims', startLine: 71, endLine: 79, tag: 'jwt-validation', todo: 'Implement signature + expiry check' },
		], 'PARTIAL_FADED_SCAFFOLD');
		assert.deepStrictEqual({ teach: outline(teach), partial: outline(partial), stubSay: partial.beats[1].say }, {
			teach: {
				title: 'Let\'s think it through',
				beats: [
					['Think about this', 'note', ''],
					['Look at list_products', 'cards', 'shopcore/catalog/repository.py:40-52'],
					['Hint 1', 'bullets', ''],
					['The shape of it', 'snippet', ''],
				],
			},
			partial: {
				title: 'Your turn',
				beats: [
					['What I wrote', 'bullets', ''],
					['verify_jwt_claims is yours', 'note', 'shopcore/auth/jwt_tokens.py:71-79'],
					['Your next step', 'bullets', ''],
				],
			},
			stubSay: 'verify_jwt_claims is yours: Implement signature + expiry check.',
		});
		const answer = teachAnswerFromTicket(TICKET_401);
		const pointer = [{ path: 'shopcore/catalog/repository.py', name: 'list_products', startLine: 40, endLine: 52 }];
		const slow = teachBoard(TICKET_401, answer, pointer, 'slow');
		const fast = teachBoard(TICKET_401, answer, pointer, 'fast');
		const changed = paceBoard(TICKET_401, 'fast', 'Teach');
		assert.deepStrictEqual({
			slow: outline(slow).beats.map(beat => beat[0]),
			fast: outline(fast).beats.map(beat => beat[0]),
			pace: changed.header.title,
			keepsLevel: changed.beats[0].say.includes('Teach') && changed.beats[0].say.includes('whole step'),
		}, {
			slow: ['One idea'],
			fast: ['The point', 'Where to look', 'All three hints', 'The shape of it'],
			pace: 'Learning rate · fast',
			keepsLevel: true,
		});
	});

	test('says what a level costs, asks without locking on a new concept, and tells the skill receipt', () => {
		// Urgent, low risk and a concept the engineer has never practised: Do, asked about, not locked
		const state = { ...initialTaskState(TICKET_401), tDead: 0.3, risk: 0.1, newConcept: true };
		const session = startSession(TICKET_401, state, CALIBRATED_PARAMS, 0);
		const policy = compilePolicy(TICKET_401, session.decision, session.state);
		const budget = { totalHours: 40, leftHours: 30 };
		const cost = { aloneDays: 2.2, chosenDays: 0.85, aiDays: 0.85, learningHours: 0 };
		const start = bandChangeBoard(TICKET_401, session, policy, 'start', undefined, { cost, budget, owed: {} });
		const changed = bandChangeBoard(TICKET_401, session, policy, 'start', 'TEACH', { cost, budget, owed: {} }, 'With 0.3 days of slack');
		const taught = auditResultBoard(TICKET_401, true, 'All of the ticket\'s tests pass.', 'abc1234', {
			ticketId: 'TICKET-401', band: 'TEACH', gate: 'none', deferred: false, failsFixedUnassisted: 1, hintsUsed: 1, owedAdded: [], owedCleared: ['caching'],
			skills: [{ tag: 'cursor-pagination', before: 0.45, after: 0.74 }, { tag: 'caching', before: 0.45, after: 0.74 }],
			cost: { aloneDays: 1.87, chosenDays: 1.74, aiDays: 0.71, learningHours: 8.2 }, budget: { totalHours: 40, leftHours: 21.4 },
		});
		const written = auditResultBoard(TICKET_401, true, 'That explains it.', 'abc1234', {
			ticketId: 'TICKET-401', band: 'DO', gate: 'explain_back', explained: true, deferred: false, failsFixedUnassisted: 0, hintsUsed: 0, owedAdded: ['caching'], owedCleared: [],
			skills: [{ tag: 'caching', before: 0.45, after: 0.45 }], cost, budget,
		});
		assert.deepStrictEqual({
			band: policy.band,
			gate: policy.verification_gate,
			start: [outline(start).beats.map(beat => beat[0]), start.beats[2].say],
			changed: changed.beats[0].say,
			audit: auditBoard(TICKET_401, 'When does a cached page stop being served?', 1, true).beats[0].say,
			taught: taught.beats.slice(1).map(beat => beat.say),
			written: written.beats[1].say,
		}, {
			band: 'DO',
			gate: 'explain_back',
			start: [['Do', 'Why', 'What it costs'], 'Me writing it saves about 1.4 days against doing it alone, and spends no learning hours. Cursor-pagination and caching are new to you, so I walk you through the patch, ask you one question at merge, and put it on your owed list.'],
			changed: 'With 0.3 days of slack, TICKET-401 moves from Teach to Do, a star 1.00. I write the fix and a regression test.',
			audit: 'One question before this merges. It will not hold you up. When does a cached page stop being served? Hold Control and Option and tell me. You have 30 seconds.',
			taught: [
				'Your skill profile: cursor-pagination went from 0.45 to 0.74 and caching went from 0.45 to 0.74, because you wrote it yourself and fixed 1 failing run without my code. Caching is off your owed list.',
				'It used about 8 learning hours: the team has 21 of 40 left. This profile stays on your laptop, and your lead sees team totals only.',
			],
			written: 'Your skill profile does not move: I wrote this one, so it does not count as your skill. Caching goes on your owed list: your next ticket with slack that touches it is yours to write.',
		});
	});

	test('asks the diff audit out loud and keeps the team board to aggregates', () => {
		const seed = readTeamSeed({
			team: 'Squad', sprint: { name: 'Sprint 23', budgetRemainingByDay: [1, 0.8], storyPointsByDay: [0, 4] }, conceptTags: ['concurrency'],
			members: [{ id: 'm-3f1a', mastery: { concurrency: 0.9 }, sprint: { tasks: 2, doTasks: 1, auditsTaken: 1, auditsPassed: 1, testFails: 1, failsResolvedUnassisted: 1, storyPoints: 4 } }],
		});
		assert.ok(seed);
		const team = teamBoard(computeManagerMetrics(seed));
		assert.deepStrictEqual({
			audit: auditBoard(TICKET_403, TICKET_403.audit.question, 1).beats[0].say,
			team: outline(team),
			leaksIds: JSON.stringify(team).includes('m-3f1a'),
		}, {
			audit: 'Before this merges, one question. Why does holding the lock across the check and the write fix the oversell? Hold Control and Option and tell me. You have 30 seconds.',
			team: { title: 'Squad · Sprint 23', beats: [['This sprint', 'cards', ''], ['Budget and its price', 'graph', ''], ['Coverage', 'table', ''], ['What the lead never sees', 'bullets', '']] },
			leaksIds: false,
		});
	});
});
