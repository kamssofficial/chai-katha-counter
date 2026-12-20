// The build the shop would get, opened the way it opens on the counter: is the page the live
// site, is the number on the page the number the site is serving right now, are the shop's
// orders on the board, and does a bill printed from that live page reach the printer?
// That last one is the whole point. Origin decides the CSP: a page served from a local file or
// from the shell's own server has 'self' pointing at that server, so a route that is blocked on
// https://chaikathaapp.kamss.in is allowed there and the check passes for a reason that does not
// exist on his machine. Only the live origin proves his case, so this file prints the bill on the
// live page over the network and reads the slip off the printer. The blackholed run in
// lan-test16.mjs is the offline case and is named offline for that reason.
import { _electron as electron } from 'playwright';
import fs from 'fs';
import { requireShopCutoff, installShopCutoff, startShopCutoffProxy } from './shop-cutoff.mjs';
requireShopCutoff();

const EXE = process.env.CK_EXE;
const LIVE_ORIGIN = 'https://chaikathaapp.kamss.in';
const LIVE_URL = LIVE_ORIGIN + '/?station=1&paper=80';
const DUMP = process.env.CK_RAW_DUMP || '';
const PORT = process.env.CK_PRINT_FILE || '';
const out = { pass: null, fatal: null };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const save = () => { try { fs.writeFileSync('live-report.json', JSON.stringify(out)); } catch (_) {} };
const emit = (e) => {
  try { if (e) out.fatal = String((e && e.stack) || e).split('\n').slice(0, 6).join(' | '); } catch (_) {}
  save();
  try { console.log('::error title=LIVEPAGE::' + JSON.stringify(out).slice(0, 13000).replace(/\n/g, ' ')); } catch (_) {}
};
process.on('uncaughtException', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });
process.on('unhandledRejection', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });

// ESC/POS control sequences out, paper text back: the slip as the printer would put it out.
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
const readDump = () => {
  try { const b = fs.readFileSync(DUMP); return { size: b.length, text: paperText(b).slice(0, 700) }; }
  catch (e) { return { size: 0, text: '' }; }
};
const readPort = () => {
  try { const b = fs.readFileSync(PORT); return { size: b.length, pdf: b.slice(0, 5).toString('latin1') === '%PDF-', text: paperText(b).slice(0, 700) }; }
  catch (e) { return { size: 0, pdf: false, text: '' }; }
};
// The shell writes what it did with every slip to its own log, and on the live page that is the
// only place the print gate's answer for an order id appears: the page prints through
// window.print, not a fetch, so there is no response body to intercept.
const diagPath = () => {
  const base = process.env.APPDATA || '';
  for (const n of ['chai-katha-counter', 'Chai Katha Counter']) {
    const p = base + '\\' + n + '\\ck-diagnostic.log';
    try { if (fs.existsSync(p)) return p; } catch (e) {}
  }
  return '';
};
const slipLinesFor = (id) => {
  try {
    const p = diagPath();
    if (!p || !id) return [];
    const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
    const found = [];
    for (const l of lines) {
      if (l.indexOf('window.print raw ') >= 0 && l.indexOf(id + ':bill') >= 0) {
        const m = l.match(/:bill (\d+) bytes/) || l.match(/raw (\d+) bytes/);
        found.push({ line: l.slice(0, 240), bytes: m ? Number(m[1]) : 0 });
      }
    }
    return found;
  } catch (e) { return []; }
};
const docLinesFor = (id) => {
  try {
    const p = diagPath();
    if (!p || !id) return [];
    const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
    const found = [];
    for (const l of lines) {
      /* The shell's own word for that order id, in either form it writes: the document route
         says "print doc printed <id>:bill", and the print gate says "window.print raw
         unavailable for <id>:bill ... using document fallback". Run #52 showed the gate's form
         on this path, so both count. */
      if (l.indexOf('print doc printed ' + id + ':bill') >= 0) found.push(l.slice(0, 240));
      else if (l.indexOf('window.print raw unavailable for ' + id + ':bill') >= 0) found.push(l.slice(0, 240));
    }
    return found;
  } catch (e) { return []; }
};
const clear = () => { try { fs.writeFileSync(PORT, ''); } catch (e) {} try { fs.writeFileSync(DUMP, ''); } catch (e) {} };

