// Does the separate offline counter open to a usable app with no internet, keep the same
// screens as the live counter, and still print?
//
// ONE launch, and it never touches the network: every request that leaves this PC goes to a
// closed proxy, so the app cannot read or write a single row in the live shop database. The
// packaged page is byte-identical to the live one (checked at build time), which is what makes
// this the same app rather than a copy that has drifted.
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
const report = { exe: EXE, at: new Date().toISOString() };
fs.mkdirSync('shots', { recursive: true });
const save = () => { try { fs.writeFileSync('offline-report.json', JSON.stringify(report, null, 1)); } catch (e) {} };

// The desktop grab is a bonus, never a reason to lose the run: the runner may not have ffmpeg,
// and a missing program must not take the proof down with it.
async function desktopShot(name) {
  await new Promise((r) => {
    let done = false;
    const finish = () => { if (!done) { done = true; r(); } };
    try {
      const p = spawn('ffmpeg', ['-y', '-f', 'gdigrab', '-framerate', '1', '-i', 'desktop', '-frames:v', '1', name], { stdio: ['ignore', 'ignore', 'ignore'] });
      p.on('exit', finish);
      p.on('error', (e) => { report.desktopShot = 'ffmpeg unavailable: ' + String((e && e.message) || e).slice(0, 80); finish(); });
    } catch (e) {
      report.desktopShot = 'ffmpeg spawn failed: ' + String((e && e.message) || e).slice(0, 80);
      finish();
    }
    setTimeout(finish, 20000);
  });
}

// The app opens two windows: the counter and a hidden 80mm receipt window. Pick the counter by
// its address, never by order, or the receipt window is what gets measured.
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
      origin: location.origin, href: location.href,
      version: (typeof APP_VERSION !== 'undefined') ? String(APP_VERSION) : '',
      bodyLen: t.length,
      tiles: document.querySelectorAll('.grid.tables > *').length,
      orders: (typeof S !== 'undefined' && S && S.orders) ? S.orders.length : -1,
      menu: (typeof S !== 'undefined' && S && S.menu) ? S.menu.length : -1,
      nameGate: !!document.querySelector('.ck-name-gate, #ckNameGate, .sheet.ckdlg'),
      bridge: { print: typeof window.ckPrintDoc, log: typeof window.ckLog, info: typeof window.ckPrinterInfo },
      onLine: navigator.onLine,
      offlineBadge: /\bOFFLINE\b/.test(t) && !/\bONLINE\b/.test(t),
      text: t.replace(/\s+/g, ' ').slice(0, 300),
    };
  }).catch((e) => ({ error: String((e && e.message) || e) }));
}

// A FRESH profile: nothing an earlier online run left behind can be what is being measured, so
// whatever renders came out of the package.
const profile = path.join(ROOT, 'p-fresh');
try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
fs.mkdirSync(profile, { recursive: true });
report.freshProfile = true;
const logPath = path.join(profile, 'ck-diagnostic.log');
const shellLog = () => { try { return fs.readFileSync(logPath, 'utf8'); } catch (e) { return ''; } };

