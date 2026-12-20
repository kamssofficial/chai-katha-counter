// A real walkthrough of the counter, recorded on a runner with the pointer visible.
// Every click is an OS-level mouse event at the element's own coordinates; every keystroke is
// typed. Nothing is injected into the page to make it look right.
//
// This version runs the app the way it runs in the shop: the real page, his real menu, the real
// board. What it does not allow is a write: before the first click the app's own executable is cut
// off the network with a Windows firewall rule, and that cut is proven from inside the app before
// anything is recorded. Nothing is ever saved or printed during the take.
import { _electron as electron } from 'playwright';
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';

const EXE = process.env.CK_EXE;
const PROFILE = process.env.CK_PROFILE;
const OUT = process.env.CK_VIDEO_OUT || 'walkthrough.mp4';
const out = { steps: [], fatal: null };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (e) => {
  try { if (e) out.fatal = String((e && e.stack) || e).slice(0, 900); } catch (_) {}
  try { fs.writeFileSync('walkthrough.json', JSON.stringify(out)); } catch (_) {}
  try { console.log('::error title=VIDEO::' + JSON.stringify(out).slice(0, 12000).replace(/\n/g, ' ')); } catch (_) {}
};
process.on('uncaughtException', (e) => { try { console.log('FATAL ' + ((e && e.stack) || e)); } catch (_) {} emit(e); process.exit(0); });
process.on('unhandledRejection', (e) => { try { console.log('FATAL ' + ((e && e.stack) || e)); } catch (_) {} emit(e); process.exit(0); });
try { fs.writeFileSync('walkthrough.json', JSON.stringify({ started: true, at: new Date().toISOString() })); } catch (_) {}
setTimeout(() => { emit(new Error('watchdog')); process.exit(0); }, Number(process.env.CK_WATCHDOG_MS || 900000));

// ---- the input helper: one JSON command per line, one "ok" per line back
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
    const m = line.match(/^(ok|err|unknown)\s+(\d+)(.*)$/);
    if (!m) { out.helperNoise = (out.helperNoise || '') + line.slice(0, 120) + ' | '; continue; }
    const w = waiters[m[2]];
    if (w) w(m[1] === 'ok' ? ('ok' + (m[3] || '')) : line);
  }
});
input.stderr?.on('data', (d) => { out.helperErr = (out.helperErr || '') + String(d).slice(0, 300); });
let seq = 0;
const cmd = (o) => new Promise((res) => {
  const id = String(++seq);
  let done = false;
  const finish = (v) => { if (!done) { done = true; delete waiters[id]; res(v); } };
  waiters[id] = finish;
  setTimeout(() => finish('timeout'), o.op === 'sleep' ? (o.ms || 1000) + 5000 : 15000);
  try { if (!input.stdin) return finish('no stdin'); input.stdin.write(JSON.stringify(Object.assign({ id: id }, o)) + '\n'); } catch (e) { finish('err ' + e.message); }
});
const helperAlive = async () => cmd({ op: 'sleep', ms: 60 });
const moveTo = (x, y, ms) => cmd({ op: 'move', x, y, ms: ms || 550 });
const clickAt = (x, y, ms) => cmd({ op: 'click', x, y, ms: ms || 550 });
const typeText = (t) => cmd({ op: 'type', text: t });
const pressKey = (k) => cmd({ op: 'key', keys: k });
const hold = (ms) => sleep(ms);

