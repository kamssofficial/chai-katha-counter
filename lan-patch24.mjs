// Applies the 0.1.44 shell changes (receipt printing, LAN, automatic updates) to the
// checked-out repo, and refuses to
// continue if any marker is missing or any patch did not land.
import fs from 'fs';

// GitHub Actions checks out on Windows with CRLF line endings; every anchor below is
// written with LF, so normalise on read and write LF back.
const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const must = (cond, msg) => { if (!cond) { console.error('PATCH FAILED: ' + msg); process.exit(1); } };

let main = read('main.js');

// 1. the counter page's own port
if (main.includes("server.listen(0, '127.0.0.1'")) {
  main = main.replace("server.listen(0, '127.0.0.1'", "server.listen(41739, '127.0.0.1'");
} else {
  must(main.includes('server.listen(41739'), 'neither listen(0) nor listen(41739) found');
}

// 2. sandbox off for the counter window only: a sandboxed preload has no
//    localStorage, so preload.js threw on its first line and the page lost
//    window.print, ckLog, ckPrinterInfo and the identity mirror.
if (!/webPreferences:\s*\{[^}]*sandbox:\s*false/.test(main)) {
  const re = /(\n([ \t]*)contextIsolation: false,)/;
  must(re.test(main), 'webPreferences anchor not found');
  main = main.replace(re, '$1\n$2sandbox: false,');
}
must(/sandbox:\s*false/.test(main), 'sandbox:false did not apply');

// 3. the local server takes the receipt document the page builds, and prints it.
const serveAnchor = "        let p = decodeURIComponent(u.pathname);\n        if (p === '/' || p === '') p = '/index.html';\n";
must(main.includes(serveAnchor), 'serve anchor not found');
const route = serveAnchor + [
  "        if (req.method === 'POST' && p === '/ck/printdoc') {",
  "          let body = '';",
  "          req.on('data', (c) => { body += c; if (body.length > 4000000) { try { req.destroy(); } catch (e) {} } });",
  "          req.on('end', async () => {",
  "            let out = { ok: false, reason: 'no receipt print handler yet' };",
  "            try { const h = globalThis.__ckPrintDocHandler; if (typeof h === 'function') out = await h(body); } catch (e) { out = { ok: false, reason: String((e && e.message) || e) }; }",
  "            try { const s2 = JSON.stringify(out); res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(s2) }); res.end(s2); } catch (e) {}",
  "          });",
  "          return;",
  "        }",
  "",
].join('\n');
main = main.replace(serveAnchor, route);

// 4. start the LAN module, and give the page its receipt-print bridge.
const anchor = 'mainWindow.loadURL(APP_URL);';
must(main.includes(anchor), 'loadURL anchor not found');
must(!main.includes("require('./lan13.js')"), 'lan module already injected');
const block = [
  "  let ckShop = '';",
  "  setTimeout(() => { try { mainWindow.webContents.executeJavaScript(\"(typeof S!=='undefined'&&S&&S.settings&&S.settings.shopCode)||''\").then((v) => { ckShop = v || ''; }).catch(() => {}); } catch (e) {} }, 8000);",
  "  try { require('./lan13.js').start({ app: app, getWindow: () => mainWindow, shop: () => ckShop, log: (m) => ckDiag(m) }); } catch (e) { ckDiag('lan start failed ' + ((e && e.message) || e)); }",
  "  const CK_BRIDGE_SRC = require('./pagebridge.js');",
  "  const ckBridge = () => { try { if (!mainWindow || mainWindow.isDestroyed()) return; mainWindow.webContents.executeJavaScript(CK_BRIDGE_SRC, true).then((r) => ckDiag('page bridge: ' + r)).catch((e) => ckDiag('page bridge failed: ' + ((e && e.message) || e))); } catch (e) {} };",
  "  try { mainWindow.webContents.on('did-finish-load', ckBridge); } catch (e) {}",
  "  setTimeout(ckBridge, 3000);",
  "  setTimeout(ckBridge, 15000);",
].join('\n');
main = main.replace(anchor, anchor + '\n' + block);
fs.writeFileSync('main.js', main);

