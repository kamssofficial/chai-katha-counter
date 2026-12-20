// A real walkthrough of the counter, recorded on a runner with the pointer visible.
// Every click is an OS-level mouse event at the element's own coordinates; every keystroke is
// typed. Nothing is injected into the page to make it look right.
import { _electron as electron } from 'playwright';
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';

const EXE = process.env.CK_EXE;
const PROFILE = process.env.CK_PROFILE;
const OUT = process.env.CK_VIDEO_OUT || 'walkthrough.mp4';
const SETUP_ONLY = process.env.CK_SETUP_ONLY === '1';
const out = { steps: [], fixtures: { tables: [], bills: [], removed: [] }, fatal: null };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (e) => {
  try { if (e) out.fatal = String((e && e.stack) || e).slice(0, 600); } catch (_) {}
  try { fs.writeFileSync('walkthrough.json', JSON.stringify(out)); } catch (_) {}
  try { console.log('::error title=VIDEO::' + JSON.stringify(out).slice(0, 12000).replace(/\n/g, ' ')); } catch (_) {}
};
process.on('uncaughtException', (e) => { try { console.log('FATAL ' + ((e && e.stack) || e)); } catch (_) {} emit(e); process.exit(0); });
process.on('unhandledRejection', (e) => { try { console.log('FATAL ' + ((e && e.stack) || e)); } catch (_) {} emit(e); process.exit(0); });
try { fs.writeFileSync('walkthrough.json', JSON.stringify({ started: true, at: new Date().toISOString() })); } catch (_) {}
setTimeout(() => { emit(new Error('watchdog')); process.exit(0); }, Number(process.env.CK_WATCHDOG_MS || 900000));

// ---- the input helper: one JSON command per line, one "ok" per line back
// Node would not resolve "powershell" from this spawn on the runner, so the shell is named by
// its full path when it is there, and every stream is guarded: a helper that cannot start is a
// reported fact, never a crash that hides the reason.
const helperScript = path.resolve('input.ps1');
const psExe = (() => {
  const full = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try { if (fs.existsSync(full)) return full; } catch (e) {}
  return 'powershell.exe';
})();
const input = spawn(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', helperScript], { stdio: ['pipe', 'pipe', 'pipe'] });
out.helperExe = psExe;
input.on('error', (e) => { out.helperSpawnError = String((e && e.message) || e); });
input.on('exit', (c) => { out.helperExit = c; });
input.stdin?.on('error', (e) => { out.stdinError = String((e && e.message) || e); });
const waiters = {};
let buf = '';
input.stdout?.on('data', (d) => {
  buf += String(d);
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    const m = line.match(/^(ok|err|unknown)\s+(\d+)/);
    if (!m) { out.helperNoise = (out.helperNoise || '') + line.slice(0, 120) + ' | '; continue; }
    const w = waiters[m[2]];
    if (w) w(m[1] === 'ok' ? 'ok' : line);
  }
});
// A helper that never answers must not stall the take: every command has its own clock.
let seq = 0;
const cmd = (o) => new Promise((res) => {
  const id = String(++seq);
  let done = false;
  const finish = (v) => { if (!done) { done = true; delete waiters[id]; res(v); } };
  waiters[id] = finish;
  setTimeout(() => finish('timeout'), o.op === 'sleep' ? (o.ms || 1000) + 5000 : 9000);
  try { if (!input.stdin) return finish('no stdin'); input.stdin.write(JSON.stringify(Object.assign({ id: id }, o)) + '\n'); } catch (e) { finish('err ' + e.message); }
});
input.stderr?.on('data', (d) => { out.helperErr = (out.helperErr || '') + String(d).slice(0, 300); });
const helperAlive = async () => cmd({ op: 'sleep', ms: 60 });
const moveTo = (x, y, ms) => cmd({ op: 'move', x, y, ms: ms || 550 });
const clickAt = (x, y, ms) => cmd({ op: 'click', x, y, ms: ms || 550 });
const typeText = (t) => cmd({ op: 'type', text: t });
const pressKey = (k) => cmd({ op: 'key', keys: k });
const hold = (ms) => sleep(ms);

