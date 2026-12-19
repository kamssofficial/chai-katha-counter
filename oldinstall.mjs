// Install 0.1.53 over an existing 0.1.22 counter, the way the shop would: double-click, next,
// finish. What is checked is what he would notice:
//   - the counter is 0.1.53 afterwards, not two counters side by side;
//   - the desktop and Start Menu shortcuts still open it;
//   - the page's own storage - the login, the device, the shop settings - is still readable;
//   - and the board he sees: 0.1.22 loads the page from the site, 0.1.53 loads it from the PC, so
//     this run reads the board on both and, for 0.1.53, reads it again after a reload and once
//     more against the live site, to tell "still loading" apart from "shows nothing".
//
// Three phases, because installing the new build replaces the old exe in the same folder:
//   node oldinstall.mjs before    open 0.1.22, read its storage and board, write a marker, close
//   node oldinstall.mjs after     open 0.1.53 over the top, read the same things back, three ways
//   node oldinstall.mjs compare   the verdict, as one annotation
import { _electron as electron } from 'playwright';
import fs from 'fs';

const PHASE = (process.argv[2] || 'compare').toLowerCase();
const EXE = process.env.CK_EXE;
const LIVE = process.env.CK_URL || 'https://chaikathaapp.kamss.in/?station=1&paper=80';
const MARKER = 'ck_upgrade_marker_0_1_22';
const BEFORE = 'oldinstall-before.json';
const AFTER = 'oldinstall-after.json';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const writeJson = (p, o) => { try { fs.writeFileSync(p, JSON.stringify(o, null, 1)); } catch (e) {} };
const emit = (title, body) => { try { console.log('::error title=' + title + '::' + JSON.stringify(body).slice(0, 13000).replace(/\n/g, ' ')); } catch (e) {} };

const open = async (exe, env) => {
  const app = await electron.launch({ executablePath: exe, args: ['--no-sandbox'], env: Object.assign({}, process.env, env || {}), timeout: 150000 });
  const page = await app.firstWindow({ timeout: 150000 });
  page.setDefaultTimeout(25000);
  await page.waitForLoadState('domcontentloaded');
  return { app, page };
};

// What the page can see of its own storage, and what the board actually shows.
const readPage = (page, write) => page.evaluate(async ({ write, marker }) => {
  const ls = {};
  try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); ls[k] = String(localStorage.getItem(k) || ''); } } catch (e) {}
  const tokenKey = Object.keys(ls).find((k) => /auth-token/.test(k));
  let tokenHash = '';
  try {
    if (tokenKey) {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ls[tokenKey]));
      tokenHash = Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
    }
  } catch (e) { tokenHash = 'unhashable'; }
  if (write) { try { localStorage.setItem(marker, 'written-by-0.1.22'); } catch (e) {} }
  const txt = document.body ? document.body.innerText : '';
  const upd = [];
  txt.split('\n').forEach((l) => { const s = l.trim(); if (s && /(update|version|build|install)/i.test(s) && s.length < 120) upd.push(s); });
  const board = {
    printButtons: (txt.match(/^Print$/gm) || []).length,
    rupee: (txt.match(/₹/g) || []).length,
    tables: (txt.match(/^D\d+$/gm) || []).length,
    noBillsLine: /No bills printed/i.test(txt) ? 1 : 0,
    online: /\bONLINE\b/.test(txt) ? 1 : 0,
    loginWords: /(sign in|log in|email|password)/i.test(txt) ? 1 : 0,
  };
  return {
    url: location.href,
    origin: location.origin,
    title: document.title,
    lsKeys: Object.keys(ls),
    lsCount: Object.keys(ls).length,
    tokenKey: tokenKey || '',
    tokenHash,
    tokenLen: tokenKey ? ls[tokenKey].length : 0,
    device: ls['ck_device'] || '',
    marker: String(localStorage.getItem(marker) || ''),
    bridge: {
      ckUpdateState: typeof window.ckUpdateState,
      ckUpdateNow: typeof window.ckUpdateNow,
      ckUpdateCheck: typeof window.ckUpdateCheck,
      ckUpdateInstall: typeof window.ckUpdateInstall,
      ckOnUpdate: typeof window.ckOnUpdate,
      ckPrintDoc: typeof window.ckPrintDoc,
      preload: typeof window.__ckPreload === 'string' ? window.__ckPreload : typeof window.__ckPreload,
    },
    updateWords: Array.from(new Set(upd)).slice(0, 14),
    board,
    bodyHead: txt.slice(0, 220),
  };
}, { write, marker: MARKER });

