// Screenshots of a running OpenBot for the README (docs/assets/*.jpg).
// Usage: node scripts/capture-app.mjs [baseUrl] [name=path[:light]] ...
//   node scripts/capture-app.mjs http://localhost:4321 home-dark=/ library-dark=/library crew-light=/crew:light
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT = path.join(ROOT, 'docs', 'assets');
const [base = 'http://localhost:4321', ...shots] = process.argv.slice(2);
if (!shots.length) { console.log('Nothing to capture. Example: home-dark=/ library-dark=/library'); process.exit(0); }

process.env.OPENBOT_DATA ||= fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-data-'));
const { findBrowser } = await import('../server/agents/browser.js');
const exe = findBrowser();
if (!exe) throw new Error('Install Google Chrome or Edge to capture screenshots');
const browser = await chromium.launch({ executablePath: exe, headless: true });

for (const spec of shots) {
  const [name, rest] = spec.split('=');
  const [route, theme = 'dark'] = rest.split(':');
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, colorScheme: theme });
  await ctx.addInitScript((t) => { try { localStorage.setItem('theme', t); } catch {} }, theme);
  const page = await ctx.newPage();
  await page.goto(base + route, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1800); // let bots finish their entrance animations
  const png = path.join(os.tmpdir(), `${name}.png`);
  await page.screenshot({ path: png });
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', png, '-q:v', '4', path.join(OUT, `${name}.jpg`)]);
  fs.rmSync(png);
  console.log(`saved docs/assets/${name}.jpg`);
  await ctx.close();
}
await browser.close();
process.exit(0);