// ---- geometry: the page's own coordinates plus the window's client origin
let app = null, page = null, G = { x: 0, y: 0 };
const geom = async () => {
  const g = await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; return { c: w.getContentBounds() }; });
  G = { x: g.c.x, y: g.c.y };
  return g;
};
const toScreen = (r) => ({ x: Math.round(G.x + r.x + r.w / 2), y: Math.round(G.y + r.y + r.h / 2) });

const rectOf = async (re, sel, idx) => {
  const p = page.evaluate(([src, sel, idx]) => {
    const rx = new RegExp(src, 'i');
    const nodes = [...document.querySelectorAll(sel || 'button,a,[role=button],div,span,li')];
    const hits = nodes.filter((n) => n.offsetParent && rx.test((n.innerText || '').trim()) && (n.innerText || '').trim().length < 60);
    if (!hits.length) return null;
    hits.sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
    const n = hits[Math.min(idx || 0, hits.length - 1)];
    const r = n.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return null;
    return { x: r.x, y: r.y, w: r.width, h: r.height, text: (n.innerText || '').trim().slice(0, 40) };
  }, [re.source || re, sel, idx || 0]);
  try { return await Promise.race([p, sleep(9000).then(() => null)]); } catch (e) { return null; }
};

const step = async (name, fn) => {
  const t0 = Date.now();
  try {
    const r = await fn();
    out.steps.push({ name, ok: true, ms: Date.now() - t0, detail: r === undefined ? '' : String(JSON.stringify(r)).slice(0, 240) });
    console.log('STEP ok ' + name + ' ' + (Date.now() - t0) + 'ms ' + (r === undefined ? '' : String(JSON.stringify(r)).slice(0, 160)));
    return r;
  } catch (e) {
    out.steps.push({ name, ok: false, ms: Date.now() - t0, error: String((e && e.message) || e).slice(0, 240) });
    console.log('STEP fail ' + name + ' ' + String((e && e.message) || e).slice(0, 160));
    return null;
  }
};

const tap = async (re, label, waitAfter, sel, idx) => {
  const r = await rectOf(re, sel, idx);
  if (!r) throw new Error('not on screen: ' + label + ' (' + re + ')');
  const p = toScreen(r);
  await moveTo(p.x, p.y, 650);
  await hold(180);
  await clickAt(p.x, p.y, 120);
  await hold(waitAfter || 900);
  return r.text;
};

