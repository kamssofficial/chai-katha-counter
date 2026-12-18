import { _electron as electron } from 'playwright';
import fs from 'fs';

const EXE = process.env.CK_EXE;
const LIVE = 'https://chaikathaapp.kamss.in/?station=1&paper=80';
fs.mkdirSync('shots', { recursive: true });
const rows = [];

async function once(mode, i) {
  const profile = `${process.env.CK_PROFILE}-${mode}-${i}`;
  const env = { ...process.env };
  if (mode === 'live') env.CK_URL = LIVE;
  const t0 = Date.now();
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${profile}`, '--no-sandbox'],
    env,
    timeout: 120000,
  });
  const page = await app.firstWindow({ timeout: 120000 });
  const tWindow = Date.now() - t0;
  let tVisible = null;
  try {
    await app.evaluate(async ({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      for (let i = 0; i < 300; i++) {
        if (w && w.isVisible()) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return false;
    }).then(() => { tVisible = Date.now() - t0; });
  } catch (e) {}
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + String(e).slice(0, 160)));
  let tilesMs = null;
  try {
    await page.waitForFunction(() => document.querySelectorAll('.grid.tables > *').length > 0, { timeout: 90000 });
    tilesMs = Date.now() - t0;
  } catch (e) { tilesMs = -1; }
  const nav = await page.evaluate(() => {
    const n = performance.getEntriesByType('navigation')[0] || {};
    const paints = {};
    for (const p of performance.getEntriesByType('paint')) paints[p.name] = Math.round(p.startTime);
    return { dcl: Math.round(n.domContentLoadedEventEnd || 0), load: Math.round(n.loadEventEnd || 0), paints, url: location.href, origin: location.origin };
  }).catch(() => ({}));
  await page.screenshot({ path: `shots/${mode}-${i}.png` });
  await app.close();
  const row = { mode, run: i + 1, launch_ms: tWindow, visible_ms: tVisible, tiles_ms: tilesMs, dcl: nav.dcl, fcp: nav.paints && nav.paints['first-contentful-paint'], url: nav.url, errors: errors.slice(0, 4) };
  rows.push(row);
  console.log('ROW ' + JSON.stringify(row));
  await new Promise((r) => setTimeout(r, 2000));
}

for (const mode of ['bundled', 'live']) for (let i = 0; i < 3; i++) await once(mode, i);
fs.writeFileSync('shots/report.json', JSON.stringify(rows, null, 1));
const avg = (m, k) => { const v = rows.filter((r) => r.mode === m).map((r) => r[k]).filter((x) => typeof x === 'number' && x >= 0); return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null; };
console.log('SUMMARY ' + JSON.stringify({
  bundled: { launch: avg('bundled', 'launch_ms'), visible: avg('bundled', 'visible_ms'), tiles: avg('bundled', 'tiles_ms'), fcp: avg('bundled', 'fcp') },
  live: { launch: avg('live', 'launch_ms'), visible: avg('live', 'visible_ms'), tiles: avg('live', 'tiles_ms'), fcp: avg('live', 'fcp') },
}));
