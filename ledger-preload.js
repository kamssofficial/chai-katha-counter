// Exposes the native pendrive bridge to the ledger page inside the overlay.
const { ipcRenderer } = require('electron');
window.__ckNative = {
  probe: () => ipcRenderer.invoke('ck:ledger-probe'),
  read: () => ipcRenderer.invoke('ck:ledger-read'),
  write: (raw) => ipcRenderer.invoke('ck:ledger-write', raw),
  onPendrive: (cb) => ipcRenderer.on('ck:pendrive', (_e, info) => cb(info)),
};
