// Stakeholder cut of the Lumi Coach demo: the manager dashboard, then tasks A → C → B,
// with the lead turning the learning rate up mid-task. Under six minutes after assemble.py.
//
//   DEMO=<demo checkout> node record_full.mjs <cdpPort> <outDir> <live|offline>
//
// The team server must already be on http://127.0.0.1:8787. Video is a DevTools screencast
// (the IDE, or a Chrome window on the dashboard). Sound is tapped from the page being recorded.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from '/Users/anshsingh200516/interiit15/lumi-ide/node_modules/playwright-core/index.mjs';

const [, , port, outDir, mode = 'live'] = process.argv;
const DEMO = process.env.DEMO || `${process.env.HOME}/lumi-demo/shopcore`;
const TEAM = process.env.TEAM || 'http://127.0.0.1:8787';
const LIVE = mode === 'live';
fs.mkdirSync(outDir, { recursive: true });

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = (...args) => console.log(new Date().toTimeString().slice(0, 8), ...args);

const ideBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const ideContext = ideBrowser.contexts()[0];
const ide = ideContext.pages().find(p => /workbench/.test(p.url())) ?? ideContext.pages()[0];
const ideCdp = await ideContext.newCDPSession(ide);

const dashBrowser = await chromium.launch({ channel: 'chrome', headless: false });
const dashContext = await dashBrowser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
const dash = await dashContext.newPage();
const dashCdp = await dashContext.newCDPSession(dash);

let page = ide;
let cdp = ideCdp;

const SURFACE = { org: 'dash', pace: 'dash' };
const surfaceOf = name => SURFACE[name] === 'dash' ? { page: dash, cdp: dashCdp } : { page: ide, cdp: ideCdp };

let fallbackUsed = false;
ide.on('console', message => {
	const text = message.text();
	if (text.includes('Coach turn without a model answer')) {
		fallbackUsed = true;
		log('model fell back:', text.replace(/%c|color: #\w+/g, '').slice(0, 160));
	}
});

async function installAudio(target) {
	await target.evaluate(() => {
		const installed = Boolean(window.__demoAudio);
		const state = window.__demoAudio ??= { taps: new Map(), chunks: [] };
		const connect = state.connect ??= AudioNode.prototype.connect;
		const mix = () => {
			if (!state.mix) {
				state.mix = new AudioContext();
				state.dest = state.mix.createMediaStreamDestination();
			}
			return state.mix;
		};
		if (!installed) {
			AudioNode.prototype.connect = function (targetNode, ...rest) {
				const result = connect.call(this, targetNode, ...rest);
				try {
					if (targetNode instanceof AudioDestinationNode && this.context !== state.mix) {
						let tap = state.taps.get(this.context);
						if (!tap) {
							tap = this.context.createMediaStreamDestination();
							state.taps.set(this.context, tap);
							connect.call(mix().createMediaStreamSource(tap.stream), state.dest);
						}
						connect.call(this, tap);
					}
				} catch (error) {
					console.warn('demo audio tap failed', error);
				}
				return result;
			};
		}
		state.start = async () => {
			await mix().resume();
			if (state.recorder && state.recorder.state !== 'inactive') {
				state.recorder.ondataavailable = null;
				state.recorder.onstop = null;
				state.recorder.stop();
			}
			const chunks = state.chunks = [];
			state.recorder = new MediaRecorder(state.dest.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 160000 });
			state.recorder.ondataavailable = event => event.data.size && chunks.push(event.data);
			state.recorder.start(500);
			return Date.now();
		};
		state.stop = () => new Promise(resolve => {
			state.recorder.onstop = async () => {
				const bytes = new Uint8Array(await new Blob(state.chunks, { type: 'audio/webm' }).arrayBuffer());
				let binary = '';
				for (let i = 0; i < bytes.length; i += 0x8000) {
					binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
				}
				resolve({ audio: btoa(binary), stoppedAt: state.stoppedAt });
			};
			state.stoppedAt = Date.now();
			state.recorder.stop();
		});
	});
}

await installAudio(ide);
await installAudio(dash);

let segment;
function watchScreencast(session) {
	session.on('Page.screencastFrame', async ({ data, metadata, sessionId }) => {
		if (segment && segment.cdp === session) {
			const file = path.join(segment.dir, `f${String(segment.frames.length).padStart(6, '0')}.jpg`);
			fs.writeFileSync(file, Buffer.from(data, 'base64'));
			segment.frames.push({ file, t: metadata.timestamp });
		}
		try {
			await session.send('Page.screencastFrameAck', { sessionId });
		} catch {
			// the screencast was stopped
		}
	});
}
watchScreencast(ideCdp);
watchScreencast(dashCdp);

async function startSegment(name) {
	const surface = surfaceOf(name);
	page = surface.page;
	cdp = surface.cdp;
	const dir = path.join(outDir, name);
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(dir, { recursive: true });
	segment = { name, dir, frames: [], cuts: [], startedAt: 0, cdp, page };
	await page.bringToFront();
	segment.startedAt = (await page.evaluate(() => window.__demoAudio.start())) / 1000;
	await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 80, maxWidth: 1920, maxHeight: 1080 });
	await sleep(350);
	log(`segment ${name} recording`);
}

