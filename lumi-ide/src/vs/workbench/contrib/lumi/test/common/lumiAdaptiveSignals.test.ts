/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { computeManagerMetrics, readTeamSeed } from '../../common/lumiAdaptiveManager.js';
import { classifyTestCommand, gradeAuditByRubric, parsePytestSummary, ticketOutcome } from '../../common/lumiAdaptiveSignals.js';
import { TICKET_401, TICKET_403 } from './lumiAdaptiveFixtures.js';

suite('Lumi adaptive signals', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('reads pytest results from the exit code and summary line', () => {
		const failing = 'F.F..\nFAILED tests/test_pagination.py::test_next_cursor - NotImplementedError\nFAILED tests/test_rbac.py::test_admin - assert\n2 failed, 3 passed in 0.12s';
		assert.deepStrictEqual([
			parsePytestSummary(failing, 1),
			parsePytestSummary('5 passed in 0.02s', 0),
			parsePytestSummary('no tests ran in 0.01s', 5),
			parsePytestSummary('ERROR: file or directory not found', 4),
			parsePytestSummary('1 failed, 1 error in 0.3s', undefined),
			// `-qq` and terminal colours: no summary line, so the short test summary is counted
			parsePytestSummary('\x1b[31mFAILED\x1b[0m tests/test_pagination.py::test_a - NotImplementedError\n\x1b[31mFAILED\x1b[0m tests/test_pagination.py::test_b', 1),
		].map(s => [s.outcome, s.passed, s.failed, s.errors, s.failedTests.length]), [
			['fail', 3, 2, 0, 2],
			['pass', 5, 0, 0, 0],
			['empty', 0, 0, 0, 0],
			['error', 0, 0, 0, 0],
			['fail', 0, 1, 1, 0],
			['fail', 0, 2, 0, 2],
		]);
	});

	test('counts a run for the ticket only when it runs the ticket\'s tests', () => {
		const failingElsewhere = parsePytestSummary('FAILED tests/test_rbac.py::test_admin\n1 failed, 9 passed', 1);
		const failingHere = parsePytestSummary('FAILED tests/test_pagination.py::test_next_cursor\n1 failed, 9 passed', 1);
		assert.deepStrictEqual({
			relations: [
				'python3 -m pytest -q tests/test_pagination.py',
				'pytest tests/test_pagination.py::test_first_page -q',
				'pytest',
				'pytest tests/',
				'pytest tests/test_rbac.py',
				'ls -la',
			].map(command => classifyTestCommand(command, TICKET_401)),
			// Shell integration could not read the command line: pytest's output decides
			withoutCommandLine: [
				classifyTestCommand('', TICKET_401, 'FAILED tests/test_pagination.py::test_next_cursor\n1 failed, 4 passed in 0.1s'),
				classifyTestCommand('', TICKET_401, '.....\n5 passed in 0.02s'),
				classifyTestCommand('', TICKET_401, 'No module named pytest'),
			],
			suiteFailingElsewhere: ticketOutcome(failingElsewhere, 'suite', TICKET_401),
			suiteFailingHere: ticketOutcome(failingHere, 'suite', TICKET_401),
			suitePassing: ticketOutcome(parsePytestSummary('10 passed', 0), 'suite', TICKET_401),
			ticketError: ticketOutcome(parsePytestSummary('', 2), 'ticket', TICKET_401),
		}, {
			relations: ['ticket', 'ticket', 'suite', 'suite', 'unrelated', 'unrelated'],
			withoutCommandLine: ['ticket', 'suite', 'unrelated'],
			suiteFailingElsewhere: undefined,
			suiteFailingHere: 'fail',
			suitePassing: 'pass',
			ticketError: 'fail',
		});
	});

	test('grades the diff audit against the ticket rubric', () => {
		const { rubric, explanation } = TICKET_403.audit;
		assert.deepStrictEqual([
			gradeAuditByRubric('Holding the lock makes the stock check and the decrement atomic, so two orders cannot interleave.', rubric, explanation),
			gradeAuditByRubric('it fixes it', rubric, explanation),
		].map(g => [g.passed, g.covered, g.score]), [
			[true, 4, 1],
			[false, 0, 0],
		]);
	});

	test('the manager view only carries team aggregates', () => {
		const seed = readTeamSeed({
			team: 'Squad',
			sprint: { name: 'Sprint 23', lengthDays: 10, day: 2, learningBudgetHours: 40, budgetRemainingByDay: [1, 0.9, 0.8], storyPointsByDay: [0, 4, 10] },
			conceptTags: ['jwt-validation', 'concurrency'],
			highMasteryThreshold: 0.7,
			members: [
				{ id: 'm-3f1a', mastery: { 'jwt-validation': 0.9, 'concurrency': 0.3 }, sprint: { tasks: 4, doTasks: 2, auditsTaken: 2, auditsPassed: 1, testFails: 4, failsResolvedUnassisted: 3, storyPoints: 6 } },
				{ id: 'm-77c2', mastery: { 'jwt-validation': 0.5, 'concurrency': 0.2 }, sprint: { tasks: 4, doTasks: 0, auditsTaken: 0, auditsPassed: 0, testFails: 4, failsResolvedUnassisted: 3, storyPoints: 4 } },
			],
		});
		assert.ok(seed);
		const metrics = computeManagerMetrics(seed);
		const keys = new Set<string>();
		const walk = (value: unknown) => {
			if (Array.isArray(value)) {
				value.forEach(walk);
			} else if (typeof value === 'object' && value !== null) {
				for (const [key, inner] of Object.entries(value)) {
					keys.add(key);
					walk(inner);
				}
			}
		};
		walk(metrics);
		assert.deepStrictEqual({
			metrics,
			personalKeys: [...keys].filter(key => /^(id|members?|mastery|hints?|testFails|doTasks|audits\w*|email|name|engineer\w*)$/i.test(key)),
			leaksIds: JSON.stringify(metrics).includes('m-3f1a'),
		}, {
			metrics: {
				team: 'Squad',
				sprint: 'Sprint 23',
				teamSize: 2,
				budget: { totalHours: 40, remaining: 0.8, burnByDay: [1, 0.9, 0.8] },
				lambdaTrend: [0.15, 0.166, 0.187],
				velocity: { pointsPerDay: 5, pointsByDay: [0, 4, 10] },
				atrophyRiskIndex: 0.188,
				coverage: [
					{ tag: 'jwt-validation', high: 1, developing: 1, novice: 0 },
					{ tag: 'concurrency', high: 0, developing: 0, novice: 2 },
				],
				callouts: ['Only 1 engineer has high mastery in jwt-validation', 'No engineer has high mastery in concurrency yet'],
			},
			personalKeys: [],
			leaksIds: false,
		});
	});
});
