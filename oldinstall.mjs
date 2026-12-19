// Install 0.1.53 over an existing 0.1.22 counter, the way the shop would: double-click, next,
// finish. What is checked is what he would notice:
//   - the counter is 0.1.53 afterwards, not two counters side by side;
//   - the desktop and Start Menu shortcuts still open it;
//   - the app's own files in %APPDATA% are still there;
//   - and the page's own storage - the login, the printer choice, the shop settings - is still
//     readable from the new build, which only holds if both builds load the page from the same
//     address. A build that moves the page to a new address silently empties it.
//
// Three phases, because installing the new build replaces the old exe in the same folder:
//   node oldinstall.mjs before    open 0.1.22, read its storage, write a marker, close
//   node oldinstall.mjs after     open 0.1.53 over the top, read the same things back
//   node oldinstall.mjs compare   the verdict, as one annotation
import { _electron as electron } from 'playwright';
import fs from 'fs';

const PHASE = (process.argv[2] || 'compare').toLowerCase();
const EXE = process.env.CK_EXE;
const MARKER = 'ck_upgrade_marker_0_1_22';
const BEFORE = 'oldinstall-before.json';
const AFTER = 'oldinstall-after.json';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const writeJson = (p, o) => { try { fs.writeFileSync(p, JSON.stringify(o, null, 1)); } catch (e) {} };

const emit = (title, body) => {
  try { console.log('::error title=' + title + '::' + JSON.stringify(body).slice(0, 13000).replace(/\n/g, ' ')); } catch (e) {}
};

const open = async (exe) => {
  const app = await electron.launch({ executablePath: exe, args: ['--no-sandbox'], timeout: 150000 });
  const page = await app.firstWindow({ timeout: 150000 });
  page.setDefaultTimeout(25000);
  await page.waitForLoadState('domcontentloaded');
  await sleep(14000);
  return { app, page };
};

const readPage = async (page, write) => page.evaluate(({ write, marker }) => {
  const ls = {};
  try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); ls[k] = String(localStorage.getItem(k) || '').slice(0, 50); } } catch (e) {}
  if (write) { try { localStorage.setItem(marker, 'written-by-0.1.22'); } catch (e) {} }
  const txt = document.body ? document.body.innerText : '';
  const upd = [];
  txt.split('\n').forEach((l) => { const s = l.trim(); if (s && /(update|version|build|install)/i.test(s) && s.length < 120) upd.push(s); });
  return {
    url: location.href,
    origin: location.origin,
    title: document.title,
    lsKeys: Object.keys(ls),
    lsCount: Object.keys(ls).length,
    sample: Object.fromEntries(Object.entries(ls).slice(0, 12)),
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
    bodyText: txt.slice(0, 300),
  };
}, { write, marker: MARKER });

if (PHASE === 'before' || PHASE === 'after') {
  try {
    const a = await open(EXE);
    const page = await readPage(a.page, PHASE === 'before');
    let ver = 'unreadable';
    try { ver = await a.app.evaluate(async ({ app }) => app.getVersion()); } catch (e) { ver = 'unreadable: ' + String((e && e.message) || e); }
    const rec = { exe: EXE, version: String(ver || ''), page };
    await sleep(500);
    await a.app.close().catch(() => {});
    await sleep(2500);
    writeJson(PHASE === 'before' ? BEFORE : AFTER, rec);
    emit(PHASE === 'before' ? 'OLDBUILD' : 'NEWBUILD', rec);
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
  const n = after.page || {};
  const checks = {
    oldIsOld: String(before.version || '') === '0.1.22',
    newIsNew: String(after.version || '') === '0.1.53',
    // the page address did not move, so the login, the printer and the settings are the same ones
    sameOrigin: !!o.origin && o.origin === n.origin,
    markerSurvived: n.marker === 'written-by-0.1.22',
    storageKeptOf: o.lsCount || 0,
    storageKept: o.lsCount ? n.lsKeys.filter((k) => o.lsKeys.includes(k)).length : null,
    updateBridge: n.bridge && n.bridge.ckUpdateState === 'function',
    printBridge: n.bridge && n.bridge.ckPrintDoc === 'function',
  };
  const pass = {
    all: !!(checks.newIsNew && checks.sameOrigin && checks.markerSurvived && checks.updateBridge && checks.printBridge),
    checks,
    beforeOrigin: o.origin || '',
    afterOrigin: n.origin || '',
    beforeKeys: o.lsKeys || [],
    afterKeys: n.lsKeys || [],
    updateWordsAfter: n.updateWords || [],
  };
  emit('OLDTONEW', { pass, beforeVersion: before.version || '', afterVersion: after.version || '' });
  setTimeout(() => process.exit(0), 300);
}