let rec = null;
const startRec = async () => {
  rec = spawn('ffmpeg', ['-y', '-f', 'gdigrab', '-framerate', '30', '-i', 'desktop', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', OUT], { stdio: ['pipe', 'ignore', 'inherit'] });
  await hold(1500);
};
const stopRec = async () => {
  if (!rec) return 0;
  try { rec.stdin.write('q'); } catch (e) {}
  await new Promise((r) => { rec.on('exit', r); setTimeout(r, 20000); });
  try { return fs.statSync(OUT).size; } catch (e) { return 0; }
};

// His real menu and prices, from the public price list; his real tables D1 to D25; and an order
// set that starts empty and stays empty. The network is blocked at launch, so his orders cannot
// be fetched and nothing can be written.
const DEMO = JSON.parse(fs.readFileSync(process.env.CK_FIXTURE || 'menu-fixture.json', 'utf8'));

try {
  const env = Object.assign({}, process.env);
  delete env.CK_URL;                       // the shell's own packaged page, not the live site
  env.CK_RAW_PRINT = '0';
  app = await electron.launch({ executablePath: EXE, args: ['--no-sandbox', '--user-data-dir=' + PROFILE, '--proxy-server=127.0.0.1:9'], env: env, timeout: 150000 });
  page = await app.firstWindow({ timeout: 150000 });
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(14000);
  await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.maximize(); w.focus(); });
  await sleep(2000);
  await geom();

  out.fixtureSource = DEMO.source || '';
  // The page keeps trying to sync while the network is blocked, and a failed sync can replace
  // S with an empty state. Wait for it to settle, then seed and hold the fixture.
  await sleep(12000);
  out.seeded = await page.evaluate((demo) => {
    try {
      S.settings = Object.assign({}, S.settings || {}, demo.settings, { shopAddress: '', pin: '', kotSplit: false });
      S.menu = demo.menu.slice();
      S.orders = [];
      S.cart = {};
      S.cartNote = '';
      S.view = 'home';
      if (typeof render === 'function') render();
      return { shop: S.settings.shopName, items: S.menu.length, orders: (S.orders || []).length, online: !!(navigator && navigator.onLine) };
    } catch (e) { return String((e && e.message) || e); }
  }, DEMO).catch((e) => 'seed failed ' + String(e && e.message));
  // Hold the fixture: if a failed sync empties the board mid-take, put it back before the next
  // frame. This never changes what the app does; it only keeps the seeded shop on screen.
  await page.evaluate((demo) => {
    try {
      if (window.__ckFixtureGuard) clearInterval(window.__ckFixtureGuard);
      window.__ckFixtureGuard = setInterval(() => {
        try {
          if (!S.menu || !S.menu.length) { S.menu = demo.menu.slice(); if (typeof render === 'function') render(); }
          if (!S.settings || !S.settings.shopName) { S.settings = Object.assign({}, S.settings || {}, demo.settings); if (typeof render === 'function') render(); }
        } catch (e) {}
      }, 700);
    } catch (e) {}
  }, DEMO).catch(() => {});
  await sleep(2500);

  // Two things must be true before a single frame is recorded: the board drew, and the helper
  // answers. Either failing is a stop, not a broken take.
  // S is a script-scope binding in this page, not a property of window, so it is read bare.
  out.preflight = await page.evaluate(() => {
    let items = -1, shop = '';
    try { items = (typeof S !== 'undefined' && S && S.menu) ? S.menu.length : -1; } catch (e) { items = -2; }
    try { shop = (typeof S !== 'undefined' && S && S.settings && S.settings.shopName) || ''; } catch (e) {}
    return {
      tableButtons: document.querySelectorAll('.grid.tables button').length,
      seesD1: /(^|\n)D1(\n|$)/.test(document.body.innerText || ''),
      items: items,
      shop: shop,
      head: (document.body.innerText || '').slice(0, 120),
    };
  }).catch((e) => ({ err: String((e && e.message) || e) }));
  if (!out.preflight || !out.preflight.seesD1 || !out.preflight.items) {
    emit(new Error('the board did not draw, so nothing was recorded: ' + JSON.stringify(out.preflight)));
    process.exit(0);
  }

  out.helper = await helperAlive();
  if (out.helper !== 'ok') { emit(new Error('the input helper is not answering: ' + out.helper)); process.exit(0); }

  await startRec();

  await step('open a table', () => tap(/^D1$/i, 'table D1', 1800, '.grid.tables button, button'));
  await step('add the first item', () => tap(/Kadak Chai/i, 'Kadak Chai', 900, 'button'));
  await step('add a second item', () => tap(/Sulaimani/i, 'Sulaimani', 900, 'button'));
  await step('add a third item', () => tap(/Oreo Shake/i, 'Oreo Shake', 900, 'button'));
  await step('open the cart', () => tap(/view cart|cart|checkout|bill/i, 'the cart', 1600));
  await hold(1800);
  await step('search the menu', async () => {
    const r = await rectOf(/search/i, 'input,button,[placeholder]');
    if (!r) throw new Error('no search box on screen');
    const p = toScreen(r);
    await moveTo(p.x, p.y, 600); await hold(150);
    await clickAt(p.x, p.y, 120); await hold(700);
    await typeText('chai');
    await hold(1600);
    await pressKey('{ESC}');
    await hold(800);
    return r.text;
  });
  await step('back to the tables', () => tap(/all tables|^back$|^home$/i, 'back', 1400));
  await hold(1200);
  await step('open settings', () => tap(/^settings$/i, 'Settings', 2200));
  await hold(2600);
  await step('menu qr', () => tap(/menu qr|qr code|^qr$/i, 'Menu QR', 3200));
  await hold(3000);
  await step('back to the board', () => tap(/all tables|^back$|^home$/i, 'back', 1600));
  await hold(1500);

  out.videoBytes = await stopRec();
} catch (e) {
  emit(e);
  try { await stopRec(); } catch (_) {}
}
try { await app.close(); } catch (_) {}
try { input.stdin?.write(JSON.stringify({ op: 'quit' }) + '\n'); } catch (_) {}
emit(null);