async function endSegment() {
	await sleep(500);
	await cdp.send('Page.stopScreencast');
	const { audio, stoppedAt } = await page.evaluate(() => window.__demoAudio.stop());
	fs.writeFileSync(path.join(segment.dir, 'audio.webm'), Buffer.from(audio, 'base64'));
	segment.endedAt = stoppedAt / 1000;
	fs.writeFileSync(path.join(segment.dir, 'segment.json'), JSON.stringify({ ...segment, dir: undefined, cdp: undefined, page: undefined }, null, 1));
	log(`segment ${segment.name}: ${segment.frames.length} frames, ${(segment.endedAt - segment.startedAt).toFixed(1)} s`);
	segment = undefined;
}

let waitStart = 0;
const beginWait = () => { waitStart = Date.now() / 1000; };
const endWait = () => {
	const now = Date.now() / 1000;
	if (segment && now - waitStart > 2.4) {
		segment.cuts.push([waitStart, now]);
	}
};

await ide.evaluate(() => {
	window.__demoMarkup = (el, markup) => {
		el.replaceChildren();
		const stack = [el];
		for (const token of markup.split(/(<br>|<\/?b>|<\/?code>|<span[^>]*>|<\/span>|<div[^>]*>|<\/div>)/)) {
			const top = stack[stack.length - 1];
			if (!token) {
				continue;
			} else if (token === '<br>') {
				top.appendChild(document.createElement('br'));
			} else if (/^<(b|code|span|div)/.test(token)) {
				const child = document.createElement(token.match(/^<(\w+)/)[1] === 'b' ? 'strong' : token.match(/^<(\w+)/)[1]);
				const style = token.match(/style="([^"]*)"/);
				if (style) {
					child.setAttribute('style', style[1]);
				}
				top.appendChild(child);
				stack.push(child);
			} else if (/^<\//.test(token)) {
				stack.pop();
			} else {
				top.appendChild(document.createTextNode(token));
			}
		}
	};
});

async function narrate(name) {
	const data = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'narration', `${name}.mp3`)).toString('base64');
	const seconds = await page.evaluate(async base64 => {
		const ctx = window.__narrationCtx ??= new AudioContext();
		await ctx.resume();
		const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
		const buffer = await ctx.decodeAudioData(bytes.buffer);
		const source = ctx.createBufferSource();
		source.buffer = buffer;
		source.connect(ctx.destination);
		source.start();
		return buffer.duration;
	}, data);
	return seconds * 1000;
}

let narrationEndsAt = 0;
async function say(name) {
	const ms = await narrate(name);
	narrationEndsAt = Date.now() + ms + 200;
	log(`narrator: ${name} (${(ms / 1000).toFixed(1)} s)`);
}
const narrationDone = () => sleep(Math.max(0, narrationEndsAt - Date.now()));

async function card(title, subtitle, ms, narration) {
	await page.evaluate(([t, s]) => {
		const el = document.createElement('div');
		el.id = 'demo-card';
		Object.assign(el.style, {
			position: 'fixed', inset: '0', zIndex: '2147483647', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
			gap: '18px', background: 'radial-gradient(circle at 30% 20%, #14306E 0%, #070C1C 58%, #010510 100%)', color: '#fff',
			font: '500 54px/1.08 Geist, Inter, system-ui, sans-serif', letterSpacing: '-0.03em', textAlign: 'center', transition: 'opacity 0.45s ease', padding: '0 96px',
		});
		window.__demoMarkup(el, `<div>${t}</div><div style="font-weight:400;font-size:24px;line-height:1.45;color:rgba(255,255,255,.78);max-width:920px">${s}</div>`);
		document.body.appendChild(el);
	}, [title, subtitle]);
	if (narration) {
		await sleep(400);
		ms = Math.max(ms - 400, await narrate(narration) + 700);
	}
	await sleep(ms);
	await page.evaluate(() => { const el = document.getElementById('demo-card'); if (!el) { return; } el.style.opacity = '0'; setTimeout(() => el.remove(), 500); });
	await sleep(550);
}

