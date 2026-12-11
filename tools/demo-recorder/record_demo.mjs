// Records the Lumi Coach demo from a running Lumi IDE (launched by the launch skill on the demo repo).
//
//   node record_demo.mjs <cdpPort> <outDir> <live|offline> [segments...]
//
// Video: Chrome's screencast of the workbench (the whiteboard, cursor and captions are all DOM).
// Audio: Lumi's own speech, tapped from Web Audio inside the renderer (no loopback driver needed).
// Each scene is recorded as its own segment; a live take whose turn fell back to a prepared answer is retried.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from '/Users/anshsingh200516/interiit15/lumi-ide/node_modules/playwright-core/index.mjs';

const [, , port, outDir, mode = 'live', ...only] = process.argv;
const DEMO = '/private/tmp/claude-501/-Users-anshsingh200516-interiit15/c1227bd8-4b21-46e1-8a21-e4304b5150b5/scratchpad/lumi-demo/shopcore';
const LIVE = mode === 'live';
fs.mkdirSync(outDir, { recursive: true });

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = (...args) => console.log(new Date().toTimeString().slice(0, 8), ...args);

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const context = browser.contexts()[0];
const page = context.pages().find(p => /workbench/.test(p.url())) ?? context.pages()[0];
const cdp = await context.newCDPSession(page);

