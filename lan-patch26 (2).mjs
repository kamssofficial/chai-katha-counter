// 0.1.58: packaged page first; refresh a writable copy only while the counter is truly idle.
// The packaged page is the offline boot path. Live assets are downloaded to a staging directory,
// validated as one version, and activated only after a second idle/busy check. A failed download
// never changes the active page. The previous active copy is retained for offline recovery.
import fs from 'fs';
import path from 'path';

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const write = (p, s) => fs.writeFileSync(p, s);
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

let main = read('main.js');

// The shell server must be able to switch from the immutable packaged directory to a
// versioned directory under userData without changing its listening socket.
must(main.includes("const SITE_DIR = path.join(__dirname, 'site');"), 'SITE_DIR declaration missing');
main = main.replace("const SITE_DIR = path.join(__dirname, 'site');", "let SITE_DIR = path.join(__dirname, 'site');\nlet ckSiteVersion = '';");

// Keep the window icon behaviour introduced by 0.1.55.
const oldIcon = /icon: path\.join\(__dirname, 'icon\.png'\),/;
must(oldIcon.test(main), 'the window icon line was not found');
main = main.replace(oldIcon, "icon: ckWindowIcon(),");
const iconFn = [
  'function ckWindowIcon() {',
  "  const candidates = [path.join(__dirname, 'icon.png'), path.join(__dirname, 'site', 'icon.png')];",
  '  for (const p of candidates) { try { if (fs.existsSync(p)) return p; } catch (e) {} }',
  '  return undefined;',
  '}',
  ''
].join('\n');
must(main.includes('function ckServeSite() {'), 'ckServeSite declaration missing');
main = main.replace('function ckServeSite() {', iconFn + 'function ckServeSite() {');

// Version validation is shared by the packaged page and every downloaded candidate.
const siteFns = [
"// The live origin the refresh reads. Overridable only so the gate can point it at a local",
"// feed it controls; the shop never sets CK_LIVE_BASE and the default is the real site.",
"const CK_LIVE_BASE = process.env.CK_LIVE_BASE || 'https://chaikathaapp.kamss.in/';",
"const CK_SITE_FILES = ['app.css','app.js','chai-logo-145.png','chai-mark-256.png','fonts.css','fonts/fraunces-latin.woff2','fonts/inter-latin-ext.woff2','fonts/inter-latin.woff2','icon.png','index.html','manifest.webmanifest','menu-bhel-puri.webp','menu-chicken-burger.webp','menu-dahi-papadi-chaat.webp','menu-dahi-puri.webp','menu-dynamite-momos.webp','menu-green-apple.webp','menu-kadak-chai.webp','menu-pacha-manga.webp','menu-pani-puri.webp','menu-papaya.webp','menu-peri-peri-momos.webp','menu-pineapple-mint.webp','menu-watermelon.webp','qr.js','supabase.min.js','sw.js','version.json'];",
"const ckSiteVersionAt = (dir) => {",
"  try {",
"    const v = String(JSON.parse(fs.readFileSync(path.join(dir, 'version.json'), 'utf8')).version || '');",
"    const js = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');",
"    const m = js.match(/APP_VERSION\\s*=\\s*['\"]?(\\d+)/);",
"    if (!/^\\d+$/.test(v) || !m || m[1] !== v || !fs.existsSync(path.join(dir, 'index.html'))) return '';",
"    return v;",
"  } catch (e) { return ''; }",
"};",
"const ckPrepareSite = () => {",
"  const root = path.join(app.getPath('userData'), 'site-versions');",
"  let best = null;",
"  try {",
"    for (const name of fs.readdirSync(root)) {",
"      const dir = path.join(root, name), v = ckSiteVersionAt(dir);",
"      if (v && (!best || Number(v) > Number(best.version))) best = { dir, version: v };",
"    }",
"  } catch (e) {}",
"  if (best) { SITE_DIR = best.dir; ckSiteVersion = best.version; }",
"  else { SITE_DIR = path.join(__dirname, 'site'); ckSiteVersion = ckSiteVersionAt(SITE_DIR); }",
"  if (!ckSiteVersion) throw new Error('packaged counter page is missing or its version does not match app.js');",
"  ckDiag('active packaged page version=' + ckSiteVersion + ' source=' + (best ? 'userData' : 'package'));",
"};"
].join('\n');
main = main.replace('function ckServeSite() {', siteFns + '\nfunction ckServeSite() {');

