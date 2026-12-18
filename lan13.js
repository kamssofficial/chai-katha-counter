// Chai Katha counter: the shop's local network endpoint.
//
// The counter already serves its own page on 127.0.0.1:41739, which is loopback
// only - no phone can reach that. This module is the LAN side: a small HTTP
// listener on 0.0.0.0:41740 that a waiter's phone can reach over the shop Wi-Fi
// with no internet, plus an mDNS advertisement so the phone finds it without
// anyone typing an IP.
//
// It never trusts the phone for content: the phone sends a bill id, and the
// receipt is built from the counter's own store by the counter's own page code.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const LAN_PORT = 41740;
const SERVICE = '_chaikatha._tcp';

const privateIPv4 = (ip) => {
  if (!ip) return false;
  const a = String(ip).replace(/^::ffff:/, '');
  if (a === '127.0.0.1' || a === '::1') return true;
  const p = a.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => Number.isNaN(n))) return false;
  if (p[0] === 10) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 169 && p[1] === 254) return true;
  return false;
};

function start(opts) {
  const { app, getWindow, log } = opts;
  const logf = (m) => { try { log && log('[lan] ' + m); } catch (e) {} };
  let currentPrintId = '';
  const markerFile = path.join(app.getPath('userData'), 'ck-printed-ids.json');
  let printed = {};
  try { printed = JSON.parse(fs.readFileSync(markerFile, 'utf8')) || {}; } catch (e) { printed = {}; }
  let saveTimer = null;
  const markPrinted = (id) => {
    printed[id] = Date.now();
    const keys = Object.keys(printed);
    if (keys.length > 4000) {
      keys.sort((a, b) => printed[a] - printed[b]).slice(0, keys.length - 4000).forEach((k) => delete printed[k]);
    }
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { try { fs.writeFileSync(markerFile, JSON.stringify(printed)); } catch (e) {} }, 400);
  };

  // CORS for the counter's own origins only. This listener is LAN-only and
  // private-address-only; nothing here is reachable from the internet.
  const APP_ORIGINS = ['https://chaikathaapp.kamss.in', 'http://127.0.0.1:41739', 'http://localhost:41739', 'null'];
  const corsFor = (req) => {
    const o = req.headers.origin || '';
    const allowed = APP_ORIGINS.includes(o) ? o : (APP_ORIGINS.includes('null') && !o ? 'null' : '');
    const h = {
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '600',
      'vary': 'origin',
    };
    if (allowed) h['access-control-allow-origin'] = allowed;
    return h;
  };
  const json = (req, res, code, body) => {
    const s = JSON.stringify(body);
    res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(s), 'cache-control': 'no-store' }, corsFor(req)));
    res.end(s);
  };

  const receiptFor = async (id, kind) => {
    const win = getWindow && getWindow();
    if (!win || win.isDestroyed()) return { error: 'counter window is not open' };
    const js = `(async function(){try{
      var id=${JSON.stringify(String(id))}, kind=${JSON.stringify(kind === 'kot' ? 'kot' : 'bill')};
      var o=(S.orders||[]).find(function(x){return x.id===id});
      if(!o) return {error:'bill not found on the counter'};
      if(typeof ckReceiptDocHTML!=='function') return {error:'receipt builder missing'};
      var p=billPayload(o, kind==='kot'?'kot':'bill');
      p.when=fmtD(orderSavedAt(o));
      /* The receipt markup lives in #printArea, which prepareThermalPrint fills in. Without
         this the document is the stylesheet plus an empty body and the printer gets a blank
         slip - which is what every LAN print has produced until now. */
      if(typeof prepareThermalPrint==='function') await prepareThermalPrint(p);
      var html=ckReceiptDocHTML(p);
      if(!html||typeof html!=='string') return {error:'receipt is empty'};
      return {html:html, shop:(S.settings&&S.settings.shopCode)||''};
    }catch(e){return {error:String(e&&e.message||e)}}})()`;
    let r;
    try { r = await win.webContents.executeJavaScript(js, true); } catch (e) { return { error: String((e && e.message) || e) }; }
    try {
      if (r && typeof r.html === 'string') {
        logf('receipt document ' + r.html.length + ' bytes');
        if (r.html.length > 200000) {
          const st = await win.webContents.executeJavaScript('(window.__ckDocStats?window.__ckDocStats():{missing:true})', true).catch(() => ({ err: 'stats failed' }));
          logf('receipt document is large: ' + JSON.stringify(st));
        }
      }
    } catch (e) {}
    return r;
  };

  // One warm receipt window per counter, reloaded for each job. Creating a window
  // per print cost 7-11 seconds before the printer even saw the job.
  let receiptWin = null;
  const ensureReceiptWin = () => {
    if (receiptWin && !receiptWin.isDestroyed()) return receiptWin;
    const { BrowserWindow } = require('electron');
    receiptWin = new BrowserWindow({ show: false, webPreferences: { javascript: true, sandbox: false, backgroundThrottling: false } });
    receiptWin.on('closed', () => { receiptWin = null; });
    return receiptWin;
  };
  // Two ways to put a receipt into the warm window:
  //   inner - replace the loaded document's head and body in place, no navigation
  //   file  - write a temp file and navigate to it (0.1.38's path)
  // Each print reports where its time went: createWindowMs, renderMs, printCallMs.
  const PRINT_TIMEOUT = 9000;

  // Network requests made by the receipt window itself. Any request means the print
  // engine can wait before it snapshots, so this must stay at zero.
  let receiptNetCount = 0;
  let netHooked = false;
  const hookNet = (w) => {
    if (netHooked) return;
    try {
      const wcId = w.webContents.id;
      w.webContents.session.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, cb) => {
        try { if (details.webContentsId === wcId) receiptNetCount++; } catch (e) {}
        cb({});
      });
      netHooked = true;
    } catch (e) { logf('could not watch receipt network: ' + ((e && e.message) || e)); }
  };

  // Main-process stalls during a print show up here: if the event loop is blocked,
  // the printer call waits behind it.
  let loop = null;
  try { const { monitorEventLoopDelay } = require('perf_hooks'); loop = monitorEventLoopDelay({ resolution: 20 }); loop.enable(); } catch (e) { loop = null; }

  const fileMode = (html) => new Promise((resolve) => {
    const t0 = Date.now();
    let file = '';
    try {
      const fsp = require('fs');
      const p = require('path');
      file = p.join(app.getPath('temp'), 'ck-print-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.html');
      fsp.writeFileSync(file, html, 'utf8');
    } catch (e) { return resolve({ ok: false, reason: 'could not stage the receipt: ' + ((e && e.message) || e), ms: Date.now() - t0 }); }
    const clean = () => { try { if (file) require('fs').unlinkSync(file); } catch (e) {} };
    let done = false;
    const finish = (v) => { if (done) return; done = true; clean(); resolve(Object.assign({ ms: Date.now() - t0, mode: 'file' }, v)); };
    setTimeout(() => finish({ ok: false, reason: 'print timed out' }), PRINT_TIMEOUT);
    const c0 = Date.now();
    let w;
    try { w = ensureReceiptWin(); } catch (e) { return resolve({ ok: false, reason: 'could not open the receipt window: ' + ((e && e.message) || e), ms: Date.now() - t0 }); }
    const createWindowMs = Date.now() - c0;
    hookNet(w);
    const l0 = Date.now();
    w.loadFile(file).then(() => {
      const renderMs = Date.now() - l0;
      setTimeout(() => {
        const p0 = Date.now();
        try {
          w.webContents.print({ silent: true, printBackground: true, preferCSSPageSize: true, deviceName: '' }, (ok, reason) => finish({ ok: !!ok, reason: reason || '', createWindowMs: createWindowMs, renderMs: renderMs, printCallMs: Date.now() - p0 }));
        } catch (e) { finish({ ok: false, reason: String((e && e.message) || e), createWindowMs: createWindowMs, renderMs: renderMs }); }
      }, 30);
    }).catch((e) => finish({ ok: false, reason: String((e && e.message) || e), createWindowMs: createWindowMs }));
  });

  const innerMode = (html) => new Promise((resolve) => {
    const t0 = Date.now();
    let done = false;
    const finish = (v) => { if (done) return; done = true; resolve(Object.assign({ ms: Date.now() - t0, mode: 'inner' }, v)); };
    setTimeout(() => finish({ ok: false, reason: 'print timed out (inner)' }), PRINT_TIMEOUT);
    const c0 = Date.now();
    let w;
    try { w = ensureReceiptWin(); } catch (e) { return finish({ ok: false, reason: 'could not open the receipt window: ' + ((e && e.message) || e) }); }
    const createWindowMs = Date.now() - c0;
    hookNet(w);
    const js = `(async function(){try{
      var html=${JSON.stringify(html)};
      var doc=new DOMParser().parseFromString(html,'text/html');
      document.head.innerHTML=doc.head.innerHTML;
      document.body.innerHTML=doc.body.innerHTML;
      var pending=[].slice.call(document.images).map(function(i){return i.complete?null:new Promise(function(r){i.onload=r;i.onerror=r;})}).filter(Boolean);
      if(pending.length) await Promise.all(pending);
      try{ if(document.fonts&&document.fonts.ready) await document.fonts.ready; }catch(e){}
      await new Promise(function(r){requestAnimationFrame(function(){requestAnimationFrame(r)})});
      return {ok:true};
    }catch(e){return {ok:false,error:String(e&&e.message||e)}}})()`;
    const l0 = Date.now();
    w.webContents.executeJavaScript(js, true).then((r) => {
      const renderMs = Date.now() - l0;
      if (!r || !r.ok) return finish({ ok: false, reason: 'could not render the receipt: ' + ((r && r.error) || 'unknown'), createWindowMs: createWindowMs, renderMs: renderMs });
      const p0 = Date.now();
      try {
        w.webContents.print({ silent: true, printBackground: true, preferCSSPageSize: true, deviceName: '' }, (ok, reason) => finish({ ok: !!ok, reason: reason || '', createWindowMs: createWindowMs, renderMs: renderMs, printCallMs: Date.now() - p0 }));
      } catch (e) { finish({ ok: false, reason: String((e && e.message) || e), createWindowMs: createWindowMs, renderMs: renderMs }); }
    }).catch((e) => finish({ ok: false, reason: 'render failed: ' + ((e && e.message) || e), createWindowMs: createWindowMs }));
  });

  // The receipt document arrives as markup plus the page's own print rules. Those rules
  // - the page's @media print block and the thermal block prepareThermalPrint injects -
  // hide every body child that is not #printArea, because on the page the receipt lives
  // inside #printArea. A document built from the job alone has no such wrapper, so
  // printing it hid the whole receipt and the printer got a blank page (927 bytes from
  // a 9,369-byte receipt on the runner). Wrap it the way the page itself prints it, and
  // make sure the wrapper is shown even when that thermal block is not there.
  const wrapReceipt = (html) => {
    try {
      if (!html || typeof html !== 'string') return html;
      const m = html.match(/<body([^>]*)>([\s\S]*)<\/body>/i);
      if (!m) return html;
      if (/^\s*<div[^>]+id=["']printArea["']/i.test(m[2])) return html;
      if (!m[2] || m[2].replace(/\s+/g, '').length < 20) return html;
      return html.slice(0, m.index) + '<body' + m[1] + '><div id="printArea">' + m[2] +
        '</div><style>#printArea{display:block!important}</style></body></html>';
    } catch (e) { return html; }
  };

  const printHTML = async (html) => {
    const doc = wrapReceipt(html);
    const mode = String(process.env.CK_RECEIPT_MODE || 'inner').toLowerCase();
    const net0 = receiptNetCount;
    if (loop) { try { loop.reset(); } catch (e) {} }
    let r = mode === 'file' ? await fileMode(doc) : await innerMode(doc);
    if (mode !== 'file' && !r.ok) {
      logf('inner receipt print failed (' + (r.reason || 'no reason') + '), falling back to a file load');
      const f = await fileMode(doc);
      r = Object.assign({}, f, { fallback: 'file' });
    }
    r.docLen = String(doc || '').length;
    r.net = receiptNetCount - net0;
    try { if (loop) r.loopMaxMs = Math.round(loop.max / 1e6); } catch (e) {}
    logf('print ' + (r.ok ? 'ok' : 'failed') + ' doc=' + r.docLen + ' mode=' + (r.mode || '?') + ' create=' + (r.createWindowMs || 0) + ' render=' + (r.renderMs || 0) + ' printCall=' + (r.printCallMs || 0) + ' net=' + r.net + ' loopMax=' + (r.loopMaxMs || 0));
    return r;
  };

  // The counter page prints its receipt document by POSTing it here: same origin as the
  // page it was built in (127.0.0.1:41739), so it works with no internet and needs no
  // preload bridge. main.js routes POST /ck/printdoc to this handler.
  globalThis.__ckPrintDocHandler = async (html) => {
    const t0 = Date.now();
    if (typeof html !== 'string' || !html) return { ok: false, reason: 'no receipt document' };
    if (html.length > 4000000) return { ok: false, reason: 'receipt document too large: ' + html.length };
    let id = '', kind = '';
    try {
      const win = getWindow && getWindow();
      if (win && !win.isDestroyed()) {
        const got = await win.webContents.executeJavaScript('({id:(window.__ckPrintBillId||""),kind:(window.__ckPrintKind||"")})', true);
        if (got) { id = String(got.id || ''); kind = String(got.kind || '').toLowerCase(); }
      }
    } catch (e) {}
    const key = id ? id + ':' + (kind || 'bill') : '';
    if (key && printed[key]) { logf('print doc: skipped, already printed ' + key); return { ok: true, already: true, id: id }; }
    const p = await printHTML(html);
    if (!p.ok) { logf('print doc failed: ' + (p.reason || 'printer refused')); return { ok: false, reason: p.reason || 'printer refused', t: p }; }
    if (key) markPrinted(key);
    logf('print doc printed ' + (key || '(no id)') + ' in ' + (Date.now() - t0) + ' ms');
    return { ok: true, printed: true, id: id, kind: kind, ms: Date.now() - t0, t: p };
  };

  // Warm the receipt window as soon as the counter is up, so the first bill after a
  // launch does not pay for creating a window and its renderer (1.9 s on the runner).
  let warmed = false;
  const warmReceiptWin = () => {
    if (warmed) return;
    warmed = true;
    try {
      const w = ensureReceiptWin();
      const blank = '<!doctype html><html><head><meta charset="utf-8"><style>@page{size:80mm auto;margin:0}html,body{margin:0;padding:0}</style></head><body></body></html>';
      w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(blank)).then(() => logf('receipt window warm at startup')).catch((e) => logf('receipt warm load failed ' + ((e && e.message) || e)));
    } catch (e) { logf('receipt warm failed ' + ((e && e.message) || e)); }
  };
  if (process.env.CK_RECEIPT_WARM !== '0') setTimeout(warmReceiptWin, 4000);
  else logf('receipt window warm-up disabled by CK_RECEIPT_WARM=0');

  // ---- shop data over the LAN -------------------------------------------------
  // The counter is authoritative for the shop while a phone is on its Wi-Fi. Every
  // read and write goes through the counter page's own state and its own save path,
  // so the LAN copy and the synced copy are the same records with the same fields.
  const pageEval = async (expr) => {
    const win = getWindow && getWindow();
    if (!win || win.isDestroyed()) throw new Error('counter page is not open');
    return win.webContents.executeJavaScript(expr, true);
  };
  const bodyOf = (req) => new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 2000000) { reject(new Error('body too large')); try { req.destroy(); } catch (e) {} } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(new Error('body is not JSON')); } });
    req.on('error', reject);
  });

  const dataRoutes = async (req, res, u) => {
    if (u.pathname === '/ck/data/orders' && req.method === 'GET') {
      const since = Number(u.searchParams.get('since') || 0) || 0;
      const limit = Math.min(Number(u.searchParams.get('limit') || 500) || 500, 2000);
      const out = await pageEval("(() => { const a = (((typeof S !== 'undefined') && S && S.orders) || []).filter(x => Number(x.updatedAt || 0) > " + since + "); a.sort((p, q) => Number(p.updatedAt || 0) - Number(q.updatedAt || 0)); return { serverNow: Date.now(), total: a.length, orders: a.slice(0, " + limit + ") }; })()");
      json(req, res, 200, Object.assign({ ok: true, shop: (opts.shop && opts.shop()) || '', since: since }, out));
      return true;
    }
    if (u.pathname === '/ck/data/order' && req.method === 'GET') {
      const id = String(u.searchParams.get('id') || '');
      if (!id) { json(req, res, 400, { ok: false, error: 'id is required' }); return true; }
      const out = await pageEval("(() => { const a = (((typeof S !== 'undefined') && S && S.orders) || []).find(x => String(x.id) === " + JSON.stringify(id) + "); return { serverNow: Date.now(), order: a || null }; })()");
      json(req, res, out.order ? 200 : 404, Object.assign({ ok: !!out.order }, out));
      return true;
    }
    if (u.pathname === '/ck/data/menu' && req.method === 'GET') {
      const out = await pageEval("(() => { const s = ((typeof S !== 'undefined') && S) || {}; const st = s.settings || {}; return { serverNow: Date.now(), shop: st.shopCode || '', menu: s.menu || [], kotConfig: st.kotConfig || st.kot || null, waiters: st.waiters || [], taxRate: (st.taxRate === undefined ? null : st.taxRate), currency: st.currency || null, charges: st.charges || null }; })()");
      json(req, res, 200, Object.assign({ ok: true, shop: (opts.shop && opts.shop()) || '' }, out));
      return true;
    }
    if (u.pathname === '/ck/data/order' && req.method === 'POST') {
      const body = await bodyOf(req);
      if (!body || !body.order || !body.order.id) { json(req, res, 400, { ok: false, error: 'order with an id is required' }); return true; }
      const payload = JSON.stringify({ order: body.order, base: body.base || null });
      const out = await pageEval("(async () => { const p = " + payload + "; const s = ((typeof S !== 'undefined') && S) || null; if (!s) return { ok: false, error: 'counter state not loaded' }; const cur = (s.orders || []).find(x => String(x.id) === String(p.order.id)) || null; if (cur && cur.deletedAt) return { ok: false, error: 'this bill was deleted on the counter' }; const next = Object.assign({}, p.order); const stamp = Math.max(Date.now(), Number(next.updatedAt || 0), Number((cur && cur.updatedAt) || 0) + 1); next.updatedAt = stamp; next.lastSavedAt = stamp; s.orders = s.orders || []; const at = s.orders.findIndex(x => String(x.id) === String(next.id)); if (at >= 0) s.orders[at] = next; else s.orders.push(next); let r; try { r = await queueOrder(next, p.base || cur || null, 'save'); } catch (e) { r = { error: (e && e.message) || String(e) }; } const stored = (s.orders || []).find(x => String(x.id) === String(next.id)) || next; return { ok: !(r && r.error), error: (r && r.error) || '', stamp: stamp, queued: !!(r && r.queued), order: stored }; })()");
      json(req, res, out && out.ok ? 200 : 409, out || { ok: false, error: 'no answer from the counter page' });
      return true;
    }
    return false;
  };

  const server = http.createServer(async (req, res) => {
    const ip = req.socket.remoteAddress;
    if (!privateIPv4(ip)) { json(req, res, 403, { ok: false, error: 'only the shop network may use this' }); return; }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsFor(req));
      res.end();
      return;
    }
    const u = new URL(req.url, 'http://' + (req.headers.host || 'counter'));
    if (u.pathname.indexOf('/ck/data/') === 0) {
      try {
        const done = await dataRoutes(req, res, u);
        if (!done) json(req, res, 404, { ok: false, error: 'no such endpoint' });
      } catch (e) {
        json(req, res, 500, { ok: false, error: (e && e.message) || String(e) });
      }
      return;
    }
    if (req.method === 'GET' && u.pathname === '/ck/ping') {
      json(req, res, 200, { ok: true, service: 'chai-katha-counter', version: app.getVersion(), shop: (opts.shop && opts.shop()) || '', port: LAN_PORT });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/ck/printed') {
      const id = u.searchParams.get('id') || '';
      json(req, res, 200, { ok: true, id: id, printed: !!printed[id] });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/ck/print') {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 200000) { try { req.destroy(); } catch (e) {} } });
      req.on('end', async () => {
        let msg = {};
        try { msg = JSON.parse(body || '{}'); } catch (e) { json(req, res, 400, { ok: false, error: 'bad json' }); return; }
        const id = String(msg.id || '').trim();
        const kind = msg.kind === 'kot' ? 'kot' : 'bill';
        if (!id) { json(req, res, 400, { ok: false, error: 'id is required' }); return; }
        if (printed[id + ':' + kind]) { json(req, res, 200, { ok: true, printed: false, already: true, id: id, kind: kind }); return; }
        const t0 = Date.now();
        const r = await receiptFor(id, kind);
        if (r.error) { json(req, res, 200, { ok: false, error: r.error, id: id }); return; }
        const tReceipt = Date.now() - t0;
        const p = await printHTML(r.html);
        const t = { receipt: tReceipt, print: p.ms, mode: p.mode || '', fallback: p.fallback || '', docLen: p.docLen, createWindowMs: p.createWindowMs, renderMs: p.renderMs, printCallMs: p.printCallMs, net: p.net, loopMaxMs: p.loopMaxMs };
        if (!p.ok) { json(req, res, 200, { ok: false, error: p.reason || 'printer refused', id: id, ms: Date.now() - t0, t: t }); return; }
        markPrinted(id + ':' + kind);
        json(req, res, 200, { ok: true, printed: true, already: false, id: id, kind: kind, ms: Date.now() - t0, t: t });
      });
      return;
    }
    json(req, res, 404, { ok: false, error: 'no such endpoint' });
  });

  // The same marker has to guard the internet path, not only LAN requests: a bill
  // printed from a phone over Wi-Fi must not print again when it arrives by sync.
  // The page tells us which bill it is printing by setting window.__ckPrintBillId
  // (and optionally window.__ckPrintKind) before it calls window.print().
  try {
    const electron = require('electron');
    // The WebContents class is not exported at the top level; the prototype of a real
    // instance is the class prototype, so patch there and every window is covered.
    let WC = null;
    try { const w = getWindow && getWindow(); if (w && w.webContents) WC = Object.getPrototypeOf(w.webContents); } catch (e) {}
    if (WC && !WC.__ckPrintGated) {
      WC.__ckPrintGated = true;
      const origPrint = WC.print;
      WC.print = function (options, callback) {
        const wc = this;
        const cb = typeof callback === 'function' ? callback : () => {};
        const proceed = () => { try { return origPrint.call(wc, options, cb); } catch (e) { logf('print gate: printer call failed ' + ((e && e.message) || e)); try { cb(false, 'print failed'); } catch (e2) {} } };
        const isMain = (() => { try { return wc === (getWindow() && getWindow().webContents); } catch (e) { return false; } })();
        if (!isMain) return proceed();
        // Read the id and kind from the page itself, then decide. The print waits for this.
        Promise.resolve().then(async () => {
          let id = '', kind = '';
          try {
            const got = await wc.executeJavaScript('({id:(window.__ckPrintBillId||""),kind:(window.__ckPrintKind||"")})', true);
            if (got) { id = String(got.id || ''); kind = String(got.kind || '').toLowerCase(); }
          } catch (e) {}
          const key = id ? id + ':' + (kind || 'bill') : '';
          const guard = process.env.CK_REQUIRE_PRINT_ID !== '0';
          const go = (why) => { logf('print gate: allowing ' + (key || '(no id)') + (why ? ' - ' + why : '')); const wrapped = (ok, reason) => { if (ok && key && kind !== 'qr' && kind !== 'test') markPrinted(key); try { cb(ok, reason); } catch (e) {} }; try { return origPrint.call(wc, options, wrapped); } catch (e) { logf('print gate: printer call failed ' + ((e && e.message) || e)); try { cb(false, 'print failed'); } catch (e2) {} } };
          const refuse = (why) => { logf('print gate: refused ' + (key || '(no id)') + ' - ' + why); try { cb(false, why); } catch (e) {} };
          if (!guard) return go('guard off');
          // QR sheets and test prints never touch the bill marker.
          if (kind === 'qr' || kind === 'test') return go('kind ' + kind);
          if (kind === 'bill' || kind === 'kot') {
            if (key && printed[key]) { logf('print gate: skipped, already printed ' + key); try { cb(true); } catch (e) {} return; }
            if (id) return go('');
            // The counter's own Print bill (table bill, cart bar) builds its payload without
            // order ids, so the page sets no id there. Ask the page which bill is on screen
            // before deciding: refusing it means the counter prints nothing at all.
            let derived = '';
            try {
              const ids = await wc.executeJavaScript("(function(){try{var S=window.S||{};if(S.view==='bill'&&S.editOrderId)return [String(S.editOrderId)];if(S.view==='tablebill'&&S.billTable)return (S.orders||[]).filter(function(o){return o.type==='table'&&String(o.ref)===String(S.billTable)&&o.status!=='billed'}).map(function(o){return String(o.id)});if(S.lastSavedId)return [String(S.lastSavedId)];return []}catch(e){return []}})()", true);
              if (Array.isArray(ids) && ids.length) derived = String(ids[ids.length - 1]);
            } catch (e) {}
            if (derived) {
              const dkey = derived + ':' + (kind || 'bill');
              if (printed[dkey]) { logf('print gate: skipped, already printed ' + dkey + ' (id read from the counter screen)'); try { cb(true); } catch (e) {} return; }
              return go('id read from the counter screen: ' + dkey);
            }
            if (kind === 'kot') return go('an unidentified KOT is better printed than stopped');
            return go('no id on the counter screen - printing rather than losing the bill');
          }
          if (kind === 'report') return go('kind report');
          if (!kind) {
            let derived = '';
            try {
              const ids = await wc.executeJavaScript("(function(){try{var S=window.S||{};if(S.view==='bill'&&S.editOrderId)return [String(S.editOrderId)];if(S.view==='tablebill'&&S.billTable)return (S.orders||[]).filter(function(o){return o.type==='table'&&String(o.ref)===String(S.billTable)&&o.status!=='billed'}).map(function(o){return String(o.id)});if(S.lastSavedId)return [String(S.lastSavedId)];return []}catch(e){return []}})()", true);
              if (Array.isArray(ids) && ids.length) derived = String(ids[ids.length - 1]);
            } catch (e) {}
            if (derived) {
              const dkey = derived + ':bill';
              if (printed[dkey]) { logf('print gate: skipped, already printed ' + dkey + ' (id read from the counter screen)'); try { cb(true); } catch (e) {} return; }
              return go('no kind, id read from the counter screen: ' + dkey);
            }
            return refuse('no kind and no id');
          }
          return refuse('unknown kind ' + kind);
        });
      };
      logf('print gate installed on the WebContents prototype');
    } else {
      logf('print gate NOT installed (no WebContents prototype)');
    }
    const { ipcMain } = require('electron');
    ipcMain.removeHandler('pos:print');
    ipcMain.handle('pos:print', async (event) => {
      const win = getWindow && getWindow();
      if (!win || win.isDestroyed() || event.sender !== win.webContents) return { ok: false, reason: 'not allowed' };
      let id = '', kind = 'bill';
      try {
        const got = await win.webContents.executeJavaScript('({id:(window.__ckPrintBillId||""),kind:(window.__ckPrintKind||"bill")})', true);
        if (got && got.id) { id = String(got.id); kind = got.kind === 'kot' ? 'kot' : 'bill'; }
      } catch (e) {}
      currentPrintId = id ? (id + ':' + kind) : '';
      if (id && printed[id + ':' + kind]) { logf('skip print, already printed: ' + id + ' ' + kind); currentPrintId = ''; return { ok: true, already: true, id: id }; }
      const base = { printBackground: true, preferCSSPageSize: true };
      const result = await new Promise((resolve) => {
        event.sender.print(Object.assign({}, base, { silent: true, deviceName: '' }), (ok, reason) => {
          if (ok) return resolve({ ok: true });
          event.sender.print(Object.assign({}, base, { silent: false }), (ok2, reason2) => resolve({ ok: !!ok2, fallback: true, reason: reason || reason2 }));
        });
      });
      currentPrintId = '';
      if (result.ok && id) markPrinted(id + ':' + kind);
      return result;
    });
    logf('print path deduped against the printed marker');
  } catch (e) { logf('could not hook the print path: ' + ((e && e.message) || e)); }

  server.on('error', (e) => logf('listener error ' + ((e && e.message) || e)));
  server.listen(LAN_PORT, '0.0.0.0', () => {
    const addrs = [];
    const nets = os.networkInterfaces();
    for (const k of Object.keys(nets)) for (const n of nets[k] || []) if (n.family === 'IPv4' && !n.internal) addrs.push(n.address);
    logf('listening on 0.0.0.0:' + LAN_PORT + ' (lan addresses: ' + (addrs.join(', ') || 'none yet') + ')');
    try {
      const { Bonjour } = require('bonjour-service');
      const bonjour = new Bonjour();
      const name = 'Chai Katha Counter ' + (opts.shop && opts.shop() ? opts.shop() : app.getVersion());
      bonjour.publish({ name: name, type: 'chaikatha', port: LAN_PORT, txt: { shop: (opts.shop && opts.shop()) || '', version: app.getVersion(), path: '/ck/print' } });
      logf('advertising ' + SERVICE + ' as "' + name + '" on port ' + LAN_PORT);
    } catch (e) { logf('mDNS not advertised: ' + ((e && e.message) || e)); }
  });
  return { port: LAN_PORT, printed, markPrinted };
}

module.exports = { start, LAN_PORT, SERVICE };