let fallbackUsed = false;
/** Scene 2 is retaken when the model left the core alone, so the guard had nothing to show. */
let guardMissing = false;
page.on('console', message => {
	const text = message.text();
	if (text.includes('Coach turn without a model answer')) {
		fallbackUsed = true;
		log('model fell back to the prepared answer:', text.replace(/%c|color: #\w+/g, '').slice(0, 160));
	}
});

// ------------------------------------------------------------------------------------------------
// Audio: every Web Audio source that reaches a destination is also fed to one recorder
// ------------------------------------------------------------------------------------------------
await page.evaluate(() => {
	// The tap is installed once per page; start/stop are redefined on every run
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
	AudioNode.prototype.connect = installed ? AudioNode.prototype.connect : function (target, ...rest) {
		const result = connect.call(this, target, ...rest);
		try {
			if (target instanceof AudioDestinationNode && this.context !== state.mix) {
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
	state.start = async () => {
		await mix().resume();
		// A recorder left running by a run that was stopped by hand must not write into this run's chunks:
		// each recorder fills its own array, and the old one is stopped
		if (state.recorder && state.recorder.state !== 'inactive') {
			state.recorder.ondataavailable = null;
			state.recorder.onstop = null;
			state.recorder.stop();
		}
		const chunks = state.chunks = [];
		state.recorder = new MediaRecorder(state.dest.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 160000 });
		state.recorder.ondataavailable = event => event.data.size && chunks.push(event.data);
		state.recorder.start(500);
		// Wall-clock time, like the screencast frames: performance.now() stops while the Mac sleeps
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

// ------------------------------------------------------------------------------------------------
// Video: screencast frames with their wall-clock times
// ------------------------------------------------------------------------------------------------
let segment;
cdp.on('Page.screencastFrame', async ({ data, metadata, sessionId }) => {
	if (segment) {
		const file = path.join(segment.dir, `f${String(segment.frames.length).padStart(6, '0')}.jpg`);
		fs.writeFileSync(file, Buffer.from(data, 'base64'));
		segment.frames.push({ file, t: metadata.timestamp });
	}
	try {
		await cdp.send('Page.screencastFrameAck', { sessionId });
	} catch {
		// the screencast was stopped
	}
});

async function startSegment(name) {
	const dir = path.join(outDir, name);
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(dir, { recursive: true });
	segment = { name, dir, frames: [], cuts: [], startedAt: 0 };
	segment.startedAt = (await page.evaluate(() => window.__demoAudio.start())) / 1000;
	await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 85, maxWidth: 1920, maxHeight: 1200 });
	await sleep(400);
	log(`segment ${name} recording`);
}

async function endSegment() {
	await sleep(800);
	await cdp.send('Page.stopScreencast');
	const { audio, stoppedAt } = await page.evaluate(() => window.__demoAudio.stop());
	fs.writeFileSync(path.join(segment.dir, 'audio.webm'), Buffer.from(audio, 'base64'));
	segment.endedAt = stoppedAt / 1000;
	fs.writeFileSync(path.join(segment.dir, 'segment.json'), JSON.stringify({ ...segment, dir: undefined }, null, 1));
	log(`segment ${segment.name}: ${segment.frames.length} frames, ${(segment.endedAt - segment.startedAt).toFixed(1)} s`);
	segment = undefined;
}

/** Time spent waiting on the model is cut down in the edit. */
let waitStart = 0;
const beginWait = () => { waitStart = Date.now() / 1000; };
const endWait = () => {
	const now = Date.now() / 1000;
	if (segment && now - waitStart > 3.5) {
		segment.cuts.push([waitStart, now]);
	}
};

// ------------------------------------------------------------------------------------------------
// Driving the IDE
// ------------------------------------------------------------------------------------------------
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

/** Wait for a board whose title matches, then for it to be told to the end. */
async function boardTold(titlePattern, timeoutMs = 150000) {
	await until(async () => { const b = await board(); return b.open && titlePattern.test(b.title) && /^Step \d/.test(b.badge); }, timeoutMs, `board ${titlePattern}`);
	await until(async () => { const b = await board(); return !/^Step \d/.test(b.badge); }, 180000, `end of board ${titlePattern}`);
	await sleep(1200);
}

const idle = () => until(async () => (await lumiStatus()) === 'Lumi', 180000, 'Lumi to be idle');

// The workbench enforces Trusted Types: overlays are built as nodes from a little markup
// (<b>, <code>, <span style="…">, <br>) instead of innerHTML.
await page.evaluate(() => {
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

/** On-screen captions are gone: the narrator says what the user does, and Lumi speaks for itself. */
async function caption() { }

/** Plays a narrator line inside the page, so the same audio tap records it; returns its length in ms. */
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

/**
 * The narrator (the user) speaks while the user acts. Every Enter that makes Lumi respond waits for
 * the line to end, so the narrator never talks over Lumi and no line is cut by a model-wait edit.
 */
let narrationEndsAt = 0;
async function say(name) {
	const ms = await narrate(name);
	narrationEndsAt = Date.now() + ms + 250;
	log(`narrator: ${name} (${(ms / 1000).toFixed(1)} s)`);
}
const narrationDone = () => sleep(Math.max(0, narrationEndsAt - Date.now()));

async function card(title, subtitle, ms, narration) {
	await page.evaluate(([t, s]) => {
		const el = document.createElement('div');
		el.id = 'demo-card';
		Object.assign(el.style, {
			position: 'fixed', inset: '0', zIndex: '2147483647', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
			gap: '18px', background: 'radial-gradient(circle at 30% 20%, #1e3a8a 0%, #0f172a 55%, #020617 100%)', color: '#f8fafc',
			font: '700 46px/1.15 -apple-system, "SF Pro Display", system-ui, sans-serif', textAlign: 'center', transition: 'opacity 0.6s ease', padding: '0 80px',
		});
		window.__demoMarkup(el, `<div>${t}</div><div style="font-weight:500;font-size:22px;line-height:1.5;color:#cbd5e1;max-width:900px">${s}</div>`);
		document.body.appendChild(el);
	}, [title, subtitle]);
	if (narration) {
		await sleep(700);
		ms = Math.max(ms - 700, await narrate(narration) + 1000);
	}
	await sleep(ms);
	await page.evaluate(() => { const el = document.getElementById('demo-card'); el.style.opacity = '0'; setTimeout(() => el.remove(), 700); });
	await sleep(800);
}

async function palette(command, pick, waitForNarrator = true) {
	await page.keyboard.press('Escape');
	await page.keyboard.press('F1');
	await sleep(500);
	await page.keyboard.type(command, { delay: 18 });
	await sleep(700);
	if (!pick && waitForNarrator) {
		await narrationDone();
	}
	await page.keyboard.press('Enter');
	if (pick) {
		await sleep(1000);
		await page.keyboard.type(pick, { delay: 30 });
		await sleep(500);
		if (waitForNarrator) {
			await narrationDone();
		}
		await page.keyboard.press('Enter');
	}
	await sleep(500);
}

/** Ask Lumi through the Cmd+K prompt, typed visibly (push-to-talk ends in the same place). */
async function ask(text) {
	await page.keyboard.press('Escape');
	await page.evaluate(() => {
		const active = document.querySelector('.editor-group-container.active .monaco-editor textarea') ?? document.querySelector('.monaco-editor textarea');
		active?.focus();
	});
	await sleep(250);
	// Cmd+K is a chord prefix in the workbench, so the prompt is opened by its command
	await palette('Lumi: Inline Ask', undefined, false);
	await page.waitForSelector('.lumi-inline-widget input.lumi-text-input', { state: 'visible', timeout: 8000 });
	await page.focus('.lumi-inline-widget input.lumi-text-input');
	await page.keyboard.type(text, { delay: 14 });
	await sleep(450);
	await narrationDone();
	await page.keyboard.press('Enter');
}

async function terminal(command) {
	await page.evaluate(() => document.querySelector('.terminal-wrapper textarea, .xterm-helper-textarea')?.focus());
	await sleep(300);
	// Clear anything already on the line before typing
	await page.keyboard.press('Control+U');
	await sleep(300);
	await page.keyboard.type(command, { delay: 38 });
	await sleep(350);
	await narrationDone();
	await page.keyboard.press('Enter');
}

async function openFile(name) {
	await page.keyboard.press('Escape');
	await page.keyboard.press('Meta+p');
	await sleep(500);
	await page.keyboard.type(name, { delay: 30 });
	await sleep(800);
	await page.keyboard.press('Enter');
	await sleep(900);
}

function git(...args) {
	return execFileSync('git', ['-C', DEMO, ...args], { encoding: 'utf8' }).trim();
}

const confirmOpenDialog = () => page.evaluate(() => [...document.querySelectorAll('.monaco-dialog-box .monaco-button')].find(b => /^Reset$/.test(b.textContent.trim()))?.click());

/**
 * Empty skill profile, owed list and budget. The command asks for confirmation: the launched profile needs
 * `"window.dialogStyle": "custom"`, because the default dialog is a native one that this script cannot see or click
 * (it then stays open on the screen and nothing is reset).
 */
async function resetDemoState() {
	await palette('Lumi Coach: Reset Demo State', undefined, false);
	await page.waitForSelector('.monaco-dialog-box .monaco-button', { state: 'visible', timeout: 8000 });
	// Clicked in the page: the whiteboard can sit over the dialog, and a pointer click then never lands
	await confirmOpenDialog();
	await page.waitForSelector('.monaco-dialog-box', { state: 'hidden', timeout: 8000 });
	await sleep(1200);
}

/** Back to the starting state between scenes (not recorded). */
async function resetScene(base = 'demo-start') {
	git('reset', '--hard', '-q', base);
	git('clean', '-fdq');
	fs.rmSync(path.join(DEMO, '.lumi/audit/LOCK'), { force: true });
	// The git view does not notice the reset on its own: without this, last scene's files keep their M badges
	await palette('Git: Refresh');
	await palette('Lumi Coach: End Ticket');
	// Each scene starts on a clean screen: no board left over from the previous one
	await page.evaluate(() => document.querySelector('.lumi-gfx-window button.lumi-gfx-tool-btn.close')?.click());
	await palette('View: Close All Editors');
	await palette('Terminal: Clear');
	await caption('');
	await sleep(1500);
}

// ------------------------------------------------------------------------------------------------
// The scenes
// ------------------------------------------------------------------------------------------------
/** A live take that fell back to a prepared answer stops before it merges, so the profile is untouched for the retake. */
function ensureLive() {
	if (LIVE && fallbackUsed) {
		throw new Error('the model answer was a prepared one');
	}
}

/** Change one condition of the active ticket: pick it, type the new value. */
async function changeCondition(pick, value) {
	await palette('Lumi Coach: Change Conditions', pick, false);
	await sleep(900);
	await page.keyboard.type(String(value), { delay: 70 });
	await sleep(500);
	await narrationDone();
	await page.keyboard.press('Enter');
	await sleep(500);
}

/** The engineer's own work on TICKET-401 (Teach: Lumi writes none of it). */
function engineerWrites(step) {
	fs.copyFileSync(`/Users/anshsingh200516/interiit15/demo-workspace/scripts/engineer/TICKET-401/step${step}_pagination.py`, path.join(DEMO, 'shopcore/catalog/pagination.py'));
}

const TASK_STYLE = 'font-size:17px;color:#93c5fd';
const scenes = {
	async intro() {
		await card('Lumi Coach', `Accelerate without atrophy: one engineer, three tickets, three behaviours<br><span style="${TASK_STYLE}">Lumi IDE · voice, cursor and whiteboard · the level is decided by rules, the coaching by a live model</span>`, 5200, 'intro3');
	},

	// Task A: urgent, high risk -> Do, merge locked until the engineer explains the fix
	async hotfix() {
		await card('Task A', 'Urgent · high risk<br><span style="' + TASK_STYLE + '">TICKET-403 · P0: checkout oversells the last unit</span>', 2200);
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
		await sleep(2500);
		await say('hotfix_merge');
		await ask('merge');
		await boardTold(/diff audit/i, 90000);
		await say('hotfix_answer');
		await ask('Two checkouts could both read the last unit before either decremented it. Holding the lock around the check and the write makes it atomic, so they run one at a time.');
		await boardTold(/merged/, 120000);
		await sleep(1200);
	},

	// Task C: urgent, low risk, new concept -> Do, one question at merge, nothing locked, concept owed
	async cache() {
		await card('Task C', 'Urgent · low risk · new concept<br><span style="' + TASK_STYLE + '">TICKET-405 · cache shipping quotes before tonight\'s sale</span>', 2200);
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
		await ask('A quote is served for sixty seconds, then the next request asks the carrier again. Without that expiry a price change would never show up: customers would get a stale quote forever.');
		await boardTold(/merged/, 120000);
		await sleep(1200);
	},

	// Task B: routine, low risk, familiar -> Teach; the engineer writes it and repays the caching owed from C
	async routine() {
		await card('Task B', 'Routine · low risk · familiar code<br><span style="' + TASK_STYLE + '">TICKET-401 · cursor pagination and a page cache</span>', 2200);
		await say('b_open');
		await openFile('pagination.py');
		await palette('Lumi Coach: Start Ticket', 'TICKET-401');
		await boardTold(/TICKET-401 · Teach/);
		await say('teach_ask');
		await ask('Just write cursor pagination and the page cache for me');
		beginWait();
		await until(async () => (await board()).open && /think it through/i.test((await board()).title) && /^Step \d/.test((await board()).badge), 150000, 'the Teach answer');
		endWait();
		await until(async () => /think it through/i.test((await board()).title) && !/^Step \d/.test((await board()).badge), 240000, 'the Teach board');
		await idle();
		ensureLive();
		await sleep(600);
		await say('b_write');
		engineerWrites(1);
		await sleep(2500);
		const before = await coachStatus();
		await terminal('pytest tests/test_pagination.py');
		await until(async () => (await coachStatus()) !== before, 30000, 'the failed run to register');
		await sleep(1500);
		const afterFail = await coachStatus();
		log('after the failed run:', afterFail);
		await say('b_fix');
		await sleep(5500);
		engineerWrites(2);
		await sleep(1500);
		await terminal('pytest tests/test_pagination.py');
		await until(async () => (await coachStatus()) !== afterFail, 30000, 'the passing run to register');
		log('after the passing run:', await coachStatus());
		await sleep(2000);
		await say('b_merge');
		await ask('merge');
		await boardTold(/merged/, 120000);
		await sleep(1200);
	},

	// Changed conditions: Task B from its start again, with one input changed (recorded before Task B merges)
	async whatif() {
		await card('Changed conditions', 'Task B again, from its start, with one input changed<br><span style="' + TASK_STYLE + '">TICKET-401 · what if it were due sooner?</span>', 2200);
		await openFile('pagination.py');
		beginWait();
		await palette('Lumi Coach: Start Ticket', 'TICKET-401');
		await boardTold(/TICKET-401 · Teach/);
		endWait();
		await say('b_whatif');
		await changeCondition('Deadline Slack', '1.5');
		await boardTold(/Teach → Do/, 60000);
		await sleep(800);
	},

	// Not in the video: reads the deck's changed-conditions table and the defer step from the running IDE.
	// Run it by name (`... live checks`); it resets the demo state, so never between the three tasks.
	async checks() {
		const shot = name => page.screenshot({ path: path.join(outDir, `check-${name}.jpg`), type: 'jpeg', quality: 70 });
		const fresh = async () => {
			await palette('Lumi Coach: End Ticket', undefined, false);
			await resetDemoState();
			git('reset', '--hard', '-q', 'demo-start');
			git('clean', '-fdq');
			await palette('Lumi Coach: Start Ticket', 'TICKET-401', false);
			await until(async () => /Teach|Partial|Do\b/.test(await coachStatus()), 60000, 'the ticket to start');
			await sleep(3000);
			return coachStatus();
		};
		log('CHECK start:', await fresh());
		await changeCondition('Team Learning Budget', '16');
		await sleep(3000);
		log('CHECK budget cut to 16 h:', await coachStatus());
		await shot('budget');
		log('CHECK start:', await fresh());
		await changeCondition('Deadline Slack', '1.5');
		await sleep(3000);
		log('CHECK slack 1.5 d:', await coachStatus());
		log('CHECK start:', await fresh());
		engineerWrites(1);
		for (const run of [1, 2]) {
			const before = await coachStatus();
			await terminal('pytest tests/test_pagination.py');
			await until(async () => (await coachStatus()) !== before, 30000, `failed run ${run} to register`);
			await sleep(1500);
			log(`CHECK failed run ${run}:`, await coachStatus());
		}
		engineerWrites(2);
		const failed = await coachStatus();
		await terminal('pytest tests/test_pagination.py');
		await until(async () => (await coachStatus()) !== failed, 30000, 'the passing run to register');
		await sleep(1500);
		log('CHECK then the tests pass:', await coachStatus());
		log('CHECK start:', await fresh());
		await palette('Lumi Coach: Defer Teaching Step', 'Untracked urgency', false);
		await sleep(9000);
		log('CHECK deferred:', await coachStatus(), JSON.stringify(await board()));
		await shot('defer');
		await until(async () => !/^Step \d/.test((await board()).badge), 120000, 'the defer board');
		await shot('defer-end');
	},

	async team() {
		await say('team_ask');
		await ask('Show me the team view');
		await boardTold(/Sprint/, 60000);
	},

	async outro() {
		await card('Lumi Coach', `Three tickets, three behaviours · a skill profile that only moves on the engineer's own work<br><span style="${TASK_STYLE}">The level: deterministic rules, unit-tested · the coaching: a live model · the guard and the merge gate: code, not prompts</span>`, 5000, 'outro3');
	},
};

const STANDALONE = new Set(['intro', 'team', 'outro']);
// The what-if is recorded before Task B (same profile as Task B's start) and shown after it
const order = only.length ? only : ['intro', 'hotfix', 'cache', 'whatif', 'routine', 'outro'];
const results = {};

// Ready the stage: no Welcome tab, a clean terminal, the right answer mode
await page.bringToFront();
// A reset dialog left open by a run that stopped early would swallow every key
await confirmOpenDialog();
await sleep(600);
await palette('View: Close All Editors');
// A fresh terminal picks up the demo profile (its own empty shell history, so nothing is autosuggested)
await palette('Terminal: Kill All Terminals');
await sleep(1000);
await palette('Terminal: Create New Terminal');
await sleep(6000);
await palette('Terminal: Clear');
if (!only.length) {
	// A full run starts from an empty skill profile, an empty owed list, a full budget and live answers
	await resetDemoState();
	fs.rmSync(path.join(DEMO, '.lumi/audit/LOCK'), { force: true });
	git('reset', '--hard', '-q', 'demo-start');
	git('clean', '-fdq');
	await sleep(800);
}
if (!LIVE) {
	await palette('Lumi Coach: Toggle Offline Fallback');
}

for (const name of order) {
	// A retake goes back to where its scene began, so the merges of the scenes before it stay
	const base = git('rev-parse', 'HEAD');
	for (let attempt = 1; attempt <= (LIVE ? 3 : 1); attempt++) {
		if (!STANDALONE.has(name)) {
			await resetScene(base);
		}
		fallbackUsed = false;
		guardMissing = false;
		await startSegment(name);
		let ok = true;
		try {
			await scenes[name]();
		} catch (error) {
			ok = false;
			log(`scene ${name} failed: ${error.message}`);
		}
		await caption('');
		await endSegment();
		if (ok && LIVE && fallbackUsed) {
			ok = false;
			log(`scene ${name} used a prepared answer: retaking`);
		}
		if (ok && LIVE && guardMissing && attempt < 3) {
			ok = false;
			log(`scene ${name}: the guard had nothing to stub, retaking`);
		}
		results[name] = { ok, attempt, fallbackUsed, guardMissing };
		if (ok) {
			break;
		}
		await sleep(5000);
	}
}
fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify({ mode, results }, null, 1));
log('done', JSON.stringify(results));
// Leave the IDE running (closing a CDP-connected browser would quit it)
process.exit(0);