// Startup always prepares and serves the packaged page (or its already-validated writable
// successor). No live-site navigation or network-dependent fallback remains.
const oldDefault = /( *)if \(!APP_URL\) \{\n[\s\S]*?\n\1\} else \{\n[\s\S]*?\n\1\}/;
must(oldDefault.test(main), 'the page-address block was not found');
const dm = main.match(oldDefault), ind = dm[1];
const startup = [
  ind + 'if (!APP_URL) {',
  ind + '  ckPrepareSite();',
  ind + '  const origin = await ckServeSite();',
  ind + "  APP_URL = origin + '/?station=1&paper=80';",
  ind + '  APP_ORIGIN = origin;',
  ind + "  ckDiag('counter page is the packaged page: ' + APP_URL + ' version=' + ckSiteVersion);",
  ind + '} else {',
  ind + '  APP_ORIGIN = new URL(APP_URL).origin;',
  ind + '}'
].join('\n');
main = main.replace(oldDefault, startup);

// Remove the old live-page fallback. The packaged page is already the first navigation;
// a failed local page load is a shell/package error and must not silently switch origins.
const oldFail = /wc\.on\('did-fail-load', \(e, code, desc, url\) => ckDiag\('page load FAILED ' \+ code \+ ' ' \+ desc \+ ' ' \+ url\)\);/;
must(oldFail.test(main), 'did-fail-load diagnostic anchor missing');
main = main.replace(oldFail, "wc.on('did-fail-load', (e, code, desc, url) => ckDiag('page load FAILED ' + code + ' ' + desc + ' ' + url));");