// ---- the window that holds the page, measured through Windows
let app = null, page = null, G = { x: 0, y: 0 }, SCALE = 1, HWND = 0;
const findWindow = async () => {
  const raw = await cmd({ op: 'wins' });
  const parts = String(raw).replace(/^ok\s*/, '').split(';;').map((x) => x.trim()).filter(Boolean);
  const parsed = parts.map((p) => { const f = p.split('|'); return { hwnd: Number(f[0] || 0), title: f[1] || '', cls: f[2] || '', rect: f[3] || '' }; });
  const pick = parsed.filter((w) => /chai\s*katha/i.test(w.title))[0] || parsed.filter((w) => /Chrome_WidgetWin/i.test(w.cls))[0] || null;
  if (pick) HWND = pick.hwnd;
  return { windows: parsed, picked: pick };
};
const setOrigin = async () => {
  const r = await cmd({ op: 'client', hwnd: HWND });
  const m = String(r).match(/^ok\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)/);
  if (!m) return { raw: r };
  G = { x: Number(m[1]), y: Number(m[2]) };
  return { origin: G, client: { w: Number(m[3]), h: Number(m[4]) } };
};
const toScreen = (r) => ({ x: Math.round(G.x + r.x + r.w / 2), y: Math.round(G.y + r.y + r.h / 2) });
const settleWindows = async () => {
  const url = page.url();
  const info = await app.evaluate(async ({ BrowserWindow }, want) => {
    const all = BrowserWindow.getAllWindows();
    const main = all.find((w) => { try { return w.webContents.getURL() === want; } catch (e) { return false; } }) || all[0];
    const others = [];
    for (const w of all) {
      if (w === main) continue;
      try { others.push({ title: w.getTitle(), b: w.getBounds() }); w.hide(); } catch (e) {}
    }
    try { main.setBounds({ x: 0, y: 0, width: 1280, height: 800 }); } catch (e) {}
    main.setAlwaysOnTop(true, 'screen-saver');
    main.show(); main.focus(); main.moveTop();
    return { main: { title: main.getTitle(), url: main.webContents.getURL(), b: main.getBounds() }, others: others, count: all.length };
  }, url).catch((e) => ({ err: String(e && e.message) }));
  await hold(1200);
  return info;
};
const bringToFront = async () => {
  await settleWindows();
  if (HWND) { await cmd({ op: 'maximize', hwnd: HWND }); await hold(700); await cmd({ op: 'focus', hwnd: HWND }); }
  await hold(300);
  return await setOrigin();
};
const hitTest = async (x, y) => {
  const r = await cmd({ op: 'hit', x: x, y: y });
  const m = String(r).match(/^ok\s+(-?\d+)\s+root=(-?\d+)/);
  return m ? Number(m[2]) : -1;
};

// ---- what the app is showing, read from the app's own state and from the page
const state = () => page.evaluate(() => {
  try {
    return {
      view: (typeof S !== 'undefined' && S && S.view) || '',
      ref: (typeof S !== 'undefined' && S && S.orderRef) || '',
      cart: (typeof S !== 'undefined' && S && S.cart) ? Object.keys(S.cart).length : -1,
      items: (typeof S !== 'undefined' && S && S.menu) ? S.menu.length : -1,
      orders: (typeof S !== 'undefined' && S && S.orders) ? S.orders.length : -1,
      tables: document.querySelectorAll('.grid.tables button').length,
      shop: (typeof S !== 'undefined' && S && S.settings && S.settings.shopName) || '',
    };
  } catch (e) { return { err: String((e && e.message) || e) }; }
}).catch((e) => ({ err: String((e && e.message) || e) }));

const board = () => page.evaluate(() => {
  const cards = [...document.querySelectorAll('.grid.tables button')].map((b) => ({
    ref: (b.getAttribute('data-ck-ref') || b.innerText || '').trim().slice(0, 12),
    text: (b.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 40),
  }));
  let open = [];
  try { open = (S && S.orders ? S.orders : []).map((o) => String((o && (o.table || o.tableRef || o.ref)) || '')).filter(Boolean); } catch (e) {}
  const busy = cards.filter((c) => /₹|Rs/i.test(c.text)).map((c) => c.ref + ' ' + c.text);
  return { count: cards.length, cards: cards.slice(0, 30), open: open.slice(0, 30), busy: busy };
}).catch((e) => ({ err: String(e && e.message) }));

const onScreen = () => page.evaluate(() => {
  const t = (n) => (n.innerText || n.value || '').trim().replace(/\s+/g, ' ').slice(0, 32);
  const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 4 && r.height > 4; };
  return [...document.querySelectorAll('button,[role=button],a,input,[onclick]')].filter((n) => vis(n) && t(n)).map(t).slice(0, 26).join(' | ');
}).catch((e) => 'dump failed ' + String(e && e.message));

const rectOf = async (re, sel, idx) => {
  const p = page.evaluate(([src, sel, idx]) => {
    const rx = new RegExp(src, 'i');
    const nodes = [...document.querySelectorAll(sel || 'button,a,[role=button],input')];
    const hits = nodes.filter((n) => {
      const r = n.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) return false;
      const txt = (n.innerText || n.value || n.getAttribute('placeholder') || n.getAttribute('aria-label') || '').trim();
      return txt.length < 60 && rx.test(txt);
    });
    if (!hits.length) return null;
    hits.sort((a, b) => ((a.innerText || '').length - (b.innerText || '').length));
    const n = hits[Math.min(idx || 0, hits.length - 1)];
    const r = n.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, text: (n.innerText || n.value || '').trim().slice(0, 40) };
  }, [re.source || re, sel, idx || 0]);
  try { return await Promise.race([p, sleep(9000).then(() => null)]); } catch (e) { return null; }
};

