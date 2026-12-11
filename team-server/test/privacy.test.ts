import assert from 'node:assert/strict';
import { test } from 'node:test';
import { managerOverview } from '../src/metrics.ts';
import { generateSeed } from '../src/seed.ts';
import { defaultSettings } from '../src/store.ts';
import type { ITeamEvent } from '../src/engine.ts';

const NOW = Date.UTC(2026, 11, 6, 10);
const settings = defaultSettings(NOW);
const seed = generateSeed(NOW, settings.sprint);

test('per engineer, the manager view carries skill growth and nothing else', () => {
	const view = managerOverview({ ...seed, settings, now: NOW });
	for (const e of view.skillGrowth.engineers) {
		assert.deepEqual(Object.keys(e).sort(), ['current', 'growth', 'name', 'seed', 'series']);
		for (const points of Object.values(e.series)) {
			for (const p of points) {
				assert.deepEqual(Object.keys(p).sort(), ['at', 'mastery']);
			}
		}
	}
	// No engineer name appears anywhere outside skill growth and the ticket board (assignee)
	const { skillGrowth, tickets, ...rest } = view;
	const elsewhere = JSON.stringify({ ...rest, skillGrowth: { ...skillGrowth, engineers: [] } });
	for (const name of seed.engineers) {
		assert.ok(!elsewhere.includes(name), `${name} leaked into an aggregate`);
	}
	// The ticket board shows the policy's decision, never the engineer's behaviour on the ticket
	const banned = /hint|fail|override|escalat|audit|reliance|peak/i;
	for (const t of tickets) {
		for (const key of Object.keys(t)) {
			assert.ok(!banned.test(key), `ticket row has ${key}`);
		}
	}
});

test('aggregates over fewer engineers than the privacy floor are hidden', () => {
	const one: ITeamEvent[] = seed.events.filter(e => e.engineer === seed.engineers[0]).map(e => ({ ...e, seed: false }));
	const view = managerOverview({ tickets: [], events: one, engineers: [seed.engineers[0]], settings: { ...settings, minGroup: 2 }, now: NOW });
	for (const section of [view.aiNecessity, view.failureHandling, view.skillGrowth.evidence]) {
		assert.ok('suppressed' in section && section.suppressed);
	}
	assert.ok(view.visibility.suppressed.length >= 3);
	assert.ok(view.skillGrowth.engineers.length === 1, 'skill growth per engineer is still shown');
	const open = managerOverview({ tickets: [], events: one, engineers: [seed.engineers[0]], settings: { ...settings, minGroup: 1 }, now: NOW });
	assert.ok(!('suppressed' in open.aiNecessity));
});

test('the seeded history tells the PRD story: hints fall on repeat tags, learning happens below Do', () => {
	const view = managerOverview({ ...seed, settings, now: NOW });
	const ev = view.skillGrowth.evidence;
	assert.ok(!('suppressed' in ev));
	if (!('suppressed' in ev)) {
		const depth = ev.hintDepthByRepeat.map(r => r.avgHints);
		assert.ok(depth[0] > depth[depth.length - 1], JSON.stringify(depth));
		const gain = Object.fromEntries(ev.growthByBand.map(g => [g.band, g.avgGain]));
		assert.ok(gain.Teach > gain.Do, JSON.stringify(gain));
	}
	assert.ok(view.skillGrowth.engineers.every(e => e.growth > 0));
});

test('the seed is deterministic for a day', () => {
	assert.deepEqual(generateSeed(NOW, settings.sprint).events.length, seed.events.length);
});
