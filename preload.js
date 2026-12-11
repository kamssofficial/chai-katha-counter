// Runs before the web app loads. contextIsolation is off so this replaces
// window.print in the page world: the app funnels all printing through
// window.print(), which we route to Electron's silent print in the main
// process (replaces Chrome's --kiosk-printing).
const { ipcRenderer } = require('electron');

window.print = function () {
  ipcRenderer.invoke('pos:print').finally(() => {
    // The app listens for afterprint with a timeout fallback; fire it so
    // the print queue advances immediately instead of waiting 1.8s.
    setTimeout(() => window.dispatchEvent(new Event('afterprint')), 250);
  });
};

// Mirror the identity keys (waiter name, device id) to a file via the main
// process on every write, so they survive any kind of shutdown. Restored on
// load by the main process if localStorage lost them.
// Restore mirrored identity keys synchronously, before any page script
// runs, so the app's name prompt never fires after a storage wipe.
try {
  const keep = ipcRenderer.sendSync('pos:keep-get') || {};
  for (const k of ['ck_waiter', 'ck_device']) {
    if (keep[k] && !localStorage.getItem(k)) localStorage.setItem(k, keep[k]);
  }
} catch (e) {}

const _setItem = localStorage.setItem.bind(localStorage);
localStorage.setItem = function (key, value) {
  _setItem(key, value);
  if (key === 'ck_waiter' || key === 'ck_device') {
    try { ipcRenderer.send('pos:keep', key, String(value)); } catch (e) {}
  }
};

// Printer geometry (v0.1.16): the page asks once and puts the numbers in its
// heartbeat. The main process only answers the real POS window.
window.ckPrinterInfo = function () {
  try { return ipcRenderer.invoke('ck:printer-info'); } catch (e) { return Promise.resolve(null); }
};
