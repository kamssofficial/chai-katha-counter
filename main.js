const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const { autoUpdater } = require('electron-updater');

const APP_URL = 'https://chai-katha.surge.sh/?station=1';
let mainWindow = null;
let lastAutoReloadDay = '';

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

  app.on('window-all-closed', () => app.quit());
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1366,
    height: 850,
    autoHideMenuBar: true,
    backgroundColor: '#171717',
    title: 'Chai Katha Counter',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: false,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.loadURL(APP_URL);
  mainWindow.on('closed', () => { mainWindow = null; });
}

// Silent print to the Windows default printer (the same target
// --kiosk-printing used). CSS @page size (80mm) is honored. If silent
// printing fails, fall back to the normal dialog so a bill is never lost.
ipcMain.handle('pos:print', async (event) => {
  const wc = event.sender;
  const printers = wc.getPrintersAsync ? await wc.getPrintersAsync() : wc.getPrinters();
  const def = printers.find((p) => p.isDefault) || printers[0];
  const base = { printBackground: true, margins: { marginType: 'none' }, preferCSSPageSize: true };
  return new Promise((resolve) => {
    wc.print({ ...base, silent: true, deviceName: def ? def.name : '' }, (ok, reason) => {
      if (ok) return resolve({ ok: true });
      wc.print({ ...base, silent: false }, (ok2, reason2) =>
        resolve({ ok: ok2, fallback: true, reason: reason || reason2 })
      );
    });
  });
});
