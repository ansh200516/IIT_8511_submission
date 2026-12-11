// Readies a launched Lumi IDE for recording and checks that Lumi's speech reaches the audio tap.
//
//   node stage.mjs <cdpPort> onboard|shot <file>|audiotest <file.webm>
import fs from 'node:fs';
import { chromium } from '/Users/anshsingh200516/interiit15/lumi-ide/node_modules/playwright-core/index.mjs';

const [, , port, action, file] = process.argv;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const context = browser.contexts()[0];
const page = context.pages().find(p => /workbench/.test(p.url())) ?? context.pages()[0];

const clickText = pattern => page.evaluate(source => {
	const re = new RegExp(source);
	const el = [...document.querySelectorAll('a,button,.monaco-button')].find(e => re.test(e.textContent.trim()));
	el?.click();
	return Boolean(el);
}, pattern.source);

async function palette(command, pick) {
	await page.keyboard.press('Escape');
	await page.keyboard.press('F1');
	await sleep(500);
	await page.keyboard.type(command, { delay: 15 });
	await sleep(700);
	await page.keyboard.press('Enter');
	if (pick) {
		await sleep(1000);
		await page.keyboard.type(pick, { delay: 20 });
		await sleep(500);
		await page.keyboard.press('Enter');
	}
	await sleep(500);
}

if (action === 'onboard') {
	await sleep(1500);
	console.log('continue without signing in:', await clickText(/^Continue without Signing In$/));
	await sleep(1500);
	console.log('get started:', await clickText(/^Get Started$/));
	await sleep(1000);
} else if (action === 'cmd') {
	await palette(file);
	await sleep(2500);
	console.log(await page.evaluate(() => [...document.querySelectorAll('.explorer-folders-view .monaco-list-row')].map(r => r.textContent.trim()).filter(t => /M$|U$/.test(t)).join(' | ') || 'no modified badges'));
} else if (action === 'shot') {
	await page.screenshot({ path: file });
	console.log(file);
} else if (action === 'audiotest') {
	// Same tap as record_demo.mjs, recorded over a spoken Coach board
	await page.evaluate(() => {
		const state = window.__audioTest = { chunks: [] };
		const connect = AudioNode.prototype.connect;
		state.mix = new AudioContext();
		state.dest = state.mix.createMediaStreamDestination();
		const taps = new Map();
		AudioNode.prototype.connect = function (target, ...rest) {
			const result = connect.call(this, target, ...rest);
			if (target instanceof AudioDestinationNode && this.context !== state.mix) {
				let tap = taps.get(this.context);
				if (!tap) {
					tap = this.context.createMediaStreamDestination();
					taps.set(this.context, tap);
					connect.call(state.mix.createMediaStreamSource(tap.stream), state.dest);
				}
				connect.call(this, tap);
			}
			return result;
		};
		state.recorder = new MediaRecorder(state.dest.stream, { mimeType: 'audio/webm;codecs=opus' });
		state.recorder.ondataavailable = event => event.data.size && state.chunks.push(event.data);
		state.recorder.start(500);
	});
	await palette('Lumi Coach: Load Demo Scenario', 'TICKET-401');
	await sleep(20000);
	const audio = await page.evaluate(() => new Promise(resolve => {
		const state = window.__audioTest;
		state.recorder.onstop = async () => {
			const bytes = new Uint8Array(await new Blob(state.chunks, { type: 'audio/webm' }).arrayBuffer());
			let binary = '';
			for (let i = 0; i < bytes.length; i += 0x8000) {
				binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
			}
			resolve(btoa(binary));
		};
		state.recorder.stop();
	}));
	fs.writeFileSync(file, Buffer.from(audio, 'base64'));
	await palette('Lumi Coach: End Ticket');
	console.log('wrote', file);
}
process.exit(0);
