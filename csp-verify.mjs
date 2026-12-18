import { _electron as electron } from 'playwright';
import fs from 'fs';

const EXE = process.env.CK_EXE;
const LIVE = process.env.CK_LIVE_URL || 'https://chaikathaapp.kamss.in/?station=1&paper=80';
fs.mkdirSync('shots', { recursive: true });
const out = { url: LIVE, console_errors: [], worker_ok: false, awake_worker: false, probe_worker: false, poll_before: 0, poll_after: 0, poll_gain: 0, focused: null };

const app = await electron.launch({
  executablePath: EXE,
  args: [`--user-data-dir=${process.env.CK_PROFILE}`, '--no-sandbox'],
  env: { ...process.env, CK_URL: LIVE },
  timeout: 120000,
});
const page = await app.firstWindow({ timeout: 120000 });
page.on('console', (m) => { if (m.type() === 'error') out.console_errors.push(m.text().slice(0, 220)); });
page.on('pageerror', (e) => out.console_errors.push('pageerror: ' + String(e).slice(0, 220)));
await page.waitForLoadState('domcontentloaded');
await page.waitForTimeout(12000);

out.worker_violation = out.console_errors.some((t) => /Refused to create a worker/i.test(t));
out.media_violation = out.console_errors.some((t) => /Refused to load media/i.test(t));
out.awake_worker = await page.evaluate(() => !!window.__ckAwakeWorker);

// does a blob worker start at all now?
out.probe_worker = await page.evaluate(async () => {
  try {
    const src = 'self.onmessage=function(){postMessage(42);};';
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    const got = await new Promise((res) => { const t = setTimeout(() => res(null), 2000); w.onmessage = (e) => { clearTimeout(t); res(e.data); }; w.postMessage(1); });
    try { w.terminate(); } catch (e) {}
    return got === 42;
  } catch (e) { return false; }
});

// count print-job polls, then blur the window and see whether they keep coming
out.poll_before = await page.evaluate(() => {
  window.__ckPollCount = 0;
  const orig = window.pollPrintJobs;
  if (typeof orig !== 'function') return -1;
  window.pollPrintJobs = function () { window.__ckPollCount++; return orig.apply(this, arguments); };
  return 0;
});
out.focused = await app.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows()[0];
  try { w.blur(); } catch (e) {}
  return w.isFocused();
});
await page.waitForTimeout(8000);
out.poll_after = await page.evaluate(() => window.__ckPollCount || 0);
out.poll_gain = out.poll_after - out.poll_before;
await page.screenshot({ path: 'shots/csp.png' });
await app.close();
fs.writeFileSync('shots/report.json', JSON.stringify(out, null, 1));
console.log('CSP ' + JSON.stringify(out));
const fail = [];
if (out.worker_violation) fail.push('blob worker still refused by CSP');
if (out.media_violation) fail.push('data: audio still refused by CSP');
if (!out.awake_worker) fail.push('keep-awake worker not running');
if (!out.probe_worker) fail.push('a blob worker cannot start');
if (!(out.poll_gain >= 4)) fail.push('print-job poll did not keep running while unfocused (gain ' + out.poll_gain + ')');
if (fail.length) { console.log('FAILED: ' + fail.join(' | ')); process.exit(1); }
console.log('CSP VERIFY PASSED');