const after = read('main.js');
must(after.includes('server.listen(41739'), 'port patch did not apply');
must(after.includes("require('./lan13.js')"), 'lan require did not apply');
must(after.includes('/ck/printdoc'), 'printdoc route did not apply');
must(after.includes('CK_BRIDGE_SRC'), 'bridge injection did not apply');

// 5. the preload offers the same bridge for builds where it does load.
const CK_VERSION = process.env.CK_VERSION || '0.1.50';
let pl = read('preload.js');
if (!pl.includes('__ckPreload')) {
  pl += "\nwindow.__ckPreload = 'v1';\nwindow.__ckPrintIsShell = (typeof window.print === 'function');\n";
  fs.writeFileSync('preload.js', pl);
}
must(read('preload.js').includes('__ckPreload'), 'preload marker did not apply');
if (!pl.includes('window.ckPrintDoc')) {
  pl += [
    '',
    '// The page hands the shell the receipt document it already built; the shell prints',
    '// that document in its own receipt window instead of printing the counter page.',
    'window.ckPrintDoc = function (html) {',
    "  try { return ipcRenderer.invoke('ck:print-doc', String(html || '')); } catch (e) { return Promise.resolve({ ok: false, reason: 'no bridge' }); }",
    '};',
    '',
  ].join('\n');
  fs.writeFileSync('preload.js', pl);
}
must(read('preload.js').includes('window.ckPrintDoc'), 'ckPrintDoc did not apply');


// 5c. automatic app updates (0.1.44). The shell downloads an update by itself
// and installs it when the counter closes. It never installs while a bill, a
// print or a sync is running: it defers to the next close.
const upStart = main.indexOf('// v0.1.22: app self-update is removed from this build.');
must(upStart > 0, 'updater anchor not found');
const upEndAt = main.indexOf("updLog('self-update disabled in this build');", upStart);
must(upEndAt > upStart, 'updater end anchor not found');
const upEndLine = main.indexOf('\n', upEndAt) + 1;
const UPDATER = `  const updLog = (msg) => { try { require('fs').appendFileSync(path.join(app.getPath('userData'), 'ck-update.log'), new Date().toISOString() + ' ' + msg + '\\n'); } catch (e) {} };
  const ckUpdateState = { phase: 'idle', version: '', percent: 0, error: '', checkedAt: 0, current: app.getVersion(), disabled: false, ready: false };
  const pushUpdateState = () => { try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ck:update-state', ckUpdateState); } catch (e) {} };
  ipcMain.handle('ck:update-get', (event) => { if (!fromMain(event)) return null; return ckUpdateState; });
  ipcMain.handle('ck:update-download', async (event) => { if (!fromMain(event)) return { ok: false, reason: 'not allowed' }; return { ok: true, automatic: true }; });
  ipcMain.handle('ck:update-now', async (event) => { if (!fromMain(event)) return { ok: false, reason: 'not allowed' }; return { ok: false, reason: 'an update installs when the counter closes' }; });
  // A bill, a draft, a print or a sync means not now. The page reports the
  // first three to POST /ck/pos-state; printing is counted here.
  const ckPosBusy = () => {
    try { const b = globalThis.__ckPosBusy; if (b && b.busy) return String(b.why || 'pos busy'); } catch (e) {}
    try { if (ckPrintInFlight > 0) return 'printing'; } catch (e) {}
    return '';
  };
  let ckUpdater = null;
  try { ckUpdater = require('electron-updater').autoUpdater; } catch (e) { updLog('updater unavailable: ' + ((e && e.message) || e)); }
  if (ckUpdater) {
    ckUpdater.autoDownload = true;
    ckUpdater.autoInstallOnAppQuit = true;
    ckUpdater.autoRunAppAfterInstall = true;
    ckUpdater.allowPrerelease = false;
    ckUpdater.logger = { info: (m) => updLog('info ' + m), warn: (m) => updLog('warn ' + m), error: (m) => updLog('error ' + m), debug: () => {} };
    if (process.env.CK_UPDATE_FEED) {
      try { ckUpdater.setFeedURL({ provider: 'generic', url: process.env.CK_UPDATE_FEED }); updLog('feed override ' + process.env.CK_UPDATE_FEED); }
      catch (e) { updLog('feed override failed: ' + ((e && e.message) || e)); }
    }
    ckUpdater.on('checking-for-update', () => { ckUpdateState.phase = 'checking'; ckUpdateState.checkedAt = Date.now(); pushUpdateState(); updLog('checking'); });
    ckUpdater.on('update-available', (i) => { ckUpdateState.phase = 'downloading'; ckUpdateState.version = (i && i.version) || ''; ckUpdateState.percent = 0; pushUpdateState(); updLog('available ' + ckUpdateState.version); });
    ckUpdater.on('update-not-available', () => { ckUpdateState.phase = 'current'; ckUpdateState.checkedAt = Date.now(); pushUpdateState(); updLog('not available'); });
    ckUpdater.on('download-progress', (p) => { ckUpdateState.percent = Math.round((p && p.percent) || 0); pushUpdateState(); });
    ckUpdater.on('update-downloaded', (i) => { ckUpdateState.phase = 'ready'; ckUpdateState.ready = true; ckUpdateState.version = (i && i.version) || ckUpdateState.version; ckUpdateState.percent = 100; pushUpdateState(); updLog('downloaded ' + ckUpdateState.version + ', installs when the counter closes'); });
    ckUpdater.on('error', (e) => { ckUpdateState.phase = 'error'; ckUpdateState.error = String((e && e.message) || e); pushUpdateState(); updLog('error ' + ckUpdateState.error); });
    // A check must never compete with a bill. It waits two minutes after launch,
    // and if the counter is busy when its turn comes it steps back for ten minutes.
    const ckCheck = () => {
      const busy = ckPosBusy();
      if (busy) { updLog('check skipped, ' + busy); setTimeout(ckCheck, 10 * 60 * 1000); return; }
      try { const r = ckUpdater.checkForUpdates(); if (r && r.catch) r.catch((e) => updLog('check failed ' + ((e && e.message) || e))); }
      catch (e) { updLog('check threw ' + ((e && e.message) || e)); }
    };
    setTimeout(ckCheck, 120000);
    setInterval(ckCheck, 4 * 60 * 60 * 1000);
    globalThis.__ckUpdateCheck = ckCheck;
    globalThis.__ckUpdateState = ckUpdateState;
    updLog('updater armed: downloads by itself, installs when the counter closes');
  }
  app.on('before-quit', () => {
    if (!ckUpdater || !ckUpdateState.ready) return;
    const busy = ckPosBusy();
    try { ckUpdater.autoInstallOnAppQuit = !busy; } catch (e) {}
    updLog(busy ? ('install deferred, ' + busy) : 'install on this close');
  });
`;
main = main.slice(0, upStart) + UPDATER + main.slice(upEndLine);

