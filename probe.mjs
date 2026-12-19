// What the recording will be made on: the screen, the app window, the real labels.
// Verification only; no bill is created in this probe.
import { _electron as electron } from 'playwright';
import fs from 'fs';
const EXE = process.env.CK_EXE;
const out = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ev = async (page, fn, arg, ms) => {
  try { return await Promise.race([page.evaluate(fn, arg), sleep(ms || 20000).then(() => ({ __timeout: true }))]); }
  catch (e) { return { __error: String((e && e.message) || e) }; }
};
const emit = () => {
  try { fs.writeFileSync('probe.json', JSON.stringify(out)); } catch (_) {}
  try { console.log('::error title=VIDEOPROBE::' + JSON.stringify(out).slice(0, 12000).replace(/\n/g, ' ')); } catch (_) {}
};
setTimeout(() => { emit(); process.exit(0); }, Number(process.env.CK_WATCHDOG_MS || 480000));

try {
  const app = await electron.launch({ executablePath: EXE, args: ['--no-sandbox', '--user-data-dir=' + process.env.CK_PROFILE], env: Object.assign({}, process.env), timeout: 120000 });
  const page = await app.firstWindow({ timeout: 120000 });
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(12000);
  const win = await app.evaluate(({ BrowserWindow, screen }) => {
    const w = BrowserWindow.getAllWindows()[0];
    w.maximize();
    const d = screen.getPrimaryDisplay();
    return { bounds: w.getBounds(), content: w.getContentBounds(), work: d.workAreaSize, size: d.size, scale: d.scaleFactor };
  });
  out.window = win;
  await sleep(2500);
  out.window2 = await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; return { bounds: w.getBounds(), content: w.getContentBounds() }; });
  out.page = await ev(page, () => ({
    url: location.href, origin: location.origin, w: innerWidth, h: innerHeight,
    head: (document.body.innerText || '').slice(0, 500),
    tables: [...document.querySelectorAll('button')].map((b) => b.innerText.trim()).filter((t) => /^D\d+/.test(t)).slice(0, 30),
  }), null, 20000);
  // Settings, then the Tables section, so the probe can report the real labels there
  await ev(page, () => { try { go('settings'); } catch (e) {} }, null, 15000);
  await sleep(2500);
  out.settings = await ev(page, () => ({
    text: (document.body.innerText || '').slice(0, 1600),
    buttons: [...document.querySelectorAll('button')].map((b) => b.innerText.trim()).filter(Boolean).slice(0, 60),
  }), null, 20000);
  await ev(page, () => { try { go('home'); } catch (e) {} }, null, 15000);
  await sleep(1500);
  out.menu = await ev(page, () => {
    try {
      const S0 = window.S || {};
      return { items: (S0.menu || []).slice(0, 15).map((m) => ({ id: m.id, name: m.name, price: m.price, cat: m.cat })), count: (S0.menu || []).length, cats: [...new Set((S0.menu || []).map((m) => m.cat))].slice(0, 12), shop: (S0.settings || {}).shopCode, shopName: (S0.settings || {}).shopName };
    } catch (e) { return String((e && e.message) || e); }
  }, null, 20000);
  out.ffmpeg = { ok: false };
  try { const { execSync } = await import('child_process'); out.ffmpeg = { ok: true, v: execSync('ffmpeg -version', { encoding: 'utf8' }).split('\n')[0].slice(0, 120) }; } catch (e) { out.ffmpeg = { ok: false, err: String((e && e.message) || e).slice(0, 200) }; }
  await app.close().catch(() => {});
} catch (e) { out.fatal = String((e && e.stack) || e).slice(0, 500); }
emit();