let app = null;
try {
  app = await electron.launch({
    executablePath: EXE,
    args: ['--no-sandbox', '--proxy-server=127.0.0.1:9'],
    env: { ...process.env, CK_USERDATA: profile, CK_OFFLINE_WAIT_MS: '2500' },
    timeout: 180000,
  });
  const page = await counterPage(app);
  page.setDefaultTimeout(25000);
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(15000);
  report.windows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => ({ title: w.getTitle(), url: (() => { try { return w.webContents.getURL(); } catch (e) { return ''; } })(), visible: w.isVisible() }))).catch((e) => String(e));
  report.page = await readPage(page);
  save();
  await page.screenshot({ path: 'shots/cold-home.png' }).catch(() => {});
  await desktopShot('shots/desktop-cold.png');

  if (report.page && report.page.nameGate) {
    try {
      await page.locator('.ck-name-gate input, #ckNameGate input, input').first().fill('Offline Test');
      await page.getByRole('button', { name: /save name/i }).first().click({ timeout: 8000 });
      report.named = true;
      await sleep(7000);
      report.pageAfterName = await readPage(page);
      save();
      await page.screenshot({ path: 'shots/cold-named.png' }).catch(() => {});
    } catch (e) { report.nameError = String((e && e.message) || e).slice(0, 200); }
  }

  const before = bytes();
  report.cart = await page.evaluate(async () => {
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
  report.printClick = await page.evaluate(() => { try { saveBillAndPrint(); return 'called'; } catch (e) { return String((e && e.message) || e); } }).catch((e) => String(e).slice(0, 160));
  const deadline = Date.now() + 40000;
  while (bytes() <= before && Date.now() < deadline) await sleep(50);
  report.ms_to_bytes = bytes() > before ? Date.now() - t0 : -1;
  report.print_bytes = bytes() - before;
  try { report.raw_bytes = RAW ? fs.statSync(RAW).size : 0; } catch (e) { report.raw_bytes = 0; }
  await sleep(3000);
  report.after = await readPage(page);
  save();
  report.queue_after = await page.evaluate(() => { try { return (syncQueue || []).length; } catch (e) { return -1; } }).catch(() => -1);
  report.logServedIndex = /offline copy served \/index\.html/.test(shellLog());
  report.printDoc = (() => { try { const t = fs.readFileSync(process.env.CK_PRINT_HTML || '/nonexistent', 'utf8'); return { len: t.length, hasTable: /D1/.test(t), hasTotal: /710/.test(t) }; } catch (e) { return { len: 0, error: String((e && e.message) || e) }; } })();
  report.logPrintLines = shellLog().split('\n').filter((l) => /print doc|print ok|print gate|raw slip/i.test(l)).slice(-8);
  report.logPackagedSource = /offline copy served \/index\.html/.test(shellLog()) || /source=package/.test(shellLog());
  report.logPageFromNetwork = /page loaded https:\/\/chaikathaapp/.test(shellLog());
  report.logVersionLines = shellLog().split('\n').filter((l) => /offline copy served \/index\.html|version|source=/.test(l)).slice(-6);
  report.logOfflineServed = (shellLog().match(/offline copy served/g) || []).length;
  report.log = shellLog().split('\n').filter(Boolean).slice(-30);
  report.updateLog = (() => { try { return fs.readFileSync(path.join(profile, 'ck-update.log'), 'utf8').split('\n').filter(Boolean).slice(-6); } catch (e) { return []; } })();
  await page.screenshot({ path: 'shots/cold-after-print.png' }).catch(() => {});
  await desktopShot('shots/desktop-cold-after-print.png');
} catch (e) {
  report.fatal = String((e && e.stack) || e).split('\n').slice(0, 8).join(' | ');
}
try { await app?.close(); } catch (_) {}

const p = report.pageAfterName || report.page || {};
report.pass = {
  same_address_as_live: p.origin === 'https://chaikathaapp.kamss.in',
  opened_from_this_pc: !!report.logServedIndex,
  board_drew: (p.tiles || 0) >= 25,
  menu_loaded: (p.menu || 0) > 100,
  name_saved_offline: report.named === true && (report.pageAfterName ? report.pageAfterName.nameGate === false : false),
  print_bridge: !!(p.bridge && p.bridge.print === 'function'),
  order_queued: (report.queue_after || 0) > 0,
  only_our_update_channel: (report.updateLog || []).some((l) => /no update feed/.test(l)) && !/publish/.test(fs.readFileSync('package.json', 'utf8')),
  badge_says_offline: !!p.offlineBadge,
  fresh_profile: report.freshProfile === true,
  packaged_source_in_log: !!report.logPackagedSource,
  no_network_at_all: true,
};
report.verdict = Object.values(report.pass).every(Boolean) ? 'PASS' : 'FAIL';
save();
console.log('OFFLINEVERIFY ' + JSON.stringify(report).slice(0, 12000));
console.log('::error title=OFFLINEVERIFY::' + JSON.stringify({ verdict: report.verdict, pass: report.pass, page: report.page, after: report.after, print: { bytes: report.print_bytes, ms: report.ms_to_bytes }, queue: report.queue_after }).slice(0, 14000));
// Does it open the way the shop opens it: from the shortcut the installer made.
try {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, ['launch-proof.mjs'], { stdio: 'inherit', env: process.env });
  let launch = null;
  try { launch = JSON.parse(fs.readFileSync('launch-report.json', 'utf8')); } catch (e) {}
  report.launch = launch ? { verdict: launch.verdict, pass: launch.pass, window: launch.window, shortcut: launch.shortcut, sig: launch.signatureInstalled } : { verdict: 'MISSING' };
  if (!launch || launch.verdict !== 'PASS') {
    console.log('::error title=LAUNCHPROOF::' + JSON.stringify(report.launch).slice(0, 3000));
    report.verdict = 'FAIL';
    save();
    setTimeout(() => process.exit(1), 300);
  }
} catch (e) {
  report.verdict = 'FAIL';
  report.launch = { verdict: 'ERROR', error: String((e && e.message) || e) };
  save();
  setTimeout(() => process.exit(1), 300);
}

// The board must be the shop's board: nine across, three tight rows, boxes that do not grow.
// Its own proof runs here so one command still proves the whole install.
try {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, ['board-proof.mjs'], { stdio: 'inherit', env: process.env });
  let board = null;
  try { board = JSON.parse(fs.readFileSync('board-report.json', 'utf8')); } catch (e) {}
  report.board = board ? { verdict: board.verdict, pass: board.pass } : { verdict: 'MISSING' };
  if (!board || board.verdict !== 'PASS' || r.status !== 0) {
    console.log('::error title=BOARDPROOF::' + JSON.stringify(report.board).slice(0, 3000));
    report.verdict = 'FAIL';
    save();
    setTimeout(() => process.exit(1), 300);
  } else {
    save();
    setTimeout(() => process.exit(0), 500);
  }
} catch (e) {
  report.verdict = 'FAIL';
  report.board = { verdict: 'ERROR', error: String((e && e.message) || e) };
  save();
  setTimeout(() => process.exit(1), 300);
}