// the nightly quiet hour also applies a downloaded update, when nothing is open
const QUIET = "if (mainWindow) ckFreshReload('quiet hour');";
must(main.includes(QUIET), 'quiet hour anchor not found');
main = main.replace(QUIET, `if (ckUpdateState.ready && !ckPosBusy()) {
    updLog('quiet hour: installing ' + ckUpdateState.version);
    try { ckUpdater.quitAndInstall(true, true); return; } catch (e) { updLog('quiet install failed ' + ((e && e.message) || e)); }
  }
  ` + QUIET);

// the page reports whether the POS is busy
const PDS = "        if (req.method === 'POST' && p === '/ck/printdoc') {";
must(main.includes(PDS), 'printdoc route missing before pos-state');
main = main.replace(PDS, `        if (req.method === 'POST' && p === '/ck/pos-state') {
          let body = '';
          req.on('data', (c) => { body += c; if (body.length > 20000) { try { req.destroy(); } catch (e) {} } });
          req.on('end', () => {
            let msg = {};
            try { msg = JSON.parse(body || '{}'); } catch (e) { msg = {}; }
            globalThis.__ckPosBusy = { busy: !!msg.busy, why: String(msg.why || ''), at: Date.now() };
            try { const s2 = JSON.stringify({ ok: true }); res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(s2) }); res.end(s2); } catch (e) {}
          });
          return;
        }
` + PDS, 1);