// Replace the old reload-only watcher with a staged, version-consistent live refresh.
// The page itself must report idle; absence of a report is never treated as safe.
const safeStart = '    const SAFE_JS = `(async()=>{try{';
const safeAt = main.indexOf(safeStart);
must(safeAt >= 0, 'SAFE_JS updater anchor missing');
const safeEnd = main.indexOf('    setInterval(quietHour, 60 * 1000);', safeAt);
must(safeEnd > safeAt, 'SAFE_JS updater end missing');
const updater = `    const SAFE_JS = ` + "`" + `(async()=>{try{
      if(S.view!=='home'||S.editOrderId||S.pendingPick||S.printedEdit)return 'busy-view';
      if(Object.values(S.cart||{}).some(x=>x.qty>0))return 'busy-cart';
      if((document.getElementById('homeQuickIn')?.value||'').trim())return 'busy-typing';
      if(stationBusy||stationQueue.length||missedJobs.length||pendingPrints||orderActionBusy||syncFlushPromise||syncQueue.length)return 'busy-work';
      if(Object.values(draftStore().items||{}).some(d=>!ckDeletedDraft(d)&&(d.pendingPick||Object.values(d.cart||{}).some(x=>x.qty>0))))return 'busy-draft';
      if((await ckCounterPending()).length)return 'busy-counterjobs';
      if(!persistDraft())return 'busy-persist';
      return 'idle';}catch(e){return 'err'}})()` + "`" + `;
    let lastIdleReload = 0, watchBusy = false;
    const ckIdleAndPageSafe = async () => {
      const pageBusy = globalThis.__ckPosBusy;\n      if (!pageBusy || !pageBusy.reported || pageBusy.busy) return false;
      if (globalThis.__ckLedgerOpen && globalThis.__ckLedgerOpen()) return false;
      const needIdle = process.env.CK_IDLE_SEC !== undefined ? Number(process.env.CK_IDLE_SEC) : 180;
      try { if (require('electron').powerMonitor.getSystemIdleTime() < needIdle) return false; } catch (e) { return false; }
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      try { return await mainWindow.webContents.executeJavaScript(SAFE_JS) === 'idle'; } catch (e) { return false; }
    };
    const ckRefreshPackagedPage = async () => {
      let stage = '';
      try {
        const vr = await fetch(CK_LIVE_BASE + 'version.json?ck=' + Date.now(), { cache: 'no-store' });
        if (!vr.ok) throw new Error('version.json HTTP ' + vr.status);
        const liveVersion = String((await vr.json()).version || '');
        if (!/^\\d+$/.test(liveVersion) || Number(liveVersion) <= Number(ckSiteVersion)) return;
        if (!await ckIdleAndPageSafe()) return;
        const root = path.join(app.getPath('userData'), 'site-versions');
        await fs.promises.mkdir(root, { recursive: true });
        stage = path.join(root, '.stage-' + liveVersion + '-' + process.pid);
        await fs.promises.rm(stage, { recursive: true, force: true });
        await fs.promises.mkdir(stage, { recursive: true });
        for (const file of CK_SITE_FILES) {
          const suffix = (file === 'app.js' || file === 'app.css') ? '?v=' + liveVersion + '&ck=' + Date.now() : '?ck=' + Date.now();
          const response = await fetch(CK_LIVE_BASE + file + suffix, { cache: 'no-store' });
          if (!response.ok) throw new Error(file + ' HTTP ' + response.status);
          const bytes = Buffer.from(await response.arrayBuffer());
          const target = path.join(stage, file);
          await fs.promises.mkdir(path.dirname(target), { recursive: true });
          await fs.promises.writeFile(target, bytes);
        }
        const stagedVersion = ckSiteVersionAt(stage);
        if (stagedVersion !== liveVersion) throw new Error('downloaded app.js/version.json mismatch');
        if (!await ckIdleAndPageSafe()) return;
        const finalDir = path.join(root, liveVersion);
        await fs.promises.rm(finalDir, { recursive: true, force: true });
        await fs.promises.rename(stage, finalDir);
        stage = '';
        // Last safety check is immediately before changing the server's active directory.
        if (!await ckIdleAndPageSafe()) return;
        SITE_DIR = finalDir;
        ckSiteVersion = liveVersion;
        ckDiag('live page refreshed and activated version=' + ckSiteVersion);
        lastIdleReload = Date.now();
        await ckFreshReload('idle packaged-page refresh to ' + ckSiteVersion);
      } catch (e) {
        updLog('packaged-page refresh failed: ' + ((e && e.message) || e));
      } finally {
        if (stage) { try { await fs.promises.rm(stage, { recursive: true, force: true }); } catch (e) {} }
      }
    };
    const idleWatch = async () => {
      if (watchBusy || !mainWindow || mainWindow.isDestroyed()) return;
      if (Date.now() - lastIdleReload < 30 * 60 * 1000) return;
      if (!await ckIdleAndPageSafe()) return;
      watchBusy = true;
      try { await ckRefreshPackagedPage(); } finally { watchBusy = false; }
    };
    setInterval(idleWatch, 60 * 1000);
    globalThis.__ckIdleWatch = idleWatch;   // test hook
    // The origin the idle refresh reads, on record at every start: in the shop this line
    // reads the real site, and a redirected feed can never be quiet about itself.
    ckDiag('idle refresh origin: ' + CK_LIVE_BASE + (process.env.CK_LIVE_BASE ? ' (CK_LIVE_BASE set)' : ' (default)'));
`;
main = main.slice(0, safeAt) + updater + main.slice(safeEnd + 2);

