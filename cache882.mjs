// Build 882 on the counter: does the next launch take the new shell into chaiapp-v882-1, and does
// a cold start with the network cut then open styled and tappable?
//
// Phase 1 opens the counter the way it opens every morning, online, and reads what the page
// actually loaded and what the service worker actually kept. Phase 2 closes it, cuts the network,
// and opens it again on the same profile: every number below comes from that offline window.
import { _electron as electron } from 'playwright';
import fs from 'fs';
import path from 'path';

const EXE = process.env.CK_EXE;
const LIVE = process.env.CK_URL || 'https://chaikathaapp.kamss.in/?station=1&paper=80';
const PROFILE = path.join(process.env.CK_PROFILE, 'one-counter');
const WANT_CACHE = 'chaiapp-v882-1';
const WANT_SHELL = ['app.js?v=882', 'app.css?v=882', 'fonts.css?v=790', 'qr.js?v=741', 'supabase.min.js'];

const out = { cases: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const emit = (e) => {
  try { if (e) out.fatal = String((e && e.stack) || e).split('\n').slice(0, 6).join(' | '); } catch (_) {}
  try { fs.writeFileSync('cache882-report.json', JSON.stringify(out)); } catch (_) {}
  try {
    const ordered = { pass: out.pass || null, summary: out.summary || null, fatal: out.fatal || null, phase1: out.phase1 || null, phase2: out.phase2 || null };
    console.log('::error title=CACHE882::' + JSON.stringify(ordered).slice(0, 13000).replace(/\n/g, ' '));
  } catch (_) {}
};
process.on('uncaughtException', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });
process.on('unhandledRejection', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });

const launch = async (cut) => {
  const args = [`--user-data-dir=${PROFILE}`, '--no-sandbox'];
  if (cut) args.push('--proxy-server=127.0.0.1:9');
  const t0 = Date.now();
  const app = await electron.launch({ executablePath: EXE, args: args, env: Object.assign({}, process.env, { CK_URL: LIVE }), timeout: 120000 });
  const page = await app.firstWindow({ timeout: 120000 });
  page.setDefaultTimeout(20000);
  await page.waitForLoadState('domcontentloaded');
  return { app: app, page: page, t0: t0 };
};

// What the page is running and what it kept.
const readShell = async (page) => page.evaluate(async () => {
  const links = Array.from(document.querySelectorAll('link[rel=stylesheet]')).map((l) => l.getAttribute('href'));
  const scripts = Array.from(document.querySelectorAll('script[src]')).map((s) => s.getAttribute('src'));
  let cacheNames = [];
  let held = [];
  let cacheErr = '';
  try {
    cacheNames = await caches.keys();
    for (const name of cacheNames.filter((n) => /^chaiapp-/.test(n))) {
      const c = await caches.open(name);
      const reqs = await c.keys();
      held.push({ name: name, urls: reqs.map((r) => r.url) });
    }
  } catch (e) { cacheErr = String((e && e.message) || e); }
  const sw = navigator.serviceWorker && navigator.serviceWorker.controller ? navigator.serviceWorker.controller.scriptURL : '';
  return { links: links, scripts: scripts, cacheNames: cacheNames, held: held, cacheErr: cacheErr, sw: sw, href: location.href };
});

// Styled and tappable, measured rather than assumed.
const readLook = async (page) => page.evaluate(() => {
  const tile = document.querySelector('.grid.tables > *') || document.querySelector('.tile');
  const cs = tile ? getComputedStyle(tile) : null;
  const body = getComputedStyle(document.body);
  const sheets = Array.from(document.styleSheets).map((s) => {
    let rules = -1;
    try { rules = s.cssRules ? s.cssRules.length : -1; } catch (e) { rules = -2; }
    return { href: s.href || 'inline', rules: rules };
  });
  return {
    tiles: document.querySelectorAll('.grid.tables > *').length,
    tileStyle: cs ? { radius: cs.borderRadius, pad: cs.padding, bg: cs.backgroundColor, border: cs.borderTopWidth } : null,
    bodyBg: body.backgroundColor,
    bodyFont: body.fontFamily,
    sheets: sheets,
    appState: typeof S === 'undefined' ? 'missing' : 'present',
    appVersion: (typeof APP_VERSION !== 'undefined' ? APP_VERSION : (window.APP_VERSION || '')),
    title: document.title,
  };
});