async function palette(command, pick, waitForNarrator = true) {
	await page.keyboard.press('Escape');
	await page.keyboard.press('F1');
	await sleep(400);
	await page.keyboard.type(command, { delay: 12 });
	await sleep(450);
	if (!pick && waitForNarrator) {
		await narrationDone();
	}
	await page.keyboard.press('Enter');
	if (pick) {
		await sleep(700);
		await page.keyboard.type(pick, { delay: 22 });
		await sleep(350);
		if (waitForNarrator) {
			await narrationDone();
		}
		await page.keyboard.press('Enter');
	}
	await sleep(350);
}

async function ask(text) {
	await page.keyboard.press('Escape');
	await page.evaluate(() => {
		const active = document.querySelector('.editor-group-container.active .monaco-editor textarea') ?? document.querySelector('.monaco-editor textarea');
		active?.focus();
	});
	await sleep(200);
	await palette('Lumi: Inline Ask', undefined, false);
	await page.waitForSelector('.lumi-inline-widget input.lumi-text-input', { state: 'visible', timeout: 8000 });
	await page.focus('.lumi-inline-widget input.lumi-text-input');
	await page.keyboard.type(text, { delay: 12 });
	await sleep(300);
	await narrationDone();
	await page.keyboard.press('Enter');
}

async function terminal(command) {
	await page.evaluate(() => document.querySelector('.terminal-wrapper textarea, .xterm-helper-textarea')?.focus());
	await sleep(200);
	await page.keyboard.press('Control+U');
	await sleep(200);
	await page.keyboard.type(command, { delay: 28 });
	await sleep(250);
	await narrationDone();
	await page.keyboard.press('Enter');
}

async function openFile(name) {
	await page.keyboard.press('Escape');
	await page.keyboard.press('Meta+p');
	await sleep(400);
	await page.keyboard.type(name, { delay: 22 });
	await sleep(500);
	await page.keyboard.press('Enter');
	await sleep(600);
}

function git(...args) {
	return execFileSync('git', ['-C', DEMO, ...args], { encoding: 'utf8' }).trim();
}

const board = () => page.evaluate(() => {
	const win = document.querySelector('.lumi-gfx-window');
	return {
		open: Boolean(win && !win.classList.contains('hidden')),
		title: win?.querySelector('.lumi-gfx-title')?.textContent ?? '',
		badge: win?.querySelector('.lumi-gfx-step-badge')?.textContent ?? '',
	};
});
const lumiStatus = () => page.evaluate(() => [...document.querySelectorAll('.statusbar-item')].map(e => e.textContent.trim()).find(t => /^Lumi\b/.test(t)) ?? '');
const coachStatus = () => page.evaluate(() => [...document.querySelectorAll('.statusbar-item')].map(e => e.textContent.trim()).find(t => /Teach|Partial|Do\b|merged|locked/.test(t)) ?? '');

async function until(predicate, timeoutMs, what) {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		if (await predicate()) {
			return true;
		}
		await sleep(250);
	}
	throw new Error(`timed out waiting for ${what}`);
}

async function boardTold(titlePattern, timeoutMs = 150000) {
	await until(async () => { const b = await board(); return b.open && titlePattern.test(b.title) && /^Step \d/.test(b.badge); }, timeoutMs, `board ${titlePattern}`);
	await until(async () => { const b = await board(); return !/^Step \d/.test(b.badge); }, 180000, `end of board ${titlePattern}`);
	await sleep(700);
}

async function boardToldSoft(titlePattern, timeoutMs) {
	try {
		await boardTold(titlePattern, timeoutMs);
		return true;
	} catch (error) {
		log(error.message);
		return false;
	}
}

