// Lumi Coach manager dashboard. Plain ES module, no dependencies: everything it shows comes from
// /api/manager/overview (aggregates + per-engineer skill growth) and /api/tickets/preview.

const $ = sel => document.querySelector(sel);
const $$ = sel => [...document.querySelectorAll(sel)];
const esc = text => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = v => v === null || v === undefined ? '–' : `${Math.round(v * 100)}%`;
const fx = (v, d = 2) => v === null || v === undefined ? '–' : Number(v).toFixed(d);
const DAY = 86_400_000;

const BAND_CLASS = label => !label ? '' : label.startsWith('Partial') ? label.split('· ')[1] : label;
// Lumi deck palette: the levels run sky to blue; series use only palette blues, white and greys.
const BAND_COLOR = { Teach: '#8ACFF8', Light: '#69B4FA', Medium: '#3D8BFF', Heavy: '#1D74FE', Do: '#0062FF' };
const SERIES = ['#8ACFF8', '#3D8BFF', '#FFFFFF', '#1D74FE', '#AEB8D0', '#69B4FA', '#0062FF', '#5D6271'];
const SOURCE_LABEL = {
	manager: 'set by manager', ticket: 'ticket', preset: 'demo preset', inferred: 'inferred from code', 'manager+inferred': 'partly inferred',
	'git-blame': 'git blame', 'git-log': 'git history', bkt: 'track record', 'cold-start': 'cold start 0.45', 'boilerplate-prior': 'boilerplate prior',
	clock: 'deadline − now', sprint: 'sprint budget', default: 'default',
};
const REASONS = { untracked_urgency: 'Untracked urgency', blocked_on_external: 'Blocked on another team', false_risk_score: 'Risk score was wrong' };

const PACE_RATE = { slow: 0.4, steady: 1, fast: 1.8 };
const paceOf = rate => rate < 0.7 ? 'slow' : rate > 1.3 ? 'fast' : 'steady';
const PACE_NAME = { slow: 'Slow', steady: 'Steady', fast: 'Fast' };
const state = { overview: null, settings: null, paces: {}, openTicket: null, tab: location.hash.slice(1) || 'overview', engineer: null, status: '', previewTimer: 0, previewSeq: 0 };

async function api(path, options = {}) {
	const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...options, body: options.body ? JSON.stringify(options.body) : undefined });
	const json = await res.json().catch(() => ({}));
	if (!res.ok) {
		throw new Error(json.error || res.statusText);
	}
	return json;
}

function toast(message) {
	const t = $('#toast');
	t.textContent = message;
	t.classList.add('show');
	clearTimeout(toast.timer);
	toast.timer = setTimeout(() => t.classList.remove('show'), 2600);
}

// ---------------------------------------------------------------------------------------- charts

/** Line chart. series: [{ name, color, points: [{x, y}] }], x numeric. */
function lineChart(series, { yMin = 0, yMax = 1, yFormat = v => v.toFixed(1), xFormat = v => v, height = 220, xTicks, bars, w = 640 } = {}) {
	const W = w, H = height, L = 40, R = bars?.rightAxis ? 44 : 12, T = 10, B = 26;
	const xs = series.flatMap(s => s.points.map(p => p.x)).concat(bars ? bars.items.map(b => b.x) : []);
	if (xs.length === 0) {
		return '<div class="suppressed">No data yet.</div>';
	}
	let x0 = Math.min(...xs), x1 = Math.max(...xs);
	if (x0 === x1) { x0 -= 1; x1 += 1; }
	const X = x => L + (x - x0) / (x1 - x0) * (W - L - R);
	const Y = y => T + (1 - (y - yMin) / (yMax - yMin)) * (H - T - B);
	let svg = `<svg viewBox="0 0 ${W} ${H}" role="img">`;
	for (let i = 0; i <= 4; i++) {
		const v = yMin + (yMax - yMin) * i / 4;
		svg += `<line class="axis" x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" stroke-dasharray="${i ? '3 4' : ''}"/><text class="tick" x="${L - 6}" y="${Y(v) + 4}" text-anchor="end">${yFormat(v)}</text>`;
	}
	const ticks = xTicks ?? [...new Set(xs)].sort((a, b) => a - b);
	const step = Math.max(1, Math.ceil(ticks.length / 7));
	ticks.forEach((t, i) => { if (i % step === 0) { svg += `<text class="tick" x="${X(t)}" y="${H - 6}" text-anchor="middle">${esc(xFormat(t))}</text>`; } });
	if (bars) {
		const bw = Math.max(6, (W - L - R) / Math.max(1, bars.items.length) * 0.5);
		const BY = v => T + (1 - v / bars.max) * (H - T - B);
		for (const b of bars.items) {
			svg += `<rect x="${X(b.x) - bw / 2}" y="${BY(b.value)}" width="${bw}" height="${Math.max(0, H - B - BY(b.value))}" rx="2" fill="${bars.color}" opacity=".55"><title>${esc(b.title ?? b.value)}</title></rect>`;
		}
		if (bars.rightAxis) {
			for (let i = 0; i <= 4; i++) {
				const v = bars.max * i / 4;
				svg += `<text class="tick" x="${W - R + 6}" y="${BY(v) + 4}">${esc(bars.format ? bars.format(v) : Math.round(v))}</text>`;
			}
		}
	}
	for (const s of series) {
		const pts = s.points.filter(p => p.y !== null && p.y !== undefined);
		if (pts.length === 0) { continue; }
		const d = pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`).join('');
		if (s.area) {
			svg += `<path d="${d}L${X(pts[pts.length - 1].x)},${Y(yMin)}L${X(pts[0].x)},${Y(yMin)}Z" fill="${s.color}" opacity=".14"/>`;
		}
		svg += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" ${s.dash ? 'stroke-dasharray="5 4"' : ''}/>`;
		for (const p of pts) {
			svg += `<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="3" fill="#0D1836" stroke="${s.color}" stroke-width="2"><title>${esc(s.name)}: ${esc(yFormat(p.y))}${p.label ? ` · ${esc(p.label)}` : ''}</title></circle>`;
		}
	}
	svg += '</svg>';
	const legend = series.length > 1 || bars ? `<div class="legend">${series.map(s => `<span><i style="background:${s.color}"></i>${esc(s.name)}</span>`).join('')}${bars ? `<span><i style="background:${bars.color}"></i>${esc(bars.name)}</span>` : ''}</div>` : '';
	return svg + legend;
}

/** Vertical bar chart. items: [{ label, value, color, title }]. */
function barChart(items, { max, format = v => v, height = 200, w = 640 } = {}) {
	if (items.length === 0) {
		return '<div class="suppressed">No data yet.</div>';
	}
	const W = w, H = height, L = 12, T = 18, B = 34;
	const top = max ?? Math.max(1, ...items.map(i => i.value));
	const slot = (W - L * 2) / items.length;
	const bw = Math.min(70, slot * 0.6);
	let svg = `<svg viewBox="0 0 ${W} ${H}"><line class="axis" x1="${L}" x2="${W - L}" y1="${H - B}" y2="${H - B}"/>`;
	items.forEach((item, i) => {
		const h = (item.value / top) * (H - T - B);
		const x = L + slot * i + (slot - bw) / 2;
		svg += `<rect x="${x}" y="${H - B - h}" width="${bw}" height="${Math.max(0, h)}" rx="2" fill="${item.color ?? '#3D8BFF'}"><title>${esc(item.title ?? `${item.label}: ${format(item.value)}`)}</title></rect>`;
		svg += `<text class="tick" x="${x + bw / 2}" y="${H - B - h - 5}" text-anchor="middle" style="fill:var(--ink);font-weight:500">${esc(format(item.value))}</text>`;
		svg += `<text class="tick" x="${x + bw / 2}" y="${H - B + 16}" text-anchor="middle">${esc(item.label)}</text>`;
	});
	return svg + '</svg>';
}

