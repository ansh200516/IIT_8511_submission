import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server.ts';

const NOW = Date.UTC(2026, 11, 6, 10);
const DAY = 86_400_000;

/** Call the app's handler in-process (no sockets). */
function client(options: Parameters<typeof createApp>[0] = {}) {
	const app = createApp({ now: () => NOW, ...options });
	const call = async (method: string, path: string, body?: unknown) => {
		const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
		const req = Object.assign((async function* () { yield* chunks; })(), { method, url: path, headers: {} });
		let status = 0; let text = '';
		const res = { setHeader() { }, writeHead(s: number) { status = s; return res; }, end(t?: string | Buffer) { text = t ? t.toString() : ''; return res; } };
		await app.handle(req as never, res as never);
		return { status, json: text ? JSON.parse(text) : undefined };
	};
	return { app, call };
}

function gitRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), 'clicky-repo-'));
	const run = (args: string[], author?: [string, string]) => execFileSync('git', args, {
		cwd: dir, stdio: 'ignore',
		env: { ...process.env, ...(author ? { GIT_AUTHOR_NAME: author[0], GIT_AUTHOR_EMAIL: author[1], GIT_COMMITTER_NAME: author[0], GIT_COMMITTER_EMAIL: author[1] } : {}) },
	});
	run(['init', '-q']);
	mkdirSync(join(dir, 'shopcore/auth'), { recursive: true });
	mkdirSync(join(dir, 'tests'));
	writeFileSync(join(dir, 'shopcore/auth/jwt_tokens.py'), 'import hmac\n\ndef _is_expired(claims, now):\n    raise NotImplementedError\n\ndef verify_jwt_claims(token, key):\n    raise NotImplementedError\n');
	writeFileSync(join(dir, 'tests/test_jwt_tokens.py'), 'def test_x():\n    assert True\n');
	run(['add', '-A']);
	run(['commit', '-qm', 'init'], ['Priya', 'priya@x.io']);
	writeFileSync(join(dir, 'shopcore/auth/jwt_tokens.py'), 'import hmac\n\ndef _is_expired(claims, now):\n    raise NotImplementedError\n\ndef verify_jwt_claims(token, key):\n    raise NotImplementedError\n\ndef sign(x):\n    return x\n');
	run(['commit', '-qam', 'sign'], ['Dev', 'dev@x.io']);
	return dir;
}

test('a ticket with only title, assignee, file and deadline gets every input inferred', async () => {
	const { call } = client({ repoPath: gitRepo() });
	const r = await call('POST', '/api/tickets', { title: 'Verify JWTs', assignee: 'Dev', files: 'shopcore/auth/jwt_tokens.py', deadline: new Date(NOW + 1.5 * DAY).toISOString() });
	assert.equal(r.status, 200);
	const p = r.json.preview;
	assert.equal(r.json.ticket.id, 'TKT-1');
	assert.equal(p.sawCode, true);
	assert.deepEqual(p.conceptTags.slice(0, 1), ['jwt-auth']);
	assert.deepEqual(p.core, ['verify_jwt_claims']);
	assert.equal(p.testCommand, 'pytest tests/test_jwt_tokens.py');
	assert.equal(p.provenance.familiarity, 'git-blame');
	assert.equal(p.provenance.skill, 'cold-start');
	assert.equal(p.provenance.deadline, 'clock');
	assert.equal(p.inputs.tDead, 1.5);
	assert.ok(p.inputs.risk > 0.5, 'auth is risky');
	assert.ok(p.inputs.familiarity > 0 && p.inputs.familiarity < 1, 'Dev wrote some of the lines');
	assert.ok(['TEACH', 'PARTIAL_CONTRACT_TESTS', 'PARTIAL_FADED_SCAFFOLD', 'PARTIAL_DRAFT_BLANKS', 'DO'].includes(p.band));
});

test('manager-set inputs win, and a tighter deadline never lowers a*', async () => {
	const { call } = client();
	const base = { title: 'x', assignee: 'Dev', files: ['shopcore/catalog/pagination.py'] };
	const given = await call('POST', '/api/tickets/preview', { ...base, overrides: { skill: 0.2, familiarity: 0.9, risk: 0.3 } });
	assert.deepEqual([given.json.inputs.skill, given.json.inputs.familiarity, given.json.inputs.risk], [0.2, 0.9, 0.3]);
	assert.deepEqual([given.json.provenance.skill, given.json.provenance.familiarity, given.json.provenance.risk], ['manager', 'manager', 'manager']);
	const a = [];
	for (const days of [5, 2, 1, 0.6, 0.3, 0.1]) {
		a.push((await call('POST', '/api/tickets/preview', { ...base, deadline: new Date(NOW + days * DAY).toISOString() })).json.aStar);
	}
	assert.deepEqual(a, [...a].sort((x, y) => x - y));
	assert.ok(a[a.length - 1] > 0.75);
});

