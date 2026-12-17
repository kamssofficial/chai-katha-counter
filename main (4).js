
const { app, BrowserWindow, WebContentsView, ipcMain, shell, session } = require('electron');
const path = require('path');
const fs = require('fs');

// v0.1.23: the counter page ships inside this package and is served from this PC,
// so the window opens and works with no internet. Same files, same design, same
// origin behaviour - only the origin is local now.
let APP_URL = process.env.CK_URL || '';
let APP_ORIGIN = '';
const SITE_DIR = path.join(__dirname, 'site');
const CK_MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.map': 'application/json', '.txt': 'text/plain; charset=utf-8', '.mp3': 'audio/mpeg', '.webm': 'video/webm', '.mp4': 'video/mp4' };
function ckServeSite() {
  return new Promise((resolve, reject) => {
    const http = require('http');
    const server = http.createServer((req, res) => {
      try {
        const u = new URL(req.url, 'http://127.0.0.1');
        let p = decodeURIComponent(u.pathname);
        if (p === '/' || p === '') p = '/index.html';
        const file = path.normalize(path.join(SITE_DIR, p));
        if (file !== SITE_DIR && !file.startsWith(SITE_DIR + path.sep)) { res.writeHead(403); res.end('no'); return; }
        fs.readFile(file, (err, buf) => {
          if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
          res.writeHead(200, { 'content-type': CK_MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-cache' });
          res.end(buf);
        });
      } catch (e) { try { res.writeHead(500); res.end('err'); } catch (x) {} }
    });
    // A FIXED port matters: the browser scopes localStorage and IndexedDB to scheme+host+port,
    // so a new port on every launch would be a new origin and his waiter name, device id,
    // drafts, printed bills and queued writes would look empty every time the app started.
    const CK_PORT = 41739;
    let tries = 0;
    const listen = () => {
      server.listen(CK_PORT, '127.0.0.1');
    };
    server.on('error', (e) => {
      if (e && e.code === 'EADDRINUSE' && tries < 20) { tries++; setTimeout(listen, 300); return; }
      reject(e);
    });
    server.on('listening', () => {
      globalThis.__ckSiteServer = server;
      resolve('http://127.0.0.1:' + server.address().port);
    });
    listen();
  });
}
let mainWindow = null;
// v0.1.24: the app updates itself from the public releases feed. One install, then
// every change lands without anyone touching the PC. Everything here is best-effort:
// if the updater cannot load or cannot reach the feed, the counter runs as normal.
let ckUpd = null;
try { ckUpd = require('electron-updater').autoUpdater; } catch (e) { ckUpd = null; }
const ckUpdateState = { phase: 'idle', version: '', percent: 0, error: '', checkedAt: 0, current: '', disabled: !ckUpd };
if (ckUpd) {
  ckUpd.autoDownload = true;
  ckUpd.autoInstallOnAppQuit = true;
  ckUpd.allowPrerelease = false;
  ckUpd.logger = null;
}

let lastAutoReloadDay = '';
let ckPrintInFlight = 0;
let keepFile = null;

let closeLedgerFn = null;
// Caller checks for native calls: only the real ledger view may touch the pendrive
// bridge, and only the real POS window may print or mirror identity keys.
const LEDGER_BASE = process.env.CK_LEDGER_URL || 'https://chai-katha-ledger.pages.dev/';
let ledgerWcId = null, mainWcId = null;
const fromLedger = (e) => !!e.senderFrame && e.sender.id === ledgerWcId && e.senderFrame === e.sender.mainFrame && e.senderFrame.url.startsWith(LEDGER_BASE);
const fromMain = (e) => !!e.senderFrame && e.sender.id === mainWcId && e.senderFrame === e.sender.mainFrame && e.senderFrame.url.startsWith(APP_ORIGIN);
// Last line of defence: an unhandled promise rejection in the main process
// would take the counter down mid-service. Log it and keep running.
process.on('unhandledRejection', (e) => {
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'ck-update.log'), new Date().toISOString() + ' unhandled rejection: ' + ((e && e.message) || e) + '\n'); } catch (err) {}
});
const LEDGER_FILE = 'ChaiKatha_data.json';
let pendriveLedgerPath = null;