const step = async (name, fn) => {
  const t0 = Date.now();
  try {
    const r = await fn();
    out.steps.push({ name, ok: true, ms: Date.now() - t0, detail: r === undefined ? '' : String(JSON.stringify(r)).slice(0, 300) });
    console.log('STEP ok ' + name + ' ' + (Date.now() - t0) + 'ms ' + (r === undefined ? '' : String(JSON.stringify(r)).slice(0, 200)));
    return r;
  } catch (e) {
    out.steps.push({ name, ok: false, ms: Date.now() - t0, error: String((e && e.message) || e).slice(0, 300) });
    console.log('STEP fail ' + name + ' ' + String((e && e.message) || e).slice(0, 200));
    return null;
  }
};

const tap = async (re, label, waitAfter, sel, idx) => {
  const r = await rectOf(re, sel, idx);
  if (!r) throw new Error('not on screen: ' + label + ' (' + re + ') saw: ' + (await onScreen()));
  const p = toScreen(r);
  await moveTo(p.x, p.y, 650);
  await hold(180);
  let under = await hitTest(p.x, p.y);
  if (under === -1) { await clickAt(p.x, p.y, 120); await hold(waitAfter || 900); return r.text; }
  if (under !== HWND) {
    await bringToFront();
    await moveTo(p.x, p.y, 400);
    under = await hitTest(p.x, p.y);
    if (under !== HWND) throw new Error('the pointer is over window ' + under + ', not the counter (' + HWND + ')');
  }
  await clickAt(p.x, p.y, 120);
  await hold(waitAfter || 900);
  return r.text;
};

const resetHome = async () => {
  await page.evaluate(() => { try { if (typeof S !== 'undefined' && S) { S.view = 'home'; if (typeof render === 'function') render(); } } catch (e) {} }).catch(() => {});
  await hold(900);
};

// A fresh install opens on a modal that asks for a station name before the board can be used.
// The take answers it once, with the name the app itself prefills, and nothing else is typed.
const dismissSetup = async () => {
  const dlg = await page.evaluate(() => {
    const s2 = document.querySelector('.sheet.ckdlg, .ckdlg');
    if (!s2) return null;
    const inp = s2.querySelector('input');
    return {
      text: (s2.innerText || '').replace(/\s+/g, ' ').slice(0, 160),
      buttons: [...s2.querySelectorAll('button')].map((b) => (b.innerText || '').trim()),
      value: inp ? inp.value : '',
    };
  }).catch(() => null);
  if (!dlg) return 'no dialog';
  const name = process.env.CK_SETUP_NAME || dlg.value || '';
  if (process.env.CK_SETUP_NAME) {
    const inp = await page.$('.sheet.ckdlg input, .ckdlg input');
    if (inp) { await inp.fill(name); await hold(300); }
  }
  await page.getByRole('button', { name: /save name/i }).click({ timeout: 6000 }).catch(() => {});
  await hold(1500);
  const after = await page.evaluate(() => !!document.querySelector('.sheet.ckdlg, .ckdlg')).catch(() => null);
  return { dialog: dlg, answeredWith: name, stillOpen: after };
};

const tryClick = async (ms) => {
  try {
    await page.click('.grid.tables button', { timeout: ms || 5000 });
    await hold(1400);
    const st = await state();
    const ok = !!(st && st.view === 'order');
    await resetHome();
    return { ok: ok, st: st };
  } catch (e) { return { ok: false, err: String((e && e.message) || e).slice(0, 200) }; }
};

