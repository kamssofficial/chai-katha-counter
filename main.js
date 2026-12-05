const { app, BrowserWindow, ipcMain, shell, session } = require('electron');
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

  // Private Ledger (and only it) opens in a real in-app window sharing the
  // app session, so the POS window - and with it bill/KOT printing - stays
  // alive, and the ledger keeps its saved file handle. Everything else goes
  // to the system browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://chai-katha-ledger.pages.dev')) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          backgroundColor: '#171717',
          title: 'Chai Katha Private Ledger',
          icon: path.join(__dirname, 'icon.png'),
          width: 1200,
          height: 850,
        },
      };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.loadURL(APP_URL);
  mainWindow.on('closed', () => { mainWindow = null; });

  if (process.env.CK_TEST || process.env.CK_DRIVE) { try { require('./test-hook.js')(mainWindow); } catch (e) {} try { require('./test-drive.js')(mainWindow); } catch (e) {} try { require('./test-drive2.js')(mainWindow); } catch (e) {} }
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
