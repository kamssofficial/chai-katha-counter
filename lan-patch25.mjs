// Adds the two things Settings needs on top of lan-patch24: check for updates now, and update now.
// Run after lan-patch24.mjs, on the same main.js and preload.js.
//
// What exists in 0.1.53 today (from the preload and the updater block):
//   window.ckUpdateState()   -> ck:update-get      reads the state
//   window.ckUpdateDownload()-> ck:update-download downloads are automatic, so this only acks
//   window.ckUpdateNow()     -> ck:update-now      answers "an update installs when the counter closes"
//   window.ckOnUpdate(cb)    <- ck:update-state    pushed on every change
// There is no way to ask for a check, and no way to install now. This adds both.
import fs from 'fs';

const read = (p) => fs.readFileSync(p, 'utf8');
const write = (p, s) => fs.writeFileSync(p, s);
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

let main = read('main.js');
let pre = read('preload.js');

// ---- 1. the handlers ---------------------------------------------------------
const oldHandlers = ` ipcMain.handle('ck:update-download', async (event) => { if (!fromMain(event)) return { ok: false, reason: 'not allowed' }; return { ok: true, automatic: true }; });
 ipcMain.handle('ck:update-now', async (event) => { if (!fromMain(event)) return { ok: false, reason: 'not allowed' }; return { ok: false, reason: 'an update installs when the counter closes' }; });`;
must(main.includes(oldHandlers), 'update handlers anchor not found');

const newHandlers = ` ipcMain.handle('ck:update-download', async (event) => { if (!fromMain(event)) return { ok: false, reason: 'not allowed' }; return { ok: true, automatic: true }; });
 // 0.1.54: the page can ask for a check and for an install. Both answer the page and neither
 // opens anything of its own, so the counter stays silent until Settings asks.
 ipcMain.handle('ck:update-check', async (event) => {
 if (!fromMain(event)) return { ok: false, reason: 'not allowed' };
 if (!ckUpdater) return { ok: false, reason: 'this build cannot update itself' };
 const busy = ckPosBusy();
 if (busy) return { ok: false, reason: busy, state: ckUpdateState };
 try {
 const r = await ckUpdater.checkForUpdates();
 const v = (r && r.updateInfo && r.updateInfo.version) || '';
 const newer = !!(v && v !== app.getVersion());
 updLog('check asked by the page: current ' + app.getVersion() + ', feed ' + (v || 'unknown') + ', newer ' + newer);
 return { ok: true, current: app.getVersion(), version: v || '', updateAvailable: newer, state: ckUpdateState };
 } catch (e) {
 const why = String((e && e.message) || e);
 updLog('check asked by the page failed: ' + why);
 return { ok: false, reason: why, state: ckUpdateState };
 }
 });
 ipcMain.handle('ck:update-install', (event) => ckInstallNow(event));
 ipcMain.handle('ck:update-now', (event) => ckInstallNow(event));`;
main = main.replace(oldHandlers, newHandlers);

// ---- 2. install now, with the same busy guard the close path uses ------------
const anchor = ` app.on('before-quit', () => {`;
must(main.includes(anchor), 'before-quit anchor not found');
const installNow = ` const ckInstallNow = (event) => {
 if (!fromMain(event)) return { ok: false, reason: 'not allowed' };
 if (!ckUpdater) return { ok: false, reason: 'this build cannot update itself' };
 if (!ckUpdateState.ready) return { ok: false, reason: 'no update is ready yet', state: ckUpdateState };
 const busy = ckPosBusy();
 if (busy) { updLog('install now refused, ' + busy); return { ok: false, reason: busy, state: ckUpdateState }; }
 updLog('install now requested by the page, ' + ckUpdateState.version);
 setTimeout(() => { try { ckUpdater.quitAndInstall(true, true); } catch (e) { updLog('install now failed ' + ((e && e.message) || e)); } }, 300);
 return { ok: true, installing: ckUpdateState.version || '' };
 };
${anchor}`;
main = main.replace(anchor, installNow);

// ---- 3. the bridge ----------------------------------------------------------
const oldBridge = `window.ckUpdateNow = function () {
 try { return ipcRenderer.invoke('ck:update-now'); } catch (e) { return Promise.resolve({ ok: false }); }
};`;
must(pre.includes(oldBridge), 'preload update bridge anchor not found');
const newBridge = `${oldBridge}
window.ckUpdateCheck = function () {
 try { return ipcRenderer.invoke('ck:update-check'); } catch (e) { return Promise.resolve({ ok: false, reason: 'bridge missing' }); }
};
window.ckUpdateInstall = function () {
 try { return ipcRenderer.invoke('ck:update-install'); } catch (e) { return Promise.resolve({ ok: false, reason: 'bridge missing' }); }
};`;
pre = pre.replace(oldBridge, newBridge);

write('main.js', main);
write('preload.js', pre);
console.log('lan-patch25: ck:update-check and ck:update-install wired, bridge extended');