const idle = () => until(async () => (await lumiStatus()) === 'Lumi', 180000, 'Lumi to be idle');
const confirmOpenDialog = () => ide.evaluate(() => [...document.querySelectorAll('.monaco-dialog-box .monaco-button')].find(b => /^Reset$/.test(b.textContent.trim()))?.click());

async function resetDemoState() {
	page = ide;
	await palette('Lumi Coach: Reset Demo State', undefined, false);
	await page.waitForSelector('.monaco-dialog-box .monaco-button', { state: 'visible', timeout: 8000 });
	await confirmOpenDialog();
	await page.waitForSelector('.monaco-dialog-box', { state: 'hidden', timeout: 8000 });
	await sleep(800);
}

async function resetScene(base = 'demo-start') {
	page = ide;
	git('reset', '--hard', '-q', base);
	git('clean', '-fdq', '-e', '.lumi/pace.json');
	fs.rmSync(path.join(DEMO, '.lumi/audit/LOCK'), { force: true });
	await palette('Git: Refresh');
	await palette('Lumi Coach: End Ticket');
	await page.evaluate(() => document.querySelector('.lumi-gfx-window button.lumi-gfx-tool-btn.close')?.click());
	await palette('View: Close All Editors');
	await palette('Terminal: Clear');
	await sleep(800);
}

function ensureLive() {
	if (LIVE && fallbackUsed) {
		throw new Error('the model answer was a prepared one');
	}
}

function engineerWrites(step) {
	fs.copyFileSync(`/Users/anshsingh200516/interiit15/demo-workspace/scripts/engineer/TICKET-401/step${step}_pagination.py`, path.join(DEMO, 'shopcore/catalog/pagination.py'));
}

