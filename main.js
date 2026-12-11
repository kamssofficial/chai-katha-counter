const { app, BrowserWindow, WebContentsView, ipcMain, shell, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { autoUpdater } = require('electron-updater');

const APP_URL = process.env.CK_URL || 'https://chai-katha.surge.sh/?station=1';
let mainWindow = null;
let lastAutoReloadDay = '';
let keepFile = null;

let closeLedgerFn = null;
// Caller checks for native calls: only the real ledger view may touch the pendrive
// bridge, and only the real POS window may print or mirror identity keys.
const LEDGER_BASE = process.env.CK_LEDGER_URL || 'https://chai-katha-ledger.pages.dev/';
const APP_ORIGIN = new URL(APP_URL).origin;
let ledgerWcId = null, mainWcId = null;
const fromLedger = (e) => !!e.senderFrame && e.sender.id === ledgerWcId && e.senderFrame === e.sender.mainFrame && e.senderFrame.url.startsWith(LEDGER_BASE);
const fromMain = (e) => !!e.senderFrame && e.sender.id === mainWcId && e.senderFrame === e.sender.mainFrame && e.senderFrame.url.startsWith(APP_ORIGIN);
const LEDGER_FILE = 'ChaiKatha_data.json';
let pendriveLedgerPath = null;

// Pendrive detection: watch drive roots for the ledger file.
// v0.1.10: async + per-drive timeout (a dead drive can no longer freeze the app),
// finds the file at the root, in "tally", or one folder deeper, matches the name
// without case, and fires when ANY new ledger file appears (not just the first one found).
const LEDGER_RE = /^chaikatha.*\.json$/i;
const withTimeout = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))]);
let pdLogFile = null;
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
  if (!pendriveLedgerPath) throw new Error('No pendrive ledger file found.');
  return fs.readFileSync(pendriveLedgerPath, 'utf8');
});
ipcMain.handle('ck:ledger-write', (e, raw) => {
  if (!fromLedger(e)) throw new Error('Not allowed.');
  if (typeof raw !== 'string' || raw.length > 10000000) throw new Error('Bad data.');
  if (!pendriveLedgerPath) throw new Error('No pendrive ledger file found.');
  fs.writeFileSync(pendriveLedgerPath, raw, 'utf8');
  if (fs.readFileSync(pendriveLedgerPath, 'utf8') !== raw) throw new Error('Integrity check failed after write.');
});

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

  app.whenReady().then(() => {
    app.setLoginItemSettings({ openAtLogin: true });
    keepFile = path.join(app.getPath('userData'), 'ck-keep.json');
    createWindow();

    // App updates: downloaded updates used to install only when the app quit.
    // The counter app is never quit, so the PC stayed on the old version.
    // Now a downloaded update installs during the nightly quiet hour below,
    // and update errors go to a log file instead of failing silently.
    let ckUpdateReady = false;
    const updLog = (m) => { try { require('fs').appendFileSync(path.join(app.getPath('userData'), 'ck-update.log'), new Date().toISOString() + ' ' + m + '\n'); } catch (e) {} };
    autoUpdater.on('update-downloaded', (info) => { ckUpdateReady = true; updLog('downloaded ' + (info && info.version)); });
    autoUpdater.on('error', (e) => updLog('error: ' + ((e && e.message) || e)));
    if (app.isPackaged) {
      autoUpdater.autoDownload = true;
      autoUpdater.checkForUpdatesAndNotify();
      setInterval(() => autoUpdater.checkForUpdates(), 4 * 60 * 60 * 1000);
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
        if (ckUpdateReady) { updLog('installing update at quiet hour'); autoUpdater.quitAndInstall(true, true); return; }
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

  app.on('window-all-closed', () => app.quit());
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
      if (fresh.length) pdLog('ledger file appeared: ' + fresh.join(' | '));
      if (!all.length && pendriveLedgerPath) pdLog('ledger file gone: ' + pendriveLedgerPath);
      if (gone || fresh.length) pendriveLedgerPath = fresh[0] || all[0] || null;
      if (fresh.length && ledgerView && !ledgerView.webContents.isDestroyed()) {
        try { ledgerView.webContents.send('ck:pendrive', { name: LEDGER_FILE }); pdLog('sent ck:pendrive to ledger'); } catch (e) { pdLog('send failed: ' + e.message); }
      } else if (fresh.length) pdLog('ledger not open; will tell it when opened');
    } catch (e) { pdLog('scan error: ' + e.message); }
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
  return new Promise((resolve) => {
    wc.print({ ...base, silent: true, deviceName: '' }, (ok, reason) => {
      if (ok) return resolve({ ok: true });
      wc.print({ ...base, silent: false }, (ok2, reason2) =>
        resolve({ ok: ok2, fallback: true, reason: reason || reason2 })
      );
    });
  });
});
