// Reloads the IDE window so it picks up a rebuild:  node reload.mjs <cdpPort>
import { chromium } from '/Users/anshsingh200516/interiit15/lumi-ide/node_modules/playwright-core/index.mjs';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${process.argv[2]}`);
const context = browser.contexts()[0];
const page = context.pages().find(p => /workbench/.test(p.url())) ?? context.pages()[0];
await page.keyboard.press('Escape');
await page.keyboard.press('F1');
await sleep(500);
await page.keyboard.type('Developer: Reload Window', { delay: 15 });
await sleep(700);
await page.keyboard.press('Enter');
await sleep(1500);
process.exit(0);
