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
// v0.1.17: the page reports whether it is busy, so a downloaded app update can
// install at the first idle moment instead of only at the 3:30 AM quiet hour.
window.ckStationBusy = function (busy) {
  try { ipcRenderer.send('pos:busy', !!busy); } catch (e) {}
};
window.ckPosState = function (busy, why) {
  try { ipcRenderer.send('ck:pos-state-ipc', { busy: !!busy, why: String(why || '') }); } catch (e) {}
};

// v0.1.18: the page can read the shell's update state and ask for the restart.
window.ckUpdateState = function () {
  try { return ipcRenderer.invoke('ck:update-get'); } catch (e) { return Promise.resolve(null); }
};
window.ckUpdateDownload = function () {
  try { return ipcRenderer.invoke('ck:update-download'); } catch (e) { return Promise.resolve({ ok: false }); }
};
window.ckUpdateNow = function () {
  try { return ipcRenderer.invoke('ck:update-now'); } catch (e) { return Promise.resolve({ ok: false }); }
};
window.ckOnUpdate = function (cb) {
  try { ipcRenderer.on('ck:update-state', function (e, s) { try { cb(s); } catch (e2) {} }); } catch (e) {}
};
window.ckOnBeforeInstall = function (cb) {
  try { ipcRenderer.on('ck:before-install', function () { try { cb(); } catch (e2) {} }); } catch (e) {}
};

window.ckPrinterInfo = function () {
  try { return ipcRenderer.invoke('ck:printer-info'); } catch (e) { return Promise.resolve(null); }
};


// v0.1.21: the page writes to the diagnostic log and reads its tail back, so an
// error he sees can be copied out as exact text instead of described.
window.ckLog = function (msg) {
  try { ipcRenderer.send('ck:log', String(msg)); } catch (e) {}
};
window.ckDiagTail = function () {
  try { return ipcRenderer.invoke('ck:diag-tail'); } catch (e) { return Promise.resolve(''); }
};
window.ckDiagPath = function () {
  try { return ipcRenderer.invoke('ck:diag-path'); } catch (e) { return Promise.resolve(''); }
};
