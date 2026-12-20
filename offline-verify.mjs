// Does the separate offline counter open to a usable app with no internet, keep the same
// screens as the live counter, and still print?
//
// Two launches on ONE profile, so this is the real sequence: a counter that has been used
// online, then the line drops.
//   warm  - network up: the app is the live site, same address, real board.
//   cold  - network dead (every outside request goes to a closed proxy): the app must open
//           from the copy inside the package, on the same address, keeping its name and data,
//           and a bill taken then must print and queue for sync.
import { _electron as electron } from 'playwright';
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';

const EXE = process.env.CK_EXE;
const ROOT = process.env.CK_PROFILE;
const PRINT_FILE = process.env.CK_PRINT_FILE;
const RAW = process.env.CK_RAW_DUMP;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bytes = () => { try { return fs.statSync(PRINT_FILE).size; } catch (e) { return 0; } };
const report = { exe: EXE, at: new Date().toISOString(), runs: {} };

fs.mkdirSync('shots', { recursive: true });
const save = () => { try { fs.writeFileSync('offline-report.json', JSON.stringify(report, null, 1)); } catch (e) {} };

async function desktopShot(name) {
  await new Promise((r) => {
    const p = spawn('ffmpeg', ['-y', '-f', 'gdigrab', '-framerate', '1', '-i', 'desktop', '-frames:v', '1', name], { stdio: ['ignore', 'ignore', 'ignore'] });
    p.on('exit', r); setTimeout(r, 20000);
  });
}

// The app opens two windows: the counter and a hidden 80mm receipt window. The receipt
// window must never be the one measured, so pick by address, never by order.
async function counterPage(app) {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    for (const w of app.windows()) {
      let u = '';
      try { u = w.url() || ''; } catch (e) {}
      if (/chaikathaapp\.kamss\.in|127\.0\.0\.1/.test(u)) return w;
    }
    await sleep(1000);
  }
  return app.firstWindow({ timeout: 30000 });
}

async function readPage(page) {
  return page.evaluate(() => {
    const t = document.body ? document.body.innerText : '';
    return {
      origin: location.origin,
      href: location.href,
      version: (typeof APP_VERSION !== 'undefined') ? String(APP_VERSION) : '',
      bodyLen: t.length,
      tiles: document.querySelectorAll('.grid.tables > *').length,
      orders: (typeof S !== 'undefined' && S && S.orders) ? S.orders.length : -1,
      menu: (typeof S !== 'undefined' && S && S.menu) ? S.menu.length : -1,
      nameGate: !!document.querySelector('.ck-name-gate, #ckNameGate, .sheet.ckdlg'),
      view: (typeof S !== 'undefined' && S && S.view) || '',
      bridge: { print: typeof window.ckPrintDoc, log: typeof window.ckLog, info: typeof window.ckPrinterInfo },
      text: t.replace(/\s+/g, ' ').slice(0, 300),
    };
  }).catch((e) => ({ error: String((e && e.message) || e) }));
}

function shellLog(profile) {
  try { return fs.readFileSync(path.join(profile, 'ck-diagnostic.log'), 'utf8'); } catch (e) { return ''; }
}

