// 885 on the counter, the exact sequence the shop will live through:
// the deploy already happened, so open the counter once, close it straight away, cut the network,
// cold start. Everything reported comes from that one open and that one offline launch.
import { _electron as electron } from 'playwright';
import fs from 'fs';
import path from 'path';

const EXE = process.env.CK_EXE;
const SITE = 'https://chaikathaapp.kamss.in/';
const LIVE = process.env.CK_URL || (SITE + '?station=1&paper=80');
const PROFILE = path.join(process.env.CK_PROFILE, 'one-counter');

const out = { cases: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const emit = (e) => {
  try { if (e) out.fatal = String((e && e.stack) || e).split('\n').slice(0, 6).join(' | '); } catch (_) {}
  try { fs.writeFileSync('cache885-report.json', JSON.stringify(out)); } catch (_) {}
  try {
    const ordered = { pass: out.pass || null, summary: out.summary || null, fatal: out.fatal || null, atClose: out.atClose || null, offline: out.offline || null };
    console.log('::error title=CACHE885::' + JSON.stringify(ordered).slice(0, 13000).replace(/\n/g, ' '));
  } catch (_) {}
};
process.on('uncaughtException', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });
process.on('unhandledRejection', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });

const readLiveVersion = async () => {
  const r = await fetch(new URL('version.json?cb=' + Date.now(), SITE), { headers: { 'cache-control': 'no-cache' } });
  if (!r.ok) throw new Error('version.json answered ' + r.status);
  const j = await r.json();
  const v = String(j.version || j.build || '').trim();
  if (!v) throw new Error('version.json carried no version');
  return v;
};

const launch = async (cut) => {
  const args = [`--user-data-dir=${PROFILE}`, '--no-sandbox'];
  if (cut) args.push('--proxy-server=127.0.0.1:9');
  const t0 = Date.now();
  const app = await electron.launch({ executablePath: EXE, args: args, env: Object.assign({}, process.env, { CK_URL: LIVE }), timeout: 120000 });
  const page = await app.firstWindow({ timeout: 120000 });
  page.setDefaultTimeout(20000);
  return { app: app, page: page, t0: t0 };
};

const readCache = async (page) => page.evaluate(async () => {
  const abs = (u) => { try { return new URL(u, location.href).href; } catch (e) { return String(u); } };
  const links = Array.from(document.querySelectorAll('link[rel=stylesheet]')).map((l) => abs(l.getAttribute('href')));
  const scripts = Array.from(document.querySelectorAll('script[src]')).map((s) => abs(s.getAttribute('src')));
  const names = await caches.keys().catch(() => []);
  const held = [];
  for (const n of names.filter((x) => /^chaiapp-/.test(x))) {
    const c = await caches.open(n);
    const reqs = await c.keys();
    held.push({ name: n, urls: reqs.map((r) => r.url) });
  }
  return {
    names: names,
    held: held,
    links: links,
    scripts: scripts,
    controller: navigator.serviceWorker && navigator.serviceWorker.controller ? navigator.serviceWorker.controller.scriptURL : '',
    tiles: document.querySelectorAll('.grid.tables > *').length,
    state: typeof S === 'undefined' ? 'missing' : 'present',
  };
});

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
    tileStyle: cs ? { radius: cs.borderRadius, pad: cs.padding, bg: cs.backgroundColor } : null,
    bodyBg: body.backgroundColor,
    bodyFont: body.fontFamily,
    sheets: sheets,
    appState: typeof S === 'undefined' ? 'missing' : 'present',
    appVersion: (typeof APP_VERSION !== 'undefined' ? APP_VERSION : (window.APP_VERSION || '')),
  };
});