// Pendrive detection: watch drive roots for the ledger file.
// v0.1.10: async + per-drive timeout (a dead drive can no longer freeze the app),
// finds the file at the root, in "tally", or one folder deeper, matches the name
// without case, and fires when ANY new ledger file appears (not just the first one found).
const LEDGER_RE = /^chaikatha.*\.json$/i;
const withTimeout = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))]);
let pdLogFile = null;
// 0.1.23: the log keeps enough to debug a drive that fails to appear, but never the
// folder or the file name. Only the drive (D:, E: …) or the mount root is written.
const driveOf = (p) => {
  const s = String(p || '');
  const win = /^([A-Za-z]:)/.exec(s);
  if (win) return win[1];
  const nix = /^(\/(?:media|run\/media|mnt)\/[^/]+)/.exec(s);
  return nix ? nix[1] : 'a drive';
};
const pdLog = (msg) => {
  try {
    if (!pdLogFile) pdLogFile = path.join(app.getPath('userData'), 'pendrive-log.txt');
    try { if (fs.statSync(pdLogFile).size > 60000) fs.writeFileSync(pdLogFile, ''); } catch (e) {}
    fs.appendFileSync(pdLogFile, new Date().toISOString() + ' ' + msg + '\n');
  } catch (e) {}
};
const listRoots = async () => {
  if (process.env.CK_PENDRIVE_DIRS) return process.env.CK_PENDRIVE_DIRS.split(';').filter(Boolean);
  if (process.env.CK_PENDRIVE_DIR) return [process.env.CK_PENDRIVE_DIR];
  if (process.platform === 'win32') {
    const probes = [];
    for (let c = 68; c <= 90; c++) {   // D: .. Z:, never the system drive
      const r = String.fromCharCode(c) + ':\\';
      probes.push(withTimeout(fs.promises.access(r).then(() => r, () => null), 1500));
    }
    return (await Promise.all(probes)).filter(Boolean);
  }
  const roots = [];
  for (const base of ['/media', '/run/media', '/mnt']) {
    try { for (const d of fs.readdirSync(base)) roots.push(path.join(base, d)); } catch (e) {}
  }
  return roots;
};
const ledgerIn = async (dir) => {
  let names = [];
  try { names = await withTimeout(fs.promises.readdir(dir, { withFileTypes: true }), 2500) || []; } catch (e) { return null; }
  const files = names.filter((d) => d.isFile() && LEDGER_RE.test(d.name) && !d.name.toLowerCase().includes('.backup-')).map((d) => d.name);
  const exact = files.find((n) => n.toLowerCase() === LEDGER_FILE.toLowerCase());
  const pick = exact || files[0];
  return pick ? path.join(dir, pick) : null;
};
const findAllLedgers = async () => {
  const found = [];
  for (const root of await listRoots()) {
    let hit = await ledgerIn(root);
    if (!hit) {
      let subs = [];
      try { subs = (await withTimeout(fs.promises.readdir(root, { withFileTypes: true }), 2500) || []).filter((d) => d.isDirectory()); } catch (e) {}
      subs.sort((x, y) => (x.name.toLowerCase() === 'tally' ? -1 : 0) - (y.name.toLowerCase() === 'tally' ? -1 : 0));
      for (const d of subs.slice(0, 40)) {
        if (/^(\$recycle\.bin|system volume information)$/i.test(d.name)) continue;
        hit = await ledgerIn(path.join(root, d.name));
        if (hit) break;
      }
    }
    if (hit) found.push(hit);
  }
  return found;
};

ipcMain.handle('ck:ledger-probe', (e) => { if (!fromLedger(e)) return false; return !!pendriveLedgerPath; });
ipcMain.handle('ck:ledger-read', (e) => {
  if (!fromLedger(e)) throw new Error('Not allowed.');
  if (!pendriveLedgerPath) throw new Error('No ledger file found.');
  return fs.readFileSync(pendriveLedgerPath, 'utf8');
});
ipcMain.handle('ck:ledger-write', (e, raw) => {
  if (!fromLedger(e)) throw new Error('Not allowed.');
  if (typeof raw !== 'string' || raw.length > 10000000) throw new Error('Bad data.');
  if (!pendriveLedgerPath) throw new Error('No ledger file found.');
  fs.writeFileSync(pendriveLedgerPath, raw, 'utf8');
  if (fs.readFileSync(pendriveLedgerPath, 'utf8') !== raw) throw new Error('Integrity check failed after write.');
});