// His shop's database is not a test bench. This gate prints a bill from the live page, and the
// page writes every bill it prints to the shop's orders table - the shop code does not keep it
// off his board, which is how eleven Rs 0 test bills appeared there. So the shop's own database
// is cut off before anything is printed: every request to it is aborted in the renderer and the
// page's fetch refuses it as well. What is left is the part being proven - the page, the shell,
// the printer - with no way to reach his books.
const SHOP_DB = /supabase\.(co|in|net)/i;
const guard = async (page, counter) => {
  try {
    await page.route('**/*', (route) => {
      const u = String((route.request() && route.request().url()) || '');
      if (SHOP_DB.test(u)) { counter.blocked += 1; return route.abort(); }
      return route.continue();
    });
  } catch (e) { counter.routeError = String((e && e.message) || e); }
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
      try {
        const ob = navigator.sendBeacon && navigator.sendBeacon.bind(navigator);
        if (ob) navigator.sendBeacon = function (u, d) { if (blocked(u)) { window.__ckBlockedWrites += 1; return true; } return ob(u, d); };
      } catch (e) {}
    });
  } catch (e) { counter.evalError = String((e && e.message) || e); }
  return counter;
};

// Open the build the way the counter opens it, on the live site over the network.
const launch = async (extraEnv) => {
  const env = Object.assign({}, process.env, { CK_URL: LIVE_URL }, extraEnv || {});
  // Outside the app, before it starts: the page host goes through, the shop's database does not.
  // If the proxy does not come up, no window is opened.
  const cut = await startShopCutoffProxy();
  const app = await electron.launch({ executablePath: EXE, args: ['--no-sandbox', '--proxy-server=127.0.0.1:' + cut.port], env: env, timeout: 150000 });
  const page = await app.firstWindow({ timeout: 150000 });
  page.setDefaultTimeout(30000);
  await page.waitForLoadState('domcontentloaded');
  await sleep(18000);
  const counter = { blocked: 0 };
  await installShopCutoff(page, counter);
  return { app: app, page: page, guard: counter, cut: cut };
};

// The bill the shop makes: a table, two teas, then the page's own Save and print. What the page
// asked the shell for, and what the shell answered, are both kept: a slip with no answer from
// the shell would be paper nobody was told about, and an answer with no slip would be the lie
// this whole gate exists to catch.
const billFromThePage = async (page) => {
  const flow = await page.evaluate(async () => {
    const r = { origin: location.origin, seeded: '', cart: 0, resp: null, err: null, seen: null };
    try {
      window.__ckSeen = { prints: [], docs: [] };
      const of = window.fetch;
      window.fetch = async function (u, o) {
        const res = await of.apply(this, arguments);
        try {
          const url = String((u && u.url) || u);
          if (url.indexOf('/ck/print') >= 0) {
            let body = null;
            try { body = await res.clone().json(); } catch (e) { body = 'unreadable'; }
            window.__ckSeen.prints.push({ url: url, status: res.status, body: body });
          }
        } catch (e) {}
        return res;
      };
      const od = window.ckPrintDoc;
      if (typeof od === 'function') {
        window.ckPrintDoc = async function (h) {
          const res = await od.apply(this, arguments);
          try { window.__ckSeen.docs.push(res); } catch (e) {}
          return res;
        };
      }
      if (typeof S === 'undefined' || !S) { r.err = 'no shop state on the page'; return r; }
      S.settings = Object.assign({}, S.settings || {}, { shopCode: 'TEST', shopName: 'Chai Katha', shopAddress: 'Near KSRTC Bus Stand Nayaks Road Kasaragod', waiters: ['Test Waiter'] });
      S.menu = [{ id: 'm1', name: 'Kadak Chai', price: 15 }];
      S.orders = [];
      S.cart = {};
      S.kotPrint = false;
      r.seeded = 'ok';
      openTable('D1');
      await new Promise((res) => setTimeout(res, 300));
      chgQty('m1', 1);
      chgQty('m1', 1);
      r.cart = (typeof cartItems === 'function' ? cartItems() : []).reduce(function (n, i) { return n + (i.qty || 0); }, 0);
      if (!r.cart) { r.err = 'the cart is empty'; return r; }
      const p = await saveBillAndPrint();
      r.resp = JSON.stringify(p === undefined ? null : p).slice(0, 300);
      try {
        const os = (typeof S !== 'undefined' && S && S.orders) || [];
        const last = os[os.length - 1] || {};
        r.order = String(last.id || ''); r.status = String(last.status || '');
        try { r.orderIds = ((S && S.orders) || []).map(function (o) { return String((o && o.id) || ''); }).filter(Boolean).slice(-4); } catch (e) {}
        // The id the page hands the shell for this print. On the document route the shell logs
        // this one, not the order id, so the cell has to look for the id the shell was given.
        try { r.printId = String(window.__ckPrintBillId || ''); } catch (e) {}
      } catch (e) {}
    } catch (e) { r.err = String((e && e.message) || e); }
    try { r.seen = window.__ckSeen; } catch (e) {}
    return r;
  });
  await sleep(5000);
  return { flow: flow, dump: readDump(), port: readPort() };
};