try {
  const VERSION = await readLiveVersion();
  out.liveVersion = VERSION;

  // ---- the one open a counter gets after a deploy, closed as soon as it is up ----
  const one = await launch(false);
  await one.page.waitForLoadState('load').catch(() => {});
  // Give the window a moment to be a window, not a white rectangle, then close it.
  await one.page.waitForFunction(() => document.readyState === 'complete', { timeout: 30000 }).catch(() => {});
  const atCloseMs = Date.now() - one.t0;
  // The window the shell made against the layout the page has: a counter that opens with half
  // the screen unpainted is usually a window maximised after it was created, leaving the renderer
  // at the old size until something resizes it.
  const probe = async () => {
    const win = await one.app.evaluate(async ({ BrowserWindow }) => {
      try {
        const w = BrowserWindow.getAllWindows()[0];
        const b = w.getBounds();
        const c = w.getContentBounds();
        return { bounds: b, content: c, maximized: w.isMaximized(), zoom: w.webContents.getZoomFactor(), visible: w.isVisible() };
      } catch (e) { return { err: String((e && e.message) || e) }; }
    }).catch((e) => ({ err: String(e).slice(0, 120) }));
    const view = await one.page.evaluate(() => ({
      innerW: window.innerWidth, innerH: window.innerHeight, dpr: window.devicePixelRatio,
      docW: document.documentElement.clientWidth, docH: document.documentElement.clientHeight,
    })).catch(() => ({}));
    return { win: win, view: view };
  };
  const layoutEarly = await probe();
  await sleep(2500);
  const layoutLate = await probe();
  const atClose = await readCache(one.page);
  out.atClose = { upMs: atCloseMs, cache: atClose, layoutEarly: layoutEarly, layoutLate: layoutLate };
  const entriesAtClose = (atClose.held[0] || { urls: [] }).urls.length;
  const cacheName = (atClose.held[0] || {}).name || '';
  const shellAtClose = (atClose.held[0] || { urls: [] }).urls;
  const asked = Array.from(new Set([].concat(atClose.links || [], atClose.scripts || [])
    .filter(Boolean).map(String).filter((u) => /\.(js|css)(\?|$)/.test(u)).filter((u) => u.indexOf(SITE) === 0)));
  const has = (u) => shellAtClose.some((x) => x === u || x.indexOf(u) >= 0);
  const short = (u) => String(u).replace(SITE, '');
  const shellList = {};
  asked.forEach((u) => { shellList[short(u)] = has(u); });
  try { await Promise.race([one.app.close(), sleep(8000)]); } catch (e) {}
  await sleep(2000);

  // ---- network cut, cold start ----
  const two = await launch(true);
  let tilesMs = -1;
  try {
    await two.page.waitForFunction(() => document.querySelectorAll('.grid.tables > *').length > 0, { timeout: 90000 });
    tilesMs = Date.now() - two.t0;
  } catch (e) { tilesMs = -1; }
  const look = await readLook(two.page);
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
  try { await two.page.screenshot({ path: 'offline-885.png' }); } catch (e) {}
  const offlineCache = await readCache(two.page).catch(() => ({ names: [], held: [] }));
  out.offline = { tilesMs: tilesMs, look: look, tap: tap, cache: offlineCache };
  try { await Promise.race([two.app.close(), sleep(8000)]); } catch (e) {}

  const styled = !!(look.tileStyle && parseFloat(look.tileStyle.pad) > 0 && look.tileStyle.bg !== 'rgba(0, 0, 0, 0)' && look.sheets.some((s) => s.rules > 0));
  const fonts = look.sheets.some((s) => String(s.href).indexOf('fonts.css') >= 0 && s.rules > 0);

  out.summary = {
    liveVersion: VERSION,
    cacheNameAtClose: cacheName,
    entriesAtClose: entriesAtClose,
    controllerAtClose: atClose.controller,
    tilesAtClose: atClose.tiles,
    shellListAtClose: shellList,
    upMs: atCloseMs,
    layoutEarly: layoutEarly,
    layoutLate: layoutLate,
    offlineTilesMs: tilesMs,
    offlineTiles: look.tiles,
    tileStyle: look.tileStyle,
    bodyBg: look.bodyBg,
    bodyFont: String(look.bodyFont).slice(0, 60),
    sheets: look.sheets,
    appState: look.appState,
    appVersion: look.appVersion,
    tap: tap,
  };
  const innerW = (layoutLate.view && layoutLate.view.innerW) || 0;
  const contentW = (layoutLate.win && layoutLate.win.content && layoutLate.win.content.width) || 0;
  out.pass = {
    page_matches_window: contentW > 0 && innerW > 0 && Math.abs(innerW - contentW) <= 4,
    one_open_leaves_the_current_cache: cacheName.indexOf('chaiapp-v' + VERSION) >= 0,
    shell_files_at_close: asked.length > 0 && asked.every((u) => has(u)),
    offline_tiles: tilesMs >= 0 && look.tiles > 0,
    offline_styled: styled,
    offline_fonts: fonts,
    offline_app_state: look.appState === 'present',
    offline_tappable: !!(tap && tap.ok),
  };
  emit();
} catch (e) {
  emit(e);
}
setTimeout(() => process.exit(0), 500);
process.on('beforeExit', () => process.exit(0));