// v0.1.21 diagnostics: a counter that paints and ignores every click must never be
// silent again. Crashes, GPU deaths, stalls, load failures and page errors all go to a
// log file in userData; the page can read the tail and show it for copying.
const ckDiagFile = () => { try { return path.join(app.getPath('userData'), 'ck-diagnostic.log'); } catch (e) { return null; } };
const ckDiag = (msg) => {
  try {
    const f = ckDiagFile(); if (!f) return;
    try { if (fs.statSync(f).size > 200000) fs.writeFileSync(f, ''); } catch (e) {}
    fs.appendFileSync(f, new Date().toISOString() + ' ' + String(msg).slice(0, 600) + '\n');
  } catch (e) {}
};

// Registered once: createWindow can run again after a renderer crash, and a second
// ipcMain.handle for the same channel throws.
ipcMain.handle('ck:diag-tail', (e) => {
  if (!fromMain(e)) return '';
  try { const f = ckDiagFile(); return f ? fs.readFileSync(f, 'utf8').slice(-4000) : ''; } catch (err) { return 'no log yet'; }
});
ipcMain.handle('ck:diag-path', (e) => { if (!fromMain(e)) return ''; return ckDiagFile() || ''; });

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.on('child-process-gone', (e, d) => ckDiag('child process gone type=' + (d && d.type) + ' reason=' + (d && d.reason) + ' exit=' + (d && d.exitCode)));
  app.on('gpu-process-crashed', () => ckDiag('GPU PROCESS CRASHED'));
  const ckCheckUpdates = (why) => {
    if (!ckUpd) return;
    try {
      if (require('electron').net && require('electron').net.isOnline && !require('electron').net.isOnline()) return;
      if (ckUpdateState.phase === 'downloading' || ckUpdateState.phase === 'downloaded') return;
      ckUpdateState.phase = 'checking';
      ckUpd.checkForUpdates().catch((e) => { updLogSafe('check failed ' + ((e && e.message) || e)); });
    } catch (e) { updLogSafe('check threw ' + ((e && e.message) || e)); }
  };
  const updLogSafe = (msg) => { try { require('fs').appendFileSync(path.join(app.getPath('userData'), 'ck-update.log'), new Date().toISOString() + ' ' + msg + '\n'); } catch (e) {} };
  app.whenReady().then(async () => {
    ckDiag('app start version=' + app.getVersion() + ' electron=' + process.versions.electron + ' ' + process.platform + ' ' + process.arch);
    if (!APP_URL) {
      try {
        const origin = await ckServeSite();
        APP_URL = origin + '/?station=1&paper=80';
        APP_ORIGIN = origin;
        ckDiag('counter page served from this PC: ' + origin);
      } catch (e) {
        APP_URL = 'https://chaikathaapp.kamss.in/?station=1&paper=80';
        APP_ORIGIN = new URL(APP_URL).origin;
        ckDiag('local page failed (' + ((e && e.message) || e) + '), using the live site');
      }
    } else {
      APP_ORIGIN = new URL(APP_URL).origin;
    }
    app.setLoginItemSettings({ openAtLogin: true });
    keepFile = path.join(app.getPath('userData'), 'ck-keep.json');
    createWindow();

    // v0.1.22: app self-update is removed from this build.
    // The feed this app used to read belongs to the old Electron line, and the new
    // native counter is a different program that must never be installed over it.
    // The page keeps its update row, so it is told "current" and nothing else.
    const updLog = (msg) => { try { require('fs').appendFileSync(path.join(app.getPath('userData'), 'ck-update.log'), new Date().toISOString() + ' ' + msg + '\n'); } catch (e) {} };
    ckUpdateState.current = app.getVersion();
    const pushUpdateState = () => { try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ck:update-state', ckUpdateState); } catch (e) {} };
    const setPhase = (phase, extra) => { ckUpdateState.phase = phase; ckUpdateState.checkedAt = Date.now(); if (extra) Object.assign(ckUpdateState, extra); pushUpdateState(); };
    ipcMain.handle('ck:update-get', (event) => { if (!fromMain(event)) return null; return ckUpdateState; });
    ipcMain.handle('ck:update-download', async (event) => { if (!fromMain(event)) return { ok: false, reason: 'not allowed' }; ckCheckUpdates('manual'); return { ok: true }; });
    ipcMain.handle('ck:update-now', async (event) => { if (!fromMain(event)) return { ok: false, reason: 'not allowed' }; if (ckUpdateState.phase !== 'downloaded') return { ok: false, reason: 'no update ready' }; updLog('installing update on request'); setImmediate(() => { try { ckUpd.quitAndInstall(true, true); } catch (e) { updLog('install failed ' + ((e && e.message) || e)); } }); return { ok: true }; });

    if (ckUpd) {
      ckUpd.on('checking-for-update', () => { updLog('update check'); });
      ckUpd.on('update-available', (i) => { updLog('update available ' + (i && i.version)); setPhase('downloading', { version: (i && i.version) || '' }); });
      ckUpd.on('update-not-available', () => { updLog('up to date'); setPhase('current', { percent: 0 }); });
      ckUpd.on('download-progress', (p) => { ckUpdateState.percent = Math.round((p && p.percent) || 0); pushUpdateState(); });
      ckUpd.on('update-downloaded', (i) => { updLog('update downloaded ' + (i && i.version) + ' - installs at the quiet hour or on quit'); setPhase('downloaded', { version: (i && i.version) || '', percent: 100 }); });
      ckUpd.on('error', (e) => { updLog('update error ' + ((e && e.message) || e)); setPhase('error', { error: String((e && e.message) || e) }); });
      // First check a minute after launch, then every six hours. Never during a bill:
      // the download is harmless, and the install waits for the quiet hour or a quit.
      setTimeout(() => ckCheckUpdates('startup'), 60000);
      setInterval(() => ckCheckUpdates('timer'), 6 * 60 * 60 * 1000);
    } else {
      updLog('updater module not present in this build');
    }

    // Daily quiet-hour reload (after the 2 AM purge) so web updates land
    // without anyone touching the PC. A downloaded app update installs at
    // the same time: quitAndInstall updates silently and relaunches the app.
    const quietHour = (force) => {
      const d = new Date();
      const key = d.toDateString();
      if (force || (d.getHours() === 3 && d.getMinutes() >= 30 && lastAutoReloadDay !== key)) {
        lastAutoReloadDay = key;
        // Day boundary: destroy the ledger overlay too, so unsaved ledger
        // entries never survive into the next business day.
        if (closeLedgerFn) closeLedgerFn();
        // v0.1.24: a downloaded app update installs here, in the dead hours, never
        // during service. The page reload below is for web updates only.
        if (ckUpd && ckUpdateState.phase === 'downloaded') {
          try { updLog('quiet hour: installing app update ' + ckUpdateState.version); ckUpd.quitAndInstall(true, true); return; } catch (e) { updLog('quiet hour install failed ' + ((e && e.message) || e)); }
        }
        // v0.1.20: the quiet hour reloads the page but never installs by itself.
        if (mainWindow) ckFreshReload('quiet hour');
      }
    };

    // Fresh reload: drop only the service worker and its cache (never orders,
    // drafts or settings, which live in IndexedDB/localStorage), then reload.
    const ckFreshReload = async (why) => {
      try {
        updLog('fresh reload: ' + why);
        await mainWindow.webContents.session.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] });
      } catch (e) { updLog('clear error: ' + ((e && e.message) || e)); }
      try { mainWindow.webContents.reloadIgnoringCache(); } catch (e) {}
    };
    // Idle web-update watch: if the live POS is newer than the page running here,
    // and the PC has had no keyboard/mouse/touch for 3 minutes, and the POS says
    // it is completely safe (home screen, no bill or draft, nothing printing or
    // syncing, ledger closed), reload. Never more than once per 30 minutes.
    const SAFE_JS = `(async()=>{try{
      const r=await fetch('version.json?w='+Date.now(),{cache:'no-store'});const v=await r.json();
      if(!(Number(v.version)>Number(APP_VERSION)))return 'current';
      if(S.view!=='home'||S.editOrderId||S.pendingPick||S.printedEdit)return 'busy-view';
      if(Object.values(S.cart||{}).some(x=>x.qty>0))return 'busy-cart';
      if(document.getElementById('sheetRoot').children.length)return 'busy-sheet';
      if((document.getElementById('homeQuickIn')?.value||'').trim())return 'busy-typing';
      if(stationBusy||stationQueue.length||missedJobs.length||pendingPrints||orderActionBusy||syncFlushPromise||syncQueue.length)return 'busy-work';
      if(Object.values(draftStore().items||{}).some(d=>!ckDeletedDraft(d)&&(d.pendingPick||Object.values(d.cart||{}).some(x=>x.qty>0))))return 'busy-draft';
      if((await ckCounterPending()).length)return 'busy-counterjobs';
      if(!persistDraft())return 'busy-persist';
      return 'reload';}catch(e){return 'err'}})()`;
    let lastIdleReload = 0, watchBusy = false;
    const idleWatch = async () => {
      if (watchBusy || !mainWindow || mainWindow.isDestroyed()) return;
      if (Date.now() - lastIdleReload < 30 * 60 * 1000) return;
      if (globalThis.__ckLedgerOpen && globalThis.__ckLedgerOpen()) return;
      let idle = 0;
      try { idle = require('electron').powerMonitor.getSystemIdleTime(); } catch (e) { return; }
      const needIdle = process.env.CK_IDLE_SEC !== undefined ? Number(process.env.CK_IDLE_SEC) : 180;
      if (!(idle >= needIdle)) return;
      watchBusy = true;
      try {
        const r = await mainWindow.webContents.executeJavaScript(SAFE_JS);
        if (process.env.CK_TEST) console.log('IDLEWATCH', r);
        if (r === 'reload') {
          // re-check idleness and ledger right before acting
          if (require('electron').powerMonitor.getSystemIdleTime() >= Math.min(60, needIdle) && !(globalThis.__ckLedgerOpen && globalThis.__ckLedgerOpen())) { lastIdleReload = Date.now(); await ckFreshReload('idle web update'); }
        }
      } catch (e) {} finally { watchBusy = false; }
    };
    setInterval(idleWatch, 60 * 1000);
    globalThis.__ckIdleWatch = idleWatch;   // test hook
    setInterval(quietHour, 60 * 1000);
    globalThis.__ckQuietHour = quietHour;   // test hook: same path the nightly timer uses
  });

  // Flush DOM storage to disk on exit so localStorage (waiter name, device
  // id, settings) survives restarts.
  app.on('before-quit', () => {
    try { session.defaultSession.flushStorageData(); } catch (e) {}
  });

  app.on('window-all-closed', () => { if (globalThis.__ckRebuilding) return; app.quit(); });
}