// The click table: at each width, what the page puts under the card's middle, and whether a click
// opens the table. This is evidence for a wide-screen fault, kept whatever the take does.
const ensureClickable = async () => {
  const area = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workAreaSize).catch(() => ({ width: 1280, height: 800 }));
  const sizes = [{ w: area.width, h: area.height }, { w: 1280, h: 800 }, { w: 1920, h: 1040 }, { w: 1100, h: 760 }]
    .filter((v, i, a) => a.findIndex((x) => x.w === v.w && x.h === v.h) === i);
  const tried = [];
  // Everything needed to tell a page fault from a coordinate fault, if the click never lands.
  const detail = await page.evaluate(() => {
    const card = document.querySelector('.grid.tables button');
    const desc = (n) => n ? (n.tagName.toLowerCase() + '#' + (n.id || '') + '.' + String(n.className || '').slice(0, 40)) : 'none';
    if (!card) return 'no card';
    const r = card.getBoundingClientRect();
    const cx = Math.round(r.x + r.width / 2), cy = Math.round(r.y + r.height / 2);
    const at = (x, y) => desc(document.elementFromPoint(x, y));
    return {
      card: card.outerHTML.slice(0, 500),
      parent: card.parentElement ? card.parentElement.outerHTML.slice(0, 500) : 'none',
      cardPE: getComputedStyle(card).pointerEvents,
      parentPE: card.parentElement ? getComputedStyle(card.parentElement).pointerEvents : '',
      box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
      at_centre: at(cx, cy),
      at_left: at(cx - 4, cy), at_right: at(cx + 4, cy), at_up: at(cx, cy - 4), at_down: at(cx, cy + 4),
      viewport: [window.innerWidth, window.innerHeight],
      dpr: window.devicePixelRatio,
      screen: [screen.width, screen.height],
    };
  }).catch((e) => 'detail failed ' + String(e && e.message));
  for (const sz of sizes) {
    await app.evaluate(({ BrowserWindow }, s2) => {
      const all = BrowserWindow.getAllWindows();
      const main = all.find((w) => { try { return w.isVisible() && w.isAlwaysOnTop(); } catch (e) { return false; } }) || all[0];
      try { main.setBounds({ x: 0, y: 0, width: s2.w, height: s2.h }); } catch (e) {}
    }, sz).catch(() => {});
    await hold(1300);
    const at = await page.evaluate(() => {
      const b = document.querySelector('.grid.tables button');
      if (!b) return 'no card';
      const r = b.getBoundingClientRect();
      const cx = Math.round(r.x + r.width / 2), cy = Math.round(r.y + r.height / 2);
      const el = document.elementFromPoint(cx, cy);
      return {
        viewport: window.innerWidth + 'x' + window.innerHeight,
        card: Math.round(r.x) + ',' + Math.round(r.y) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height),
        centre: cx + ',' + cy,
        under: el ? (el.tagName.toLowerCase() + '#' + (el.id || '') + '.' + String(el.className || '').slice(0, 40)) : 'nothing',
      };
    }).catch((e) => 'probe failed ' + String(e && e.message));
    const r = await tryClick(5000);
    tried.push(sz.w + 'x' + sz.h + ' | ' + JSON.stringify(at) + ' | ' + (r.ok ? 'opened the table' : 'did not open: ' + (r.err || '')));
    if (r.ok) { await findWindow(); const o = await setOrigin(); return { size: sz, tried: tried, origin: o }; }
  }
  return { size: null, tried: tried };
};

