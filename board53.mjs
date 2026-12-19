// Does 0.1.53, opened the way it opens on the shop PC, show the board with the shop's orders on it?
//
// 0.1.22 loads the page from the site. 0.1.53 loads the page it carries, from 127.0.0.1:41739.
// That is a different page source, so this run reads the board three ways on one machine:
//   1. the way it opens by itself;
//   2. the same window after a reload, so a slow first load cannot pass as an empty board;
//   3. the same build pointed at the live site, which is what 0.1.22 was showing.
// It also keeps the page's own console errors and failed requests, so "nothing loaded" comes with
// the reason instead of a guess.
import { _electron as electron } from 'playwright';
import fs from 'fs';

const EXE = process.env.CK_EXE;
const LIVE = process.env.CK_URL || 'https://chaikathaapp.kamss.in/?station=1&paper=80';
const out = { reads: {}, pass: null, fatal: null };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const emit = (e) => {
  try { if (e) out.fatal = String((e && e.stack) || e).split('\n').slice(0, 6).join(' | '); } catch (_) {}
  try { console.log('::error title=BOARD53::' + JSON.stringify(out).slice(0, 13000).replace(/\n/g, ' ')); } catch (_) {}
};
process.on('uncaughtException', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });
process.on('unhandledRejection', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });

const readBoard = (page) => page.evaluate(() => {
  const txt = document.body ? document.body.innerText : '';
  let ls = {};
  try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); ls[k] = String(localStorage.getItem(k) || '').length; } } catch (e) {}
  return {
    url: location.href,
    title: document.title,
    printButtons: (txt.match(/^Print$/gm) || []).length,
    rupee: (txt.match(/₹/g) || []).length,
    tables: (txt.match(/^D\d+$/gm) || []).length,
    noBillsLine: /No bills printed/i.test(txt) ? 1 : 0,
    online: /\bONLINE\b/.test(txt) ? 1 : 0,
    loginWords: /(sign in|log in|email address|password)/i.test(txt) ? 1 : 0,
    lsKeys: Object.keys(ls),
    head: txt.slice(0, 200),
  };
});

const openAndRead = async (env, waitMs) => {
  const app = await electron.launch({ executablePath: EXE, args: ['--no-sandbox'], env: Object.assign({}, process.env, env || {}), timeout: 150000 });
  const page = await app.firstWindow({ timeout: 150000 });
  page.setDefaultTimeout(25000);
  const errs = [];
  const failed = [];
  try { page.on('console', (m) => { if (m.type() === 'error' && errs.length < 12) errs.push(String(m.text()).slice(0, 160)); }); } catch (e) {}
  try { page.on('requestfailed', (r) => { if (failed.length < 12) failed.push((r.url() || '').slice(0, 110) + ' :: ' + ((r.failure() && r.failure().errorText) || '')); }); } catch (e) {}
  await page.waitForLoadState('domcontentloaded');
  await sleep(waitMs);
  const board = await readBoard(page);
  board.consoleErrors = errs;
  board.failedRequests = failed;
  return { app, page, board };
};

try {
  const a = await openAndRead(null, 30000);
  out.reads.bundled = a.board;
  let reloadError = '';
  try { await a.page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }); } catch (e) { reloadError = String((e && e.message) || e); }
  await sleep(25000);
  out.reads.bundledReloaded = await readBoard(a.page);
  if (reloadError) out.reads.bundledReloaded.reloadError = reloadError;
  await a.app.close().catch(() => {});
  await sleep(2500);

  const b = await openAndRead({ CK_URL: LIVE }, 25000);
  out.reads.live = b.board;
  await b.app.close().catch(() => {});
  await sleep(1500);

  const checks = {
    bundledShowsOrders: (out.reads.bundled.printButtons || 0) > 0,
    bundledReloadedShowsOrders: (out.reads.bundledReloaded.printButtons || 0) > 0,
    liveShowsOrders: (out.reads.live.printButtons || 0) > 0,
    bundledSignedIn: out.reads.bundled.loginWords === 0,
  };
  out.pass = { boardOk: checks.bundledShowsOrders || checks.bundledReloadedShowsOrders, checks };
  emit(null);
} catch (e) {
  emit(e);
}
setTimeout(() => process.exit(0), 300);