/** The five-level ladder with a* marked. */
function ladder(aStar) {
	const W = 560, H = 64, L = 6, R = 6;
	const X = a => L + a * (W - L - R);
	const bands = [['Teach', 0, 0.30], ['Light', 0.30, 0.45], ['Medium', 0.45, 0.60], ['Heavy', 0.60, 0.75], ['Do', 0.75, 1]];
	let svg = `<svg viewBox="0 0 ${W} ${H}" class="ladder">`;
	for (const [name, a, b] of bands) {
		svg += `<rect x="${X(a) + 1}" y="22" width="${X(b) - X(a) - 2}" height="16" rx="2" fill="${BAND_COLOR[name]}"/>`;
		svg += `<text x="${(X(a) + X(b)) / 2}" y="54" text-anchor="middle" class="tick">${name}</text>`;
	}
	svg += `<line x1="${X(aStar)}" x2="${X(aStar)}" y1="14" y2="42" stroke="#FFFFFF" stroke-width="3"/>`;
	svg += `<text x="${Math.min(W - 40, Math.max(30, X(aStar)))}" y="11" text-anchor="middle" style="font-size:12px;font-weight:500;fill:#FFFFFF">a* = ${aStar.toFixed(2)}</text>`;
	return svg + '</svg>';
}

const guarded = (section, render) => section && section.suppressed ? `<div class="suppressed">Hidden by the privacy floor. ${esc(section.reason)}</div>` : render(section);
const src = s => `<span class="src ${esc(s)}">${esc(SOURCE_LABEL[s] ?? s)}</span>`;
const bandChip = label => label ? `<span class="band ${esc(BAND_CLASS(label))}">${esc(label)}</span>` : '<span class="muted">–</span>';
const dateLabel = ms => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
function relative(iso) {
	if (!iso) { return '<span class="muted">none</span>'; }
	const d = (Date.parse(iso) - Date.now()) / DAY;
	const text = Math.abs(d) < 1 ? `${Math.round(d * 24)}h` : `${d.toFixed(1)}d`;
	return d < 0 ? `<span style="color:var(--bad)">${text.replace('-', '')} ago</span>` : `in ${text}`;
}

// ------------------------------------------------------------------------------------ rendering

function render() {
	const o = state.overview;
	if (!o) { return; }
	$('#team-line').textContent = `${state.settings?.team ?? ''} · ${o.sprint.name ?? state.settings?.sprint?.name ?? ''}${o.sprint.day ? ` · day ${o.sprint.day} of ${o.sprint.lengthDays}` : ''}`;
	$('#seed-on').classList.toggle('on', o.mode.includeSeed);
	$('#seed-off').classList.toggle('on', !o.mode.includeSeed);
	$('#min-group').value = String(o.mode.minGroup);
	renderOverview(o);
	renderBoard(o);
	renderGrowth(o);
	renderNecessity(o);
	renderVisibility(o);
	renderFailure(o);
	$('#engineer-list').innerHTML = [...new Set([...(state.engineers ?? []), ...o.skillGrowth.engineers.map(e => e.name)])].map(n => `<option value="${esc(n)}">`).join('');
}

// ------------------------------------------------------------------------------------ visuals

const ICONS = {
	clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
	shield: '<path d="M12 3l7.5 3v5.5c0 4.4-3.1 7.9-7.5 9.5-4.4-1.6-7.5-5.1-7.5-9.5V6z"/>',
	git: '<circle cx="6" cy="5.5" r="2"/><circle cx="6" cy="18.5" r="2"/><circle cx="18" cy="9" r="2"/><path d="M6 7.5v9M18 11c0 4-6 3-11.2 6.2"/>',
	skill: '<path d="M4 20V13M9.5 20V9M15 20V5M20.5 20v-9"/>',
	wallet: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18M16.5 14.5h1.5"/>',
	lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
	users: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><circle cx="17" cy="9" r="2.5"/><path d="M15.8 14.3A5 5 0 0 1 21 19.5"/>',
	globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"/>',
	bolt: '<path d="M13 2.5L4.5 13.5H11l-1 8 8.5-11H12z"/>',
	rules: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9.5 2.5v3.5M14.5 2.5v3.5M9.5 18v3.5M14.5 18v3.5M2.5 9.5H6M2.5 14.5H6M18 9.5h3.5M18 14.5h3.5"/>',
	spark: '<path d="M12 3l2.1 5.2L19.5 10l-5.4 2-2.1 5.5-2.1-5.5L4.5 10l5.4-1.8z"/><path d="M19 16.5l.8 1.9 1.7.6-1.7.7-.8 1.8-.8-1.8-1.7-.7 1.7-.6z"/>',
	user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.4 3.6-8 8-8s8 3.6 8 8"/>',
	alert: '<path d="M12 3.5l9.5 16.5h-19z"/><path d="M12 10v4.5M12 17.2v.3"/>',
	loop: '<path d="M4 12a8 8 0 0 1 13.7-5.6L20 8.7M20 3.7v5h-5M20 12a8 8 0 0 1-13.7 5.6L4 15.3M4 20.3v-5h5"/>',
	check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
	card: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 10h10M7 14h6"/>',
	eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
	arrow: '<path d="M4 12h15M14 7l5 5-5 5"/>',
};
const icon = (name, cls = 'ico') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] ?? ''}</svg>`;
const tile = (name, cls = '') => `<span class="itile ${cls}">${icon(name)}</span>`;
let gradId = 0;
const gradient = id => `<defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8ACFF8"/><stop offset="1" stop-color="#0062FF"/></linearGradient></defs>`;

/** A ring gauge, 0..1, with an optional value in the middle. */
function ring(frac, { size = 110, width = 9, text = '', sub = '' } = {}) {
	const r = (size - width) / 2, c = 2 * Math.PI * r, f = Math.max(0, Math.min(1, Number(frac) || 0)), id = `rg${++gradId}`, m = size / 2;
	return `<svg class="ring" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">${gradient(id)}
		<circle cx="${m}" cy="${m}" r="${r}" fill="none" stroke="rgba(255,255,255,.08)" stroke-width="${width}"/>
		<circle cx="${m}" cy="${m}" r="${r}" fill="none" stroke="url(#${id})" stroke-width="${width}" stroke-linecap="round" stroke-dasharray="${(c * f).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 ${m} ${m})"/>
		${text ? `<text x="${m}" y="${sub ? m + 2 : m + size * 0.07}" text-anchor="middle" class="ring-v" style="font-size:${size * 0.22}px">${esc(text)}</text>` : ''}
		${sub ? `<text x="${m}" y="${m + size * 0.2}" text-anchor="middle" class="ring-s">${esc(sub)}</text>` : ''}</svg>`;
}

