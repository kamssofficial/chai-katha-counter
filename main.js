const { app, BrowserWindow, WebContentsView, ipcMain, shell, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { autoUpdater } = require('electron-updater');

const APP_URL = process.env.CK_URL || 'https://chai-katha.surge.sh/?station=1';
let mainWindow = null;
let lastAutoReloadDay = '';
let keepFile = null;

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

    if (app.isPackaged) {
      autoUpdater.autoDownload = true;
      autoUpdater.checkForUpdatesAndNotify();
      setInterval(() => autoUpdater.checkForUpdates(), 4 * 60 * 60 * 1000);
    }

    // Daily quiet-hour reload (after the 2 AM purge) so web updates land
    // without anyone touching the PC.
    setInterval(() => {
      const d = new Date();
      const key = d.toDateString();
      if (d.getHours() === 3 && d.getMinutes() >= 30 && lastAutoReloadDay !== key) {
        lastAutoReloadDay = key;
        if (mainWindow) mainWindow.webContents.reloadIgnoringCache();
      }
    }, 60 * 1000);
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
  if (!keepFile || (key !== 'ck_waiter' && key !== 'ck_device')) return;
  const keep = readKeep();
  if (keep[key] === value) return;
  keep[key] = value;
  try { fs.writeFileSync(keepFile, JSON.stringify(keep)); } catch (e) {}
});

ipcMain.on('pos:keep-get', (event) => {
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
  const LEDGER_URL = process.env.CK_LEDGER_URL || 'https://chai-katha-ledger.pages.dev/';
  let ledgerView = null, ledgerFit = null;
  const closeLedger = () => {
    if (ledgerFit && mainWindow && !mainWindow.isDestroyed()) { try { mainWindow.removeListener('resize', ledgerFit); } catch (e) {} }
    ledgerFit = null;
    if (!ledgerView) return;
    const v = ledgerView;
    ledgerView = null;
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(v); } catch (e) {}
    try { v.webContents.close(); } catch (e) {}
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.focus(); } catch (e) {}
  };
  const openLedger = (url) => {
    if (ledgerView) { try { ledgerView.webContents.focus(); } catch (e) {} return; }
    ledgerView = new WebContentsView({
      webPreferences: { backgroundColor: '#171717', backgroundThrottling: false },
    });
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
      else shell.openExternal(u);
      return { action: 'deny' };
    });
    ledgerView.webContents.on('will-navigate', (e, u) => {
      if (!u.startsWith(LEDGER_URL)) {   // ledger's Close/back: return to tables
        e.preventDefault();
        closeLedger();
      }
    });
    ledgerView.webContents.on('destroyed', () => { ledgerView = null; });
    ledgerView.webContents.loadURL(url);
  };
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(LEDGER_URL)) {
      openLedger(url);
      return { action: 'deny' };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.loadURL(APP_URL);
  mainWindow.on('closed', () => { mainWindow = null; });

  if (process.env.CK_TEST || process.env.CK_DRIVE) { try { require('./test-hook.js')(mainWindow); } catch (e) {} try { require('./test-drive.js')(mainWindow); } catch (e) {} try { require('./test-drive2.js')(mainWindow); } catch (e) {} try { require('./test-drive3.js')(mainWindow); } catch (e) {} try { require('./test-drive4.js')(mainWindow); } catch (e) {} try { require('./test-drive5.js')(mainWindow); } catch (e) {} }
}

// Silent print to the Windows default printer (the same target
// --kiosk-printing used). CSS @page size (80mm) and margins are honored. If
// silent printing fails, fall back to the normal dialog so a bill is never
// lost.
ipcMain.handle('pos:print', async (event) => {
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
