// Records the landing page for the README: docs/assets/website.gif/.mp4 (scroll-through)
// and docs/assets/bots.gif (the crew cycling through states).
// Usage: npm run record:site   (serves ./site on a free port, needs Chrome/Edge + ffmpeg)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SITE = path.join(ROOT, 'site');
const OUT = path.join(ROOT, 'docs', 'assets');
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.mp4': 'video/mp4' };

const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = path.join(SITE, rel.endsWith('/') ? rel + 'index.html' : rel);
  if (!file.startsWith(SITE) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

// browser.js opens the data folder on import, so point it somewhere disposable first
process.env.OPENBOT_DATA ||= fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-data-'));
const { findBrowser } = await import('../server/agents/browser.js');
const exe = findBrowser();
if (!exe) throw new Error('Install Google Chrome or Edge to record the site');
const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--ignore-gpu-blocklist', '--enable-gpu'] });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-rec-'));
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

// ---------- website scroll-through ----------
{
  const dir = path.join(tmp, 'site'); fs.mkdirSync(dir);
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForTimeout(2500);
  let n = 0;
  const shot = () => page.screenshot({ path: path.join(dir, `f${String(n++).padStart(4, '0')}.jpg`), type: 'jpeg', quality: 88 });
  const hold = async (k) => { for (let i = 0; i < k; i++) { await page.waitForTimeout(80); await shot(); } };
  const scroll = async (y0, y1, frames) => { for (let k = 1; k <= frames; k++) { await page.evaluate((y) => window.scrollTo(0, y), y0 + (y1 - y0) * ease(k / frames)); await page.waitForTimeout(80); await shot(); } };
  for (const [x, y] of [[300, 300], [1100, 200], [1000, 650], [200, 600], [700, 380]]) { await page.mouse.move(x, y, { steps: 8 }); await hold(5); }
  const head = await page.evaluate(() => window.__openbotScene?.headPx?.());
  if (head) { await page.mouse.click(head.x, head.y); await hold(10); }
  await page.evaluate(() => window.__openbotSky?.spawn());
  const pos = await page.evaluate(() => {
    const t = document.querySelector('.stage-track'), d = document.querySelector('.deck-track');
    return { stageEnd: t.offsetTop + t.offsetHeight - innerHeight, deckStart: d.offsetTop, deckEnd: d.offsetTop + d.offsetHeight - innerHeight, crew: document.querySelector('#crew').offsetTop - 60, dl: document.querySelector('#download').offsetTop, end: document.body.scrollHeight - innerHeight };
  });
  await scroll(0, pos.stageEnd * 0.3, 14);
  await scroll(pos.stageEnd * 0.3, pos.stageEnd * 0.95, 34);
  await hold(4);
  await scroll(pos.stageEnd * 0.95, pos.deckStart, 10);
  await scroll(pos.deckStart, pos.deckEnd, 22);
  await scroll(pos.deckEnd, pos.crew, 10);
  await page.click('.seg button[data-state=working]').catch(() => {});
  await hold(10);
  await scroll(pos.crew, pos.dl, 12);
  await hold(6);
  await scroll(pos.dl, pos.end, 14);
  for (let k = 0; k < 14; k++) { await page.mouse.move(900 - k * 40, 620); await page.waitForTimeout(80); await shot(); }
  await page.close();
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-framerate', '12', '-i', path.join(dir, 'f%04d.jpg'), '-vf', 'scale=880:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle', '-loop', '0', path.join(OUT, 'website.gif')]);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-framerate', '24', '-i', path.join(dir, 'f%04d.jpg'), '-vf', 'scale=1280:-2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '26', '-movflags', '+faststart', path.join(OUT, 'website.mp4')]);
  console.log(`website: ${n} frames`);
}

// ---------- the crew cycling through states ----------
{
  const dir = path.join(tmp, 'bots'); fs.mkdirSync(dir);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.querySelector('#crew').scrollIntoView());
  await page.waitForTimeout(1500);
  const box = await page.evaluate(() => { const r = document.querySelector('#crewGrid').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
  let n = 0;
  for (const state of ['idle', 'working', 'waiting', 'speaking']) {
    await page.click(`.seg button[data-state=${state}]`);
    for (let k = 0; k < 18; k++) { await page.waitForTimeout(70); await page.screenshot({ path: path.join(dir, `f${String(n++).padStart(4, '0')}.png`), clip: box }); }
  }
  await page.close();
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-framerate', '14', '-i', path.join(dir, 'f%04d.png'), '-vf', 'scale=760:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle', '-loop', '0', path.join(OUT, 'bots.gif')]);
  console.log(`bots: ${n} frames`);
}

await browser.close();
server.close();
fs.rmSync(tmp, { recursive: true, force: true });