/** A sparkline. */
function spark(values, { w = 120, h = 38, min, max, color = '#8ACFF8' } = {}) {
	const v = values.filter(x => x !== null && x !== undefined);
	if (v.length < 2) { return ''; }
	const lo = min ?? Math.min(...v), hi = max ?? Math.max(...v), span = hi - lo || 1;
	const pts = v.map((y, i) => [2 + i / (v.length - 1) * (w - 4), h - 3 - (y - lo) / span * (h - 6)]);
	const d = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');
	const last = pts[pts.length - 1];
	return `<svg class="spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><path d="${d}L${last[0]},${h}L2,${h}Z" fill="${color}" opacity=".14"/><path d="${d}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linejoin="round"/><circle cx="${last[0]}" cy="${last[1]}" r="2.8" fill="${color}"/></svg>`;
}

/** Tiny bars. */
function minibars(values, { w = 120, h = 38, color = '#3D8BFF', colors } = {}) {
	if (!values.length) { return ''; }
	const hi = Math.max(1e-9, ...values), slot = w / values.length, bw = Math.max(3, slot * 0.62);
	return `<svg class="spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${values.map((v, i) => {
		const bh = Math.max(1.5, v / hi * (h - 2));
		return `<rect x="${(i * slot + (slot - bw) / 2).toFixed(1)}" y="${(h - bh).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="1" fill="${colors?.[i] ?? color}"/>`;
	}).join('')}</svg>`;
}

/** One horizontal stacked bar. segments: [{ label, value, color }]. */
function ribbon(segments, { legend = true, height = 10 } = {}) {
	const total = segments.reduce((a, s) => a + s.value, 0);
	if (!total) { return '<div class="ribbon empty" style="height:' + height + 'px"></div>'; }
	return `<div class="ribbon" style="height:${height}px">${segments.filter(s => s.value > 0).map(s => `<i style="flex:${s.value};background:${s.color}" title="${esc(s.label)}: ${s.value}"></i>`).join('')}</div>` +
		(legend ? `<div class="ribbon-legend">${segments.map(s => `<span><i style="background:${s.color}"></i>${esc(s.label)} <b>${s.value}</b></span>`).join('')}</div>` : '');
}

/** A 0..1 meter with its value. */
const meter = (v, color = 'var(--mid)') => `<div class="bar"><i style="width:${Math.round(Math.max(0, Math.min(1, Number(v) || 0)) * 100)}%;background:${color}"></i></div>`;

/** People as dots; the first `lit` glow. */
const people = (n, lit = 0) => `<div class="people">${Array.from({ length: Math.min(n, 24) }, (_, i) => `<span class="${i < lit ? 'lit' : ''}">${icon('user')}</span>`).join('')}</div>`;

/** The five levels as a strip with a* marked. */
function bandStrip(aStar, { w = 120, h = 14 } = {}) {
	const bands = [['Teach', 0, 0.30], ['Light', 0.30, 0.45], ['Medium', 0.45, 0.60], ['Heavy', 0.60, 0.75], ['Do', 0.75, 1]];
	const X = a => a * w;
	return `<svg class="strip" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${bands.map(([n, a, b]) => `<rect x="${X(a) + 0.5}" y="4" width="${X(b) - X(a) - 1}" height="6" rx="1" fill="${BAND_COLOR[n]}" opacity=".45"/>`).join('')}
		${aStar === undefined || aStar === null ? '' : `<rect x="${Math.min(w - 3, Math.max(0, X(aStar) - 1.5))}" y="0" width="3" height="${h}" rx="1" fill="#fff"/>`}</svg>`;
}

function kpi(label, value, sub = '', visual = '') {
	return `<div class="kpi"><div class="label">${esc(label)}</div><div class="kpi-row"><div class="value">${value}</div>${visual ? `<div class="kpi-vis">${visual}</div>` : ''}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>`;
}

// ------------------------------------------------------------------------------------ overview

function renderOverview(o) {
	const s = o.sprint;
	const count = st => o.tickets.filter(t => t.status === st).length;
	const open = count('open'), inProgress = count('in_progress'), merged = count('merged');
	const ticketRibbon = ribbon([{ label: 'Open', value: open, color: '#AEB8D0' }, { label: 'Active', value: inProgress, color: '#8ACFF8' }, { label: 'Merged', value: merged, color: '#0062FF' }], { legend: false, height: 8 });
	const peopleKpi = kpi('Engineers', o.mode.engineers, `${o.mode.liveEngineers} live in Lumi`, people(o.mode.engineers, o.mode.liveEngineers));
	const ticketsKpi = kpi('Tickets', open + inProgress, `${open} open · ${inProgress} active · ${merged} merged`, `<div style="width:120px">${ticketRibbon}</div>`);
	if (s.suppressed) {
		$('#kpis').innerHTML = peopleKpi + ticketsKpi + kpi('Sprint health', '–', esc(s.reason));
		$('#chart-budget').innerHTML = guarded(s);
		$('#chart-velocity').innerHTML = guarded(s);
	} else {
		const lam = s.budget.lambdaByDay;
		$('#kpis').innerHTML =
			kpi('Learning budget', pct(s.budget.remaining), `${s.budget.spentHours} / ${s.budget.totalHours} h used`, ring(s.budget.remaining, { size: 58, width: 7 })) +
			kpi('Price of learning λ', fx(lam[lam.length - 1]), `from ${fx(lam[0])}`, spark(lam)) +
			kpi('Velocity', fx(s.velocityPerDay, 1), 'points / day', minibars(s.pointsByDay)) +
			kpi('Atrophy risk', fx(s.atrophyNow), '0 = all AI work understood', spark(s.atrophyByDay, { min: 0, max: 1, color: '#FFFFFF' })) +
			peopleKpi + ticketsKpi;
		const days = s.budget.remainingByDay.map((_, i) => i + 1);
		$('#budget-caption').textContent = `· ${s.budget.totalHours} h`;
		$('#chart-budget').innerHTML = lineChart([
			{ name: 'Budget left', color: '#8ACFF8', area: true, points: days.map((d, i) => ({ x: d, y: s.budget.remainingByDay[i], label: `λ ${lam[i]}` })) },
		], { yFormat: v => `${Math.round(v * 100)}%`, xFormat: d => `day ${d}` });
		const maxPts = Math.max(4, ...s.pointsByDay);
		$('#chart-velocity').innerHTML = lineChart([
			{ name: 'Atrophy risk', color: '#FFFFFF', dash: true, points: days.map((d, i) => ({ x: d, y: s.atrophyByDay[i] })) },
		], { yFormat: v => v.toFixed(2), xFormat: d => `day ${d}`, bars: { name: 'Points merged', color: '#1D74FE', max: maxPts, rightAxis: true, items: days.map((d, i) => ({ x: d, value: s.pointsByDay[i], title: `${s.pointsByDay[i]} points` })) } });
	}

	const g = o.skillGrowth, ev = g.evidence, ai = o.aiNecessity, f = o.failureHandling;
	const avgGrowth = g.engineers.length ? g.engineers.reduce((a, e) => a + e.growth, 0) / g.engineers.length : 0;
	const depth = ev.suppressed ? [] : ev.hintDepthByRepeat.map(r => r.avgHints);
	const cards = [
		['growth', 1, 'Skill growth', `${avgGrowth >= 0 ? '+' : ''}${fx(avgGrowth)}`, minibars(depth, { w: 180, h: 48, colors: depth.map((_, i) => i === depth.length - 1 ? '#8ACFF8' : '#1D74FE') }), 'mastery per concept · hints fall on repeats'],
		['necessity', 2, 'AI necessity', ai.suppressed ? '–' : String(ai.decisions), ai.suppressed ? '' : ribbon(ai.bandMix.map(b => ({ label: b.band.replace('Partial · ', ''), value: b.count, color: BAND_COLOR[BAND_CLASS(b.band)] })), { legend: false, height: 12 }), 'levels chosen by rules, not the model'],
		['visibility', 3, 'Data visibility', `k = ${o.visibility.minGroup}`, people(Math.max(o.mode.engineers, 1), Math.min(o.visibility.minGroup, o.mode.engineers)), 'per engineer: growth only'],
		['failure', 4, 'Failure handling', f.suppressed ? '–' : `${f.circuitBreaker.escalated}/${f.circuitBreaker.teachStarts}`, f.suppressed ? '' : ring(f.circuitBreaker.teachStarts ? f.circuitBreaker.escalated / f.circuitBreaker.teachStarts : 0, { size: 52, width: 6 }), `Teach tickets auto-escalated${f.suppressed ? '' : ` · ${f.overrides.total} overrides`}`],
	];
	$('#question-cards').innerHTML = cards.map(([tab, n, title, big, vis, cap]) => `<div class="card qcard" data-goto="${tab}">
		<div class="qtop"><span class="qnum">${n}</span><span class="qarrow">${icon('arrow')}</span></div>
		<h3>${title}</h3><div class="big">${esc(big)}</div><div class="qvis">${vis}</div><p class="caption">${esc(cap)}</p></div>`).join('');
}

// ------------------------------------------------------------------------------------ tickets

function renderBoard(o) {
	const count = st => o.tickets.filter(t => t.status === st).length;
	$('#status-ribbon').innerHTML = ribbon([
		{ label: 'Open', value: count('open'), color: '#AEB8D0' },
		{ label: 'In progress', value: count('in_progress'), color: '#8ACFF8' },
		{ label: 'Merged', value: count('merged'), color: '#0062FF' },
	], { height: 8 });
	const all = o.tickets.filter(t => !state.status || t.status === state.status);
	const rows = state.showAll ? all : all.slice(0, 12);
	if (rows.length === 0) {
		$('#ticket-table').innerHTML = '<div class="suppressed">No tickets yet.</div>';
		return;
	}
	const mini = (label, v) => `<div class="mini" title="${label} ${fx(v)}"><span>${label}</span>${meter(v)}</div>`;
	$('#ticket-table').innerHTML = `<table class="board"><thead><tr><th>Ticket</th><th>Engineer</th><th>Status</th><th>Due</th><th>Level at start</th><th>Learning rate</th><th>Risk · Fam · Skill</th><th></th></tr></thead><tbody>${rows.map(t => {
		const band = t.startBand ?? t.previewBand, a = t.startAStar ?? t.previewAStar;
		const level = band
			? `<div class="lvl">${bandChip(band)}${t.startBand ? '' : '<span class="muted"> expected</span>'}</div>${bandStrip(a)}`
			: '<span class="muted">not started</span>';
		const i = t.startInputs;
		const inputs = i ? `<div class="minis">${mini('R', i.risk)}${mini('F', i.familiarity)}${mini('S', i.skill)}</div>` : '';
		const pace = paceOf(state.paces[t.id]?.rate ?? 1);
		return `<tr class="${t.seed ? 'seed' : ''}" data-ticket="${esc(t.id)}" title="${esc(t.startRationale ?? '')}">
			<td><div class="title"><span class="tid">${esc(t.id)}</span>${esc(t.title)}${t.seed ? '<span class="seed-mark">seed</span>' : ''}</div><div class="files">${esc(t.files.join(', '))}</div></td>
			<td>${esc(t.assignee)}</td>
			<td><span class="status ${esc(t.status)}">${esc(t.status.replace('_', ' '))}</span></td>
			<td>${relative(t.deadline)}</td>
			<td>${level}</td>
			<td><span class="pace-chip ${pace}">${PACE_NAME[pace]}</span></td>
			<td>${inputs}</td>
			<td>${t.seed ? '' : `<button class="del" data-delete="${esc(t.id)}" title="Delete ticket">✕</button>`}</td>
		</tr>`;
	}).join('')}</tbody></table>${all.length > rows.length ? `<div style="text-align:center;margin-top:12px"><button data-show-all="1">Show all ${all.length}</button></div>` : ''}`;
}

// ------------------------------------------------------------------------------------ 1. growth

function renderGrowth(o) {
	const g = o.skillGrowth;
	const engineers = g.engineers.filter(e => Object.keys(e.series).length > 0);
	if (!state.engineer || !engineers.some(e => e.name === state.engineer)) {
		state.engineer = engineers.find(e => !e.seed)?.name ?? engineers[0]?.name ?? null;
	}
	$('#engineer-chips').innerHTML = engineers.map(e => `<button class="chip ${e.name === state.engineer ? 'on' : ''}" data-engineer="${esc(e.name)}">${esc(e.name)}${e.seed ? '' : ' · live'}</button>`).join('');
	const e = engineers.find(x => x.name === state.engineer);
	if (!e) {
		$('#chart-mastery').innerHTML = '<div class="suppressed">Skill appears after a first merge.</div>';
		$('#engineer-summary').innerHTML = '';
	} else {
		const tags = Object.keys(e.series);
		$('#chart-mastery').innerHTML = lineChart(tags.map((tag, i) => ({ name: tag, color: SERIES[i % SERIES.length], points: e.series[tag].map(p => ({ x: p.at, y: p.mastery })) })),
			{ yFormat: v => v.toFixed(1), xFormat: dateLabel, height: 260 });
		const avgNow = tags.reduce((a, t) => a + e.current[t], 0) / Math.max(1, tags.length);
		$('#engineer-summary').innerHTML = `<div class="eng-summary">
			<div class="eng-ring">${ring(avgNow, { size: 120, text: fx(avgNow), sub: 'avg mastery' })}<div><div class="big-number">${e.growth >= 0 ? '+' : ''}${fx(e.growth)}</div><div class="caption">since first ticket</div></div></div>
			${tags.map((tag, i) => {
				const first = e.series[tag][0].mastery, cur = e.current[tag], delta = cur - first;
				return `<div class="tagbar"><span>${esc(tag)}</span>${meter(cur, SERIES[i % SERIES.length])}<b style="color:${delta >= 0 ? 'var(--good)' : 'var(--bad)'}">${delta >= 0 ? '+' : ''}${fx(delta)}</b></div>`;
			}).join('')}<p class="caption">${icon('clock')} 45-day forgetting applied</p></div>`;
	}

	$('#high-threshold').textContent = fx(state.settings?.highMasteryThreshold ?? 0.7);
	const heatColor = v => { const a = [16, 28, 59], b = [61, 139, 255], t = Math.max(0, Math.min(1, v)); return `rgb(${a.map((c, i) => Math.round(c + (b[i] - c) * t)).join(',')})`; };
	$('#heatmap').innerHTML = g.tags.length === 0 ? '<div class="suppressed">No skill data yet.</div>' : `<div class="heat"><table><thead><tr><th></th>${g.tags.map(t => `<th>${esc(t)}</th>`).join('')}</tr></thead><tbody>${g.engineers.filter(x => Object.keys(x.current).length).map(x => `<tr><th>${esc(x.name)}</th>${g.tags.map(t => x.current[t] === undefined ? '<td class="none">·</td>' : `<td style="background:${heatColor(x.current[t])};color:${x.current[t] > 0.55 ? '#fff' : 'var(--ink-2)'}">${fx(x.current[t])}</td>`).join('')}</tr>`).join('')}
		<tr><th class="muted">high</th>${g.coverage.map(c => `<td class="cov">${'<i></i>'.repeat(Math.min(c.high, 6)) || '<span class="muted">0</span>'}</td>`).join('')}</tr></tbody></table></div>`;
	$('#callouts').innerHTML = g.coverage.filter(c => c.high <= 1).map(c => `<span class="chip warn">${icon('alert')} ${esc(c.tag)}: ${c.high === 0 ? 'nobody' : 'only 1'}</span>`).join('');

	$('#evidence').innerHTML = guarded(g.evidence, ev => {
		const weeks = ev.weeks.map((w, i) => i);
		const wl = i => ev.weeks[i];
		return `
		<div class="card"><div class="card-head"><h3>Hints per ticket</h3><span class="label">by repeat</span></div>${barChart(ev.hintDepthByRepeat.map((r, i) => ({ label: `${r.repeat}`, value: r.avgHints, title: `${r.avgHints} hints over ${r.tickets} tickets`, color: i === ev.hintDepthByRepeat.length - 1 ? '#8ACFF8' : '#1D74FE' })), { format: v => fx(v, 1), w: 400, height: 220 })}</div>
		<div class="card"><div class="card-head"><h3>Fixed without AI</h3><span class="label">per week</span></div>${lineChart([
			{ name: 'Unassisted debug', color: '#FFFFFF', points: weeks.map(i => ({ x: i, y: ev.unassistedDebugRate[i] })) },
			{ name: 'Audit pass', color: '#8ACFF8', points: weeks.map(i => ({ x: i, y: ev.auditPassRate[i] })) },
		], { yFormat: v => `${Math.round(v * 100)}%`, xFormat: wl, w: 420, height: 240 })}</div>
		<div class="card"><div class="card-head"><h3>Where learning happens</h3><span class="label">gain per ticket</span></div>${barChart(ev.growthByBand.map(b => ({ label: b.band, value: Math.max(0, b.avgGain), title: `${b.avgGain >= 0 ? '+' : ''}${b.avgGain} over ${b.tickets} tickets`, color: BAND_COLOR[b.band] ?? '#3D8BFF' })), { format: v => `+${fx(v)}`, w: 400, height: 170 })}
			${ev.reviewRevisions ? `<div class="card-head" style="margin-top:14px"><h3>PR revisions</h3><span class="label">seeded</span></div>${lineChart([{ name: 'Revisions per PR', color: '#69B4FA', points: weeks.map(i => ({ x: i, y: ev.reviewRevisions[i] })) }], { yMax: 3, yFormat: v => v.toFixed(1), xFormat: wl, height: 140, w: 420 })}` : ''}</div>`;
	});
}

// ------------------------------------------------------------------------------------ 2. necessity

/** The deck's "five signals in, one level out" diagram, filled with a real decision. */
function flowDiagram(ai) {
	const ex = ai.example;
	const inp = ex?.inputs ?? {};
	const band = ex ? BAND_CLASS(ex.band) : null;
	const signals = [
		['clock', 'Deadline', ex ? `${fx(inp['deadline slack (days)'], 1)} d slack` : 'the clock'],
		['alert', 'Risk', ex ? fx(inp.risk) : 'path, tests, churn'],
		['git', 'Familiarity', ex ? fx(inp.familiarity) : 'git blame'],
		['skill', 'Skill', ex ? fx(inp.skill) : 'per concept'],
		['wallet', 'Budget', ex ? pct(inp['learning budget left']) : 'set by the lead'],
	];
	const levels = [['Teach', '< .30'], ['Light', '.30–.45'], ['Medium', '.45–.60'], ['Heavy', '.60–.75'], ['Do', '> .75']];
	const W = 1180, H = 440, rowH = 64, top = 18;
	const sy = i => top + i * (rowH + 8) + rowH / 2;
	const mid = top + 2 * (rowH + 8) + rowH / 2 + 8;
	let svg = `<svg viewBox="0 0 ${W} ${H}" class="flow">`;
	// signal boxes
	signals.forEach(([ic, name, val], i) => {
		const y = sy(i) - rowH / 2;
		svg += `<rect x="0" y="${y}" width="220" height="${rowH}" class="fbox"/>`;
		svg += `<g transform="translate(16 ${y + 18})" class="ficon">${ICONS[ic]}</g>`;
		svg += `<text x="54" y="${y + 28}" class="ft">${name}</text><text x="54" y="${y + 48}" class="fs">${esc(val)}</text>`;
		svg += `<path d="M220 ${sy(i)} H262 V${mid - 8}" class="fline"/>`;
	});
	svg += `<path d="M262 ${mid - 8} H330" class="fline" marker-end="url(#ah)"/>`;
	// rules box
	svg += `<rect x="332" y="${mid - 78}" width="250" height="140" class="fbox hi"/>`;
	svg += `<g transform="translate(352 ${mid - 60})" class="ficon sky">${ICONS.rules}</g>`;
	svg += `<text x="386" y="${mid - 44}" class="fl">RULES · DETERMINISTIC</text><text x="352" y="${mid - 8}" class="ft big">J(a) optimizer</text>`;
	svg += `<text x="352" y="${mid + 24}" class="fs">a* = </text><text x="392" y="${mid + 26}" class="fnum">${ex ? fx(ex.aStar) : '–'}</text>`;
	svg += `<path d="M582 ${mid - 8} H640" class="fline" marker-end="url(#ah)"/>`;
	// levels
	levels.forEach(([name, range], i) => {
		const y = sy(i) - 24, on = name === band;
		svg += `<rect x="642" y="${y}" width="220" height="48" class="fbox ${on ? 'on' : ''}"/><rect x="642" y="${y}" width="4" height="48" fill="${BAND_COLOR[name]}"/>`;
		svg += `<text x="660" y="${y + 30}" class="ft">${name === 'Light' || name === 'Medium' || name === 'Heavy' ? `Partial-${name}` : name === 'Do' ? 'Do + gate' : name}</text><text x="846" y="${y + 30}" text-anchor="end" class="fs">${range}</text>`;
	});
	const ai_y = band ? sy(levels.findIndex(l => l[0] === band)) : mid;
	svg += `<path d="M862 ${ai_y} H900 V${mid - 8} H934" class="fline" marker-end="url(#ah)"/>`;
	// AI box
	svg += `<rect x="936" y="${mid - 78}" width="244" height="140" class="fbox ai"/>`;
	svg += `<g transform="translate(956 ${mid - 60})" class="ficon sky">${ICONS.spark}</g>`;
	svg += `<text x="990" y="${mid - 44}" class="fl">AI · LIVE MODEL</text><text x="956" y="${mid - 8}" class="ft big">Works inside the level</text>`;
	svg += `<text x="956" y="${mid + 22}" class="fs">hints · scaffolds · patches</text><text x="956" y="${mid + 42}" class="fs">AST guard keeps your part blank</text>`;
	// re-solve loop
	svg += `<path d="M1058 ${mid + 62} V${H - 34} H457 V${mid + 66}" class="fline dash" marker-end="url(#ah)"/><text x="757" y="${H - 10}" text-anchor="middle" class="fl">RE-SOLVED AFTER EVERY FAIL, HINT, PASS AND CLOCK TICK</text>`;
	svg += `<defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="#3D8BFF"/></marker></defs></svg>`;
	return svg;
}

function renderNecessity(o) {
	const ai = o.aiNecessity;
	$('#flow').innerHTML = flowDiagram(ai.suppressed ? {} : ai);
	if (ai.suppressed) {
		for (const id of ['#example', '#split', '#chart-bandmix', '#chart-hist']) { $(id).innerHTML = guarded(ai); }
		$('#example-head').innerHTML = '';
		return;
	}
	const ex = ai.example;
	$('#example-head').innerHTML = ex ? `<span class="muted">${esc(ex.ticketId)}</span> ${bandChip(ex.band)}` : '';
	$('#example').innerHTML = !ex ? '<div class="suppressed">No decisions yet.</div>' : `${ladder(ex.aStar)}<div class="label" style="margin:6px 0 10px">J(a*) terms</div>${termBars(ex.terms)}`;
	const L = ai.llmWork;
	const llm = L.teachAnswers + L.scaffolds + L.patches + L.auditsGraded;
	$('#split').innerHTML = `
		<div class="split-row">
			<div class="split-side">${tile('rules')}<div><div class="big-number">${ai.decisions}</div><div class="caption">levels set by rules</div></div></div>
			<div class="split-side">${tile('spark')}<div><div class="big-number">${llm}</div><div class="caption">model calls inside them</div></div></div>
		</div>
		${ribbon([
			{ label: 'Hint sets', value: L.teachAnswers, color: '#8ACFF8' },
			{ label: 'Scaffolds', value: L.scaffolds, color: '#3D8BFF' },
			{ label: 'Patches', value: L.patches, color: '#0062FF' },
			{ label: 'Audits graded', value: L.auditsGraded, color: '#FFFFFF' },
		], { height: 12 })}
		<div class="stat-row">
			<div class="stat">${icon('shield')}<b>${ai.guardRedactions}</b><span>guard redactions</span></div>
			<div class="stat">${icon('alert')}<b>${ai.violationsCaught}</b><span>policy violations caught</span></div>
			<div class="stat">${icon('card')}<b>${ai.tickets}</b><span>tickets</span></div>
		</div>`;
	$('#chart-bandmix').innerHTML = donut(ai.bandMix.map(b => ({ label: b.band.replace('Partial · ', ''), value: b.count, color: BAND_COLOR[BAND_CLASS(b.band)] })));
	$('#chart-hist').innerHTML = barChart(ai.aStarHistogram.map((n, i) => ({ label: `${(i / 10).toFixed(1)}`, value: n, color: BAND_COLOR[i < 3 ? 'Teach' : i < 4.5 ? 'Light' : i < 6 ? 'Medium' : i < 7.5 ? 'Heavy' : 'Do'] })));
}

/** A donut with a legend beside it. */
function donut(items, { size = 190, width = 26 } = {}) {
	const total = items.reduce((a, i) => a + i.value, 0);
	if (!total) { return '<div class="suppressed">No data yet.</div>'; }
	const r = (size - width) / 2, c = 2 * Math.PI * r, m = size / 2;
	let offset = 0, arcs = '';
	for (const it of items) {
		const len = it.value / total * c;
		arcs += `<circle cx="${m}" cy="${m}" r="${r}" fill="none" stroke="${it.color}" stroke-width="${width}" stroke-dasharray="${Math.max(0, len - 2).toFixed(1)} ${c.toFixed(1)}" stroke-dashoffset="${(-offset).toFixed(1)}" transform="rotate(-90 ${m} ${m})"><title>${esc(it.label)}: ${it.value}</title></circle>`;
		offset += len;
	}
	return `<div class="donut"><svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">${arcs}<text x="${m}" y="${m + 4}" text-anchor="middle" class="ring-v" style="font-size:34px">${total}</text><text x="${m}" y="${m + 26}" text-anchor="middle" class="ring-s">tickets</text></svg>
		<div class="donut-legend">${items.map(it => `<div><i style="background:${it.color}"></i><span>${esc(it.label)}</span><b>${pct(it.value / total)}</b></div>`).join('')}</div></div>`;
}

function termBars(terms) {
	const entries = Object.entries(terms).filter(([k]) => k !== 'total');
	const max = Math.max(0.01, ...entries.map(([, v]) => Math.abs(v)));
	return `<div class="terms">${entries.map(([k, v]) => `<div class="term"><span>${esc(k)}</span><div class="axis2"><i class="${v < 0 ? 'neg' : 'pos'}" style="width:${(Math.abs(v) / max * 50).toFixed(1)}%"></i></div><b>${v >= 0 ? '+' : ''}${fx(v, 2)}</b></div>`).join('')}
		<div class="term total"><span>J(a*)</span><span></span><b>${fx(terms.total, 2)}</b></div></div>`;
}

// ------------------------------------------------------------------------------------ 3. visibility

const MATRIX = [
	['Mastery per concept', 'yes', 'yes', 'yes'],
	['Hints asked', 'yes', 'no', 'agg'],
	['Failed test runs', 'yes', 'no', 'agg'],
	['Force Do + reason', 'yes', 'no', 'agg'],
	['Diff-audit answers', 'yes', 'no', 'agg'],
	['AI share of the work', 'yes', 'no', 'agg'],
	['Performance reviews', 'no', 'no', 'no'],
];

function renderVisibility(o) {
	const v = o.visibility;
	$('#personas').innerHTML = [
		['user', 'Engineer', 'Sees everything about themselves', 'hi'],
		['users', 'Team lead', 'Growth only, never behaviour', ''],
		['globe', 'Organisation', 'Never used in reviews', ''],
	].map(([ic, t, d, cls]) => `<div class="card persona ${cls}">${tile(ic)}<div><h3>${t}</h3><div class="caption">${d}</div></div></div>`).join('');
	const cell = c => c === 'yes' ? `<span class="cell yes">${icon('check')}</span>` : c === 'agg' ? `<span class="cell agg">${icon('users')}</span>` : '<span class="cell no">–</span>';
	$('#matrix-legend').innerHTML = `<span>${cell('yes')} visible</span><span>${cell('agg')} team total only</span><span>${cell('no')} never</span>`;
	$('#matrix').innerHTML = `<table class="matrix"><thead><tr><th></th><th>Engineer<br><span class="muted">themselves</span></th><th>Lead<br><span class="muted">per person</span></th><th>Lead<br><span class="muted">team, ≥ k</span></th></tr></thead><tbody>
		${MATRIX.map(([label, ...cells]) => `<tr><td>${esc(label)}</td>${cells.map(c => `<td>${cell(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
	$('#floor-k').textContent = `k = ${v.minGroup}`;
	const n = Math.max(o.mode.engineers, 1);
	$('#floor').innerHTML = `<div class="floor-vis">${people(n, n)}<div class="floor-bracket"><i style="width:${Math.min(100, v.minGroup / n * 100)}%"></i></div><div class="caption">An aggregate shows only when ≥ ${v.minGroup} engineer${v.minGroup === 1 ? '' : 's'} are in it.</div></div>
		<div class="label" style="margin:18px 0 8px">Hidden now</div>
		<div class="chips">${v.suppressed.length ? v.suppressed.map(s => `<span class="chip">${icon('lock')} ${esc(s)}</span>`).join('') : `<span class="chip ok">${icon('check')} nothing</span>`}</div>`;
	const sample = o.skillGrowth.engineers[0];
	$('#raw-engineer').textContent = sample ? JSON.stringify({ ...sample, series: Object.fromEntries(Object.entries(sample.series).map(([k, pts]) => [k, pts.slice(-2)])) }, null, 2) + '\n\n// No hint counts, failures, overrides or AI share: those fields do not exist in the manager API.' : 'No engineers yet.';
}

// ------------------------------------------------------------------------------------ 4. failure

function renderFailure(o) {
	const f = o.failureHandling;
	const step = (text, cls = '') => `<div class="fstep ${cls}">${text}</div>`;
	const arrow = `<span class="farrow">${icon('arrow')}</span>`;
	const live = (n, label) => f.suppressed ? '' : `<span class="fcount">${n}</span> ${label}`;
	$('#failure-flow').innerHTML = `<div class="frows">
		<div class="frow"><span class="label">New engineer</span>${step('No history, no form')}${arrow}${step('Git blame + cold-start prior', 'hi')}${arrow}${step(`Starts in seconds ${live(f.suppressed ? '' : pct(f.coldStart.shareZeroSetup), '')}`, 'hi')}</div>
		<div class="frow"><span class="label">Stuck</span>${step('Fails and hints pile up')}${arrow}${step('Circuit-breaker raises a*', 'hi')}${arrow}${step(`Escalated mid-task ${live(f.suppressed ? '' : f.circuitBreaker.escalations, '')}`, 'hi')}</div>
		<div class="frow"><span class="label">Wrong time</span>${step('Teaches when you must ship')}${arrow}${step('Force Do + reason', 'hi')}${arrow}${step(`Lesson deferred, not lost ${live(f.suppressed ? '' : f.overrides.total, '')}`, 'hi')}</div>
		<div class="frow"><span class="label">Did your part</span>${step('Does work you needed')}${arrow}${step('30 s audit before merge', 'hi')}${arrow}${step(`No credit + post-mortem ${live(f.suppressed ? '' : (f.cards.postmortem ?? 0), '')}`, 'hi')}</div>
	</div>`;
	$('#failure-cards').innerHTML = guarded(f, f => {
		const reasons = Object.keys(REASONS).map(r => [REASONS[r], f.overrides.byReason[r] ?? 0]);
		const maxR = Math.max(1, ...reasons.map(r => r[1]));
		const cb = f.circuitBreaker;
		return `
		<div class="card fc"><div class="card-head"><h3>Cold start</h3>${tile('git')}</div>
			<div class="fc-ring">${ring(f.coldStart.shareZeroSetup, { size: 130, text: pct(f.coldStart.shareZeroSetup), sub: 'zero setup' })}</div>
			<div class="tagbar"><span>Familiarity from git</span>${meter(f.starts ? f.coldStart.familiarityFromGit / f.starts : 0)}<b>${f.coldStart.familiarityFromGit}</b></div>
			<div class="tagbar"><span>Skill from prior</span>${meter(f.starts ? f.coldStart.skill / f.starts : 0, '#8ACFF8')}<b>${f.coldStart.skill}</b></div></div>
		<div class="card fc"><div class="card-head"><h3>Circuit-breaker</h3>${tile('loop')}</div>
			<div class="fc-ring">${ring(cb.teachStarts ? cb.escalated / cb.teachStarts : 0, { size: 130, text: `${cb.escalated}/${cb.teachStarts}`, sub: 'Teach escalated' })}</div>
			<div class="stat-row">
				<div class="stat"><b>${cb.escalations}</b><span>escalations</span></div>
				<div class="stat"><b>${fx(cb.avgFailsBeforeEscalation, 1)}</b><span>fails first</span></div>
				<div class="stat"><b>${cb.trappedInTeach}</b><span>trapped</span></div>
			</div></div>
		<div class="card fc"><div class="card-head"><h3>Force Do</h3>${tile('bolt')}</div>
			<div class="big-number">${f.overrides.total}</div><div class="caption" style="margin-bottom:14px">overrides, each with a reason</div>
			${reasons.map(([label, n]) => `<div class="tagbar"><span>${esc(label)}</span>${meter(n / maxR)}<b>${n}</b></div>`).join('')}
			<div class="stat-row">
				<div class="stat">${icon('card')}<b>${f.cards.learning ?? 0}</b><span>deferred lessons</span></div>
				<div class="stat">${icon('check')}<b>${f.audits.passed}/${f.audits.passed + f.audits.waived}</b><span>audits passed</span></div>
			</div></div>`;
	});
}

// ------------------------------------------------------------------------------------ tickets form

function readForm() {
	const form = $('#ticket-form');
	const fd = new FormData(form);
	const body = {
		title: fd.get('title')?.trim(),
		assignee: fd.get('assignee')?.trim(),
		files: String(fd.get('files') ?? '').split(/\n|,/).map(s => s.trim()).filter(Boolean),
		summary: fd.get('summary')?.trim() || undefined,
		urgency: fd.get('p0') ? 'p0' : 'normal',
		storyPoints: fd.get('storyPoints') || undefined,
		conceptTags: String(fd.get('conceptTags') ?? '').split(',').map(s => s.trim()).filter(Boolean),
		testCommand: fd.get('testCommand')?.trim() || undefined,
		overrides: {},
	};
	const deadline = fd.get('deadline');
	if (deadline) { body.deadline = new Date(deadline).toISOString(); }
	for (const s of $$('.slider.set')) {
		body.overrides[s.dataset.field.split('.')[1]] = Number(s.querySelector('input').value);
	}
	return body;
}

function schedulePreview() {
	clearTimeout(state.previewTimer);
	state.previewTimer = setTimeout(runPreview, 250);
}

async function runPreview() {
	const body = readForm();
	if (!body.title || !body.assignee || body.files.length === 0) {
		$('#preview-body').className = 'empty';
		$('#preview-body').textContent = 'Fill in title, assignee and a file.';
		return;
	}
	const seq = ++state.previewSeq;
	try {
		const p = await api('/api/tickets/preview', { method: 'POST', body });
		if (seq !== state.previewSeq) { return; }
		const rows = [
			['clock', 'Deadline', `${fx(p.inputs.tDead, 1)} d`, Math.min(1, p.inputs.tDead / Math.max(0.1, p.inputs.baselineDays * 2)), p.provenance.deadline],
			['alert', 'Risk', fx(p.inputs.risk), p.inputs.risk, p.provenance.risk],
			['git', 'Familiarity', fx(p.inputs.familiarity), p.inputs.familiarity, p.provenance.familiarity],
			['skill', 'Skill', fx(p.inputs.skill), p.inputs.skill, p.provenance.skill],
			['wallet', 'Budget left', pct(p.inputs.budgetRemaining), p.inputs.budgetRemaining, p.provenance.budgetRemaining],
		];
		$('#preview-body').className = '';
		$('#preview-body').innerHTML = `
			<div class="mode-name">${esc(p.label)}${p.inputs.urgency === 'p0' ? ' <span class="chip warn" style="font-size:12px;vertical-align:middle">P0</span>' : ''}</div>
			${ladder(p.aStar)}
			<div class="signals">${rows.map(([ic, k, v, frac, s]) => `<div class="signal">${icon(ic)}<span>${esc(k)}</span>${meter(frac)}<b>${esc(v)}</b>${s ? src(s) : '<span></span>'}</div>`).join('')}</div>
			<div class="why" title="${esc(p.rationale)}">${esc(p.rationale)}</div>
			<div class="pills">${p.conceptTags.map(t => `<span class="pill">${esc(t)}</span>`).join('') || '<span class="muted">no concepts found</span>'}${p.core.length ? p.core.map(c => `<span class="pill own" title="the engineer writes this at Partial-Medium">${icon('user')} ${esc(c)}</span>`).join('') : ''}<span class="pill">${icon('check')} ${esc(p.testCommand)}</span></div>
			<p class="caption">${p.sawCode ? `${icon('git')} read from the repository` : `${icon('alert')} path only · re-measured on the engineer's machine`}</p>`;
	} catch (error) {
		$('#preview-body').className = 'empty';
		$('#preview-body').textContent = error.message;
	}
}

async function submitTicket(event) {
	event.preventDefault();
	const body = readForm();
	try {
		const { ticket, preview } = await api('/api/tickets', { method: 'POST', body });
		$('#form-msg').textContent = `${ticket.id} assigned to ${ticket.assignee}: expected ${preview.label}.`;
		toast(`${ticket.id} created`);
		$('#ticket-form').reset();
		$$('.slider').forEach(resetSlider);
		await refresh();
	} catch (error) {
		$('#form-msg').textContent = error.message;
	}
}

function resetSlider(s) {
	s.classList.remove('set');
	s.querySelector('output').textContent = { 'overrides.risk': 'inferred', 'overrides.familiarity': 'git', 'overrides.skill': 'track record' }[s.dataset.field];
}

function paintPace(record) {
	const rate = record?.rate ?? 1;
	const pace = paceOf(rate);
	$('#detail-pace-label').textContent = `${PACE_NAME[pace]} · ${rate.toFixed(2)}×`;
	$('#pace-slider').value = String(rate);
	$$('#pace-picks button').forEach(b => b.classList.toggle('on', b.dataset.pace === pace));
	$('#detail-pace-msg').textContent = pace === 'fast'
		? 'Lumi will teach the whole step in one pass. The level stays put.'
		: pace === 'slow'
			? 'Lumi will teach one idea at a time. The level stays put.'
			: 'Lumi keeps the usual steps. The level stays put.';
}

function openTicket(id) {
	const t = state.overview?.tickets.find(x => x.id === id);
	if (!t) {
		return;
	}
	state.openTicket = id;
	$('#detail-id').textContent = `${t.id} · ${t.assignee}`;
	$('#detail-title').textContent = t.title;
	const level = t.startBand ?? t.previewBand;
	$('#detail-meta').textContent = `${t.status.replace('_', ' ')} · ${level ? `level ${level}` : 'not started yet'} · ${t.files.join(', ')}`;
	paintPace(state.paces[id] ?? { rate: 1 });
	$('#ticket-dialog').showModal();
}

async function setPace(id, rate) {
	const saved = await api(`/api/pace/${encodeURIComponent(id)}`, { method: 'PUT', body: { rate } });
	state.paces[id] = saved;
	if (state.openTicket === id) {
		paintPace(saved);
	}
	render();
	toast(`${id} · learning rate ${saved.pace}`);
}

// ----------------------------------------------------------------------------------------- wiring

async function refresh() {
	try {
		const seedParam = state.settings ? `?seed=${state.settings.includeSeed ? 1 : 0}` : '';
		const [overview, engineers, paces] = await Promise.all([api(`/api/manager/overview${seedParam}`), api(`/api/engineers${seedParam}`), api('/api/paces')]);
		state.overview = overview;
		state.engineers = engineers;
		state.paces = paces;
		render();
	} catch (error) {
		console.error(error);
	}
}

async function saveSettings(patch) {
	state.settings = await api('/api/settings', { method: 'PUT', body: patch });
	await refresh();
}

function showTab(tab) {
	state.tab = tab;
	$$('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
	$$('.panel').forEach(p => p.classList.toggle('active', p.dataset.panel === tab));
	history.replaceState(null, '', `#${tab}`);
}

async function init() {
	state.settings = await api('/api/settings').catch(() => null);
	showTab(['overview', 'tickets', 'growth', 'necessity', 'visibility', 'failure'].includes(state.tab) ? state.tab : 'overview');
	$$('.tabs button').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));
	document.addEventListener('click', async e => {
		const t = e.target.closest('[data-goto],[data-engineer],[data-delete],[data-status],[data-seed],[data-show-all],[data-ticket]');
		if (!t) { return; }
		if (t.dataset.delete) {
			if (confirm(`Delete ${t.dataset.delete}?`)) {
				await api(`/api/tickets/${encodeURIComponent(t.dataset.delete)}`, { method: 'DELETE' });
				await refresh();
			}
			return;
		}
		if (t.dataset.ticket) { openTicket(t.dataset.ticket); return; }
		if (t.dataset.goto) { showTab(t.dataset.goto); }
		if (t.dataset.showAll) { state.showAll = true; render(); }
		if (t.dataset.engineer) { state.engineer = t.dataset.engineer; render(); }
		if (t.dataset.status !== undefined && t.closest('#status-filter')) {
			state.status = t.dataset.status;
			$$('#status-filter button').forEach(b => b.classList.toggle('on', b === t));
			render();
		}
		if (t.dataset.seed !== undefined) { await saveSettings({ includeSeed: t.dataset.seed === '1' }); }
	});
	$$('#pace-picks button').forEach(b => b.addEventListener('click', () => {
		if (state.openTicket) { setPace(state.openTicket, PACE_RATE[b.dataset.pace]); }
	}));
	$('#pace-slider').addEventListener('input', () => paintPace({ rate: Number($('#pace-slider').value) }));
	$('#pace-slider').addEventListener('change', () => {
		if (state.openTicket) { setPace(state.openTicket, Number($('#pace-slider').value)); }
	});
	$('#ticket-dialog').addEventListener('close', () => { state.openTicket = null; });
	$('#min-group').addEventListener('change', e => saveSettings({ minGroup: Number(e.target.value) }));

	const form = $('#ticket-form');
	form.addEventListener('input', schedulePreview);
	form.addEventListener('submit', submitTicket);
	for (const s of $$('.slider')) {
		const input = s.querySelector('input');
		input.value = '0.5';
		input.addEventListener('input', () => { s.classList.add('set'); s.querySelector('output').textContent = Number(input.value).toFixed(2); });
		s.querySelector('.clear').addEventListener('click', () => { resetSlider(s); schedulePreview(); });
	}

	const dialog = $('#settings-dialog');
	$('#open-settings').addEventListener('click', () => {
		const s = state.settings;
		const f = $('#settings-form');
		f.team.value = s.team; f.sprintName.value = s.sprint.name; f.lengthDays.value = s.sprint.lengthDays;
		f.learningBudgetHours.value = s.sprint.learningBudgetHours; f.repoPath.value = s.repoPath ?? '';
		f.startedAt.value = new Date(s.sprint.startedAt - new Date(s.sprint.startedAt).getTimezoneOffset() * 60000).toISOString().slice(0, 10);
		dialog.showModal();
	});
	dialog.addEventListener('close', async () => {
		const f = $('#settings-form');
		if (dialog.returnValue === 'save') {
			await saveSettings({
				team: f.team.value, repoPath: f.repoPath.value,
				sprint: { name: f.sprintName.value, lengthDays: Number(f.lengthDays.value), learningBudgetHours: Number(f.learningBudgetHours.value), startedAt: new Date(`${f.startedAt.value}T00:00`).getTime() },
			});
			toast('Settings saved');
		} else if (dialog.returnValue === 'reset' && confirm('Delete all live tickets and events? Seeded history is not affected.')) {
			await api('/api/live/reset', { method: 'POST' });
			await refresh();
			toast('Live data cleared');
		}
	});

	await refresh();
	setInterval(() => { if (!document.hidden) { refresh(); } }, 5000);
}

init();