test('bad tickets are refused', async () => {
	const { call } = client();
	assert.equal((await call('POST', '/api/tickets', { title: 'x', files: ['a.py'] })).status, 400);
	assert.equal((await call('POST', '/api/tickets', { title: 'x', assignee: 'a', files: [], })).status, 400);
	assert.equal((await call('POST', '/api/tickets', { title: 'x', assignee: 'a', files: ['a.py'], deadline: 'tomorrowish' })).status, 400);
});

test('the IDE pulls its tickets, and its events move them along and spend the budget', async () => {
	const { call } = client();
	await call('POST', '/api/tickets', { title: 'A', assignee: 'Dev', files: ['a.py'] });
	await call('POST', '/api/tickets', { title: 'B', assignee: 'Someone', files: ['b.py'] });
	const mine = (await call('GET', '/api/tickets?assignee=dev')).json;
	assert.deepEqual(mine.map((t: { id: string }) => t.id), ['TKT-1']);
	const before = (await call('GET', '/api/team/budget?seed=0')).json;
	await call('POST', '/api/events', [
		{ engineer: 'Dev', ticketId: 'TKT-1', kind: 'start', at: NOW, band: 'TEACH', aStar: 0.2 },
		{ engineer: 'Dev', ticketId: 'TKT-1', kind: 'merge', at: NOW + 1000, band: 'TEACH', learningHours: 8, mastery: { caching: { before: 0.45, after: 0.6 } } },
	]);
	assert.equal((await call('GET', '/api/tickets?assignee=Dev')).json[0].status, 'merged');
	const after = (await call('GET', '/api/team/budget?seed=0')).json;
	assert.equal(before.remaining, 1);
	assert.equal(after.spentHours, 8);
	assert.equal((await call('POST', '/api/events', { kind: 'start' })).json.accepted, 0, 'events without an engineer are dropped');
});

test('a manager sets the learning rate on any ticket and the IDE checkout sees it', async () => {
	const repo = mkdtempSync(join(tmpdir(), 'pace-'));
	const { call } = client({ repoPath: repo });
	const created = await call('POST', '/api/tickets', { id: 'TICKET-401', title: 'Pagination', assignee: 'Ravi Kumar', files: ['shopcore/catalog/pagination.py'] });
	assert.equal(created.status, 200);
	assert.equal(created.json.ticket.id, 'TICKET-401');
	const slow = await call('PUT', '/api/pace/TICKET-401', { pace: 'slow' });
	assert.equal(slow.json.pace, 'slow');
	assert.equal(slow.json.rate, 0.4);
	const file = JSON.parse(readFileSync(join(repo, '.lumi/pace.json'), 'utf8'));
	assert.equal(file['TICKET-401'].pace, 'slow');
	const fast = await call('PUT', '/api/pace/TICKET-401', { rate: 1.8 });
	assert.equal(fast.json.pace, 'fast');
	assert.equal((await call('GET', '/api/pace/TICKET-401')).json.rate, 1.8);
	assert.equal((await call('GET', '/api/pace/TICKET-999')).json.pace, 'steady');
	assert.equal((await call('PUT', `/api/pace/${'A'.repeat(65)}`, { pace: 'fast' })).status, 400);
});

test('seeded team can be switched off to show live data only', async () => {
	const { call } = client();
	const withSeed = (await call('GET', '/api/manager/overview?seed=1')).json;
	const live = (await call('GET', '/api/manager/overview?seed=0')).json;
	assert.ok(withSeed.skillGrowth.engineers.length >= 5);
	assert.equal(live.skillGrowth.engineers.length, 0);
	assert.ok(withSeed.tickets.some((t: { seed: boolean }) => t.seed));
	assert.ok(!live.tickets.some((t: { seed: boolean }) => t.seed));
	await call('PUT', '/api/settings', { includeSeed: false });
	assert.equal((await call('GET', '/api/manager/overview')).json.mode.includeSeed, false);
});
