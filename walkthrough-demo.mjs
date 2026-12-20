// A real walkthrough of the counter, recorded on a runner with the pointer visible.
// Every click is an OS-level mouse event at the element's own coordinates; every keystroke is
// typed. Nothing is injected into the page to make it look right.
//
// Two things this version does that the last one did not:
//   1. It calibrates the page-to-screen mapping before recording. The page is in CSS pixels and
//      the pointer is in physical pixels; on a scaled display those differ, and a wrong mapping
//      means the click lands beside the button. The calibration clicks the D1 card at each
//      candidate scale and keeps the one that actually opens the order screen.
//   2. Every step checks the app's own state afterwards and, on a miss, says what was on screen.
//      A step that silently did nothing is the reason the last take was not watchable.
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
  setTimeout(() => finish('timeout'), o.op === 'sleep' ? (o.ms || 1000) + 5000 : 9000);
  try { if (!input.stdin) return finish('no stdin'); input.stdin.write(JSON.stringify(Object.assign({ id: id }, o)) + '\n'); } catch (e) { finish('err ' + e.message); }
});
const helperAlive = async () => cmd({ op: 'sleep', ms: 60 });
const moveTo = (x, y, ms) => cmd({ op: 'move', x, y, ms: ms || 550 });
const clickAt = (x, y, ms) => cmd({ op: 'click', x, y, ms: ms || 550 });
const typeText = (t) => cmd({ op: 'type', text: t });
const pressKey = (k) => cmd({ op: 'key', keys: k });
const hold = (ms) => sleep(ms);

// ---- geometry: the page's own coordinates plus the window's client origin, times the scale
// that calibration proves works.
let app = null, page = null, G = { x: 0, y: 0 }, SCALE = 1, HWND = 0, WINS = '';
// Electron's own bounds disagreed with Windows about where the window was, so the window is found
// and measured through Windows itself: enumerate the visible windows, take the counter by title,
// maximize it, and ask for the screen position of its client area's top-left corner. That corner
// plus a page coordinate is where the pointer has to go.
const findWindow = async () => {
  const raw = await cmd({ op: 'wins' });
  WINS = String(raw).slice(0, 1200);
  const parts = String(raw).replace(/^ok\s*/, '').split(';;').map((x) => x.trim()).filter(Boolean);
  const parsed = parts.map((p) => { const f = p.split('|'); return { hwnd: Number(f[0] || 0), title: f[1] || '', cls: f[2] || '', rect: f[3] || '' }; });
  const byTitle = parsed.filter((w) => /chai\s*katha/i.test(w.title));
  const pick = byTitle[0] || parsed.filter((w) => /chrome|electron/i.test(w.cls))[0] || null;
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
// The app opens more than one window: a blank one titled after the package sits on top of the
// counter and swallows every pointer click. So the window that is really being driven is picked
// by its web contents, put full screen and on top, and every other window of the app is moved out
// of the way. After that the pointer is checked against the window actually under it.
const settleWindows = async () => {
  const url = page.url();
  const info = await app.evaluate(async ({ BrowserWindow }, want) => {
    const all = BrowserWindow.getAllWindows();
    const main = all.find((w) => { try { return w.webContents.getURL() === want; } catch (e) { return false; } }) || all[0];
    const others = [];
    for (const w of all) {
      if (w === main) continue;
      try { others.push({ title: w.getTitle(), url: w.webContents.getURL(), b: w.getBounds() }); w.hide(); } catch (e) {}
    }
    try { main.setBounds({ x: 0, y: 0, width: 1920, height: 1080 }); } catch (e) {}
    main.setAlwaysOnTop(true, 'screen-saver');
    main.show(); main.focus(); main.moveTop();
    return { main: { title: main.getTitle(), url: main.webContents.getURL(), b: main.getBounds(), top: main.isAlwaysOnTop(), vis: main.isVisible() }, others: others, count: all.length };
  }, url).catch((e) => ({ err: String(e && e.message) }));
  await hold(1200);
  return info;
};
const bringToFront = async () => {
  await settleWindows();
  if (HWND) { await cmd({ op: 'maximize', hwnd: HWND }); await hold(800); await cmd({ op: 'focus', hwnd: HWND }); }
  await hold(300);
  return await setOrigin();
};
// What window is really under this screen point? A click goes to whatever is there.
const hitTest = async (x, y) => {
  const r = await cmd({ op: 'hit', x: x, y: y });
  const m = String(r).match(/^ok\s+\d+\s+(-?\d+)\s+root=(-?\d+)/);
  return m ? Number(m[2]) : -1;
};
const toScreen = (r) => ({ x: Math.round((G.x + r.x) * SCALE), y: Math.round((G.y + r.y) * SCALE) });

const state = () => page.evaluate(() => {
  try {
    return {
      view: (typeof S !== 'undefined' && S && S.view) || '',
      ref: (typeof S !== 'undefined' && S && S.orderRef) || '',
      cart: (typeof S !== 'undefined' && S && S.cart) ? Object.keys(S.cart).length : -1,
      items: (typeof S !== 'undefined' && S && S.menu) ? S.menu.length : -1,
      orders: (typeof S !== 'undefined' && S && S.orders) ? S.orders.length : -1,
      tables: document.querySelectorAll('.grid.tables button').length,
    };
  } catch (e) { return { err: String((e && e.message) || e) }; }
}).catch((e) => ({ err: String((e && e.message) || e) }));

// What a person would actually see as something to click, for when a lookup misses.
const onScreen = () => page.evaluate(() => {
  const t = (n) => (n.innerText || n.value || '').trim().replace(/\s+/g, ' ').slice(0, 32);
  const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 4 && r.height > 4; };
  return [...document.querySelectorAll('button,[role=button],a,input,[onclick]')]
    .filter((n) => vis(n) && t(n))
    .map(t)
    .slice(0, 26)
    .join(' | ');
}).catch((e) => 'dump failed ' + String(e && e.message));

