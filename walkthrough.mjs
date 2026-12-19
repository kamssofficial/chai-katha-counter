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
input.stdin.on('error', (e) => { out.stdinError = String((e && e.message) || e); });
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

// Find the element whose own text matches, preferring the smallest visible one.
const rectOf = async (re, sel, idx) => {
  // A page that is busy must not stall the take: the lookup has its own clock.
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
    out.steps.push({ name, ok: true, ms: Date.now() - t0, detail: r === undefined ? '' : String(JSON.stringify(r)).slice(0, 300) });
    return r;
  } catch (e) {
    out.steps.push({ name, ok: false, ms: Date.now() - t0, error: String((e && e.message) || e).slice(0, 300) });
    return null;
  }
};

const tap = async (re, label, waitAfter, sel, idx) => {
  const r = await rectOf(re, sel, idx);
  if (!r) throw new Error('not on screen: ' + label + ' (' + re + ')');
  const p = toScreen(r);
  await moveTo(p.x, p.y, 600);
  await hold(180);
  await clickAt(p.x, p.y, 120);
  await hold(waitAfter || 900);
  return r.text;
};

// ---- recording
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

try {
  app = await electron.launch({ executablePath: EXE, args: ['--no-sandbox', '--user-data-dir=' + PROFILE], env: Object.assign({}, process.env), timeout: 150000 });
  page = await app.firstWindow({ timeout: 150000 });
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(14000);
  await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.maximize(); w.focus(); });
  await sleep(2500);
  await geom();

  const state = await page.evaluate(() => ({ url: location.href, shop: (window.S && S.settings && S.settings.shopCode) || '', tables: (window.S && (S.tables || []).map((t) => t.ref || t)) || [], orders: (window.S && (S.orders || []).length) || 0 }));
  out.state = state;
  if (SETUP_ONLY) { emit(null); process.exit(0); }

  // ---- before the take: the fixtures this recording will use, named so they can be removed
  out.fixtures.tables = await page.evaluate(() => {
    try {
      const S0 = window.S;
      const have = (S0.tables || []).map((t) => String(t.ref || t));
      return have.filter((t) => t.toUpperCase().startsWith('VIDEO'));
    } catch (e) { return []; }
  });

  out.helper = await helperAlive();
  if (out.helper !== 'ok') { emit(new Error('the input helper is not answering: ' + out.helper)); process.exit(0); }
  await startRec();

  // 1. open a table and add a few items
  await step('open table', () => tap(/^D1$/i, 'table D1', 1600, '.grid.tables button, button'));
  await step('add item 1', () => tap(/\u20b9\s*\d/, 'first menu tile', 900, 'button', 0));
  await step('add item 2', () => tap(/\u20b9\s*\d/, 'second menu tile', 900, 'button', 1));
  await step('add item 3', () => tap(/\u20b9\s*\d/, 'third menu tile', 900, 'button', 2));
  // 2. mark the order so every row it makes is identifiable
  await step('add the note', async () => {
    const r = await rectOf(/add note|edit note/i, 'button,[aria-label]');
    if (!r) throw new Error('no note control on screen');
    const p = toScreen(r);
    await moveTo(p.x, p.y, 600); await hold(150);
    await clickAt(p.x, p.y, 120); await hold(900);
    await typeText('VIDEO TEST');
    await hold(500);
    await pressKey('{ENTER}');
    await hold(900);
    return r.text;
  });
  // 3. the KOT first, the way the counter sends it to the kitchen
  await step('save order', () => tap(/save order|send to kitchen|^save$/i, 'Save order', 2500));
  await step('print kot', () => tap(/print kot|^kot$/i, 'Print KOT', 3200));
  // 4. then the bill
  await step('save and print bill', () => tap(/save\s*(&|and)?\s*print|save bill|print bill/i, 'Save and print', 4000));
  // 5. open the bill again
  await step('back home', () => tap(/all tables|^back$|^home$/i, 'back', 1500));
  await step('printed bills', () => tap(/printed bills/i, 'Printed bills', 1800));
  await step('open the bill', () => tap(/\u20b9\s*\d/, 'a printed bill', 2200, 'button', 0));
  // 6. settings, then the menu QR
  await step('back home 2', () => tap(/all tables|^back$|^home$/i, 'back', 1300));
  await step('open settings', () => tap(/^settings$/i, 'Settings', 2200));
  await hold(2600);
  await step('menu qr', () => tap(/menu qr|qr code|^qr$/i, 'Menu QR', 3200));
  await hold(2600);

  out.videoBytes = await stopRec();
  await hold(500);

  // ---- remove what this recording made, through the app's own delete
  out.fixtures.bills = await page.evaluate(() => {
    try {
      const mine = (S.orders || []).filter((o) => /video/i.test(String(o.note || '') + ' ' + String((o.items || []).map((i) => i.note || '').join(' '))));
      return mine.map((o) => ({ id: o.id, ref: o.ref, status: o.status, note: o.note || '', total: o.total }));
    } catch (e) { return []; }
  });
  for (const b of out.fixtures.bills) {
    const r = await page.evaluate(async (id) => {
      try {
        const o = (S.orders || []).find((x) => String(x.id) === String(id));
        if (!o) return 'gone';
        await deleteOrder(o);
        return 'deleted';
      } catch (e) { return 'error ' + String((e && e.message) || e).slice(0, 120); }
    }, b.id).catch((e) => 'error ' + e.message);
    out.fixtures.removed.push({ id: b.id, ref: b.ref, result: r });
    await sleep(1200);
  }
  out.after = await page.evaluate(() => {
    try { return { left: (S.orders || []).filter((o) => /video/i.test(String(o.note || ''))).map((o) => ({ id: o.id, status: o.status })) }; }
    catch (e) { return { err: String(e) }; }
  });
} catch (e) {
  emit(e);
  try { await stopRec(); } catch (_) {}
}
try { await app.close(); } catch (_) {}
try { input.stdin?.write(JSON.stringify({ op: 'quit' }) + '\n'); } catch (_) {}
emit(null);