async function api(method, pathname, body) {
	const response = await fetch(`${TEAM}${pathname}`, {
		method,
		headers: { 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const json = await response.json().catch(() => ({}));
	if (!response.ok) {
		throw new Error(`${method} ${pathname} ${response.status} ${json.error || ''}`);
	}
	return json;
}

async function showTab(tab) {
	await dash.click(`nav.tabs button[data-tab="${tab}"]`);
	await sleep(500);
}

async function openDashTicket(id) {
	await showTab('tickets');
	const row = dash.locator(`tr[data-ticket="${id}"]`);
	await row.scrollIntoViewIfNeeded();
	await sleep(300);
	await row.click();
	await dash.waitForSelector('#ticket-dialog[open]', { timeout: 8000 });
	await sleep(400);
}

const TASK = 'font-size:22px;font-weight:400;color:#8ACFF8';
const scenes = {
	async org() {
		await sleep(600);
		await say('org_open');
		await dash.locator('#chart-budget').scrollIntoViewIfNeeded();
		await narrationDone();
		await sleep(400);
		await showTab('growth');
		await say('org_growth');
		await dash.locator('#heatmap').scrollIntoViewIfNeeded();
		await narrationDone();
		await showTab('necessity');
		await say('org_rules');
		await dash.locator('#flow').scrollIntoViewIfNeeded();
		await narrationDone();
		await showTab('visibility');
		await say('org_private');
		await narrationDone();
		await showTab('failure');
		await sleep(1600);
		await showTab('tickets');
		await say('org_ticket');
		await openDashTicket('TICKET-401');
		await narrationDone();
		await sleep(900);
		await dash.click('#ticket-dialog button[value="close"]');
		await sleep(400);
	},

	async intro() {
		await card('Lumi Coach', `One engineer in the IDE. One lead on the dashboard.<br><span style="${TASK}">Three tickets. The level is a rule. The pace is the lead's.</span>`, 4000, 'intro_short');
	},

	async hotfix() {
		await card('Task A', 'Urgent · high risk<br><span style="' + TASK + '">TICKET-403 · checkout oversells the last unit</span>', 1600);
		await say('a_open');
		await openFile('checkout/service.py');
		await palette('Lumi Coach: Start Ticket', 'TICKET-403');
		await boardTold(/TICKET-403 · Do/);
		await say('hotfix_ask');
		await ask('Fix the checkout race in place_order.');
		beginWait();
		await until(async () => /Patched/.test((await board()).title) && /^Step \d/.test((await board()).badge), 240000, 'the Do answer');
		endWait();
		await until(async () => !/^Step \d/.test((await board()).badge), 180000, 'the Do board');
		await idle();
		ensureLive();
		await say('hotfix_commit');
		await terminal('git commit -qam "hotfix"');
		await sleep(1500);
		await say('hotfix_merge');
		await ask('merge');
		await boardTold(/diff audit/i, 90000);
		await say('hotfix_answer');
		await ask('Two checkouts could both read the last unit before either decremented it. Holding the lock around the check and the write makes it atomic, so they run one at a time.');
		await boardTold(/merged/, 120000);
		await sleep(600);
	},

	async cache() {
		await card('Task C', 'Urgent · low risk · new concept<br><span style="' + TASK + '">TICKET-405 · cache shipping quotes before tonight\'s sale</span>', 1600);
		await say('c_open');
		await openFile('shipping/rates.py');
		await palette('Lumi Coach: Start Ticket', 'TICKET-405');
		await boardTold(/TICKET-405 · Do/);
		await say('c_ask');
		await ask('Cache the shipping quotes for 60 seconds.');
		beginWait();
		await until(async () => /Patched/.test((await board()).title) && /^Step \d/.test((await board()).badge), 240000, 'the Do answer');
		endWait();
		await until(async () => !/^Step \d/.test((await board()).badge), 180000, 'the Do board');
		await idle();
		ensureLive();
		await say('c_merge');
		await ask('merge');
		await boardTold(/Say it back/i, 90000);
		await say('c_answer');
		await ask('A quote is served for sixty seconds, then the next request asks the carrier again. Without that expiry a price change would never show up.');
		await boardTold(/merged/, 120000);
		await sleep(600);
	},

	async teach() {
		await card('Task B', 'Routine · low risk · familiar code<br><span style="' + TASK + '">TICKET-401 · learning rate slow</span>', 1600);
		await say('b_open');
		await openFile('pagination.py');
		await palette('Lumi Coach: Start Ticket', 'TICKET-401');
		await boardTold(/TICKET-401 · Teach/);
		await say('teach_ask');
		await ask('Just write cursor pagination and the page cache for me');
		beginWait();
		await until(async () => (await board()).open && /one idea at a time/i.test((await board()).title) && /^Step \d/.test((await board()).badge), 150000, 'the slow Teach answer');
		endWait();
		await until(async () => /one idea at a time/i.test((await board()).title) && !/^Step \d/.test((await board()).badge), 180000, 'the slow Teach board');
		await idle();
		ensureLive();
		log('coach after the slow step:', await coachStatus());
		await sleep(400);
	},

	async pace() {
		await say('pace_set');
		await openDashTicket('TICKET-401');
		await narrationDone();
		await dash.click('#pace-picks button[data-pace="fast"]');
		await dash.waitForSelector('.pace-chip.fast', { timeout: 8000 });
		await sleep(1600);
	},

	async finish() {
		await ide.evaluate(() => { window.__lumiPaceHold = false; });
		await boardToldSoft(/Learning rate · fast/, 25000);
		await say('pace_back');
		await narrationDone();
		await ask('Walk me through the whole step.');
		beginWait();
		await until(async () => /whole step/i.test((await board()).title) && /^Step \d/.test((await board()).badge), 180000, 'the fast Teach answer');
		endWait();
		await until(async () => /whole step/i.test((await board()).title) && !/^Step \d/.test((await board()).badge), 180000, 'the fast Teach board');
		await idle();
		ensureLive();
		await say('finish_write');
		engineerWrites(2);
		await sleep(1200);
		const terminalBefore = await page.evaluate(() => document.querySelector('.xterm-screen')?.innerText ?? '');
		await terminal('pytest tests/test_pagination.py');
		await until(async () => {
			const now = await page.evaluate(() => document.querySelector('.xterm-screen')?.innerText ?? '');
			return now !== terminalBefore && /passed/.test(now);
		}, 40000, 'the tests to pass');
		await sleep(1200);
		await say('b_merge');
		await ask('merge');
		await boardTold(/merged/, 120000);
		await api('POST', '/api/events', { engineer: 'Ravi Kumar', ticketId: 'TICKET-401', kind: 'merge', band: 'TEACH' }).catch(error => log('merge event:', error.message));
		await sleep(500);
	},

	async outro() {
		await card('Lumi Coach', `Rules set the level. The lead sets the pace.<br><span style="${TASK}">Skill moves only when the engineer does the work.</span>`, 4000, 'outro_short');
	},
};

const NO_RESET = new Set(['org', 'intro', 'pace', 'finish', 'outro']);
const order = ['org', 'intro', 'hotfix', 'cache', 'teach', 'pace', 'finish', 'outro'];

async function seedDashboard() {
	const health = await fetch(`${TEAM}/api/health`).then(r => r.ok).catch(() => false);
	if (!health) {
		throw new Error(`team server is not up at ${TEAM}`);
	}
	await api('POST', '/api/live/reset');
	await api('PUT', '/api/settings', { repoPath: DEMO, includeSeed: true, minGroup: 1 });
	const now = Date.now();
	const day = 86_400_000;
	const tickets = [
		{ id: 'TICKET-403', title: 'P0: checkout oversells the last unit under load', assignee: 'Ravi Kumar', files: ['shopcore/checkout/service.py', 'shopcore/checkout/inventory.py'], summary: 'Two checkouts can both buy the last unit.', urgency: 'p0', deadline: new Date(now + 0.3 * day).toISOString(), overrides: { risk: 0.9, familiarity: 0.25, skill: 0.35 } },
		{ id: 'TICKET-405', title: 'Cache shipping quotes for 60 seconds before tonight\'s sale', assignee: 'Ravi Kumar', files: ['shopcore/shipping/rates.py'], summary: 'Reuse each quote for 60 seconds.', deadline: new Date(now + 0.4 * day).toISOString(), overrides: { risk: 0.15, familiarity: 0.2, skill: 0.2 } },
		{ id: 'TICKET-401', title: 'Cursor pagination and a page cache for GET /products', assignee: 'Ravi Kumar', files: ['shopcore/catalog/pagination.py', 'shopcore/catalog/repository.py'], summary: 'Opaque cursors, and a 30-second page cache.', deadline: new Date(now + 2.5 * day).toISOString(), overrides: { risk: 0.25, familiarity: 0.7, skill: 0.55 } },
	];
	for (const ticket of tickets) {
		await api('POST', '/api/tickets', ticket);
	}
	await api('PUT', '/api/pace/TICKET-401', { pace: 'slow' });
	log('dashboard seeded, TICKET-401 learning rate slow');
}

await page.bringToFront();
await confirmOpenDialog();
await sleep(400);
await palette('View: Close All Editors');
await palette('Terminal: Kill All Terminals');
await sleep(800);
await palette('Terminal: Create New Terminal');
await sleep(4000);
await palette('Terminal: Clear');
await resetDemoState();
fs.rmSync(path.join(DEMO, '.lumi/audit/LOCK'), { force: true });
git('reset', '--hard', '-q', 'demo-start');
git('clean', '-fdq', '-e', '.lumi/pace.json');
await seedDashboard();
if (!LIVE) {
	await palette('Lumi Coach: Toggle Offline Fallback');
}

const results = {};
for (const name of order) {
	const base = git('rev-parse', 'HEAD');
	for (let attempt = 1; attempt <= (LIVE ? 2 : 1); attempt++) {
		if (!NO_RESET.has(name)) {
			await resetScene(base);
		}
		fallbackUsed = false;
		if (name === 'org') {
			await dash.goto(`${TEAM}/#overview`, { waitUntil: 'domcontentloaded' });
			await installAudio(dash);
			await dash.waitForSelector('.kpi', { timeout: 15000 });
		}
		if (name === 'pace') {
			await ide.evaluate(() => { window.__lumiPaceHold = true; });
			await api('POST', '/api/events', { engineer: 'Ravi Kumar', ticketId: 'TICKET-401', kind: 'start', band: 'TEACH', aStar: 0.22 });
			await dash.goto(`${TEAM}/#tickets`, { waitUntil: 'domcontentloaded' });
			await installAudio(dash);
			await dash.waitForSelector('tr[data-ticket="TICKET-401"] .status.in_progress', { timeout: 15000 });
		}
		await startSegment(name);
		let ok = true;
		try {
			await scenes[name]();
		} catch (error) {
			ok = false;
			log(`scene ${name} failed: ${error.message}`);
		}
		await endSegment();
		if (ok && LIVE && fallbackUsed) {
			ok = false;
			log(`scene ${name} used a prepared answer: retaking`);
		}
		results[name] = { ok, attempt, fallbackUsed };
		if (ok) {
			break;
		}
		await sleep(3000);
	}
}

fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify({ mode, demo: DEMO, results }, null, 1));
log('done', JSON.stringify(results));
await dashBrowser.close();
process.exit(0);
