// Applies the two v0.1.22 changes to the counter source and refuses to continue
// if the source no longer looks the way it did when this was written.
import fs from 'node:fs';
const dir = process.argv[2];
const version = process.argv[3];
if (!dir || !version) { console.error('usage: patch.mjs <counter dir> <version>'); process.exit(1); }
const p = dir + '/main.js';
let m = fs.readFileSync(p, 'utf8');
const oldUrl = "const APP_URL = process.env.CK_URL || 'https://chai-katha.surge.sh/?station=1';";
const newUrl = "const APP_URL = process.env.CK_URL || 'https://chaikathaapp.kamss.in/?station=1&paper=80';";
if (!m.includes(oldUrl)) { console.error('REFUSING: the default URL line was not found'); process.exit(1); }
m = m.replace(oldUrl, newUrl);
const req = "const { autoUpdater } = require('electron-updater');\n";
if (!m.includes(req)) { console.error('REFUSING: the electron-updater require was not found'); process.exit(1); }
m = m.replace(req, '');
const start = '    // App updates: downloaded updates used to install only when the app quit.';
const end = '    // Daily quiet-hour reload (after the 2 AM purge) so web updates land';
const i = m.indexOf(start), j = m.indexOf(end);
if (i < 0 || j < 0 || j <= i) { console.error('REFUSING: the self-update block was not found'); process.exit(1); }
const stub = [
  '    // v0.1.22: app self-update is removed from this build.',
  '    // The feed this app used to read belongs to the old Electron line, and the new',
  '    // native counter is a different program that must never be installed over it.',
  '    // The page keeps its update row, so it is told "current" and nothing else.',
  "    const updLog = (msg) => { try { require('fs').appendFileSync(path.join(app.getPath('userData'), 'ck-update.log'), new Date().toISOString() + ' ' + msg + '\\n'); } catch (e) {} };",
  "    const ckUpdateState = { phase: 'current', version: '', percent: 0, error: '', checkedAt: Date.now(), current: app.getVersion(), disabled: true };",
  "    const pushUpdateState = () => { try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ck:update-state', ckUpdateState); } catch (e) {} };",
  "    ipcMain.handle('ck:update-get', (event) => { if (!fromMain(event)) return null; return ckUpdateState; });",
  "    ipcMain.handle('ck:update-download', async (event) => { if (!fromMain(event)) return { ok: false, reason: 'not allowed' }; return { ok: false, reason: 'updates are disabled in this build' }; });",
  "    ipcMain.handle('ck:update-now', async (event) => { if (!fromMain(event)) return { ok: false, reason: 'not allowed' }; return { ok: false, reason: 'updates are disabled in this build' }; });",
  "    updLog('self-update disabled in this build');",
  '', ''
].join('\n');
m = m.slice(0, i) + stub + m.slice(j);
if (m.includes('autoUpdater')) { console.error('REFUSING: autoUpdater is still referenced after the patch'); process.exit(1); }
fs.writeFileSync(p, m);
const pj = JSON.parse(fs.readFileSync(dir + '/package.json', 'utf8'));
pj.version = version;
delete pj.publish;
fs.writeFileSync(dir + '/package.json', JSON.stringify(pj, null, 2));
console.log('patched counter source to version', version);
