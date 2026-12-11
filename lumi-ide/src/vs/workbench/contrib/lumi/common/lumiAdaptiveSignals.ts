/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IAdaptiveAuditRubric, IAdaptiveTicket } from './lumiAdaptiveTypes.js';

/** Workflow signals read from test runs and from the diff audit. */

export type TestRunOutcome = 'pass' | 'fail' | 'error' | 'empty' | 'unknown';

export interface ITestRunSummary {
	readonly outcome: TestRunOutcome;
	readonly passed: number;
	readonly failed: number;
	readonly errors: number;
	/** `tests/test_x.py::test_name` for each failed or errored test pytest listed. */
	readonly failedTests: readonly string[];
	readonly exitCode: number | undefined;
}

/** pytest's result from its exit code and (when available) its output. */
export function parsePytestSummary(output: string | undefined, exitCode: number | undefined): ITestRunSummary {
	const text = (output ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
	const summaryLine = text.split('\n').reverse().find(line => /\b\d+ (?:passed|failed|errors?)\b|\bno tests ran\b/.test(line));
	const ids = (kind: 'FAILED' | 'ERROR') => [...text.matchAll(new RegExp(`^${kind} (?<id>\\S+)`, 'gm'))].map(m => m.groups?.id ?? '').filter(Boolean);
	const failedIds = ids('FAILED');
	const errorIds = ids('ERROR');
	const count = (word: string) => {
		if (!summaryLine) {
			// `-qq` prints no summary line: count the short test summary instead
			return word === 'failed' ? failedIds.length : word === 'errors?' ? errorIds.length : 0;
		}
		const match = new RegExp(`(?<n>\\d+) ${word}`).exec(summaryLine);
		return match?.groups ? Number(match.groups.n) : 0;
	};
	const failedTests = [...failedIds, ...errorIds];
	let outcome: TestRunOutcome;
	switch (exitCode) {
		case 0: outcome = 'pass'; break;
		case 1: outcome = 'fail'; break;
		case 5: outcome = 'empty'; break;
		case 2: case 3: case 4: outcome = 'error'; break;
		default: {
			const failed = count('failed') + count('errors?');
			outcome = failed > 0 ? 'fail' : count('passed') > 0 ? 'pass' : 'unknown';
		}
	}
	return { outcome, passed: count('passed'), failed: count('failed'), errors: count('errors?'), failedTests, exitCode };
}

/** How a terminal command relates to the active ticket's tests. */
export type TicketTestRelation = 'ticket' | 'suite' | 'unrelated';

const PYTEST_OUTPUT = /\b\d+ (?:passed|failed|errors?)\b|\bno tests ran\b|short test summary info/;

/**
 * Whether a terminal command ran the ticket's tests. Shell integration cannot always read the
 * command line (some prompts hide it); pytest's own output is evidence enough then.
 */
export function classifyTestCommand(command: string, ticket: IAdaptiveTicket, output?: string): TicketTestRelation {
	const line = command.trim();
	const mine = ticket.testFiles.map(f => f.replace(/^\.\//, ''));
	if (!line) {
		const text = output ?? '';
		if (!PYTEST_OUTPUT.test(text)) {
			return 'unrelated';
		}
		return mine.some(file => text.includes(file)) ? 'ticket' : 'suite';
	}
	if (!/\bpytest\b/.test(line)) {
		return 'unrelated';
	}
	const paths = line.split(/\s+/).filter(part => /\.py\b|^tests?\/?$|^tests?\//.test(part) && !part.startsWith('-'));
	if (paths.length === 0 || paths.every(part => /^tests?\/?$/.test(part))) {
		return 'suite';
	}
	return paths.some(part => mine.some(file => part.replace(/^\.\//, '').startsWith(file) || file.startsWith(part.replace(/::.*$/, '')))) ? 'ticket' : 'unrelated';
}

/**
 * The ticket's verdict from a test run: fail, pass, or nothing to say. A whole-suite run only
 * counts as a failure when one of this ticket's tests is among the failures.
 */
export function ticketOutcome(summary: ITestRunSummary, relation: TicketTestRelation, ticket: IAdaptiveTicket): 'pass' | 'fail' | undefined {
	if (relation === 'unrelated' || summary.outcome === 'empty' || summary.outcome === 'unknown') {
		return undefined;
	}
	if (relation === 'ticket') {
		return summary.outcome === 'pass' ? 'pass' : 'fail';
	}
	if (summary.outcome === 'pass') {
		return 'pass';
	}
	const mine = ticket.testFiles.map(f => f.replace(/^\.\//, ''));
	return summary.failedTests.some(id => mine.some(file => id.startsWith(file))) ? 'fail' : undefined;
}

export interface IAuditGrade {
	readonly passed: boolean;
	/** Share of the rubric's concept groups the answer covered. */
	readonly score: number;
	readonly covered: number;
	readonly feedback: string;
	readonly grader: 'rubric' | 'model';
}

/** Grade a free-text diff-audit answer against the ticket's rubric (the deterministic grader). */
export function gradeAuditByRubric(answer: string, rubric: IAdaptiveAuditRubric, explanation: string): IAuditGrade {
	const normalized = answer.toLowerCase();
	const covered = rubric.groups.filter(group => group.some(word => normalized.includes(word.toLowerCase()))).length;
	const passed = answer.trim().split(/\s+/).length >= 4 && covered >= rubric.minGroups;
	return {
		passed,
		score: rubric.groups.length > 0 ? Math.round((covered / rubric.groups.length) * 100) / 100 : 0,
		covered,
		feedback: passed ? 'That explains the root cause.' : `Not quite. ${explanation}`,
		grader: 'rubric',
	};
}