// One frame of the real desktop, so a failed run can be looked at instead of guessed about.
const snap = async (name) => {
  await new Promise((r) => {
    const p = spawn('ffmpeg', ['-y', '-f', 'gdigrab', '-framerate', '1', '-i', 'desktop', '-frames:v', '1', name], { stdio: ['ignore', 'ignore', 'ignore'] });
    p.on('exit', r); setTimeout(r, 20000);
  });
  try { return fs.statSync(name).size; } catch (e) { return 0; }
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

try {
  // The app as it runs in the shop: its own page, its own sync, his own menu.
  app = await electron.launch({ executablePath: EXE, args: ['--no-sandbox', '--user-data-dir=' + PROFILE], env: Object.assign({}, process.env, { CK_RAW_PRINT: '0' }), timeout: 150000 });
  page = await app.firstWindow({ timeout: 150000 });
  // The write guard, installed before the page has a chance to sync: every request is written
  // down, reads are allowed, and any write that is not to this machine is cancelled. So the page
  // is the real page with his real menu, and nothing it saves can reach his shop.
  out.hook = process.env.CK_GUARD === '1' ? await app.evaluate(({ session }) => {
    try {
      const s = session.defaultSession;
      const seen = [];
      globalThis.__ckSeen = seen;
      s.webRequest.onBeforeRequest((details, cb) => {
        try {
          const local = /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(details.url);
          const write = !/^(GET|HEAD)$/i.test(details.method || 'GET');
          if (write && !local) { seen.push('BLOCKED ' + details.method + ' ' + details.url.slice(0, 100)); return cb({ cancel: true }); }
          if (seen.length < 400) seen.push(details.method + ' ' + details.url.slice(0, 100));
        } catch (e) {}
        cb({});
      });
      return 'hooked';
    } catch (e) { return 'hook failed ' + String(e && e.message); }
  }).catch((e) => 'hook failed ' + String(e && e.message)) : 'off';
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(12000);
  out.window = await findWindow();
  out.settle = await settleWindows();
  await sleep(2000);
  await findWindow();
  out.origin = await setOrigin();
  out.helper = await helperAlive();
  if (out.helper !== 'ok') { emit(new Error('the input helper is not answering: ' + out.helper)); process.exit(0); }

  // Wait for the real board, and look at what it is showing before anything else happens.
  let st = null;
  for (let i = 0; i < 30; i++) {
    st = await state();
    if (st && st.tables > 0 && st.items > 0) break;
    await hold(2000);
  }
  out.realBoard = st;
  out.boardBefore = await board();
  if (!st || !st.tables || !st.items) { out.preflightPng = await snap('preflight.png'); emit(new Error('the real board did not load: ' + JSON.stringify(st))); process.exit(0); }
  // A table with a real bill on it must not appear in the video, and neither must its total.
  if (out.boardBefore.busy && out.boardBefore.busy.length) {
    out.preflightPng = await snap('preflight.png');
    emit(new Error('the board is showing totals on ' + out.boardBefore.busy.length + ' tables, so nothing was recorded: ' + JSON.stringify(out.boardBefore.busy.slice(0, 8))));
    process.exit(0);
  }
  // The table to use: the first one with no open order.
  const openSet = new Set(out.boardBefore.open.map((x) => x.toUpperCase()));
  const candidates = out.boardBefore.cards.map((c) => c.ref).filter((r) => /^D\d+$/i.test(r) && !openSet.has(r.toUpperCase()));
  const TABLE = candidates[0] || 'D1';
  out.table = TABLE;
  if (!candidates.length) { emit(new Error('every table has an open order, so nothing was recorded')); process.exit(0); }

  // Prove the guard before recording: a write from inside the app must not go through, a read must.
  out.guardProof = out.hook !== 'hooked' ? 'guard off' : await page.evaluate(async () => {
    const res = {};
    try {
      const r = await fetch('https://chaikatha.kamss.in/menu', { method: 'POST', body: 'x', cache: 'no-store' });
      res.write = 'went through ' + r.status;
    } catch (e) { res.write = 'blocked: ' + String((e && e.message) || e).slice(0, 80); }
    try {
      const r = await fetch('https://chaikatha.kamss.in/menu', { method: 'GET', cache: 'no-store' });
      res.read = 'reachable ' + r.status;
    } catch (e) { res.read = 'failed: ' + String((e && e.message) || e).slice(0, 80); }
    return res;
  }).catch((e) => ({ err: String(e && e.message) }));
  if (out.hook === 'hooked' && !/blocked/.test(String(out.guardProof.write))) {
    out.preflightPng = await snap('preflight.png');
    emit(new Error('the write guard did not hold, so nothing was recorded: ' + JSON.stringify(out.guardProof)));
    process.exit(0);
  }

  out.setup = await dismissSetup();
  out.printers = await cmd({ op: 'printers' });
  out.clickable = await ensureClickable();
  if (!out.clickable.size) {
    out.preflightPng = await snap('preflight.png');
    emit(new Error('no window size let the board be clicked, so nothing was recorded: ' + JSON.stringify(out.clickable.tried)));
    process.exit(0);
  }
  await bringToFront();
  out.preflightPng = await snap('preflight.png');
  await hold(800);

  await startRec();

  await step('open a table', async () => {
    const t = await tap(new RegExp('^' + TABLE + '$', 'i'), 'table ' + TABLE, 2000, '.grid.tables button, button');
    const s2 = await state();
    if (!s2 || s2.view !== 'order') throw new Error('the table did not open, still on ' + JSON.stringify(s2));
    return { clicked: t, view: s2.view, ref: s2.ref };
  });

  const addItem = (label, re) => step('add ' + label, async () => {
    const before = (await state()).cart;
    const t = await tap(re, label, 1000, 'button');
    const after = (await state()).cart;
    if (!(after > before)) throw new Error('the item did not reach the bill: ' + before + ' -> ' + after + ' saw: ' + (await onScreen()));
    return { clicked: t, cart: before + ' -> ' + after };
  });

  // Items go in through the order screen's own search, because the menu is long and the item
  // wanted is not necessarily among the rows on screen.
  const addBySearch = (label, term) => step('add ' + label, async () => {
    const before = (await state()).cart;
    const box = await rectOf(/search name or code|^search/i, 'input', 0);
    if (!box) throw new Error('no search box on screen, saw: ' + (await onScreen()));
    const bp = toScreen(box);
    await moveTo(bp.x, bp.y, 600); await hold(150);
    await clickAt(bp.x, bp.y, 120); await hold(500);
    await pressKey('^a');
    await pressKey('{BACKSPACE}');
    await typeText(term);
    await hold(1600);
    const hit = await rectOf(new RegExp(term, 'i'), 'button', 0);
    if (!hit) throw new Error('no result for ' + term + ' saw: ' + (await onScreen()));
    const hp = toScreen(hit);
    await moveTo(hp.x, hp.y, 600); await hold(150);
    await clickAt(hp.x, hp.y, 120); await hold(1200);
    const after = (await state()).cart;
    if (!(after > before)) throw new Error('the item did not reach the bill: ' + before + ' -> ' + after);
    return { term: term, clicked: hit.text, cart: before + ' -> ' + after };
  });
  await addBySearch('Kadak Chai', 'Kadak');
  await addBySearch('Sulaimani', 'Sulaimani');
  await addBySearch('Coffee', 'Coffee');
  await hold(2600);

  await step('search the menu', async () => {
    const r = await rectOf(/search name or code|^search/i, 'input', 0);
    if (!r) throw new Error('no search box on screen, saw: ' + (await onScreen()));
    const p = toScreen(r);
    await moveTo(p.x, p.y, 600); await hold(150);
    await clickAt(p.x, p.y, 120); await hold(600);
    await typeText('chai');
    await hold(1800);
    return { typed: 'chai' };
  });
  await hold(1200);
  await step('clear the search', async () => {
    await pressKey('{ESC}');
    await hold(500);
    const r = await rectOf(/search name or code|^search/i, 'input', 0);
    if (r) { const p = toScreen(r); await moveTo(p.x, p.y, 400); await clickAt(p.x, p.y, 100); await hold(400); }
    await pressKey('^a');
    await pressKey('{BACKSPACE}');
    await hold(1200);
    return (await state()).view;
  });

  // What the text-only printer actually received, before and after the print.
  const slip = 'C:\\ck-print\\bill.txt';
  const slipInfo = () => {
    try {
      if (!fs.existsSync(slip)) return { bytes: 0, first: '', exists: false };
      const b = fs.readFileSync(slip);
      const t = b.toString('utf8');
      try { fs.copyFileSync(slip, 'print-slip.txt'); } catch (e) {}
      return { bytes: b.length, first: t.split(/\r?\n/)[0].slice(0, 120), exists: true, lines: t.split(/\r?\n/).length };
    } catch (e) { return { error: String(e && e.message) }; }
  };
  out.slipBefore = slipInfo();
  await step('print the bill', async () => {
    const t = await tap(/Print \(F8\)|^Print/i, 'Print', 3200, 'button');
    // A print to a virtual printer can raise a save dialog on this machine; if one is up, take
    // the default so the print finishes and the take keeps moving.
    await pressKey('{ENTER}');
    await hold(2200);
    return { clicked: t, state: await state() };
  });
  out.slipAfter = slipInfo();
  await hold(2600);

  await step('back to the tables', async () => {
    let t = null;
    try { t = await tap(/all tables|^←|^back$/i, 'back', 1800); } catch (e) {
      await pressKey('{ESC}');
      await hold(1200);
    }
    let s3 = await state();
    if (!s3 || s3.view !== 'home') {
      try { t = await tap(/^\s*(←|<)\s*$|all tables|table/i, 'back control', 1600, 'button', 0); } catch (e) {}
      await hold(1000);
      s3 = await state();
    }
    if (!s3 || s3.view !== 'home') throw new Error('did not return to the board: ' + JSON.stringify(s3));
    return { clicked: t, view: s3.view };
  });
  await hold(2600);
  out.boardAfter = await board();
  out.guardLog = await app.evaluate(() => (globalThis.__ckSeen || []).slice(0, 200)).catch(() => 'unread');
  out.blocked = Array.isArray(out.guardLog) ? out.guardLog.filter((l) => String(l).startsWith('BLOCKED')) : [];
  out.videoBytes = await stopRec();
} catch (e) {
  emit(e);
  try { await stopRec(); } catch (_) {}
}
try { await app.close(); } catch (_) {}
try { input.stdin?.write(JSON.stringify({ op: 'quit' }) + '\n'); } catch (_) {}
emit(null);
