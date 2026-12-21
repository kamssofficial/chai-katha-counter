// The counter board must be the board the shop knows: nine across, three tight rows, every
// table visible without scrolling, and boxes that do not grow with the window. This drives the
// installed Windows app at two sizes and writes down what the page actually lays out.
import { _electron as electron } from 'playwright';
import path from 'path';
import fs from 'fs';

const EXE = process.env.CK_EXE;
const ROOT = process.env.CK_PROFILE;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { at: new Date().toISOString(), sizes: {} };
fs.mkdirSync('shots', { recursive: true });
const save = () => { try { const j = JSON.stringify(report, null, 1); fs.writeFileSync('board-report.json', j); fs.writeFileSync('shots/board-report.json', j); } catch (e) {} };

const measure = () => {
  const g = document.querySelector('#main > .grid.tables');
  const cards = [...document.querySelectorAll('#main > .grid.tables > .tcard')];
  const cs = g ? getComputedStyle(g) : null;
  const rects = cards.map((c) => c.getBoundingClientRect());
  const rows = [...new Set(rects.map((r) => Math.round(r.top)))].sort((a, b) => a - b);
  const gr = g ? g.getBoundingClientRect() : null;
  return {
    vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio,
    tiles: cards.length,
    cols: cs ? cs.gridTemplateColumns.split(' ').length : 0,
    rows: rows.length,
    rowTops: rows,
    tileW: rects[0] ? Math.round(rects[0].width) : 0,
    tileH: rects[0] ? Math.round(rects[0].height) : 0,
    gridTop: gr ? Math.round(gr.top) : 0,
    gridW: gr ? Math.round(gr.width) : 0,
    lastBottom: rects.length ? Math.round(Math.max(...rects.map((r) => r.bottom))) : 0,
    scrollH: document.documentElement.scrollHeight,
    headerH: (() => { const h = document.getElementById('hdr') || document.querySelector('header, .topbar, #topbar'); return h ? Math.round(h.getBoundingClientRect().height) : 0; })(),
    text: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 90),
  };
};

async function sizeWindow(app, page, w, h) {
  for (let i = 0; i < 4; i++) {
    await app.evaluate(({ BrowserWindow }, s) => {
      const win = BrowserWindow.getAllWindows()[0];
      try { win.unmaximize(); } catch (e) {}
      try { win.setResizable(true); win.setMinimumSize(320, 240); } catch (e) {}
      try { win.setBounds({ x: 0, y: 0, width: s[0], height: s[1] }); } catch (e) {}
      try { win.setContentSize(s[0], s[1]); } catch (e) {}
    }, [w, h]);
    await sleep(1500);
    const got = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    if (Math.abs(got.w - w) <= 2 && Math.abs(got.h - h) <= 40) return got;
  }
  return page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
}

try {
  const profile = path.join(ROOT, 'board');
  fs.rmSync(profile, { recursive: true, force: true });
  fs.mkdirSync(profile, { recursive: true });
  const app = await electron.launch({
    executablePath: EXE,
    args: ['--no-sandbox', '--proxy-server=127.0.0.1:9'],
    env: { ...process.env, CK_USERDATA: profile, CK_OFFLINE_WAIT_MS: '2500' },
    timeout: 180000,
  });
  let page = null;
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline && !page) {
    for (const w of app.windows()) { let u = ''; try { u = w.url() || ''; } catch (e) {} if (/chaikathaapp\.kamss\.in/.test(u)) page = w; }
    if (!page) await sleep(1000);
  }
  if (!page) page = await app.firstWindow({ timeout: 60000 });
  page.setDefaultTimeout(25000);
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(12000);
  if (await page.evaluate(() => !!document.querySelector('.ck-name-gate, #ckNameGate, .sheet.ckdlg'))) {
    await page.locator('.ck-name-gate input, #ckNameGate input, input').first().fill('Board Test').catch(() => {});
    await page.getByRole('button', { name: /save name/i }).first().click({ timeout: 8000 }).catch(() => {});
    await sleep(4000);
  }
  await page.evaluate(() => { try { go('home'); } catch (e) {} }).catch(() => {});
  await sleep(2000);

  for (const [w, h] of [[1920, 1080], [1366, 768], [1536, 824]]) {
    const key = w + 'x' + h;
    const got = await sizeWindow(app, page, w, h);
    await sleep(2500);
    report.sizes[key] = Object.assign({ requested: key, actual: got.w + 'x' + got.h }, await page.evaluate(measure));
    await page.screenshot({ path: 'shots/board-' + key + '.png' });
  }
  await app.close();
} catch (e) {
  report.fatal = String((e && e.stack) || e).split('\n').slice(0, 6).join(' | ');
}

const a = report.sizes['1920x1080'] || {};
const b = report.sizes['1366x768'] || {};
const c = report.sizes['1536x824'] || {};
const ok = (c) => c === true;
report.pass = {
  no_fatal: !report.fatal,
  nine_across_1920: a.cols === 9,
  nine_across_1366: b.cols === 9,
  three_rows_1920: a.rows === 3,
  three_rows_1366: b.rows === 3,
  all_25_1920: a.tiles === 25,
  all_25_1366: b.tiles === 25,
  all_visible_1920: !!a.lastBottom && a.lastBottom < a.vh && a.scrollH <= a.vh + 2,
  all_visible_1366: !!b.lastBottom && b.lastBottom < b.vh && b.scrollH <= b.vh + 2,
  box_size_same: Math.abs((a.tileW || 0) - (b.tileW || 0)) <= 2 && Math.abs((a.tileH || 0) - (b.tileH || 0)) <= 2,
  box_height_capped: (a.tileH || 0) <= 130 && (b.tileH || 0) <= 130,
  tight_gap: !!a.rowTops && a.rowTops.length === 3 && (a.rowTops[1] - a.rowTops[0]) <= (a.tileH + 12),
  nine_across_1536: c.cols === 9,
  three_rows_1536: c.rows === 3,
  all_visible_1536: !!c.lastBottom && c.lastBottom < c.vh && c.scrollH <= c.vh + 2,
  box_size_same_1536: Math.abs((a.tileW || 0) - (c.tileW || 0)) <= 2 && Math.abs((a.tileH || 0) - (c.tileH || 0)) <= 2,
  no_top_strip: (a.gridTop || 999) <= 80 && (b.gridTop || 999) <= 80 && (c.gridTop || 999) <= 80,
};
report.verdict = Object.values(report.pass).every(ok) ? 'PASS' : 'FAIL';
save();
console.log('BOARDPROOF ' + JSON.stringify(report).slice(0, 8000));
console.log('::error title=BOARDPROOF::' + JSON.stringify({ verdict: report.verdict, pass: report.pass, a, b, c, fatal: report.fatal || '' }).slice(0, 3400));
setTimeout(() => process.exit(0), 400);