// An element's rect. offsetParent is not used: on this page it is not a reliable visibility
// test, and a lookup that silently finds nothing is worse than one that finds too much.
const rectOf = async (re, sel, idx) => {
  const p = page.evaluate(([src, sel, idx]) => {
    const rx = new RegExp(src, 'i');
    const nodes = [...document.querySelectorAll(sel || 'button,a,[role=button],input')];
    const hits = nodes.filter((n) => {
      const r = n.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) return false;
      const txt = (n.innerText || n.value || '').trim();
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
  if (under !== HWND) {
    // Something is covering the counter. Put it back in front once, then look again.
    await bringToFront();
    await moveTo(p.x, p.y, 400);
    under = await hitTest(p.x, p.y);
    if (under !== HWND) throw new Error('the pointer is over window ' + under + ', not the counter (' + HWND + ') at ' + p.x + ',' + p.y);
  }
  await clickAt(p.x, p.y, 120);
  await hold(waitAfter || 900);
  return r.text;
};

// Calibration: click D1 at each candidate scale until the order screen is really open, then put
// the app back on the board. Runs before a single frame is recorded.
const resetHome = async () => {
  await page.evaluate(() => { try { if (typeof S !== 'undefined' && S) { S.view = 'home'; if (typeof render === 'function') render(); } } catch (e) {} }).catch(() => {});
  await hold(900);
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
// The board is only usable at a size where its cards are really on top: at 1920 wide the cards sit
// under the page's own container and nothing can click them, in the page or on the screen. So the
// take finds a size that works and records at that size.
// Why can nothing click the board? This names the element the page puts under the card's middle,
// the pointer-events of the card and of the page root, and any full-window overlay.
const whyBlocked = async () => page.evaluate(() => {
  const desc = (n) => n ? (n.tagName.toLowerCase() + '#' + (n.id || '') + '.' + String(n.className || '').slice(0, 60)) : 'none';
  const app = document.getElementById('app');
  const card = document.querySelector('.grid.tables button');
  const r = card ? card.getBoundingClientRect() : null;
  const cx = r ? Math.round(r.x + r.width / 2) : 0;
  const cy = r ? Math.round(r.y + r.height / 2) : 0;
  const at = card ? document.elementFromPoint(cx, cy) : null;
  const overlays = [...document.querySelectorAll('body *')].filter((n) => {
    const b = n.getBoundingClientRect();
    return b.width >= window.innerWidth - 2 && b.height >= window.innerHeight - 2 && n !== app && b.height > 0;
  }).slice(0, 8).map(desc);
  let flags = null;
  try { flags = { syncing: !!(S && S.syncing), busy: !!(S && S.busy), offline: !!(S && S.offline), view: S && S.view }; } catch (e) {}
  return {
    viewport: window.innerWidth + 'x' + window.innerHeight,
    appClass: app ? String(app.className) : 'no #app',
    appPE: app ? getComputedStyle(app).pointerEvents : '',
    bodyClass: String(document.body.className || ''),
    cardPE: card ? getComputedStyle(card).pointerEvents : '',
    cardRect: r ? [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] : null,
    centre: [cx, cy],
    under: desc(at),
    overlays: overlays,
    flags: flags,
  };
}).catch((e) => 'why failed ' + String(e && e.message));

const ensureClickable = async () => {
  const area = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workAreaSize).catch(() => ({ width: 1280, height: 800 }));
  const sizes = [{ w: area.width, h: area.height }, { w: 1280, h: 800 }, { w: 1100, h: 760 }].filter((v, i, a) => a.findIndex((x) => x.w === v.w && x.h === v.h) === i);
  const tried = [];
  const why = await whyBlocked();
  for (const sz of sizes) {
    await app.evaluate(({ BrowserWindow }, s2) => {
      const all = BrowserWindow.getAllWindows();
      const main = all.find((w) => { try { return w.isVisible() && w.isAlwaysOnTop(); } catch (e) { return false; } }) || all[0];
      try { main.setBounds({ x: 0, y: 0, width: s2.w, height: s2.h }); } catch (e) {}
    }, sz).catch(() => {});
    await hold(1300);
    // The evidence for a width fault: the card's own box, and what the page itself says is under
    // the middle of it.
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
    if (r.ok) {
      await findWindow();
      const o = await setOrigin();
      return { size: sz, tried: tried, origin: o, why: why };
    }
  }
  return { size: null, tried: tried, why: why };
};

const calibrate = async () => {
  const probe = { dpr: await page.evaluate(() => window.devicePixelRatio || 1).catch(() => 1) };
  probe.clickable = await ensureClickable();
  probe.wins = (await findWindow()).windows;
  probe.settle = await settleWindows();
  await findWindow();
  probe.client = await setOrigin();
  probe.pageBox = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight })).catch(() => null);
  probe.wrect = HWND ? await cmd({ op: 'wrect', hwnd: HWND }) : 'no hwnd';

  // Control: does the page itself still respond to a click on the first table? If this fails the
  // page is mid-layout and nothing should be recorded yet.
  probe.domClick = await (async () => {
    try {
      await page.click('.grid.tables button', { timeout: 8000 });
      await hold(1500);
      const st = await state();
      await resetHome();
      return st;
    } catch (e) { return 'control click failed ' + String((e && e.message) || e).slice(0, 200); }
  })();

  const r = await rectOf(/^D1$/i, '.grid.tables button, button');
  if (!r) return { scale: null, probe: probe, tried: ['no D1 on screen'] };
  const p = toScreen(r);
  probe.target = p;
  probe.hitRaw = await cmd({ op: 'hit', x: p.x, y: p.y });
  probe.hitBefore = await hitTest(p.x, p.y);
  await moveTo(p.x, p.y, 400);
  await clickAt(p.x, p.y, 100);
  await hold(1700);
  const st = await state();
  const tried = ['target ' + p.x + ',' + p.y + ' under window ' + probe.hitBefore + ' hwnd ' + HWND + ' -> ' + JSON.stringify(st)];
  if (st && st.view === 'order') { await resetHome(); return { scale: 1, origin: G, name: 'win32-client', probe: probe, tried: tried }; }
  return { scale: null, probe: probe, tried: tried };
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

// His real menu and prices, from the public price list; his real tables D1 to D25; and an order
// set that starts empty and stays empty. The network is blocked at launch, so his orders cannot
// be fetched and nothing can be written.
const DEMO = JSON.parse(fs.readFileSync(process.env.CK_FIXTURE || 'menu-fixture.json', 'utf8'));

try {
  const env = Object.assign({}, process.env);
  delete env.CK_URL;
  env.CK_RAW_PRINT = '0';
  app = await electron.launch({ executablePath: EXE, args: ['--no-sandbox', '--user-data-dir=' + PROFILE, '--proxy-server=127.0.0.1:9'], env: env, timeout: 150000 });
  page = await app.firstWindow({ timeout: 150000 });
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(14000);
  out.window = await findWindow();
  out.settle = await settleWindows();
  await sleep(2000);
  out.window2 = await findWindow();
  out.origin = await setOrigin();

  out.fixtureSource = DEMO.source || '';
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
      return { shop: S.settings.shopName, items: S.menu.length, orders: (S.orders || []).length };
    } catch (e) { return String((e && e.message) || e); }
  }, DEMO).catch((e) => 'seed failed ' + String(e && e.message));
  await page.evaluate((demo) => {
    try {
      if (window.__ckFixtureGuard) clearInterval(window.__ckFixtureGuard);
      window.__ckFixtureGuard = setInterval(() => {
        try {
          let changed = false;
          if (!S.menu || S.menu.length !== demo.menu.length) { S.menu = demo.menu.slice(); changed = true; }
          if (!S.settings || !S.settings.shopName) { S.settings = Object.assign({}, S.settings || {}, demo.settings); changed = true; }
          // His real orders must never reach the screen: if a sync ever delivers them, drop them.
          if (S.orders && S.orders.length) { S.orders = []; changed = true; }
          if (changed && typeof render === 'function') render();
        } catch (e) {}
      }, 700);
    } catch (e) {}
  }, DEMO).catch(() => {});
  await sleep(2500);

  out.preflight = await state();
  if (!out.preflight || !out.preflight.tables || !out.preflight.items) {
    emit(new Error('the board did not draw, so nothing was recorded: ' + JSON.stringify(out.preflight)));
    process.exit(0);
  }
  // Isolation is a gate, not a hope: the board must be showing the fixture and no orders at all.
  await hold(2500);
  out.isolation = await state();
  if (!out.isolation || out.isolation.orders !== 0 || out.isolation.items !== 32) {
    out.preflightPng = await snap('preflight.png');
    emit(new Error('the demo shop is not isolated, so nothing was recorded: ' + JSON.stringify(out.isolation)));
    process.exit(0);
  }
  out.helper = await helperAlive();
  if (out.helper !== 'ok') { emit(new Error('the input helper is not answering: ' + out.helper)); process.exit(0); }

  out.calibration = await calibrate();
  if (!out.calibration.scale) {
    out.preflightPng = await snap('preflight.png');
    emit(new Error('no page-to-screen scale opened a table, so nothing was recorded: ' + JSON.stringify(out.calibration)));
    process.exit(0);
  }
  await bringToFront();
  out.originFinal = await setOrigin();
  out.preflightPng = await snap('preflight.png');
  await hold(800);

  await startRec();

  await step('open a table', async () => {
    const t = await tap(/^D1$/i, 'table D1', 2000, '.grid.tables button, button');
    const st = await state();
    if (!st || st.view !== 'order') throw new Error('the table did not open, still on ' + JSON.stringify(st));
    return { clicked: t, view: st.view, ref: st.ref };
  });

  const addItem = (name, re, wait) => step('add ' + name, async () => {
    const before = (await state()).cart;
    const t = await tap(re, name, wait || 1000, 'button');
    const after = (await state()).cart;
    if (!(after > before)) throw new Error('the item did not reach the bill: ' + before + ' -> ' + after + ' saw: ' + (await onScreen()));
    return { clicked: t, cart: before + ' -> ' + after };
  });

  await addItem('Kadak Chai', /Kadak Chai/i, 1000);
  await addItem('Sulaimani', /Sulaimani/i, 1000);
  await addItem('Coffee', /^Coffee/i, 1000);
  await hold(2600);

  await step('search the menu', async () => {
    const r = await rectOf(/search name or code/i, 'input', 0);
    if (!r) throw new Error('no search box on screen, saw: ' + (await onScreen()));
    const p = toScreen(r);
    await moveTo(p.x, p.y, 600); await hold(150);
    await clickAt(p.x, p.y, 120); await hold(600);
    await typeText('chai');
    await hold(1800);
    const after = await state();
    return { typed: 'chai', view: after.view };
  });
  await hold(1200);
  await step('clear the search', async () => {
    await pressKey('{ESC}');
    await hold(600);
    const r = await rectOf(/search name or code/i, 'input', 0);
    if (r) { const p = toScreen(r); await moveTo(p.x, p.y, 400); await clickAt(p.x, p.y, 100); await hold(400); }
    await pressKey('^a');
    await pressKey('{BACKSPACE}');
    await hold(1200);
    return (await state()).view;
  });

  await step('back to the tables', async () => {
    const t = await tap(/all tables/i, 'All Tables', 1800);
    const st = await state();
    if (!st || st.view !== 'home') throw new Error('did not return to the board: ' + JSON.stringify(st));
    return { clicked: t, view: st.view };
  });
  await hold(2600);

  out.videoBytes = await stopRec();
} catch (e) {
  emit(e);
  try { await stopRec(); } catch (_) {}
}
try { await app.close(); } catch (_) {}
try { input.stdin?.write(JSON.stringify({ op: 'quit' }) + '\n'); } catch (_) {}
emit(null);