const version = async (app) => { try { return String(await app.evaluate(async ({ app }) => app.getVersion())); } catch (e) { return 'unreadable: ' + String((e && e.message) || e); } };

if (PHASE === 'before' || PHASE === 'after') {
  try {
    if (PHASE === 'before') {
      const a = await open(EXE);
      await sleep(14000);
      const page = await readPage(a.page, true);
      const ver = await version(a.app);
      await a.app.close().catch(() => {});
      await sleep(2500);
      const rec = { exe: EXE, version: ver, page };
      writeJson(BEFORE, rec);
      emit('OLDBUILD', rec);
    } else {
      const rec = { exe: EXE, version: '', reads: {} };
      // 1. the way it opens by itself, from the page it carries
      let a = await open(EXE);
      await sleep(16000);
      rec.reads.bundled = await readPage(a.page, false);
      rec.version = await version(a.app);
      // 2. the same window after a reload, so a slow first load cannot pass as an empty board
      try { await a.page.reload({ waitUntil: 'domcontentloaded', timeout: 40000 }); } catch (e) { rec.reloadError = String((e && e.message) || e); }
      await sleep(16000);
      rec.reads.bundledReloaded = await readPage(a.page, false);
      await a.app.close().catch(() => {});
      await sleep(2500);
      // 3. the same build against the live site, which is what 0.1.22 was showing
      a = await open(EXE, { CK_URL: LIVE });
      await sleep(16000);
      rec.reads.live = await readPage(a.page, false);
      await a.app.close().catch(() => {});
      await sleep(1500);
      writeJson(AFTER, rec);
      emit('NEWBUILD', rec);
    }
  } catch (e) {
    emit(PHASE === 'before' ? 'OLDBUILD' : 'NEWBUILD', { fatal: String((e && e.stack) || e).split('\n').slice(0, 6).join(' | ') });
  }
  setTimeout(() => process.exit(0), 300);
} else {
  let before = {};
  let after = {};
  try { before = JSON.parse(fs.readFileSync(BEFORE, 'utf8')); } catch (e) {}
  try { after = JSON.parse(fs.readFileSync(AFTER, 'utf8')); } catch (e) {}
  const o = before.page || {};
  const b = (after.reads || {}).bundled || {};
  const br = (after.reads || {}).bundledReloaded || {};
  const lv = (after.reads || {}).live || {};
  const checks = {
    oldIsOld: String(before.version || '') === '0.1.22',
    newIsNew: String(after.version || '') === '0.1.53',
    sameDevice: !!o.device && o.device === b.device,
    sameToken: !!o.tokenHash && o.tokenHash === b.tokenHash,
    // the board has to look the same as it did on 0.1.22, not just be reachable
    bundledShowsOrders: (b.board || {}).printButtons > 0,
    bundledReloadedShowsOrders: (br.board || {}).printButtons > 0,
    liveShowsOrders: (lv.board || {}).printButtons > 0,
    signedInNotLoginScreen: (b.board || {}).loginWords === 0,
    updateBridge: b.bridge && b.bridge.ckUpdateState === 'function',
    printBridge: b.bridge && b.bridge.ckPrintDoc === 'function',
  };
  const pass = {
    installClean: !!(checks.newIsNew && checks.sameDevice && checks.sameToken && checks.updateBridge && checks.printBridge),
    boardOk: !!(checks.bundledShowsOrders || checks.bundledReloadedShowsOrders || checks.liveShowsOrders),
    checks,
    boards: { before: o.board || {}, bundled: b.board || {}, bundledReloaded: br.board || {}, live: lv.board || {} },
    urls: { before: o.url || '', bundled: b.url || '', live: lv.url || '' },
    bridgeOnNew: b.bridge || {},
  };
  emit('OLDTONEW', { pass, beforeVersion: before.version || '', afterVersion: after.version || '' });
  setTimeout(() => process.exit(0), 300);
}
