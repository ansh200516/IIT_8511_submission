/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IAdaptiveTicket, readAdaptiveTicket } from '../../common/lumiAdaptiveTypes.js';

/** The demo workspace's tickets (demo-workspace/.lumi/tickets), trimmed to what the tests use. */

function ticket(raw: object): IAdaptiveTicket {
	const parsed = readAdaptiveTicket(raw);
	if (!parsed) {
		throw new Error('invalid ticket fixture');
	}
	return parsed;
}

export const TICKET_401 = ticket({
	id: 'TICKET-401',
	title: 'Cursor pagination for /products',
	summary: 'Replace offset pagination with opaque cursors.',
	storyPoints: 2,
	slackDays: 2.5,
	urgency: 'normal',
	conceptTags: ['cursor-pagination', 'caching'],
	files: ['shopcore/catalog/pagination.py'],
	testFiles: ['tests/test_pagination.py'],
	testCommand: 'pytest tests/test_pagination.py',
	risk: { blastRadius: 0.40, irreversibility: 0.22, security: 0.10, notes: [] },
	regions: {
		core: [{ name: 'paginate_with_cursor', path: 'shopcore/catalog/pagination.py', tag: 'cursor-pagination', todo: 'fetch one extra row to learn whether a next page exists' }],
		edge: [
			{ name: 'decode_cursor', path: 'shopcore/catalog/pagination.py', tag: 'cursor-pagination', todo: 'reject cursors encode_cursor could not have produced' },
			{ name: '_clamp_page_size', path: 'shopcore/catalog/pagination.py', tag: 'cursor-pagination', todo: 'keep the page size between 1 and MAX_PAGE_SIZE' },
		],
	},
	teach: {
		question: 'How can one query tell you whether there is a next page?',
		pointers: [{ path: 'shopcore/catalog/repository.py', symbol: 'list_products', why: 'already filters by id' }],
		hints: ['Ask for one more row than the page size.', 'The extra row is never returned.', 'The cursor encodes the last returned id.'],
		pseudocode: 'rows = list_products(after, size + 1)',
	},
	audit: { question: 'Why fetch one extra row?', rubric: { groups: [['extra', 'one more'], ['next page', 'has more']], minGroups: 2 }, explanation: 'The extra row says whether a next page exists.' },
	preset: { skill: 0.45, familiarity: 0.45, budgetRemaining: 0.80 },
});

export const TICKET_402 = ticket({
	id: 'TICKET-402',
	title: 'Refresh-token rotation with RBAC',
	summary: 'Rotate refresh tokens on every use and gate admin routes by role.',
	storyPoints: 2,
	slackDays: 1.8,
	urgency: 'normal',
	conceptTags: ['jwt-validation', 'token-rotation', 'rbac'],
	files: ['shopcore/auth/jwt_tokens.py', 'shopcore/auth/rbac.py'],
	testFiles: ['tests/test_jwt_tokens.py', 'tests/test_rbac.py'],
	testCommand: 'pytest tests/test_jwt_tokens.py tests/test_rbac.py',
	risk: { blastRadius: 0.85, irreversibility: 0.64, security: 1.0, notes: [] },
	regions: {
		core: [
			{ name: 'verify_jwt_claims', path: 'shopcore/auth/jwt_tokens.py', tag: 'jwt-validation', todo: 'Implement signature + expiry check' },
			{ name: 'rotate_refresh_token', path: 'shopcore/auth/jwt_tokens.py', tag: 'token-rotation', todo: 'One-time use: revoke the whole family on reuse' },
		],
		edge: [
			{ name: '_is_expired', path: 'shopcore/auth/jwt_tokens.py', tag: 'jwt-validation', todo: 'Respect the clock-skew leeway' },
		],
	},
	teach: { question: 'What must be checked before trusting a claim?', pointers: [], hints: ['h1', 'h2', 'h3'], pseudocode: '' },
	audit: { question: 'Why revoke the family?', rubric: { groups: [['leak'], ['family']], minGroups: 2 }, explanation: '' },
	preset: { skill: 0.40, familiarity: 0.20, budgetRemaining: 0.65 },
});

export const TICKET_403 = ticket({
	id: 'TICKET-403',
	title: 'P0: checkout oversells under concurrent orders',
	summary: 'Two concurrent orders can both pass the stock check.',
	storyPoints: 2,
	slackDays: 0.3,
	urgency: 'p0',
	conceptTags: ['concurrency'],
	files: ['shopcore/checkout/service.py'],
	testFiles: ['tests/test_checkout_race.py', 'tests/test_checkout_regression.py'],
	testCommand: 'pytest tests/test_checkout_race.py',
	risk: { blastRadius: 1.0, irreversibility: 0.88, security: 0.80, notes: [] },
	regions: { core: [], edge: [] },
	teach: { question: '', pointers: [], hints: [], pseudocode: '' },
	audit: {
		question: 'Why does holding the lock across the check and the write fix the oversell?',
		rubric: {
			groups: [['lock', 'mutex', 'atomic', 'serializ', 'one at a time', 'critical section'], ['read', 'get', 'check'], ['write', 'set', 'decrement', 'update'], ['both', 'two', 'concurrent', 'same time', 'interleav', 'race']],
			minGroups: 3,
		},
		explanation: 'Both requests read the same stock before either wrote it; the lock makes check-then-write one step.',
	},
	preset: { skill: 0.35, familiarity: 0.25, budgetRemaining: 0.70 },
});

export const TICKET_404 = ticket({
	id: 'TICKET-404',
	title: 'Settings loader boilerplate',
	summary: 'Read settings from the environment with defaults.',
	storyPoints: 2,
	slackDays: 1.5,
	urgency: 'normal',
	conceptTags: ['config-boilerplate'],
	files: ['shopcore/config/settings.py'],
	testFiles: ['tests/test_settings.py'],
	testCommand: 'pytest tests/test_settings.py',
	risk: { blastRadius: 0.15, irreversibility: 0.16, security: 0.0, notes: [] },
	regions: { core: [], edge: [] },
	teach: { question: '', pointers: [], hints: [], pseudocode: '' },
	audit: { question: '', rubric: { groups: [['default']], minGroups: 1 }, explanation: '' },
	preset: { skill: 0.90, familiarity: 0.90, budgetRemaining: 0.80 },
});
