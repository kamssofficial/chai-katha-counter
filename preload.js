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