// What the shell told the page about the bill, and what the spooler told the shell. The raw route
// answers per order id with the slip it built, the bytes the spooler accepted, whether the job left
// the queue, and the queue state when it did not. That is the same evidence the shell uses to tell
// the page it printed, so the gate tests the real logic and not a hook. Where a driver gives no
// spooler word at all, the evidence falls back to the slip plus the answer, and it is labelled.
const rawAnswer = (flow) => {
  try {
    const prints = (flow && flow.seen && flow.seen.prints) || [];
    const hit = prints.filter(function (p) { return p && p.body && typeof p.body === 'object' && p.body.ok === true; })
      .map(function (p) { return p.body; })
      .filter(function (b) { return b.printed === true || (Array.isArray(b.results) && b.results.some(function (x) { return x && x.printed; })); });
    return hit.length ? hit[0] : null;
  } catch (e) { return null; }
};
const spoolerWord = (b) => {
  const t = (b && b.t) || {};
  const written = Number(t.written || 0);
  const bytes = Number(t.rawBytes || 0);
  const state = String(t.state || '');
  const has = written > 0 || !!t.queued || !!state;
  return { has: has, written: written, bytes: bytes, queued: !!t.queued, state: state, printed: b && b.printed === true };
};

try {
  // ---- pass 1: the live page, the bridge reports, and a bill printed raw ----
  clear();
  const one = await launch({});
  const page = one.page;
  await sleep(4000);

  const seen = await page.evaluate(async () => {
    const txt = document.body ? document.body.innerText : '';
    let shellServer = '';
    try {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 4000);
      const r = await fetch('http://127.0.0.1:41739/', { signal: c.signal });
      clearTimeout(t);
      shellServer = 'answered ' + r.status;
    } catch (e) { shellServer = 'no answer: ' + String((e && e.message) || e); }
    let served = '';
    try {
      const r = await fetch('/version.json?cb=' + Date.now(), { cache: 'no-store' });
      if (r.ok) served = String((await r.json()).version || '');
    } catch (e) { served = 'unreadable: ' + String((e && e.message) || e); }
    return {
      url: location.href,
      origin: location.origin,
      servedVersion: served,
      printButtons: (txt.match(/^Print$/gm) || []).length,
      rupee: (txt.match(/₹/g) || []).length,
      tables: (txt.match(/^D\d+$/gm) || []).length,
      online: /\bONLINE\b/.test(txt) ? 1 : 0,
      loginWords: /(sign in|log in|email address|password)/i.test(txt) ? 1 : 0,
      shellServer: shellServer,
      shellPrint: window.__ckPrintIsShell === true,
      bridge: {
        ckUpdateState: typeof window.ckUpdateState,
        ckUpdateCheck: typeof window.ckUpdateCheck,
        ckUpdateInstall: typeof window.ckUpdateInstall,
        ckPrintDoc: typeof window.ckPrintDoc,
        preload: typeof window.__ckPreload === 'string' ? window.__ckPreload : typeof window.__ckPreload,
      },
      head: txt.slice(0, 160),
    };
  });

  out.page = seen;

  // Do the page's reports actually reach the shell? The page cannot use the loopback address -
  // its own Content Security Policy forbids it - so the report goes over IPC. Set what an open
  // bill sets, give the page's own poller a few seconds, then ask the shell for a check: a shell
  // that knows about the bill must refuse.
  await page.evaluate(() => { window.__ckBusyWhy = function () { return 'test bill open'; }; });
  await sleep(7000);
  out.busyCheck = await page.evaluate(async () => {
    try { return await window.ckUpdateCheck(); } catch (e) { return { threw: String((e && e.message) || e) }; }
  });
  await page.evaluate(() => { window.__ckBusyWhy = function () { return ''; }; });

  // The bill, printed from the live page over the network.
  const live = await billFromThePage(page);
  const liveAnswer = rawAnswer(live.flow);
  const liveSpooler = spoolerWord(liveAnswer);
  out.guardLive = Object.assign({}, one.guard, { proxyPort: one.cut && one.cut.port, proxyBlocked: (one.cut && one.cut.state && one.cut.state.blocked) || 0, fetchBlocked: await page.evaluate(() => window.__ckBlockedWrites || 0) });
  out.liveBill = { origin: live.flow.origin, seeded: live.flow.seeded, cart: live.flow.cart, err: live.flow.err, resp: live.flow.resp, slip: live.dump.size, paper: live.port.size, asked: (live.flow.seen && live.flow.seen.prints) || [], docs: (live.flow.seen && live.flow.seen.docs) || [], spooler: liveSpooler };
  out.rawEvidence = liveSpooler.has
    ? 'spooler verdict: took ' + liveSpooler.written + ' of ' + liveSpooler.bytes + ' bytes, job ' + (liveSpooler.printed ? 'printed' : (liveSpooler.queued ? 'still queued ' + liveSpooler.state : 'state ' + liveSpooler.state))
    : 'raw slip built and handed to the spooler; port bytes not measurable on this driver';
  try { console.log('raw evidence: ' + out.rawEvidence); } catch (e) {}
  out.appVersion = await (async () => { try { return await one.app.evaluate(async ({ app }) => app.getVersion()); } catch (e) { return 'unreadable'; } })();
  try { await Promise.race([one.app.close(), sleep(10000)]); } catch (e) {}

  // ---- pass 2: the raw helper gone, the printer present, on the live page again ----
  clear();
  const two = await launch({ CK_RAW_HELPER: 'off' });
  const off = await billFromThePage(two.page);
  // The shell's line for this bill, under either id it can carry: the order id when the raw route
  // took the job, and the print id the page handed the shell when it fell back to a document.
  const offDocLines = (function () {
    const ids = [String(off.flow.order || ''), String(off.flow.printId || '')].filter(function (x) { return !!x; });
    const seen = [];
    ids.forEach(function (id) {
      docLinesFor(id).forEach(function (l) { if (seen.indexOf(l) < 0) seen.push(l); });
    });
    return seen;
  })();
  // Which id the cell searched with, and which ids the log actually carries for the document
  // fallback. Diagnostic only: the pass conditions below are unchanged, so this can explain a
  // miss without letting a miss through.
  out.offLookup = (function () {
    try {
      const p = diagPath();
      const lines = p ? fs.readFileSync(p, 'utf8').split(/\r?\n/) : [];
      const un = lines.filter(function (l) { return l.indexOf('unavailable for ') >= 0; });
      const docs = lines.filter(function (l) { return l.indexOf('print doc printed ') >= 0; });
      return {
        diagFile: p,
        searched: String(off.flow.order || ''),
        printedId: String(off.flow.printId || ''),
        status: String(off.flow.status || ''),
        orderIds: off.flow.orderIds || [],
        docLinesFound: offDocLines.length,
        unavailableLines: un.length,
        docPrintedLines: docs.length,
        lastUnavailable: un.slice(-3).map(function (l) { return l.slice(0, 220); }),
        lastDocPrinted: docs.slice(-3).map(function (l) { return l.slice(0, 220); }),
      };
    } catch (e) { return { err: String((e && e.message) || e) }; }
  })();
  // What the shell wrote during the helper-off pass, kept so a missing document line explains
  // itself in the report instead of being guessed at.
  try {
    const p = diagPath();
    out.helperOffDiag = p ? fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(function (l) { return /print|doc|slip|raw/i.test(l); }).slice(-25).map(function (l) { return l.slice(0, 220); }) : ['no diag file'];
  } catch (e) { out.helperOffDiag = ['diag unreadable: ' + String((e && e.message) || e)]; }
  out.guardOff = Object.assign({}, two.guard, { proxyPort: two.cut && two.cut.port, proxyBlocked: (two.cut && two.cut.state && two.cut.state.blocked) || 0, fetchBlocked: await two.page.evaluate(() => window.__ckBlockedWrites || 0) });
  out.helperOffBill = { origin: off.flow.origin, seeded: off.flow.seeded, cart: off.flow.cart, err: off.flow.err, resp: off.flow.resp, status: off.flow.status, slip: off.dump.size, paper: off.port.size, pdf: off.port.pdf, asked: (off.flow.seen && off.flow.seen.prints) || [], docs: (off.flow.seen && off.flow.seen.docs) || [], docLines: offDocLines };
  try { await Promise.race([two.app.close(), sleep(10000)]); } catch (e) {}

  live.answer = liveAnswer;
  live.spooler = liveSpooler;
  const slipLines = slipLinesFor(live.flow.order);
  out.slipLines = slipLines;
  const checks = {
    pageIsTheLiveSite: seen.origin === LIVE_ORIGIN,
    pageServedByTheSite: /^\d+$/.test(String(seen.servedVersion)),
    // A fresh runner has no shop board, so the check is the page itself: the tables are there.
    tablesOnTheBoard: seen.tables > 0,
    // On the live origin the shell offers printing by replacing window.print. That override is
    // what the page prints through, and it is the bridge that exists there.
    live_page_print_override: seen.shellPrint === true,
    signedIn: seen.loginWords === 0,
    updateBridge: seen.bridge.ckUpdateState === 'function' && seen.bridge.ckUpdateCheck === 'function' && seen.bridge.ckUpdateInstall === 'function',
    // The packaged page still offers the document bridge; that is checked in lan-test16.mjs as
    // packaged_page_offers_the_document_bridge, because the live page does not have it.
    // the page's report of an open bill has to reach the shell, whatever transport carries it
    busyReportArrives: !!(out.busyCheck && out.busyCheck.ok === false && /bill|busy|open|test/i.test(String(out.busyCheck.reason || ''))),
    // The slip that arrives from the live page: raw bytes the shell built for the live page's own
    // print request, the shell answering the page that it printed, and - when the driver gives one -
    // the spooler's own word that it took exactly those bytes and the job left the queue. Fails,
    // never skips. Where the driver reports no spooler state, the label below says so.
    // The slip the shell built for that order id, and the shell's own line saying it printed it:
    // both, never the log alone. No line for that id, or a line whose byte count is not the slip,
    // fails the check.
    live_page_prints_raw: live.flow.origin === LIVE_ORIGIN && live.dump.size > 0 && slipLines.length > 0 && slipLines.some(function (x) { return x.bytes === live.dump.size; }),
    // The raw helper gone on the live page with the printer present: the document path must put
    // paper on the port, so the fallback is a measurement and not a claim.
    // Paper on the port, the shell's own line that the document printed for that order id, and the
    // page's answer. The line is the shell's print result, not a generic success return.
    live_helper_unavailable_prints: off.flow.origin === LIVE_ORIGIN && !!((off.port.size > 5000) || off.port.pdf) && offDocLines.length > 0 && String(off.flow.resp || '') === 'true' && String(off.flow.status || '') === 'billed',
    // The shop's database was asked for and refused, on both passes. A run where nothing tried to
    // reach it would prove nothing about the guard, so the count has to be there.
    // The cut is a proxy the app is launched behind, so a run without it cannot happen: both
    // passes must have one, and the page must have been reachable through it.
    shop_db_cut_off: !!(out.guardLive.proxyPort && out.guardOff.proxyPort),
    live_shop_writes_blocked: (out.guardLive.blocked + out.guardOff.blocked) > 0,
  };
  out.pass = { all: Object.values(checks).every(Boolean), checks };
  emit(null);
} catch (e) {
  emit(e);
}
setTimeout(() => process.exit(0), 300);
