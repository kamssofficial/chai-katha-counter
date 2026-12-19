// Adds the two things Settings needs on top of lan-patch24: check for updates now, and update now.
// Run after lan-patch24.mjs, on the same main.js and preload.js.
//
// What exists in 0.1.53 today (from the preload and the updater block):
//   window.ckUpdateState()   -> ck:update-get      reads the state
//   window.ckUpdateDownload()-> ck:update-download downloads are automatic, so this only acks
//   window.ckUpdateNow()     -> ck:update-now      answers "an update installs when the counter closes"
//   window.ckOnUpdate(cb)    <- ck:update-state    pushed on every change
// There is no way to ask for a check, and no way to install now. This adds both.
//
// Anchors are matched by shape, not by a fixed number of leading spaces: lan-patch24 writes the
// update block at two spaces, and a patch that assumes one space fails on the build machine while
// looking correct here. That is exactly how 0.1.54's first build died.
import fs from 'fs';

const read = (p) => fs.readFileSync(p, 'utf8');
const write = (p, s) => fs.writeFileSync(p, s);
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

let main = read('main.js');
let pre = read('preload.js');

// ---- 1. the handlers ---------------------------------------------------------
const reHandlers = /([ \t]*)ipcMain\.handle\('ck:update-download'[^\n]*\n[ \t]*ipcMain\.handle\('ck:update-now'[^\n]*\n/;
must(reHandlers.test(main), 'update handlers anchor not found');
must(!main.includes("'ck:update-check'"), 'ck:update-check is already in main.js');

const hit = main.match(reHandlers);
const ind = hit[1];
const downloadLine = hit[0].split('\n')[0];

const handlers = [
  downloadLine,
  ind + '// 0.1.54: the page can ask for a check, and ask for an install now. Both answer the page',
  ind + '// and neither opens anything of its own, so the counter stays silent until Settings asks.',
  ind + "ipcMain.handle('ck:update-check', async (event) => {",
  ind + "  if (!fromMain(event)) return { ok: false, reason: 'not allowed' };",
  ind + "  if (!ckUpdater) return { ok: false, reason: 'this build cannot update itself' };",
  ind + '  const busy = ckPosBusy();',
  ind + '  if (busy) return { ok: false, reason: busy, state: ckUpdateState };',
  ind + '  try {',
  ind + '    const r = await ckUpdater.checkForUpdates();',
  ind + "    const v = (r && r.updateInfo && r.updateInfo.version) || '';",
  ind + '    const newer = !!(v && v !== app.getVersion());',
  ind + "    updLog('check asked by the page: current ' + app.getVersion() + ', feed ' + (v || 'unknown') + ', newer ' + newer);",
  ind + "    return { ok: true, current: app.getVersion(), version: v || '', updateAvailable: newer, state: ckUpdateState };",
  ind + '  } catch (e) {',
  ind + '    const why = String((e && e.message) || e);',
  ind + "    updLog('check asked by the page failed: ' + why);",
  ind + '    return { ok: false, reason: why, state: ckUpdateState };',
  ind + '  }',
  ind + '});',
  ind + "ipcMain.handle('ck:update-install', (event) => ckInstallNow(event));",
  ind + "ipcMain.handle('ck:update-now', (event) => ckInstallNow(event));",
  ''
].join('\n');
main = main.replace(reHandlers, handlers);

// ---- 2. install now, with the same busy guard the close path uses ------------
const reBeforeQuit = /([ \t]*)app\.on\('before-quit', \(\) => \{/;
must(reBeforeQuit.test(main), 'before-quit anchor not found');
const bq = main.match(reBeforeQuit);
const bqInd = bq[1];

const installNow = [
  bqInd + '// 0.1.54: install now, asked from Settings. Same guard as the close path: a bill,',
  bqInd + '// a print or a sync means not now, and the page is told why.',
  bqInd + 'const ckInstallNow = (event) => {',
  bqInd + "  if (!fromMain(event)) return { ok: false, reason: 'not allowed' };",
  bqInd + "  if (!ckUpdater) return { ok: false, reason: 'this build cannot update itself' };",
  bqInd + "  if (!ckUpdateState.ready) return { ok: false, reason: 'no update is ready yet', state: ckUpdateState };",
  bqInd + '  const busy = ckPosBusy();',
  bqInd + "  if (busy) { updLog('install now refused, ' + busy); return { ok: false, reason: busy, state: ckUpdateState }; }",
  bqInd + "  updLog('install now requested by the page, ' + ckUpdateState.version);",
  bqInd + "  setTimeout(() => { try { ckUpdater.quitAndInstall(true, true); } catch (e) { updLog('install now failed ' + ((e && e.message) || e)); } }, 300);",
  bqInd + "  return { ok: true, installing: ckUpdateState.version || '' };",
  bqInd + '};',
  ''
].join('\n');
main = main.replace(reBeforeQuit, installNow + bq[0]);

// ---- 3. the bridge ----------------------------------------------------------
must(pre.includes('window.ckUpdateNow'), 'preload update bridge anchor not found');
if (!pre.includes('window.ckUpdateCheck')) {
  pre = pre.replace(/\s*$/, '\n') + [
    'window.ckUpdateCheck = function () {',
    "  try { return ipcRenderer.invoke('ck:update-check'); } catch (e) { return Promise.resolve({ ok: false, reason: 'bridge missing' }); }",
    '};',
    'window.ckUpdateInstall = function () {',
    "  try { return ipcRenderer.invoke('ck:update-install'); } catch (e) { return Promise.resolve({ ok: false, reason: 'bridge missing' }); }",
    '};',
    ''
  ].join('\n');
}

// ---- 4. prove the patch landed before the build is allowed to continue ------
must(main.includes("ipcMain.handle('ck:update-check'"), 'check handler did not apply');
must(main.includes("ipcMain.handle('ck:update-install'"), 'install handler did not apply');
must(main.includes('const ckInstallNow = (event) => {'), 'install now did not apply');
must(pre.includes('window.ckUpdateCheck'), 'preload check bridge did not apply');
must(pre.includes('window.ckUpdateInstall'), 'preload install bridge did not apply');
// The new handler must sit in the same scope as ckUpdater and ckPosBusy, or it is undefined
// the moment the page calls it. Its indentation has to match the block it was inserted into.
const checkLine = main.split('\n').find((l) => l.includes("ipcMain.handle('ck:update-check'"));
must(checkLine && checkLine.startsWith(ind), 'check handler landed at the wrong indentation');
const installLine = main.split('\n').find((l) => l.includes('const ckInstallNow = (event) => {'));
must(installLine && installLine.startsWith(bqInd), 'install now landed at the wrong indentation');

write('main.js', main);
write('preload.js', pre);
console.log('lan-patch25: ck:update-check and ck:update-install wired at ' + ind.length + ' spaces, bridge extended');
