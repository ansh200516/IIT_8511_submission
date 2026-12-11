/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { bandForAutonomy, lambdaT, softplus, solveAutonomy, zpdTarget } from '../../common/lumiAdaptiveOptimizer.js';
import { ADAPTIVE_BAND_EDGES, CALIBRATED_PARAMS, PRD_V1_PARAMS } from '../../common/lumiAdaptiveParams.js';
import { ADAPTIVE_SCENARIOS } from '../../common/lumiAdaptiveScenarios.js';
import {
	applyEvent,
	bktUpdate,
	computeRisk,
	decayedMastery,
	decide,
	eventFor,
	familiarityFromBlame,
	initialTaskState,
	nextAutonomy,
	reduceSession,
	skillForTags,
	startSession,
	updateSkillsOnMerge,
} from '../../common/lumiAdaptiveState.js';
import { IAdaptiveHyperparameters, IAdaptiveTaskState } from '../../common/lumiAdaptiveTypes.js';
import { TICKET_401, TICKET_402, TICKET_403, TICKET_404 } from './lumiAdaptiveFixtures.js';

suite('Lumi adaptive optimizer', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const [S1, S2, S3, BONUS] = ADAPTIVE_SCENARIOS.map(s => s.state);
	const START = { kind: 'start' } as const;
	const round = (value: number, places = 3) => Math.round(value * 10 ** places) / 10 ** places;

	/** a* after each event, with hysteresis, the way a session applies them. */
	function walk(state: IAdaptiveTaskState, kinds: ReadonlyArray<'fail' | 'hint' | 'pass' | 'time'>, params: IAdaptiveHyperparameters = CALIBRATED_PARAMS): number[] {
		let current = state;
		let aStar = decide(current, params, START).aStar;
		const seen = [aStar];
		for (const kind of kinds) {
			const event = eventFor(kind);
			current = applyEvent(current, event);
			aStar = decide(current, params, event, aStar).aStar;
			seen.push(aStar);
		}
		return seen;
	}

	const last = (values: readonly number[]) => values[values.length - 1];

	suite('objective', () => {
		test('puts every PRD §6 scenario in its band', () => {
			assert.deepStrictEqual(ADAPTIVE_SCENARIOS.map(s => {
				const decision = decide(s.state, CALIBRATED_PARAMS, START);
				return { ticket: s.ticketId, aStar: decision.aStar, band: decision.band, asExpected: decision.band === s.expectedBand };
			}), [
				{ ticket: 'TICKET-401', aStar: 0.196, band: 'TEACH', asExpected: true },
				{ ticket: 'TICKET-402', aStar: 0.549, band: 'PARTIAL_FADED_SCAFFOLD', asExpected: true },
				{ ticket: 'TICKET-403', aStar: 1, band: 'DO', asExpected: true },
				{ ticket: 'TICKET-404', aStar: 1, band: 'DO', asExpected: true },
			]);
		});

		test('matches tools/calibrate_optimizer.py to within 0.002', () => {
			// The outcomes table printed by `python3 tools/calibrate_optimizer.py --check`
			const python: Record<string, number> = {
				'S1': 0.196, 'S1+F': 0.307, 'S1+F+F': 0.416, 'S1+F+F+P': 0.247, 'S1+F+F+P+P': 0.164,
				'S2': 0.549, 'S2+P': 0.506, 'S3': 1, 'Bonus': 1,
				'S1@B60': 0.205, 'S1@B45': 0.218, 'S1@B30': 1, 'S1@B15': 1,
			};
			const s1Walk = walk(S1, ['fail', 'fail', 'pass', 'pass']);
			const atBudget = (budgetRemaining: number) => decide({ ...S1, budgetRemaining }, CALIBRATED_PARAMS, START).aStar;
			const typescript: Record<string, number> = {
				'S1': s1Walk[0], 'S1+F': s1Walk[1], 'S1+F+F': s1Walk[2], 'S1+F+F+P': s1Walk[3], 'S1+F+F+P+P': s1Walk[4],
				'S2': walk(S2, [])[0], 'S2+P': last(walk(S2, ['pass'])), 'S3': walk(S3, [])[0], 'Bonus': walk(BONUS, [])[0],
				'S1@B60': atBudget(0.60), 'S1@B45': atBudget(0.45), 'S1@B30': atBudget(0.30), 'S1@B15': atBudget(0.15),
			};
			assert.deepStrictEqual(Object.keys(python).filter(key => Math.abs(python[key] - typescript[key]) > 0.002), []);
		});

		test('keeps the demo clear of the band edges', () => {
			const clearance = (a: number) => round(Math.min(...ADAPTIVE_BAND_EDGES.map(edge => Math.abs(a - edge))));
			assert.deepStrictEqual({
				s1: clearance(walk(S1, [])[0]),
				s1AfterTwoFails: clearance(last(walk(S1, ['fail', 'fail']))),
				s2: clearance(walk(S2, [])[0]),
			}, { s1: 0.104, s1AfterTwoFails: 0.034, s2: 0.051 });
		});

		test('the PRD v1 hyperparameters put Scenario 2 and the bonus in the wrong band', () => {
			assert.deepStrictEqual(ADAPTIVE_SCENARIOS.map(s => {
				const decision = decide(s.state, PRD_V1_PARAMS, START);
				return [s.ticketId, decision.aStar, decision.band];
			}), [
				['TICKET-401', 0.152, 'TEACH'],
				['TICKET-402', 0.323, 'PARTIAL_CONTRACT_TESTS'],
				['TICKET-403', 1, 'DO'],
				['TICKET-404', 0, 'TEACH'],
			]);
		});

		test('helpers: softplus, ZPD clip, λ floor, band edges and grid resolution', () => {
			const finest = ADAPTIVE_SCENARIOS.map(s => Math.abs(solveAutonomy(s.state, CALIBRATED_PARAMS).aRaw - solveAutonomy(s.state, CALIBRATED_PARAMS, 20000).aRaw) <= 0.0005);
			assert.deepStrictEqual({
				softplus: [softplus(0, 0.12), softplus(100, 0.12), softplus(-5, 0.12)].map(v => round(v, 4)),
				zpd: [zpdTarget(0, 0, 1), zpdTarget(1, 1, 0), zpdTarget(0.45, 0.45, 0)].map(v => round(v)),
				lambdaFloorHolds: lambdaT({ ...S1, budgetRemaining: 0.01 }, CALIBRATED_PARAMS) === lambdaT({ ...S1, budgetRemaining: 0.05 }, CALIBRATED_PARAMS),
				lambdaAtFullBudget: round(lambdaT({ ...S1, budgetRemaining: 1 }, CALIBRATED_PARAMS)),
				bands: [0, 0.2999, 0.30, 0.4499, 0.45, 0.5999, 0.60, 0.75, 0.7501, 1].map(bandForAutonomy),
				gridMatchesFinerGrid: finest,
			}, {
				softplus: [0.0832, 100, 0],
				zpd: [0.62, 0, 0.196],
				lambdaFloorHolds: true,
				lambdaAtFullBudget: 0.15,
				bands: ['TEACH', 'TEACH', 'PARTIAL_CONTRACT_TESTS', 'PARTIAL_CONTRACT_TESTS', 'PARTIAL_FADED_SCAFFOLD', 'PARTIAL_FADED_SCAFFOLD', 'PARTIAL_DRAFT_BLANKS', 'PARTIAL_DRAFT_BLANKS', 'DO', 'DO'],
				gridMatchesFinerGrid: [true, true, true, true],
			});
		});

		test('explains each decision from its numbers', () => {
			const afterTwoFails = applyEvent(applyEvent(S1, eventFor('fail')), eventFor('fail'));
			assert.deepStrictEqual([
				...[TICKET_401, TICKET_402, TICKET_403, TICKET_404].map(t => decide(initialTaskState(t), CALIBRATED_PARAMS, START, undefined, undefined, t).rationale),
				decide(afterTwoFails, CALIBRATED_PARAMS, eventFor('fail'), 0.308, undefined, TICKET_401).rationale,
			], [
				'Learning headroom 0.49 (skill 0.45, familiarity 0.45) outweighs 1.37d of extra learning time (budget 80% left). Lumi coaches with questions and repo pointers; you own the design, the code and the debugging.',
				'1.80d of slack when doing it alone takes about 2.50d, held back by risk 0.85. Lumi scaffolds the plumbing and tests; you own verify_jwt_claims and rotate_refresh_token.',
				'0.30d of slack when doing it alone takes about 2.52d outweighs learning headroom 0.62 (skill 0.35, familiarity 0.25). Lumi writes the full patch and a regression test; merge waits for a 30-second diff audit because the risk is high.',
				'0.75d of extra learning time (budget 80% left) outweighs learning headroom 0.14 (skill 0.90, familiarity 0.90). Lumi writes the full patch and a regression test.',
				'Struggle moved the learning sweet spot to a = 0.39 (thrash 0.44), held back by learning headroom 0.59 (skill 0.31, familiarity 0.45). Lumi writes types, docstrings and failing tests; you own every function body (paginate_with_cursor).',
			]);
		});
	});

	suite('state', () => {
		test('§3.4 updates respect their clamps', () => {
			const low = { ...S1, skill: 0.12, thrash: 0.9, tDead: 0.15 };
			const high = { ...S1, skill: 0.9, thrash: 0.2 };
			const pick = (s: IAdaptiveTaskState) => [round(s.skill), round(s.thrash), round(s.tDead), s.urgency];
			assert.deepStrictEqual({
				fail: pick(applyEvent(low, eventFor('fail'))),
				hint: pick(applyEvent(low, eventFor('hint'))),
				pass: pick(applyEvent(high, eventFor('pass'))),
				time: pick(applyEvent(S1, eventFor('time'))),
				urgencyOverride: pick(applyEvent(S1, { kind: 'override', reason: 'untracked_urgency' })),
				otherOverride: pick(applyEvent(S1, { kind: 'override', reason: 'blocked_on_external' })),
			}, {
				fail: [0.1, 1, 0.1, 'normal'],
				hint: [0.1, 1, 0.15, 'normal'],
				pass: [0.95, 0, 2.5, 'normal'],
				time: [0.45, 0, 2.333, 'normal'],
				urgencyOverride: [0.45, 0, 2.5, 'p0'],
				otherOverride: [0.45, 0, 2.5, 'normal'],
			});
		});

		test('asymmetric hysteresis: escalate at once, step down by at most 0.18, overrides pin Do', () => {
			assert.deepStrictEqual([
				nextAutonomy(undefined, 0.3, START),
				nextAutonomy(0.5, 0.2, eventFor('fail')),
				nextAutonomy(0.5, 0.7, eventFor('time')),
				nextAutonomy(0.5, 0.1, eventFor('pass')),
				nextAutonomy(0.5, 0.45, eventFor('pass')),
				nextAutonomy(0.2, 0.1, { kind: 'override', reason: 'false_risk_score' }),
				nextAutonomy(0.5, 0.1, eventFor('pass'), 'blocked_on_external'),
			], [0.3, 0.5, 0.7, 0.32, 0.45, 0.8, 0.8]);
		});

		test('Scenario 1 escalates on the second failure and steps back down on passes', () => {
			let session = startSession(TICKET_401, initialTaskState(TICKET_401), CALIBRATED_PARAMS, 0);
			for (const kind of ['fail', 'fail', 'pass', 'pass'] as const) {
				session = reduceSession(session, eventFor(kind), CALIBRATED_PARAMS, TICKET_401, 'terminal', 0);
			}
			assert.deepStrictEqual(session.trajectory.map(p => [p.event, p.hours, p.aStar, p.band]), [
				['start', 0, 0.196, 'TEACH'],
				['fail', 2, 0.308, 'PARTIAL_CONTRACT_TESTS'],
				['fail', 4, 0.416, 'PARTIAL_CONTRACT_TESTS'],
				['pass', 4, 0.247, 'TEACH'],
				['pass', 4, 0.164, 'TEACH'],
			]);
		});

		test('four failures reach Partial-Heavy; Force Do keeps Scenario 2 in Do', () => {
			let struggling = startSession(TICKET_401, initialTaskState(TICKET_401), CALIBRATED_PARAMS, 0);
			for (let i = 0; i < 4; i++) {
				struggling = reduceSession(struggling, eventFor('fail'), CALIBRATED_PARAMS, TICKET_401, 'terminal', 0);
			}
			let forced = startSession(TICKET_402, initialTaskState(TICKET_402), CALIBRATED_PARAMS, 0);
			forced = reduceSession(forced, { kind: 'override', reason: 'untracked_urgency' }, CALIBRATED_PARAMS, TICKET_402, 'button', 0);
			forced = reduceSession(forced, eventFor('pass'), CALIBRATED_PARAMS, TICKET_402, 'terminal', 0);
			assert.deepStrictEqual({
				struggling: [struggling.decision.aStar, struggling.decision.band, struggling.simulatedHours],
				forced: [forced.decision.aStar, forced.decision.band, forced.override, forced.state.urgency],
			}, {
				struggling: [0.616, 'PARTIAL_DRAFT_BLANKS', 8],
				forced: [0.8, 'DO', 'untracked_urgency', 'p0'],
			});
		});

		test('measured inputs: risk score, git-blame familiarity and ticket presets', () => {
			const blame = [
				'abc 1 1 1\nauthor Me\nauthor-mail <me@demo.dev>\n\tline',
				'def 2 2 1\nauthor Other\nauthor-mail <other@demo.dev>\n\tline\n0000 3 3 1\nauthor Not Committed Yet\nauthor-mail <not.committed.yet>\n\tline\nabc 4 4 1\nauthor-mail <ME@demo.dev>\n\tline',
			];
			assert.deepStrictEqual({
				risk: [TICKET_401, TICKET_402, TICKET_403, TICKET_404].map(t => computeRisk(t.risk)),
				familiarity: familiarityFromBlame(blame, 'me@demo.dev'),
				noBlame: familiarityFromBlame([''], 'me@demo.dev'),
				presetsMatchScenarios: [TICKET_401, TICKET_402, TICKET_403, TICKET_404].map((t, i) => JSON.stringify(Object.entries(initialTaskState(t)).sort()) === JSON.stringify(Object.entries(ADAPTIVE_SCENARIOS[i].state).sort())),
			}, {
				risk: [0.25, 0.85, 0.9, 0.1],
				familiarity: 0.75,
				noBlame: undefined,
				presetsMatchScenarios: [true, true, true, true],
			});
		});

		test('skill: BKT with a cold start, forgetting and merge-time evidence', () => {
			const day = 24 * 3600 * 1000;
			const merged = updateSkillsOnMerge({}, ['cursor-pagination'], { failuresResolvedUnassisted: 1, failuresResolvedWithDo: 0, hintsUsed: 0, auditPassed: true }, 0);
			const doPassed = updateSkillsOnMerge({}, ['concurrency'], { failuresResolvedUnassisted: 0, failuresResolvedWithDo: 0, hintsUsed: 0, auditPassed: true, engineerOwnedCore: false }, 0);
			const doMissed = updateSkillsOnMerge({}, ['concurrency'], { failuresResolvedUnassisted: 0, failuresResolvedWithDo: 0, hintsUsed: 0, auditPassed: false, engineerOwnedCore: false }, 0);
			assert.deepStrictEqual({
				coldStart: skillForTags(['never-seen'], {}, 0),
				correct: bktUpdate(undefined, true, 0).mastery,
				wrong: bktUpdate(undefined, false, 0).mastery,
				halfLife: decayedMastery({ mastery: 0.8, updatedAt: 0, observations: 1 }, 45 * day),
				floor: decayedMastery({ mastery: 0.8, updatedAt: 0, observations: 1 }, 1000 * day),
				merged,
				doPassed,
				doMissed,
			}, {
				coldStart: 0.45,
				correct: 0.589,
				wrong: 0.284,
				halfLife: 0.4,
				floor: 0.05,
				merged: { 'cursor-pagination': { mastery: 0.808, updatedAt: 0, observations: 3 } },
				// Do work: a passed audit leaves mastery alone, a missed one lowers it
				doPassed: {},
				doMissed: { concurrency: { mastery: 0.284, updatedAt: 0, observations: 1 } },
			});
		});
	});
});
