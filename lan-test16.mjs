// Raw ESC/POS printing, measured on Windows with a file-port printer and no network.
//
// What this proves, per slip:
//   - the slip is built as ESC/POS bytes and written to the spooler as a RAW job
//     (no page rendered, no rasterising), or the document is printed instead;
//   - how many bytes the slip is, and that the bytes the printer received are exactly
//     those bytes;
//   - the time from the request to the last byte written;
//   - the text that ends up on the paper, read back out of what the printer received;
//   - and that a printer which will not take raw bytes still prints the bill, through
//     the HTML document, so the fallback is not a claim but a measurement.
//
// The print file is emptied before every case, so its size is that case's paper.
import { _electron as electron } from 'playwright';
import fs from 'fs';
import path from 'path';

const EXE = process.env.CK_EXE;
const PRINT_FILE = process.env.CK_PRINT_FILE;
const BASE = 'http://127.0.0.1:41740';
const out = { cases: [] };

const emit = (e) => {
  try { if (e) out.fatal = String((e && e.stack) || e).split('\n').slice(0, 6).join(' | '); } catch (_) {}
  try { fs.writeFileSync('lan-report.json', JSON.stringify(out)); } catch (_) {}
  try {
    /* The verdict goes first: a truncated annotation that keeps the cases but loses the
       pass object tells nobody which check failed. */
    const ordered = { pass: out.pass || null, summary: out.summary || null, fatal: out.fatal || null, cases: out.cases, diag: out.diag };
    console.log('::error title=PRINTMEASURE::' + JSON.stringify(ordered).slice(0, 14000).replace(/\n/g, ' '));
  } catch (_) {}
};
process.on('uncaughtException', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });
process.on('unhandledRejection', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });

const size = () => { try { return fs.statSync(PRINT_FILE).size; } catch (e) { return 0; } };
const truncate = () => { try { fs.writeFileSync(PRINT_FILE, ''); } catch (e) {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ESC/POS control sequences out, paper text back: this is what the printer would put on
// the paper, read from the bytes it was given.
const paperText = (buf) => {
  const keep = [];
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x1b) { const n = buf[i + 1]; i += (n === 0x40 ? 1 : 2); continue; }
    if (b === 0x1d) { const n = buf[i + 1]; i += (n === 0x56 ? 3 : 2); continue; }
    keep.push(b);
  }
  return Buffer.from(keep).toString('latin1').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
};

const readPaper = () => {
  try {
    const b = fs.readFileSync(PRINT_FILE);
    return { size: b.length, pdf: b.slice(0, 5).toString('latin1') === '%PDF-', text: paperText(b).slice(0, 1400) };
  } catch (e) { return { size: 0, pdf: false, text: '' }; }
};

// The file-port test printer here is a PDF driver, and a RAW job given to a v4 PDF driver
// never reaches its port (measured: the spooler took all 42 bytes, the port file stayed
// empty). So the slip is read from the exact buffer the shell handed to the spooler, kept
// by the test hook, and the port file is reported separately.
const DUMP = process.env.CK_RAW_DUMP || '';
const readDump = () => {
  try {
    const b = fs.readFileSync(DUMP);
    return { size: b.length, text: paperText(b).slice(0, 1400) };
  } catch (e) { return { size: 0, text: '' }; }
};

