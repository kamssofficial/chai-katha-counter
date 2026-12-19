// What the counter he is running today actually does, before anything is installed over it.
//
// He is on 0.1.21. Everything else proved today started from 0.1.22, so this run reads the build he
// really has: where it loads its page from, whether it offers the page a print bridge, whether it
// runs the little server on 127.0.0.1:41739 that the newer page posts its receipt document and its
// "a bill is open" state to, and whether window.print is still the browser's own.
import { _electron as electron } from 'playwright';
import fs from 'fs';

const EXE = process.env.CK_OLD_EXE;
const out = { fatal: null };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const emit = (e) => {
  try { if (e) out.fatal = String((e && e.stack) || e).split('\n').slice(0, 6).join(' | '); } catch (_) {}
  try { console.log('::error title=OLDPROBE::' + JSON.stringify(out).slice(0, 6000).replace(/\n/g, ' ')); } catch (_) {}
};
process.on('uncaughtException', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });
process.on('unhandledRejection', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });

try {
  const app = await electron.launch({ executablePath: EXE, args: ['--no-sandbox'], timeout: 150000 });
  const page = await app.firstWindow({ timeout: 150000 });
  page.setDefaultTimeout(25000);
  await page.waitForLoadState('domcontentloaded');
  await sleep(15000);

  out.version = await app.evaluate(async ({ app }) => app.getVersion());
  out.page = await page.evaluate(async () => {
    const txt = document.body ? document.body.innerText : '';
    // Is the shell's own server up? The newer page posts to it; if it is not there, those posts
    // have nowhere to go on this build.
    let shell = '';
    try {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 4000);
      const r = await fetch('http://127.0.0.1:41739/ck/ping', { signal: c.signal });
      clearTimeout(t);
      shell = 'answered ' + r.status;
    } catch (e) { shell = 'no answer: ' + String((e && e.message) || e); }
    let nativePrint = '';
    try { nativePrint = /native code/i.test(String(window.print)) ? 'native' : 'replaced by the shell'; } catch (e) { nativePrint = 'unreadable'; }
    return {
      url: location.href,
      origin: location.origin,
      title: document.title,
      printButtons: (txt.match(/^Print$/gm) || []).length,
      orders: (txt.match(/₹/g) || []).length,
      online: /\bONLINE\b/.test(txt) ? 1 : 0,
      ckPrintDoc: typeof window.ckPrintDoc,
      ckUpdateState: typeof window.ckUpdateState,
      preloadMarker: typeof window.__ckPreload,
      shellServer: shell,
      windowPrint: nativePrint,
      head: txt.slice(0, 140),
    };
  });
  await app.close().catch(() => {});
  emit(null);
} catch (e) {
  emit(e);
}
setTimeout(() => process.exit(0), 300);