async function open(label, offline) {
  // ONE profile for both runs: the counter the shop has been using, then the same counter
  // after the line drops. Two profiles would prove nothing about what it keeps.
  const profile = path.join(ROOT, 'p-counter');
  fs.mkdirSync(profile, { recursive: true });
  const args = ['--no-sandbox'];
  // every request that leaves this PC fails; loopback is untouched, as with a dead line
  if (offline) args.push('--proxy-server=127.0.0.1:9');
  const env = { ...process.env, CK_USERDATA: profile, CK_OFFLINE_WAIT_MS: '2500' };
  const app = await electron.launch({ executablePath: EXE, args, env, timeout: 180000 });
  const page = await counterPage(app);
  page.setDefaultTimeout(25000);
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(offline ? 14000 : 22000);
  const out = { offline, profile };
  out.windows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => ({ title: w.getTitle(), url: (() => { try { return w.webContents.getURL(); } catch (e) { return ''; } })(), visible: w.isVisible() }))).catch((e) => String(e));
  out.page = await readPage(page);

  // first run only: the counter asks for a name. Give it one, the way the shop would.
  if (out.page && out.page.nameGate) {
    out.named = false;
    try {
      await page.locator('.ck-name-gate input, #ckNameGate input, input').first().fill('Offline Test');
      await page.getByRole('button', { name: /save name/i }).first().click({ timeout: 8000 });
      out.named = true;
      await sleep(7000);
      out.pageAfterName = await readPage(page);
    } catch (e) { out.nameError = String((e && e.message) || e).slice(0, 200); }
  }

  if (!offline) {
    await page.screenshot({ path: 'shots/warm-home.png' }).catch(() => {});
    out.log = shellLog(profile).split('\n').filter(Boolean).slice(-20);
    out.logOfflineServed = (shellLog(profile).match(/offline copy served/g) || []).length;
    out.logPackaged = /source=package/.test(shellLog(profile));
    await app.close().catch(() => {});
    return out;
  }

  // ---- the cold, no-internet run: use it like a counter ----
  await page.screenshot({ path: 'shots/cold-home.png' }).catch(() => {});
  await desktopShot('shots/desktop-cold.png');
  const before = bytes();
  out.cart = await page.evaluate(async () => {
    const lines = () => Object.values(S.cart || {}).filter((x) => x && x.qty > 0).length;
    try { openTable('D1'); } catch (e) {}
    await new Promise((r) => setTimeout(r, 1200));
    for (const m of (S.menu || []).slice(0, 14)) {
      if (lines() >= 2) break;
      try { chgQty(m.id, 1); } catch (e) {}
      await new Promise((r) => setTimeout(r, 250));
      try { if (document.getElementById('sheetRoot').children.length) closeSheet(); } catch (e) {}
      await new Promise((r) => setTimeout(r, 150));
    }
    return lines();
  }).catch((e) => 'cart failed ' + String((e && e.message) || e));
  await page.screenshot({ path: 'shots/cold-bill.png' }).catch(() => {});
  const t0 = Date.now();
  out.printClick = await page.evaluate(() => { try { saveBillAndPrint(); return 'called'; } catch (e) { return String((e && e.message) || e); } }).catch((e) => String(e).slice(0, 160));
  const deadline = Date.now() + 40000;
  while (bytes() <= before && Date.now() < deadline) await sleep(50);
  out.ms_to_bytes = bytes() > before ? Date.now() - t0 : -1;
  out.print_bytes = bytes() - before;
  try { out.raw_bytes = RAW ? fs.statSync(RAW).size : 0; } catch (e) { out.raw_bytes = 0; }
  await sleep(3000);
  out.after = await readPage(page);
  out.queue_after = await page.evaluate(() => { try { return (syncQueue || []).length; } catch (e) { return -1; } }).catch(() => -1);
  out.log = shellLog(profile).split('\n').filter(Boolean).slice(-40);
  out.logOfflineServed = (shellLog(profile).match(/offline copy served/g) || []).length;
  out.logServedIndex = /offline copy served \/index\.html/.test(shellLog(profile));
  out.updateLog = (() => { try { return fs.readFileSync(path.join(profile, 'ck-update.log'), 'utf8').split('\n').filter(Boolean).slice(-6); } catch (e) { return []; } })();
  await page.screenshot({ path: 'shots/cold-after-print.png' }).catch(() => {});
  await desktopShot('shots/desktop-cold-after-print.png');
  await app.close().catch(() => {});
  return out;
}

try {
  report.runs.warm = await open('warm', false);
  save();
  report.runs.cold = await open('cold', true);
} catch (e) {
  report.fatal = String((e && e.stack) || e).split('\n').slice(0, 8).join(' | ');
}

const w = report.runs.warm || {};
const c = report.runs.cold || {};
const cp = c.pageAfterName || c.page || {};
const wp = w.pageAfterName || w.page || {};
report.pass = {
  warm_is_the_live_site: wp.origin === 'https://chaikathaapp.kamss.in' && (w.logOfflineServed || 0) === 0,
  warm_board_has_tables: (wp.tiles || 0) >= 25,
  warm_shows_the_same_build: String(wp.version) === String(cp.version || wp.version) && !!wp.version,
  cold_opened_from_this_pc: !!c.logServedIndex,
  cold_same_address: cp.origin === 'https://chaikathaapp.kamss.in',
  cold_board_drew: (cp.tiles || 0) >= 25,
  cold_kept_its_name: cp.nameGate === false,
  cold_print_bridge: !!(cp.bridge && cp.bridge.print === 'function'),
  cold_bill_printed: (c.print_bytes || 0) > 0,
  cold_order_queued: (c.queue_after || 0) > 0,
  no_update_feed: (c.updateLog || []).some((l) => /no update feed/.test(l)),
};
report.verdict = Object.values(report.pass).every(Boolean) ? 'PASS' : 'FAIL';
save();
console.log('OFFLINEVERIFY ' + JSON.stringify(report).slice(0, 12000));
console.log('::error title=OFFLINEVERIFY::' + JSON.stringify({ verdict: report.verdict, pass: report.pass, warm: w.page, cold: c.page, after: c.after, print: { bytes: c.print_bytes, ms: c.ms_to_bytes, raw: c.raw_bytes }, queue: c.queue_after }).slice(0, 14000));
setTimeout(() => process.exit(0), 500);