// ---- prune: keep the newest three page versions, never take the counter down over it ----
must(main.includes("const ckRefreshPackagedPage = async () => {"), 'refresh routine missing before the prune insert');
main = main.replace("    const ckRefreshPackagedPage = async () => {", [
  "    const ckPruneSiteVersions = async () => {",
  "      // Old page versions stay on disk forever otherwise: a shop machine that runs for years and",
  "      // follows a page that moves a few times a week fills %APPDATA% one page at a time. Keep the",
  "      // newest three, so a bad new page still has a fallback and the current page is never the only",
  "      // copy. Nothing here may take the boot or the refresh down with it: each removal is wrapped on",
  "      // its own, a failure is logged and skipped, and the worst case is that an old directory stays.",
  "      try {",
  "        const root = path.join(app.getPath('userData'), 'site-versions');",
  "        const keep = 3;",
  "        const found = [];",
  "        for (const name of await fs.promises.readdir(root)) {",
  "          if (!/^\\d+$/.test(name)) continue;",
  "          const dir = path.join(root, name);",
  "          const v = ckSiteVersionAt(dir);",
  "          if (!v) continue;",
  "          found.push({ dir: dir, version: Number(v) });",
  "        }",
  "        found.sort((a, b) => b.version - a.version);",
  "        for (const item of found.slice(keep)) {",
  "          if (item.dir === SITE_DIR) continue;",
  "          try {",
  "            await fs.promises.rm(item.dir, { recursive: true, force: true });",
  "            ckDiag('pruned old page version=' + item.version);",
  "          } catch (e) {",
  "            try { updLog('prune could not remove ' + item.dir + ': ' + ((e && e.message) || e)); } catch (e2) {}",
  "          }",
  "        }",
  "      } catch (e) {",
  "        try { updLog('prune skipped: ' + ((e && e.message) || e)); } catch (e2) {}",
  "      }",
  "    };",
  "    const ckRefreshPackagedPage = async () => {"
].join('\n'));

// Called only after the new page is loaded and running, and never awaited into the refresh path:
// a prune that fails must leave the counter exactly as it would have been.
must(main.includes("await ckFreshReload('idle packaged-page refresh to ' + ckSiteVersion);"), 'refresh reload call missing before the prune call');
main = main.replace(
  "        await ckFreshReload('idle packaged-page refresh to ' + ckSiteVersion);",
  "        await ckFreshReload('idle packaged-page refresh to ' + ckSiteVersion);\n        ckPruneSiteVersions().catch(() => {});"
);

// ---- invariants: build must fail if this stops being packaged-first or safe ----
must(main.includes("ckDiag('counter page is the packaged page: '"), 'packaged-first startup did not apply');
must(main.includes('const ckRefreshPackagedPage = async () =>'), 'live page refresh routine missing');
must(main.includes("const pageBusy = globalThis.__ckPosBusy;") && main.includes("if (!pageBusy || !pageBusy.reported || pageBusy.busy) return false;"), 'refresh does not require an explicit idle page report');
must(main.includes('const stagedVersion = ckSiteVersionAt(stage);'), 'downloaded page version is not validated');
must(main.includes('SITE_DIR = finalDir;'), 'validated staged page is not activated');
must(main.includes('await ckFreshReload(\'idle packaged-page refresh to \' + ckSiteVersion);'), 'active page is not reloaded after refresh');
must(!main.includes('APP_URL = CK_LIVE'), 'startup still navigates to the live site');
must(!main.includes('__ckOfflineCopy'), 'live-site fallback still exists');
must(main.includes('const ckPruneSiteVersions = async () =>'), 'the prune routine was not applied');
must(main.includes('prune could not remove'), 'the prune does not skip a directory it cannot remove');
must(main.includes('ckPruneSiteVersions().catch(() => {});'), 'the prune is not called after activation, unawaited');

const iconSrc = path.join('site', 'icon.png');
must(fs.existsSync(iconSrc), 'site/icon.png is missing, cannot supply the Windows app icon');
const buf = fs.readFileSync(iconSrc);
const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
must(w >= 256 && h >= 256, 'site icon is too small for a Windows app icon');
fs.copyFileSync(iconSrc, 'icon.png');

write('main.js', main);
console.log('lan-patch26: packaged-first startup; live page refresh downloads, validates, and activates only while explicitly idle');