const waitTiles = async (page, ms) => {
  const t0 = Date.now();
  try {
    await page.waitForFunction(() => document.querySelectorAll('.grid.tables > *').length > 0, { timeout: ms });
    return Date.now() - t0;
  } catch (e) { return -1; }
};

try {
  // ---- phase 1: an ordinary online launch, then a reload so the worker controls the page ----
  const one = await launch(false);
  const p1tiles = await waitTiles(one.page, 90000);
  await one.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
  const p1tiles2 = await waitTiles(one.page, 60000);
  // Give the worker time to finish its precache, and look until it holds the whole shell.
  let shell = await readShell(one.page);
  const deadline = Date.now() + 90000;
  const complete = (s) => {
    const c = (s.held || []).find((h) => h.name === WANT_CACHE);
    return !!(c && WANT_SHELL.every((w) => c.urls.some((u) => u.indexOf(w) >= 0)));
  };
  while (Date.now() < deadline && !complete(shell)) { await sleep(3000); shell = await readShell(one.page); }
  const look1 = await readLook(one.page);
  out.phase1 = { tilesMs: p1tiles, tilesAfterReloadMs: p1tiles2, shell: shell, look: look1 };
  try { await Promise.race([one.app.close(), sleep(8000)]); } catch (e) {}
  await sleep(2000);

  // ---- phase 2: the same counter, network cut, cold start ----
  const two = await launch(true);
  const t0 = two.t0;
  const p2tiles = await waitTiles(two.page, 60000);
  const tStyled = p2tiles >= 0 ? Date.now() - t0 : -1;
  const look2 = await readLook(two.page);
  // Tap the first table: a styled but dead page would leave the view where it was.
  let tapped = null;
  const tap = await two.page.evaluate(async () => {
    try {
      const tile = document.querySelector('.grid.tables > *');
      if (!tile) return { ok: false, why: 'no tile to tap' };
      const before = (typeof S !== 'undefined' && S.view) || '';
      tile.click();
      await new Promise((r) => setTimeout(r, 1200));
      const after = (typeof S !== 'undefined' && S.view) || '';
      return { ok: after !== before && after !== '', before: before, after: after };
    } catch (e) { return { ok: false, why: String((e && e.message) || e) }; }
  }).catch((e) => ({ ok: false, why: String(e).slice(0, 200) }));
  tapped = tap;
  const shell2 = await readShell(two.page);
  out.phase2 = { tilesMs: p2tiles, styledMs: tStyled, look: look2, tap: tapped, shell: shell2 };
  try { await two.page.screenshot({ path: 'offline-882.png' }); } catch (e) {}
  try { await Promise.race([two.app.close(), sleep(8000)]); } catch (e) {}

  const cache = (shell.held || []).find((h) => h.name === WANT_CACHE) || { urls: [] };
  const inCache = (w) => cache.urls.some((u) => u.indexOf(w) >= 0);
  const shellList = {};
  WANT_SHELL.forEach((w) => { shellList[w] = inCache(w); });
  const styled = !!(look2.tileStyle && parseFloat(look2.tileStyle.pad) > 0 && look2.tileStyle.bg !== 'rgba(0, 0, 0, 0)' && look2.sheets.some((s) => s.rules > 0));
  const fonts = look2.sheets.filter((s) => String(s.href).indexOf('fonts.css') >= 0 && s.rules > 0).length > 0;

  out.summary = {
    cacheNames: shell.cacheNames,
    wantCache: WANT_CACHE,
    cacheEntries: cache.urls.length,
    shellList: shellList,
    phase1TilesMs: p1tiles2,
    offlineTilesMs: p2tiles,
    offlineStyledMs: tStyled,
    tiles: look2.tiles,
    tileStyle: look2.tileStyle,
    bodyBg: look2.bodyBg,
    bodyFont: String(look2.bodyFont).slice(0, 60),
    sheets: look2.sheets,
    appState: look2.appState,
    appVersion: look2.appVersion,
    swController: shell2.sw,
    tap: tapped,
  };
  out.pass = {
    cache_is_882: (shell.cacheNames || []).indexOf(WANT_CACHE) >= 0,
    shell_list_complete: WANT_SHELL.every((w) => inCache(w)),
    offline_tiles: p2tiles >= 0 && look2.tiles > 0,
    offline_styled: styled,
    offline_fonts: fonts,
    offline_app_state: look2.appState === 'present',
    offline_tappable: !!(tapped && tapped.ok),
  };
  emit();
} catch (e) {
  emit(e);
}
setTimeout(() => process.exit(0), 500);
process.on('beforeExit', () => process.exit(0));