// 5d. test-only quit. The harness sets CK_TEST, so this cannot exist on a shop
// counter. It exists because closing the window does not quit this app (the warmed
// receipt window keeps it alive) and the quit path is what installs an update, so a
// test has to be able to reach it.
main = main.replace("        if (req.method === 'POST' && p === '/ck/pos-state') {", `        if (req.method === 'POST') { try { ckDiag('POST ' + p + ' from ' + String(req.socket && req.socket.remoteAddress)); } catch (e) {} }
        if (req.method === 'POST' && p === '/ck/pos-state') {`);
must(main.includes("POST ' + p + ' from"), 'post logging did not apply');

main = main.replace("        if (req.method === 'POST' && p === '/ck/pos-state') {", `        if (req.method === 'POST' && p === '/ck/quit' && process.env.CK_TEST === '1') {
          ckDiag('quit route reached, CK_TEST=' + String(process.env.CK_TEST));
          try { const s3 = JSON.stringify({ ok: true }); res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(s3) }); res.end(s3); } catch (e) {}
          setTimeout(() => { try { app.quit(); } catch (e) {} }, 100);
          return;
        }
        if (req.method === 'POST' && p === '/ck/pos-state') {`);
must(main.includes('/ck/quit'), 'quit route did not apply');

// 5e. test-only quiet hour. This is the path that installs an update on a counter that
// is never closed, so it needs to be reachable from a test. The app already exposes the
// function as globalThis.__ckQuietHour; this only calls it.
main = main.replace("        if (req.method === 'POST' && p === '/ck/quit' && process.env.CK_TEST === '1') {", `        if (req.method === 'POST' && p === '/ck/quiet-hour' && process.env.CK_TEST === '1') {
          ckDiag('quiet hour requested by the test harness');
          try { const s4 = JSON.stringify({ ok: true }); res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(s4) }); res.end(s4); } catch (e) {}
          setTimeout(() => { try { const q = globalThis.__ckQuietHour; if (typeof q === 'function') q(true); else ckDiag('no quiet hour hook'); } catch (e) { ckDiag('quiet hour threw ' + ((e && e.message) || e)); } }, 100);
          return;
        }
        if (req.method === 'POST' && p === '/ck/quit' && process.env.CK_TEST === '1') {`);
must(main.includes('/ck/quiet-hour'), 'quiet hour route did not apply');



fs.writeFileSync('main.js', main);
const up2 = read('main.js');
must(up2.includes('ckUpdater.autoInstallOnAppQuit'), 'updater block did not apply');
must(up2.includes('/ck/pos-state'), 'pos-state route did not apply');
must(up2.includes('autoDownload = true'), 'autoDownload did not apply');

// 6. package: version, dependency, and every file the shell requires at runtime.
const pkg = JSON.parse(read('package.json'));
pkg.version = CK_VERSION;
pkg.dependencies = Object.assign({}, pkg.dependencies || {}, { 'bonjour-service': '^1.3.0' });
const files = (pkg.build && pkg.build.files) || [];
for (const f of ['lan13.js', 'pagebridge.js']) if (!files.includes(f)) files.push(f);
// The installer's file name must be exactly the name latest.yml advertises, or an
// updater that reads the feed asks for a file that is not there. Pin it.
const win = Object.assign({}, (pkg.build && pkg.build.win) || {}, { artifactName: 'Chai-Katha-Counter-Setup-${version}.${ext}' });
pkg.build = Object.assign({}, pkg.build || {}, { files: files, win: win });
fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2));
const pkg2 = JSON.parse(read('package.json'));
must(pkg2.version === CK_VERSION, 'version is ' + pkg2.version);
must((pkg2.build.files || []).includes('lan13.js'), 'lan13.js missing from build.files');
must((pkg2.build.files || []).includes('pagebridge.js'), 'pagebridge.js missing from build.files');
must((pkg2.build.win || {}).artifactName === 'Chai-Katha-Counter-Setup-${version}.${ext}', 'artifactName not pinned');

new Function(read('main.js'));
console.log('PATCH OK: port 41739, lan13 wired, sandbox off, printdoc route, page bridge, artifact name pinned, updater armed, version ' + CK_VERSION + '');