function readKeep() {
  try { return JSON.parse(fs.readFileSync(keepFile, 'utf8')); } catch (e) { return {}; }
}

// Identity-key mirror: the renderer reports every write of ck_waiter /
// ck_device; we persist them outside the browser profile.
ipcMain.on('pos:keep', (event, key, value) => {
  if (!fromMain(event)) return;
  if (!keepFile || (key !== 'ck_waiter' && key !== 'ck_device')) return;
  const keep = readKeep();
  if (keep[key] === value) return;
  keep[key] = value;
  try { fs.writeFileSync(keepFile, JSON.stringify(keep)); } catch (e) {}
});

ipcMain.on('pos:keep-get', (event) => {
  if (!fromMain(event)) { event.returnValue = {}; return; }
  event.returnValue = readKeep();
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1366,
    height: 850,
    autoHideMenuBar: true,
    backgroundColor: '#171717',
    title: 'Chai Katha Counter v' + app.getVersion(),
    icon: path.join(__dirname, 'icon.png'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: false,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  mainWcId = mainWindow.webContents.id;

  // v0.1.21 diagnostics wiring
  const wc = mainWindow.webContents;
  let ckReloads = 0, ckLastReload = 0, ckStallTimer = null;
  const ckRecover = (why) => {
    try {
      const now = Date.now();
      ckReloads = (now - ckLastReload < 5 * 60 * 1000) ? ckReloads + 1 : 1;
      ckLastReload = now;
      if (ckReloads > 3) { ckDiag('recovery skipped: too many reloads (' + why + ')'); return; }
      ckDiag('recovering from ' + why + ' (attempt ' + ckReloads + ')');
      // A reload does nothing for a renderer that is gone; rebuild the window instead.
      if (why === 'renderer-gone') {
        // Build the replacement first, then drop the dead one: destroying the last
        // window would quit the app.
        const dead = mainWindow;
        globalThis.__ckRebuilding = true;
        setTimeout(() => {
          try { createWindow(); ckDiag('window rebuilt after renderer crash'); } catch (e) { ckDiag('window rebuild failed ' + ((e && e.message) || e)); }
          setTimeout(() => { try { if (dead && !dead.isDestroyed()) dead.destroy(); } catch (e) {} globalThis.__ckRebuilding = false; }, 2500);
        }, 500);
        return;
      }
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload();
    } catch (e) { ckDiag('recovery failed ' + ((e && e.message) || e)); }
  };
  wc.on('did-finish-load', () => ckDiag('page loaded ' + wc.getURL()));
  wc.on('did-fail-load', (e, code, desc, url) => ckDiag('page load FAILED ' + code + ' ' + desc + ' ' + url));
  wc.on('console-message', (e, level, message) => { if (level >= 3) ckDiag('page console error: ' + String(message)); });
  wc.on('render-process-gone', (e, d) => { ckDiag('RENDERER GONE reason=' + (d && d.reason) + ' exit=' + (d && d.exitCode)); setTimeout(() => ckRecover('renderer-gone'), 500); });
  wc.on('unresponsive', () => { ckDiag('RENDERER UNRESPONSIVE'); if (ckStallTimer) clearTimeout(ckStallTimer); ckStallTimer = setTimeout(() => ckRecover('unresponsive'), 10000); });
  wc.on('responsive', () => { ckDiag('renderer responsive again'); if (ckStallTimer) { clearTimeout(ckStallTimer); ckStallTimer = null; } });
  mainWindow.on('focus', () => ckDiag('window focus'));
  mainWindow.on('blur', () => ckDiag('window blur'));
  ipcMain.on('ck:log', (e, msg) => { if (fromMain(e)) ckDiag('page: ' + String(msg)); });


  // Start maximized filling the screen, keeping the normal title bar and controls.
  mainWindow.once('ready-to-show', () => {
    mainWindow.maximize();
    mainWindow.show();
  });

  // Keep the window title as "Chai Katha Counter" instead of the page's title.
  mainWindow.on('page-title-updated', (e) => e.preventDefault());

  // Restore mirrored identity keys before the app's name prompt can appear.
  mainWindow.webContents.on('did-finish-load', () => {
    const keep = readKeep();
    const js = Object.keys(keep).map((k) =>
      'if(!localStorage.getItem(' + JSON.stringify(k) + '))localStorage.setItem(' +
      JSON.stringify(k) + ',' + JSON.stringify(keep[k]) + ');'
    ).join('');
    if (js) mainWindow.webContents.executeJavaScript(js).catch(() => {});
  });

  // Private Ledger opens as an overlay view INSIDE the app window, sharing
  // the app session. The POS renderer stays loaded underneath, so bill/KOT
  // printing keeps working while the ledger is open. The ledger's Close (or
  // any navigation back to the POS) is intercepted and simply removes the
  // overlay - the tables screen is exactly as it was, no reload, no flash.
  // Anything else goes to the system browser.
  const LEDGER_URL = LEDGER_BASE;
  let ledgerView = null, ledgerFit = null;
  const closeLedger = () => {
    if (ledgerFit && mainWindow && !mainWindow.isDestroyed()) { try { mainWindow.removeListener('resize', ledgerFit); } catch (e) {} }
    ledgerFit = null;
    if (!ledgerView) return;
    const v = ledgerView;
    ledgerView = null; ledgerWcId = null;
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(v); } catch (e) {}
    try { v.webContents.close(); } catch (e) {}
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.focus(); } catch (e) {}
  };
  const hideLedger = () => {
    // Close/back on the ledger just hides the overlay; the page, the chosen
    // file and all unsaved entries stay exactly as they are until Save or the
    // daily reset.
    if (!ledgerView) return;
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(ledgerView); } catch (e) {}
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.focus(); } catch (e) {}
  };
  closeLedgerFn = closeLedger;
  globalThis.__ckLedgerOpen = () => !!ledgerView;
  globalThis.__ckCloseLedger = closeLedger;   // test hook: same path the daily reset uses
  const openLedger = (url) => {
    if (ledgerView) {
      try {
        mainWindow.contentView.addChildView(ledgerView);
        ledgerFit();
        ledgerView.webContents.focus();
      } catch (e) {}
      return;
    }
    ledgerView = new WebContentsView({
      webPreferences: { backgroundColor: '#171717', backgroundThrottling: false, preload: path.join(__dirname, 'ledger-preload.js'), contextIsolation: true, nodeIntegration: false },
    });
    ledgerWcId = ledgerView.webContents.id;
    ledgerView.setBackgroundColor('#171717');
    // Add the view only once the ledger's DAY VIEW has rendered - not merely
    // when the page loads - so the POS stays visible until then and the
    // ledger's start/file-picker page never flashes on screen.
    const showOverlay = () => {
      if (!ledgerView || !mainWindow || mainWindow.isDestroyed()) return;
      mainWindow.contentView.addChildView(ledgerView);
      ledgerFit();
      try { ledgerView.webContents.focus(); } catch (e) {}
    };
    ledgerView.webContents.once('did-finish-load', () => {
      if (pendriveLedgerPath) { try { ledgerView.webContents.send('ck:pendrive', { name: LEDGER_FILE }); } catch (e) {} }
      let tries = 0;
      const t = setInterval(async () => {
        if (!ledgerView) { clearInterval(t); return; }
        tries++;
        let ready = false;
        try {
          ready = await ledgerView.webContents.executeJavaScript(
            "(()=>{const a=document.getElementById('app');const g=document.getElementById('gate');return !!a&&a.style.display!=='none'&&!!document.querySelector('.day-title')&&(!g||g.style.display==='none')})()");
        } catch (e) {}
        if (ready || tries > 50) { clearInterval(t); showOverlay(); }
      }, 100);
    });
    ledgerView.webContents.once('did-fail-load', () => { closeLedger(); });
    ledgerFit = () => {
      if (!ledgerView || !mainWindow || mainWindow.isDestroyed()) return;
      const b = mainWindow.getContentBounds();
      ledgerView.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
    };
    mainWindow.on('resize', ledgerFit);
    ledgerView.webContents.setWindowOpenHandler(({ url: u }) => {
      if (u.startsWith(LEDGER_URL)) { try { ledgerView.webContents.loadURL(u); } catch (e) {} }
      else { try { if (new URL(u).protocol === 'https:') shell.openExternal(u); } catch (e) {} }
      return { action: 'deny' };
    });
    ledgerView.webContents.on('will-navigate', (e, u) => {
      if (!u.startsWith(LEDGER_URL)) {   // ledger's Close/back: hide, return to tables
        e.preventDefault();
        hideLedger();
      }
    });
    ledgerView.webContents.on('destroyed', () => { ledgerView = null; ledgerWcId = null; });
    ledgerView.webContents.loadURL(url);
  };
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(LEDGER_URL)) {
      openLedger(url);
      return { action: 'deny' };
    }
    try { if (new URL(url).protocol === 'https:') shell.openExternal(url); } catch (e) {}
    return { action: 'deny' };
  });
  // The counter window never leaves the POS site.
  mainWindow.webContents.on('will-navigate', (e, u) => {
    if (!u.startsWith(APP_ORIGIN)) e.preventDefault();
  });

  // Adopt a pendrive ledger file the moment it appears; tell the open ledger.
  let pdKnown = new Set();
  let pdBusy = false;
  const pdTick = async () => {
    if (pdBusy) return;
    pdBusy = true;
    try {
      const all = await findAllLedgers();
      const fresh = all.filter((p) => !pdKnown.has(p));
      const gone = !all.includes(pendriveLedgerPath);
      pdKnown = new Set(all);
      if (fresh.length) pdLog('ledger file appeared on ' + driveOf(fresh[0]) + ' (' + fresh.length + ')');
      if (!all.length && pendriveLedgerPath) pdLog('ledger file gone from ' + driveOf(pendriveLedgerPath));
      if (gone || fresh.length) pendriveLedgerPath = fresh[0] || all[0] || null;
      if (fresh.length && ledgerView && !ledgerView.webContents.isDestroyed()) {
        try { ledgerView.webContents.send('ck:pendrive', { name: LEDGER_FILE }); pdLog('sent ck:pendrive to ledger'); } catch (e) { pdLog('send failed: ' + e.message); }
      } else if (fresh.length) pdLog('ledger not open; will tell it when opened');
    } catch (e) { pdLog('scan error: ' + String((e && e.message) || e).replace(/[A-Za-z]:\\[^\s]*|\/(?:media|run\/media|mnt)\/[^\s]*/g, '<path>')); }
    pdBusy = false;
  };
  setInterval(pdTick, 2000);

  mainWindow.loadURL(APP_URL);
  mainWindow.on('closed', () => { mainWindow = null; });

  if (process.env.CK_TEST || process.env.CK_DRIVE) { try { require('./test-hook.js')(mainWindow); } catch (e) {} try { require('./test-drive.js')(mainWindow); } catch (e) {} try { require('./test-drive2.js')(mainWindow); } catch (e) {} try { require('./test-drive3.js')(mainWindow); } catch (e) {} try { require('./test-drive4.js')(mainWindow); } catch (e) {} try { require('./test-drive5.js')(mainWindow); } catch (e) {} try { require('./test-drive6.js')(mainWindow); } catch (e) {} try { require('./test-drive7.js')(mainWindow); } catch (e) {} try { require('./test-drive8.js')(mainWindow); } catch (e) {} try { require('./test-drive26.js')(mainWindow); } catch (e) {} try { require('./test-drive27.js')(mainWindow); } catch (e) {} }
}

