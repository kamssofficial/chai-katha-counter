// Exposes the native pendrive bridge to the ledger page inside the overlay.
// The ledger view runs with contextIsolation ON: the page only sees this small API,
// never Electron itself. Every call is also checked in the main process.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('__ckNative', {
  probe: () => ipcRenderer.invoke('ck:ledger-probe'),
  read: () => ipcRenderer.invoke('ck:ledger-read'),
  write: (raw) => ipcRenderer.invoke('ck:ledger-write', String(raw)),
  onPendrive: (cb) => { if (typeof cb === 'function') ipcRenderer.on('ck:pendrive', (_e, info) => cb({ name: String(info && info.name || '') })); },
});
