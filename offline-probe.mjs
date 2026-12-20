// Does the installed counter open to a usable app with no internet?
// Launches the real shell with a real profile, waits for it to settle, and writes down what the
// window is showing: the page it ended up on, whether the board drew, what is over it, and the
// shell's own log. Nothing is clicked and nothing is saved.
import { _electron as electron } from 'playwright';
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';

const EXE = process.env.CK_EXE;
const PROFILE = process.env.CK_PROFILE;
const out = { at: new Date().toISOString() };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (e) => {
  try { if (e) out.fatal = String((e && e.stack) || e).slice(0, 800); } catch (_) {}
  try { fs.writeFileSync('offline.json', JSON.stringify(out)); } catch (_) {}
  try { console.log('::error title=OFFLINE::' + JSON.stringify(out).slice(0, 12000).replace(/\n/g, ' ')); } catch (_) {}
};
process.on('uncaughtException', (e) => { console.log('FATAL ' + ((e && e.stack) || e)); emit(e); process.exit(0); });
process.on('unhandledRejection', (e) => { console.log('FATAL ' + ((e && e.stack) || e)); emit(e); process.exit(0); });
setTimeout(() => { emit(new Error('watchdog')); process.exit(0); }, Number(process.env.CK_WATCHDOG_MS || 420000));

const snap = async (name) => {
  await new Promise((r) => {
    const p = spawn('ffmpeg', ['-y', '-f', 'gdigrab', '-framerate', '1', '-i', 'desktop', '-frames:v', '1', name], { stdio: ['ignore', 'ignore', 'ignore'] });
    p.on('exit', r); setTimeout(r, 20000);
  });
  try { return fs.statSync(name).size; } catch (e) { return 0; }
};

let app = null;
try {
  out.exe = EXE;
  app = await electron.launch({ executablePath: EXE, args: ['--no-sandbox', '--user-data-dir=' + PROFILE], env: Object.assign({}, process.env), timeout: 150000 });
  const page = await app.firstWindow({ timeout: 150000 });
  await sleep(30000);
  out.url = page.url();
  out.title = await page.title().catch(() => '');
  out.windows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => ({ title: w.getTitle(), url: (() => { try { return w.webContents.getURL(); } catch (e) { return ''; } })(), visible: w.isVisible(), bounds: w.getBounds() }))).catch((e) => String(e && e.message));
  out.page = await page.evaluate(() => {
    const t = (document.body && document.body.innerText) || '';
    const dlg = document.querySelector('.sheet.ckdlg, .ckdlg');
    return {
      bodyLen: t.length,
      head: t.replace(/\s+/g, ' ').slice(0, 500),
      tables: document.querySelectorAll('.grid.tables button').length,
      dialog: dlg ? (dlg.innerText || '').replace(/\s+/g, ' ').slice(0, 200) : 'none',
      hasS: typeof S !== 'undefined',
      items: (typeof S !== 'undefined' && S && S.menu) ? S.menu.length : -1,
      view: (typeof S !== 'undefined' && S && S.view) || '',
      online: (navigator && navigator.onLine) || false,
    };
  }).catch((e) => 'page read failed ' + String((e && e.message) || e));
  await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; try { w.show(); w.focus(); } catch (e) {} }).catch(() => {});
  await sleep(1500);
  out.png = await snap('offline.png');
  // the shell's own log, which says how it got the page
  const logPath = path.join(PROFILE, 'ck-diagnostic.log');
  try { if (fs.existsSync(logPath)) { out.log = fs.readFileSync(logPath, 'utf8').slice(-4000); fs.copyFileSync(logPath, 'offline-shell.log'); } } catch (e) { out.log = 'read failed ' + String(e && e.message); }
} catch (e) {
  out.fatal = String((e && e.stack) || e).slice(0, 800);
}
try { await app?.close(); } catch (_) {}
emit(null);
