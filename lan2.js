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
    const js = `(function(){try{
      var id=${JSON.stringify(String(id))}, kind=${JSON.stringify(kind === 'kot' ? 'kot' : 'bill')};
      var o=(S.orders||[]).find(function(x){return x.id===id});
      if(!o) return {error:'bill not found on the counter'};
      if(typeof ckReceiptDocHTML!=='function') return {error:'receipt builder missing'};
      var p=billPayload(o, kind==='kot'?'kot':'bill');
      p.when=fmtD(orderSavedAt(o));
      var html=ckReceiptDocHTML(p);
      if(!html||typeof html!=='string') return {error:'receipt is empty'};
      return {html:html, shop:(S.settings&&S.settings.shopCode)||''};
    }catch(e){return {error:String(e&&e.message||e)}}})()`;
    try { return await win.webContents.executeJavaScript(js, true); } catch (e) { return { error: String((e && e.message) || e) }; }
  };

  const printHTML = (html) => new Promise((resolve) => {
    const { BrowserWindow } = require('electron');
    const w = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true } });
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { if (!w.isDestroyed()) w.destroy(); } catch (e) {} resolve(v); };
    w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).then(() => {
      setTimeout(() => {
        try {
          w.webContents.print({ silent: true, printBackground: true, preferCSSPageSize: true, deviceName: '' }, (ok, reason) => finish({ ok: !!ok, reason: reason || '' }));
        } catch (e) { finish({ ok: false, reason: String((e && e.message) || e) }); }
      }, 120);
    }).catch((e) => finish({ ok: false, reason: String((e && e.message) || e) }));
    setTimeout(() => finish({ ok: false, reason: 'print timed out' }), 20000);
  });

  const server = http.createServer((req, res) => {
    const ip = req.socket.remoteAddress;
    if (!privateIPv4(ip)) { json(req, res, 403, { ok: false, error: 'only the shop network may use this' }); return; }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsFor(req));
      res.end();
      return;
    }
    const u = new URL(req.url, 'http://' + (req.headers.host || 'counter'));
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
        const p = await printHTML(r.html);
        if (!p.ok) { json(req, res, 200, { ok: false, error: p.reason || 'printer refused', id: id, ms: Date.now() - t0 }); return; }
        markPrinted(id + ':' + kind);
        json(req, res, 200, { ok: true, printed: true, already: false, id: id, kind: kind, ms: Date.now() - t0 });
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
      if (id && printed[id + ':' + kind]) { logf('skip print, already printed: ' + id + ' ' + kind); return { ok: true, already: true, id: id }; }
      const base = { printBackground: true, preferCSSPageSize: true };
      const result = await new Promise((resolve) => {
        event.sender.print(Object.assign({}, base, { silent: true, deviceName: '' }), (ok, reason) => {
          if (ok) return resolve({ ok: true });
          event.sender.print(Object.assign({}, base, { silent: false }), (ok2, reason2) => resolve({ ok: !!ok2, fallback: true, reason: reason || reason2 }));
        });
      });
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