// Silent print to the Windows default printer (the same target
// --kiosk-printing used). CSS @page size (80mm) and margins are honored. If
// silent printing fails, fall back to the normal dialog so a bill is never
// lost.
// Printer geometry probe (v0.1.16): reads the Windows default printer's real
// paper size, margins and hard margin so the bill template can be aligned to
// the actual head instead of a guess. Read-only: it reads the driver's settings
// and never sends a job. Cached for the life of the process; any failure caches
// an error object and leaves printing exactly as it was.
let ckPrinterProbe = null;
const PRINTER_PS = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "Add-Type -AssemblyName System.Drawing | Out-Null",
  "$ps = New-Object System.Drawing.Printing.PrinterSettings",
  "if (-not $ps.IsValid) { $ps.PrinterName = [System.Drawing.Printing.PrinterSettings]::InstalledPrinters[0] }",
  "$pg = $ps.DefaultPageSettings",
  "$paper = $pg.PaperSize",
  "$m = $pg.Margins",
  "$res = $pg.PrinterResolution",
  "$sizes = @()",
  "try { $sizes = @($ps.PaperSizes | ForEach-Object { \"$($_.PaperName):$([math]::Round($_.Width*0.254,1))x$([math]::Round($_.Height*0.254,1))\" } | Select-Object -First 10) } catch {}",
  "$out = [ordered]@{",
  "  ok = [bool]$ps.IsValid",
  "  name = $ps.PrinterName",
  "  isDefault = $ps.IsDefaultPrinter",
  "  paperName = $paper.PaperName",
  "  w_mm = [math]::Round($paper.Width*0.254,2)",
  "  h_mm = [math]::Round($paper.Height*0.254,2)",
  "  margin_mm = [ordered]@{",
  "    left = [math]::Round($m.Left*0.254,2); right = [math]::Round($m.Right*0.254,2)",
  "    top = [math]::Round($m.Top*0.254,2); bottom = [math]::Round($m.Bottom*0.254,2)",
  "  }",
  "  hard_mm = [ordered]@{ x = [math]::Round($pg.HardMarginX*0.254,2); y = [math]::Round($pg.HardMarginY*0.254,2) }",
  "  area_mm = [ordered]@{",
  "    w = [math]::Round(($paper.Width-$m.Left-$m.Right)*0.254,2)",
  "    h = [math]::Round(($paper.Height-$m.Top-$m.Bottom)*0.254,2)",
  "  }",
  "  dpi = [ordered]@{ x = $res.X; y = $res.Y; kind = \"$($res.Kind)\" }",
  "  color = $ps.SupportsColor",
  "  paperSizes = $sizes",
  "}",
  "$out | ConvertTo-Json -Compress -Depth 4"
].join('\n');
const probePrinter = () => {
  if (ckPrinterProbe) return ckPrinterProbe;
  ckPrinterProbe = new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(null);
    try {
      require('child_process').execFile('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PRINTER_PS],
        { timeout: 15000, windowsHide: true, maxBuffer: 1048576 },
        (err, stdout) => {
          if (err) return resolve({ ok: false, error: String(err.message || err).slice(0, 200) });
          const line = String(stdout || '').trim().split(/\r?\n/).pop() || '';
          try { resolve(JSON.parse(line)); } catch (e) { resolve({ ok: false, error: 'parse' }); }
        });
    } catch (e) { resolve({ ok: false, error: String((e && e.message) || e).slice(0, 200) }); }
  });
  return ckPrinterProbe;
};
ipcMain.handle('ck:printer-info', async (event) => {
  if (!fromMain(event)) return null;
  try { return await probePrinter(); } catch (e) { return null; }
});

ipcMain.handle('pos:print', async (event) => {
  if (!fromMain(event)) return { ok: false, reason: 'not allowed' };
  const wc = event.sender;
  const base = { printBackground: true, preferCSSPageSize: true };
  ckPrintInFlight++;
  return new Promise((resolve) => {
    const done = (v) => { ckPrintInFlight = Math.max(0, ckPrintInFlight - 1); resolve(v); };
    wc.print({ ...base, silent: true, deviceName: '' }, (ok, reason) => {
      if (ok) return done({ ok: true });
      wc.print({ ...base, silent: false }, (ok2, reason2) =>
        done({ ok: ok2, fallback: true, reason: reason || reason2 })
      );
    });
  });
});