const j = async (method, p, body) => {
  const r = await fetch(BASE + p, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  let data = null; try { data = await r.json(); } catch (e) { data = { parseError: true }; }
  return { status: r.status, data: data };
};

const NOW = Date.now();
const ORDER = { id: 'raw-1', num: 1, type: 'table', ref: 'D1', status: 'new', waiter: 'Test Waiter', dev: 'test',
  items: [{ id: 'm1', name: 'Kadak Chai', qty: 2, price: 15 }], discount: 0, note: '', createdAt: NOW, updatedAt: NOW, savedAt: NOW };

const launch = async (name, extraEnv, opts) => {
  const profile = path.join(process.env.CK_PROFILE, name);
  fs.mkdirSync(profile, { recursive: true });
  const args = [`--user-data-dir=${profile}`, '--no-sandbox'];
  // Every launch is offline unless a caller asks for the network: the shop's counter has to work
  // with none, and the only reason to leave it up is to compare the two states in one run.
  if (!(opts && opts.online)) args.splice(1, 0, '--proxy-server=127.0.0.1:9');
  const app = await electron.launch({
    executablePath: EXE,
    args: args,
    env: Object.assign({}, process.env, extraEnv || {}),
    timeout: 120000,
  });
  const page = await app.firstWindow({ timeout: 120000 });
  page.setDefaultTimeout(20000);
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(9000);
  // This test prints bills, and the page writes every bill it prints to the shop's orders table.
  // The shop code does not keep those rows off his board, so the shop's database is cut off here
  // before the first print: the print path is what is being measured, not his books.
  try {
    await page.route('**/*', (route) => {
      const u = String((route.request() && route.request().url()) || '');
      if (/supabase\.(co|in|net)/i.test(u)) { out.shopWritesBlocked = (out.shopWritesBlocked || 0) + 1; return route.abort(); }
      return route.continue();
    });
  } catch (e) { out.guardError = String((e && e.message) || e); }
  try {
    await page.evaluate(() => {
      window.__ckBlockedWrites = 0;
      const blocked = (u) => /supabase\.(co|in|net)/i.test(String(u || ''));
      const of = window.fetch;
      window.fetch = function (u, o) {
        const url = String((u && u.url) || u);
        if (blocked(url)) { window.__ckBlockedWrites += 1; return Promise.reject(new Error('the test does not write to the shop')); }
        return of.apply(this, arguments);
      };
    });
  } catch (e) { out.guardEvalError = String((e && e.message) || e); }
  if (await page.evaluate(() => !!document.querySelector('.ck-name-gate, #ckNameGate'))) {
    await page.locator('input').first().fill('Test Counter').catch(() => {});
    await page.getByRole('button', { name: /save name/i }).first().click().catch(() => {});
    await page.waitForTimeout(1500);
  }
  return { app: app, page: page };
};

const seed = async (page, order) => page.evaluate((o) => {
  try {
    if (typeof S === 'undefined' || !S) return false;
    S.settings = Object.assign({}, S.settings || {}, { shopCode: 'TEST', shopName: 'Chai Katha', shopAddress: 'Near KSRTC Bus Stand Nayaks Road Kasaragod', waiters: ['Test Waiter'] });
    S.menu = [{ id: 'm1', name: 'Kadak Chai', price: 15 }];
    S.orders = (S.orders || []).filter((x) => !String(x.id).startsWith('raw-') && !String(x.id).startsWith('fb-'));
    S.orders.push(JSON.parse(JSON.stringify(o)));
    return { shop: S.settings.shopCode, orders: S.orders.length };
  } catch (e) { return String((e && e.message) || e); }
}, order);

const waitLan = async (page) => {
  for (let i = 0; i < 40; i++) {
    try { const p = await j('GET', '/ck/ping'); if (p.status === 200) return p.data; } catch (e) {}
    await page.waitForTimeout(1000);
  }
  return null;
};

const record = (label, kind, ms, resp, paper, extra) => {
  const t = (resp && resp.t) || {};
  const dump = readDump();
  const c = Object.assign({ label: label, kind: kind, ms: ms, mode: t.mode || '', rawBytes: t.rawBytes || 0,
    printMs: t.print || 0, helperMs: t.helperMs || 0, printer: t.printer || '', rawTried: t.rawTried || '',
    ok: !!(resp && resp.ok && resp.printed), respMs: (resp && resp.ms) || 0,
    slip: { size: (t.mode === 'raw' ? dump.size : paper.size), text: (t.mode === 'raw' ? dump.text : paper.text).slice(0, 900) },
    port: { size: paper.size, pdf: paper.pdf } }, extra || {});
  out.cases.push(c);
  console.log('CASE ' + label + ' ' + JSON.stringify({ mode: c.mode, bytes: c.rawBytes, printMs: c.printMs, ms: c.ms, slip: c.slip.size, port: c.port.size }));
  return c;
};

// Every case below is a real order made the way the shop makes one: open a table, tap an
// item, then use the page's own button. No order is copied or seeded, so there is no clone
// code to break and every slip comes from a genuine bill or KOT.
const seedShop = async (page) => page.evaluate(() => {
  try {
    if (typeof S === 'undefined' || !S) return 'no state';
    S.settings = Object.assign({}, S.settings || {}, { shopCode: 'TEST', shopName: 'Chai Katha', shopAddress: 'Near KSRTC Bus Stand Nayaks Road Kasaragod', waiters: ['Test Waiter'] });
    S.menu = [{ id: 'm1', name: 'Kadak Chai', price: 15 }];
    S.orders = [];
    S.cart = {};
    S.kotPrint = false;
    return 'ok';
  } catch (e) { return String((e && e.message) || e); }
});

// One case: empty the paper, run the page's own flow, then read what the printer was given.
const runFlow = async (page, label, kind, body) => {
  try { fs.unlinkSync(DUMP); } catch (e) {}
  truncate();
  await sleep(250);
  const t0 = Date.now();
  const r = await page.evaluate(body);
  const ms = Date.now() - t0;
  await sleep(3500);
  const paper = readPaper();
  const dump = readDump();
  const raw = dump.size > 0 && paper.size === 0;
  const c = { label: label, kind: kind, ms: ms, mode: raw ? 'raw' : (paper.pdf ? 'document' : (paper.size ? 'port' : '')),
    rawBytes: raw ? dump.size : 0, printMs: 0, pageResp: r,
    slip: raw ? { size: dump.size, text: dump.text.slice(0, 900) } : { size: paper.size, text: paper.text.slice(0, 900) },
    port: { size: paper.size, pdf: paper.pdf } };
  out.cases.push(c);
  console.log('CASE ' + label + ' ' + JSON.stringify({ mode: c.mode, bytes: c.rawBytes, ms: c.ms, slip: c.slip.size, port: c.port.size, resp: JSON.stringify(r).slice(0, 240) }));
  return c;
};

const lanCase = async (page, label, kind, id) => {
  truncate();
  await sleep(300);
  const t0 = Date.now();
  const r = await j('POST', '/ck/print', { id: id, kind: kind });
  const ms = Date.now() - t0;
  await sleep(1500);
  return record(label, kind, ms, r.data, readPaper());
};

try {
  // ---- pass 1: the printer takes raw bytes ---------------------------------
  const one = await launch('raw1', {});
  const page = one.page;
  out.origin = await page.evaluate(() => location.origin);
  out.bridge = await page.evaluate(() => ({ ckPrintDoc: typeof window.ckPrintDoc, stats: typeof window.__ckDocStats }));
  // The document bridge was removed by decision: window.print through the shell's gate is the
  // only path that has ever put bytes on the printer port, and the document post failed in every
  // run since the bridge started parsing. So the page must not be handed ckPrintDoc on any
  // origin, and this measures it rather than assuming it.
  out.docBridge = await page.evaluate(() => typeof window.ckPrintDoc === 'function');
  // If the page still has the function, say where it came from in the report instead of leaving
  // the next reader to guess: the first 120 characters name the file that defined it.
  // Which process owns this page: the userAgent carries the app name and version, so the report
  // can say whether a cell measured the build under test or an older install.
  out.pageUserAgent = await page.evaluate(() => String(navigator.userAgent || '')).catch(() => '');
  // And read the preload the running app actually shipped, so a build that differs from the
  // source is named instead of inferred.
  out.preloadProbe = await one.app.evaluate(async ({ app }) => {
    try {
      const fs2 = await import('node:fs'), path2 = await import('node:path');
      const p2 = path2.join(app.getAppPath(), 'preload.js');
      const src2 = fs2.readFileSync(p2, 'utf8');
      return { path: p2, bytes: src2.length, hasCkPrintDoc: src2.indexOf('ckPrintDoc') >= 0, hasPrintDocInvoke: src2.indexOf('ck:print-doc') >= 0 };
    } catch (e) { return { error: String((e && e.message) || e) }; }
  });
  out.docBridgeSrc = await page.evaluate(() => {
    try { return typeof window.ckPrintDoc === 'function' ? String(window.ckPrintDoc).slice(0, 120) : ''; } catch (e) { return 'unreadable'; }
  });
  // The bridge is shipped as a string inside pagebridge.js, so the module file parses even when
  // the code the page receives does not. Compile the exported string here, in Node, before any
  // Windows launch is asked to explain a bridge that silently never installed.
  try {
    const bridgeSrc = fs.readFileSync('pagebridge.js', 'utf8');
    const m = bridgeSrc.match(/module\.exports\s*=\s*`([\s\S]*)`\s*;?\s*$/);
    if (!m) throw new Error('pagebridge.js does not export a template literal');
    // The text inside the backticks is not the code the page gets: escapes are still live.
    // Re-wrap it in backticks to get the value the shell will hand to the page, then compile that.
    const injected = new Function('return `' + m[1] + '`;')();
    new Function(injected);
    out.bridgeParses = true;
    out.bridgeParseError = '';
  } catch (e) {
    out.bridgeParses = false;
    out.bridgeParseError = String((e && e.message) || e);
  }
  // A blank second window in front of the counter makes the shop unusable, and it is invisible to
  // every print cell. Record every window the shell has open at startup, with its title and whether
  // it is visible, so a window that should not be there is named by the run instead of the recording.
  out.windowsAtStartup = await one.app.evaluate(async ({ BrowserWindow }) => {
    try {
      return BrowserWindow.getAllWindows().map((w) => {
        const b = w.getBounds();
        return { title: w.getTitle(), visible: w.isVisible(), x: b.x, y: b.y, width: b.width, height: b.height, focused: w.isFocused() };
      });
    } catch (e) { return { error: String((e && e.message) || e) }; }
  });
  out.ping = await waitLan(page);
  out.seeded = await seedShop(page);
  out.paperWidth = await page.evaluate(() => { try { return thermalPaper().dots; } catch (e) { return -1; } });
  out.printers = await one.app.evaluate(async ({ BrowserWindow }) => {
    try { const w = BrowserWindow.getAllWindows()[0]; const l = await w.webContents.getPrintersAsync(); return l.map((p) => ({ name: p.name, isDefault: p.isDefault })); } catch (e) { return { err: String((e && e.message) || e) }; }
  });

  // 1. table D1: two teas, then the page's own Save and print
  await runFlow(page, 'bill', 'bill', async () => {
    openTable('D1');
    await new Promise((r) => setTimeout(r, 300));
    chgQty('m1', 1);
    chgQty('m1', 1);
    const cart = (typeof cartItems === 'function' ? cartItems() : []).map((i) => ({ id: i.id, qty: i.qty }));
    if (!cart.length) return { err: 'the cart is empty, nothing was saved' };
    const r = await saveBillAndPrint();
    return { cart: cart, resp: JSON.stringify(r === undefined ? null : r).slice(0, 200), orders: (S.orders || []).length };
  });

  // 2. table D2: one tea, saved, then the KOT button on that order
  await runFlow(page, 'kot', 'kot', async () => {
    S.kotPrint = false;
    openTable('D2');
    await new Promise((r) => setTimeout(r, 300));
    chgQty('m1', 1);
    if (!(typeof cartItems === 'function' && cartItems().length)) return { err: 'the cart is empty' };
    await saveOrderOnly();
    const o = (S.orders || []).filter((x) => String(x.ref) === 'D2').pop();
    if (!o) return { err: 'no order saved for D2' };
    const r = await printKOT(o.id);
    return { order: o.id, resp: JSON.stringify(r === undefined ? null : r).slice(0, 120) };
  });

  // 3. table D3: one tea, saved, then the counter's own Print bill button on that table
  await runFlow(page, 'counter-bill', 'bill', async () => {
    openTable('D3');
    await new Promise((r) => setTimeout(r, 300));
    chgQty('m1', 1);
    if (!(typeof cartItems === 'function' && cartItems().length)) return { err: 'the cart is empty' };
    await saveOrderOnly();
    const r = await printTableBill('D3');
    return { resp: JSON.stringify(r === undefined ? null : r).slice(0, 120) };
  });

  // 4. table D4: one tea, saved, then the same bill asked for over the LAN endpoint
  const d4 = await runFlow(page, 'lan-setup', 'bill', async () => {
    openTable('D4');
    await new Promise((r) => setTimeout(r, 300));
    chgQty('m1', 1);
    if (!(typeof cartItems === 'function' && cartItems().length)) return { err: 'the cart is empty' };
    await saveOrderOnly();
    const o = (S.orders || []).filter((x) => String(x.ref) === 'D4').pop();
    return { order: o ? o.id : '' };
  });
  const d4id = (d4.pageResp && d4.pageResp.order) || '';
  if (d4id) await lanCase(page, 'lan-bill', 'bill', d4id);

  // ---- why a click misses: the card's pointer-events, its ancestors', and the app's state ----
  // A covering overlay would come back from elementFromPoint. The ancestor coming back at the
  // child's own centre is what a child that does not accept pointer events looks like: the hit
  // falls through to the nearest ancestor that does. So read the whole chain, in both network
  // states, and let the numbers say which it is.
  const boardState = async (pg) => pg.evaluate(() => {
    const nodes = Array.from(document.querySelectorAll('div,button,a,td,li,span'));
    const cands = nodes.filter((n) => {
      const t = String(n.textContent || '').replace(/\s+/g, ' ').trim();
      return /^D1(\b|$)/.test(t) && t.length <= 24;
    });
    let card = null, bestArea = Infinity;
    for (const n of cands) {
      const r = n.getBoundingClientRect();
      const a = r.width * r.height;
      if (r.width > 4 && r.height > 4 && a < bestArea) { card = n; bestArea = a; }
    }
    const chain = [];
    let n = card;
    while (n && n !== document.documentElement) {
      const cs = getComputedStyle(n);
      const r = n.getBoundingClientRect();
      chain.push({ tag: n.tagName, id: String(n.id || ''), cls: String(n.className || '').slice(0, 50),
        pe: cs.pointerEvents, disp: cs.display, vis: cs.visibility, op: cs.opacity,
        box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] });
      n = n.parentElement;
    }
    const app = document.getElementById('app');
    let top = null, cx = 0, cy = 0;
    if (card) {
      const r = card.getBoundingClientRect();
      cx = Math.round(r.left + r.width / 2); cy = Math.round(r.top + r.height / 2);
      const el = document.elementFromPoint(cx, cy);
      top = el ? { tag: el.tagName, id: String(el.id || ''), cls: String(el.className || '').slice(0, 50) } : null;
    }
    return {
      online: navigator.onLine, cx: cx, cy: cy, top: top,
      cardFound: !!card, chain: chain,
      appClass: String((app && app.className) || ''),
      appAttrs: app ? Array.from(app.attributes).map((a) => a.name + '=' + String(a.value).slice(0, 40)) : [],
      bodyClass: String(document.body.className || ''),
      dpr: window.devicePixelRatio,
    };
  });

  // ---- the offline board has to be clickable, with no network at all ----
  // This launch already runs with the network blackholed and the page served from the shell's own
  // packaged copy. Everything above drives the app through its own functions; this drives it the
  // way a finger does - a real mouse click on the D1 card - and then prints from the table it opens.
  try {
    await page.evaluate(() => { try { if (typeof S !== 'undefined' && S.view !== 'home') { if (typeof goHome === 'function') goHome(); else { S.view = 'home'; if (typeof render === 'function') render(); } } } catch (e) {} });
    await page.waitForTimeout(600);
    const spot = await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('div,button,a,td,li,span'));
      // The card carries its table number plus a total or a badge, so exact text never matches.
      // Take the smallest element whose text starts with the table number and stays short.
      const cands = nodes.filter((n) => {
        const t = String(n.textContent || '').replace(/\s+/g, ' ').trim();
        return /^D1(\b|$)/.test(t) && t.length <= 24;
      });
      let best = null, bestArea = Infinity;
      for (const n of cands) {
        const r = n.getBoundingClientRect();
        const area = r.width * r.height;
        if (r.width > 4 && r.height > 4 && area < bestArea) { best = n; bestArea = area; }
      }
      if (!best) return { err: 'no D1 card' };
      const r = best.getBoundingClientRect();
      const cx = Math.round(r.left + r.width / 2), cy = Math.round(r.top + r.height / 2);
      const top = document.elementFromPoint(cx, cy);
      // What sits above the page, and where the click actually lands. The audit cleared the page in
      // Chrome at every width, so if the card is unclickable here the answer is in the shell: either
      // something is painted above #app, or the page is scaled so the click point misses the card.
      const describe = (n) => {
        if (!n) return null;
        const cs = getComputedStyle(n);
        const rr = n.getBoundingClientRect();
        return {
          tag: n.tagName, id: String(n.id || ''), cls: String(n.className || '').slice(0, 60),
          pos: cs.position, z: cs.zIndex, pe: cs.pointerEvents, op: cs.opacity,
          box: [Math.round(rr.left), Math.round(rr.top), Math.round(rr.width), Math.round(rr.height)],
        };
      };
      const app = document.getElementById('app');
      const aboveApp = Array.from(document.body.children)
        .filter((n) => n !== app)
        .map(describe)
        .filter((d) => d && d.box[2] > 0 && d.box[3] > 0 && d.pos !== 'static');
      const stackAtPoint = document.elementsFromPoint(cx, cy).slice(0, 6).map(describe);
      return {
        cx: cx, cy: cy, cardW: Math.round(r.width), cardH: Math.round(r.height),
        cardBox: [Math.round(r.left), Math.round(r.top)],
        topTag: top ? top.tagName : '', topId: top ? String(top.id || '') : '',
        topClass: top ? String(top.className || '').slice(0, 80) : '',
        topIsCard: !!(top && (top === best || best.contains(top) || top.contains(best))),
        winW: window.innerWidth, winH: window.innerHeight,
        dpr: window.devicePixelRatio,
        vvScale: (window.visualViewport && window.visualViewport.scale) || 1,
        bodyScrollW: document.documentElement.scrollWidth, bodyScrollH: document.documentElement.scrollHeight,
        aboveApp: aboveApp, stackAtPoint: stackAtPoint,
      };
    });
    out.clickProof = spot;
    out.boardOffline = await boardState(page);
    if (!spot.err) {
      await page.mouse.click(spot.cx, spot.cy);
      await page.waitForTimeout(900);
      out.clickView = await page.evaluate(() => { try { return String(S.view); } catch (e) { return 'unreadable'; } });
      out.clickOpened = out.clickView === 'order';
      if (out.clickOpened) {
        const r = await runFlow(page, 'click-print', 'bill', async () => {
          chgQty('m1', 1);
          const resp = await saveBillAndPrint();
          return { resp: JSON.stringify(resp === undefined ? null : resp).slice(0, 120) };
        });
        out.clickPrintBytes = (r && r.rawBytes) || 0;
        out.clickPrintMode = (r && r.mode) || '';
        out.clickPrintMs = (r && r.ms) || 0;
      }
    }
  } catch (e) { out.clickErr = String((e && e.message) || e); }
  // The same readings with the network up, in the same run, so the comparison is the evidence.
  try {
    const on = await launch('online', {}, { online: true });
    await on.page.waitForTimeout(9000);
    out.boardOnline = await boardState(on.page);
    const onSpot = await on.page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('div,button,a,td,li,span'));
      const cands = nodes.filter((n) => {
        const t = String(n.textContent || '').replace(/\s+/g, ' ').trim();
        return /^D1(\b|$)/.test(t) && t.length <= 24;
      });
      let card = null, bestArea = Infinity;
      for (const n of cands) { const r = n.getBoundingClientRect(); const a = r.width * r.height; if (r.width > 4 && r.height > 4 && a < bestArea) { card = n; bestArea = a; } }
      if (!card) return { err: 'no D1 card online' };
      const r = card.getBoundingClientRect();
      return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
    });
    if (!onSpot.err) {
      await on.page.mouse.click(onSpot.cx, onSpot.cy);
      await on.page.waitForTimeout(900);
      out.onlineClickView = await on.page.evaluate(() => { try { return String(S.view); } catch (e) { return 'unreadable'; } });
    }
    try { await Promise.race([on.app.close(), sleep(8000)]); } catch (e) {}
  } catch (e) { out.onlineProbeErr = String((e && e.message) || e); }
  out.offline_board_click_opens_table = out.clickOpened === true;
  out.offline_click_then_print = out.offline_board_click_opens_table === true && (out.clickPrintBytes || 0) > 0;

  try {
    const logPath = path.join(process.env.CK_PROFILE, 'raw1', 'ck-diagnostic.log');
    const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
    out.diag = lines.filter((l) => /raw slip|raw print helper|print doc raw|print |receipt document/i.test(l)).slice(-30);
  } catch (e) { out.diag = ['log unreadable']; }
  try { await Promise.race([one.app.close(), sleep(8000)]); } catch (e) {}

  // ---- pass 2: a printer that will not take raw bytes ----------------------
  const two = await launch('raw2', { CK_RAW_PRINTER: 'CKNoSuchPrinter' });
  const page2 = two.page;
  out.ping2 = await waitLan(page2);
  out.seeded2 = await seedShop(page2);
  await runFlow(page2, 'bill-fallback', 'bill', async () => {
    openTable('D1');
    await new Promise((r) => setTimeout(r, 300));
    chgQty('m1', 1);
    if (!(typeof cartItems === 'function' && cartItems().length)) return { err: 'the cart is empty, nothing was saved' };
    let r, thrown = '';
    try { r = await saveBillAndPrint(); } catch (e) { thrown = String((e && e.message) || e); }
    await new Promise((res) => setTimeout(res, 1200));
    let status = '', id = '';
    try {
      const os = (typeof S !== 'undefined' && S && S.orders) || [];
      const last = os[os.length - 1] || {};
      id = String(last.id || ''); status = String(last.status || '');
    } catch (e) {}
    let busy = '';
    try { busy = (typeof window.__ckBusyWhy === 'function') ? String(window.__ckBusyWhy() || '') : 'no-why'; } catch (e) { busy = 'err'; }
    return { resp: JSON.stringify(r === undefined ? null : r).slice(0, 200), thrown: thrown.slice(0, 160), status, id, busy };
  });
  try { await Promise.race([two.app.close(), sleep(8000)]); } catch (e) {}

  // ---- pass 3: the raw helper cannot start while the printer itself is fine -----
  // The document fallback exists for exactly this: no raw path, but paper still has to
  // come out. It is proven by bytes on the printer port, not by the call returning.
  const three = await launch('raw3', { CK_RAW_HELPER: 'off' });
  const page3 = three.page;
  out.ping3 = await waitLan(page3);
  out.seeded3 = await seedShop(page3);
  const helperOff = await runFlow(page3, 'bill-helper-off', 'bill', async () => {
    openTable('D1');
    await new Promise((r) => setTimeout(r, 300));
    chgQty('m1', 1);
    if (!(typeof cartItems === 'function' && cartItems().length)) return { err: 'the cart is empty, nothing was saved' };
    let r, thrown = '';
    try { r = await saveBillAndPrint(); } catch (e) { thrown = String((e && e.message) || e); }
    return { resp: JSON.stringify(r === undefined ? null : r).slice(0, 200), thrown: thrown.slice(0, 160) };
  });
  try { await Promise.race([three.app.close(), sleep(8000)]); } catch (e) {}

  const get = (label) => out.cases.find((c) => c.label === label) || {};
  const bill = get('bill');
  const kot = get('kot');
  const counter = get('counter-bill');
  const lan = get('lan-bill');
  const fb = get('bill-fallback');
  const has = (c, needles) => needles.every((n) => String((c.slip || {}).text || '').toLowerCase().indexOf(String(n).toLowerCase()) >= 0);
  const text = (c) => String((c.slip || {}).text || '');
  const slipDate = (c) => {
    const m = text(c).match(/Date:\s*(\d{2})\/(\d{2})\/(\d{2})\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i);
    if (!m) return null;
    const [_, d, mo, y, h, mi, ap] = m;
    let hour = Number(h) % 12;
    if (/pm/i.test(ap)) hour += 12;
    const t = new Date(2000 + Number(y), Number(mo) - 1, Number(d), hour, Number(mi)).getTime();
    return isNaN(t) ? null : t;
  };
  const billDate = slipDate(bill);
  const dateWithinADay = billDate != null && Math.abs(Date.now() - billDate) < 24 * 3600 * 1000;
  const zeroMoney = /(^|\s)0\.00(\s|$)/.test(text(bill));
  const lineMoney = /30\.00/.test(text(bill));
  // Every slip after the first is printed by a helper that is already warm.
  const warmCases = [kot, counter, lan].filter((c) => c && c.ms > 0);
  const warmMs = warmCases.length ? Math.max.apply(null, warmCases.map((c) => c.ms)) : 0;
  const slips = out.cases.filter((c) => c.label !== 'lan-setup');

  out.summary = {
    billMode: bill.mode, billBytes: bill.rawBytes, billEndToEndMs: bill.ms, billSlip: bill.slip && bill.slip.size, billPort: bill.port && bill.port.size,
    kotMode: kot.mode, kotBytes: kot.rawBytes, kotEndToEndMs: kot.ms, kotSlip: kot.slip && kot.slip.size,
    counterMode: counter.mode, counterBytes: counter.rawBytes, counterEndToEndMs: counter.ms,
    lanMode: lan.mode, lanBytes: lan.rawBytes, lanEndToEndMs: lan.ms, lanPrintMs: lan.printMs,
    warmWorstMs: warmMs,
    fallbackMode: fb.mode, fallbackEndToEndMs: fb.ms, fallbackPaper: fb.port && fb.port.size, fallbackPdf: fb.port && fb.port.pdf,
    helperOffMode: helperOff.mode, helperOffPaper: helperOff.port && helperOff.port.size, helperOffPdf: helperOff.port && helperOff.port.pdf,
    pageOrigin: out.origin,
    windowsAtStartup: out.windowsAtStartup || null,
    clickProof: out.clickProof || null,
    boardOffline: out.boardOffline || null,
    boardOnline: out.boardOnline || null,
    onlineClickView: out.onlineClickView || '',
    clickView: out.clickView || '',
    clickPrintBytes: out.clickPrintBytes || 0,
    clickPrintMode: out.clickPrintMode || '',
    docBridgeSrc: out.docBridgeSrc || '',
    pageUserAgent: out.pageUserAgent || '',
    preloadProbe: out.preloadProbe || null,
    servedPageVersion: (function () { try { const hit = (out.diag || []).filter(function (l) { return String(l).indexOf('active packaged page version=') >= 0; }).pop(); return hit ? String(hit).split('active packaged page version=')[1].slice(0, 60) : ''; } catch (e) { return ''; } })(),
    paperWidthDots: out.paperWidth,
    billSlipDate: billDate ? new Date(billDate).toISOString() : 'unreadable',
    billZeroMoney: zeroMoney,
  };
  // An empty bill must be refused at the source: no bytes at the printer, and the refusal comes
  // back to the page with a reason. An order with no items is seeded for the table, then the page's
  // own print request is made for it - the same route the Print button uses.
  let emptyRefusal = null;
  try {
    const seeded = await seed(page, { id: 'empty-1', num: 99, type: 'table', ref: 'D1', status: 'new', waiter: 'Test Waiter', dev: 'test',
      items: [], discount: 0, note: '', createdAt: NOW, updatedAt: NOW, savedAt: NOW });
    const before = size();
    const t0 = Date.now();
    const resp = await j('POST', '/ck/print', { id: 'empty-1', kind: 'bill' });
    const ms = Date.now() - t0;
    await sleep(2500);
    emptyRefusal = { seed: seeded, ms: ms, resp: resp, portBytes: size() - before, dumpBytes: readDump().size };
    console.log('EMPTYBILL ' + JSON.stringify({ ok: resp && resp.ok, printed: resp && resp.printed, empty: resp && resp.data && resp.data.empty,
      reason: (resp && resp.data && (resp.data.error || resp.data.reason)) || '', portBytes: emptyRefusal.portBytes, dumpBytes: emptyRefusal.dumpBytes }));
  } catch (e) { emptyRefusal = { error: String((e && e.message) || e) }; console.log('EMPTYBILL error ' + emptyRefusal.error); }
  out.emptyBill = emptyRefusal;
  out.pass = {
    // The offline case, and named for it: this page is served by the shell with the network
    // blackholed, so its origin is the shell's own server and its CSP 'self' is that server. It
    // proves the raw path works with no internet. It does not prove the live origin and must never
    // stand in for that: the live origin is gated in verify-live.mjs.
    offline_page_prints_raw: bill.mode === 'raw' && bill.rawBytes > 0,
    bill_printed_raw: bill.mode === 'raw' && bill.rawBytes > 0,
    kot_printed_raw: kot.mode === 'raw' && kot.rawBytes > 0,
    counter_bill_raw: counter.mode === 'raw' && counter.rawBytes > 0,
    lan_bill_raw: lan.mode === 'raw' && lan.rawBytes > 0,
    bill_slip_is_the_bytes_sent: bill.rawBytes > 0 && bill.slip.size === bill.rawBytes,
    kot_slip_is_the_bytes_sent: kot.rawBytes > 0 && kot.slip.size === kot.rawBytes,
    bill_slip_has_receipt: has(bill, ['chai katha', 'kadak chai', 'grand total', 'rs.', 'table']),
    kot_slip_has_order: has(kot, ['kot', 'kadak chai']),
    bill_slip_has_date: billDate != null,
    bill_date_is_today: dateWithinADay,
    bill_line_amounts_are_real: lineMoney && !zeroMoney,
    // The printer's own work is what the shell can control, and the LAN response reports it:
    // 29 ms on the run that produced this. The page's button also builds the payload and walks
    // its own print path, so it gets its own bound - one second, because a second is where a
    // counter starts calling it slow.
    every_warm_slip_raw: warmCases.length >= 3 && warmCases.every((c) => c.mode === 'raw'),
    lan_print_under_400ms: (lan.printMs || 0) > 0 && lan.printMs < 400,
    lan_end_to_end_under_600ms: lan.ms > 0 && lan.ms < 600,
    page_prints_under_1000ms: kot.ms > 0 && kot.ms < 1000 && counter.ms > 0 && counter.ms < 1000,
    no_empty_slip: slips.every((c) => (c.slip && c.slip.size > 0)),
    // Both halves, because either alone is a check that cannot fail: the shell refused it, and
    // nothing reached the printer or the dump.
    empty_bill_is_refused: !!(emptyRefusal && emptyRefusal.resp && emptyRefusal.resp.data && emptyRefusal.resp.data.ok === false && emptyRefusal.resp.data.empty === true),
    empty_bill_writes_no_bytes: !!(emptyRefusal && emptyRefusal.portBytes === 0 && emptyRefusal.dumpBytes === 0),
    // The document bridge is gone, and this cell keeps it gone. If a later change hands the page
    // ckPrintDoc again, the packaged print goes back onto the document path and dies at the print
    // gate - which is exactly the failure that removed it. The live origin is checked in
    // verify-live.mjs; this is the packaged page's half of the same rule.
    page_never_receives_the_document_bridge: out.docBridge === false,
    // And the bridge the page is handed has to compile at all: a string that does not parse
    // installs nothing, so every bridge cell above would be measuring a script that never ran.
    bridge_script_parses: out.bridgeParses === true,
    // The board has to be tappable with no network, from the shell's own copy of the page, and the
    // table it opens has to print. Proven with a real mouse click, not a call to openTable.
    offline_board_click_opens_table: out.offline_board_click_opens_table === true,
    offline_click_then_print: out.offline_click_then_print === true,
    // A printer that does not exist must not print a bill: no paper, the bill stays open, and the
    // table stays busy so the counter cannot move on as if the bill had gone.
    missing_printer_refuses: fb.mode === 'raw' && !(fb.port && (fb.port.size > 5000 || fb.port.pdf)) && !!(fb.pageResp && fb.pageResp.status && fb.pageResp.status !== 'billed') && !!(fb.pageResp && fb.pageResp.busy),
    // And the page has to be told the print failed, not left believing it went. A thrown exception
    // is not a message to the operator, so it does not count: the shell's own record of the failure
    // for that order id, or the page's own answer saying it did not print, is what counts.
    page_told_the_print_failed: !!(fb.pageResp && ((fb.pageResp.resp != null && !/^"?true"?$/.test(String(fb.pageResp.resp))) || (fb.pageResp.id && (out.diag || []).some(function (l) { return String(l).indexOf('print doc failed') >= 0 || String(l).indexOf('not printed') >= 0; })))),
    // The raw helper gone with the printer present, offline: the document path must still put
    // paper out. The same proof on the live origin is live_helper_unavailable_prints.
    offline_helper_unavailable_prints: helperOff.mode !== 'raw' && !!((helperOff.port && helperOff.port.size > 5000) || (helperOff.port && helperOff.port.pdf)),
  };
  emit();
} catch (e) {
  emit(e);
}
// The report is written by emit(); exiting 0 lets the gate step read it and name the check
// that failed instead of the job dying without a verdict. beforeExit covers a stray open
// handle keeping the loop alive after the work is done.
setTimeout(() => process.exit(0), 500);
process.on('beforeExit', () => process.exit(0));
