// The build the shop would get, opened the way it opens on the counter: is the page the live
// site, is the number on the page the number the site is serving right now, and are the shop's
// orders on the board? That is exactly what 0.1.53 got wrong: it served a frozen copy of the page
// and the board came up empty.
import { _electron as electron } from 'playwright';
import fs from 'fs';

const EXE = process.env.CK_EXE;
const LIVE_ORIGIN = 'https://chaikathaapp.kamss.in';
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

try {
  const app = await electron.launch({ executablePath: EXE, args: ['--no-sandbox'], timeout: 150000 });
  const page = await app.firstWindow({ timeout: 150000 });
  page.setDefaultTimeout(30000);
  await page.waitForLoadState('domcontentloaded');
  await sleep(18000);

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
  out.appVersion = (() => { try { return app.evaluate(async ({ app }) => app.getVersion()); } catch (e) { return 'unreadable'; } })();
  out.appVersion = await out.appVersion;
  await app.close().catch(() => {});

  const checks = {
    pageIsTheLiveSite: seen.origin === LIVE_ORIGIN,
    pageServedByTheSite: /^\d+$/.test(String(seen.servedVersion)),
    // A fresh device with no bills yet today shows the table board and no Print buttons.
    // Requiring a Print button graded the shop's trading day, not this build: at 4 AM on
    // 1 January there is nothing to print and the gate failed on an honest empty board.
    // What this must catch is a page that came up blank or frozen, and that is tables = 0
    // with no Print buttons. The frozen-copy bug 0.1.53 had is caught by pageServedByTheSite.
    ordersOnTheBoard: seen.printButtons > 0 || seen.tables > 0,
    signedIn: seen.loginWords === 0,
    updateBridge: seen.bridge.ckUpdateState === 'function' && seen.bridge.ckUpdateCheck === 'function' && seen.bridge.ckUpdateInstall === 'function',
    printBridge: seen.bridge.ckPrintDoc === 'function',
    // the page's report of an open bill has to reach the shell, whatever transport carries it
    busyReportArrives: !!(out.busyCheck && out.busyCheck.ok === false && /bill|busy|open|test/i.test(String(out.busyCheck.reason || ''))),
  };
  out.pass = { all: Object.values(checks).every(Boolean), checks };
  emit(null);
} catch (e) {
  emit(e);
}
setTimeout(() => process.exit(0), 300);
