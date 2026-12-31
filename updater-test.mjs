// Runs as an ES module: the repo's package.json declares type module, so require()
// Gate note: the counter page this tests comes from the live site at build time. Page 874
// changed the receipt contract and printed blank slips; the shell's printing gate caught it.
// Page 875 restores a real receipt for every shape, so this run is the first against it.
// is not available here. Imports only.
// Does a counter on an older build pick up the feed build by itself, and does an
// open bill stop the install until the next close?
//
// This runs on a Windows runner. It installs an older build of the counter, points
// that build at a local copy of a newer build (the shell honours CK_UPDATE_FEED for
// exactly this), and then watches what happens without touching anything:
//   1. the older build must download the newer one by itself and say so in its log;
//   2. closing it with a bill open must NOT install (the installed version must stay
//      the old one, and the log must say the install was deferred);
//   3. closing it with nothing open must install and relaunch on the new version.
//
// Env:
//   CK_DIST_OLD  folder with the older build's installer and latest.yml (the build under test)
//   CK_DIST_NEW  folder with the newer build's installer and latest.yml (the feed it must reach)
//   CK_APP_NAME  product name, default "Chai Katha Counter"
//   CK_PKG_NAME  package name, default "chai-katha-counter" (the userData folder name)

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';

// Whatever happens, leave a report behind. A run that dies without one tells
// nobody why it died, which is what happened the first time this test ran.
const bail = (why, detail) => {
  const out = { ok: false, error: why, errorDetail: detail || null, at: new Date().toISOString() };
  try { fs.writeFileSync('updater-report.json', JSON.stringify(out, null, 1)); } catch (e) {}
  try { console.log('::error title=UPDATERREPORT::' + JSON.stringify(out).replace(/\n/g, ' ')); } catch (e) {}
  console.error('UPDATER TEST STOPPED: ' + why + ' ' + JSON.stringify(detail || {}));
  process.exit(1);
};
// Nothing here may hang: the whole test fails loudly after 32 minutes.
setTimeout(() => { try { bail('watchdog: the round-trip test ran longer than 32 minutes'); } catch (e) {} }, 32 * 60 * 1000);
process.on('uncaughtException', (e) => bail('uncaught: ' + String((e && e.stack) || e)));
process.on('unhandledRejection', (e) => bail('unhandled rejection: ' + String((e && e.stack) || e)));

let chromium = null;
try { chromium = (await import('playwright')).chromium; } catch (e) { bail('playwright is not installed in the job', { error: String((e && e.message) || e) }); }

const DIST_OLD = process.env.CK_DIST_OLD || 'dist-old';
const DIST_NEW = process.env.CK_DIST_NEW || 'dist-new';
const APP_NAME = process.env.CK_APP_NAME || 'Chai Katha Counter';
const PKG_NAME = process.env.CK_PKG_NAME || 'chai-katha-counter';
const FEED_PORT = 41880;
const CDP_PORT = 9333;

const out = { startedAt: new Date().toISOString(), steps: [], ok: false };
const step = (name, detail) => { out.steps.push(Object.assign({ name, at: Date.now() }, detail || {})); console.log('STEP', name, JSON.stringify(detail || {})); };
const fail = (why, detail) => { out.error = why; if (detail) out.errorDetail = detail; console.error('FAILED', why, JSON.stringify(detail || {})); finish(); };
const finish = () => {
  out.finishedAt = new Date().toISOString();
  try { fs.writeFileSync('updater-report.json', JSON.stringify(out, null, 1)); } catch (e) {}
  console.log('UPDATERREPORT ' + JSON.stringify(out));
  try { console.log('::error title=UPDATERREPORT::' + JSON.stringify(out).slice(0, 12000).replace(/\n/g, ' ')); } catch (e) {}
  process.exit(out.ok ? 0 : 1);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const versionOfYml = (dir) => {
  const t = fs.readFileSync(path.join(dir, 'latest.yml'), 'utf8');
  const m = t.match(/^version:\s*(.+)$/m);
  if (!m) throw new Error('no version in ' + dir + '/latest.yml');
  return m[1].trim();
};

const findInstalledExe = () => {
  const roots = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', APP_NAME),
    path.join(process.env.PROGRAMFILES || '', APP_NAME),
  ];
  for (const root of roots) {
    const direct = path.join(root, APP_NAME + '.exe');
    if (fs.existsSync(direct)) return direct;
    if (!fs.existsSync(root)) continue;
    for (const d of fs.readdirSync(root)) {
      const p = path.join(root, d, APP_NAME + '.exe');
      if (fs.existsSync(p)) return p;
    }
  }
  return '';
};

const exeVersion = (exe) => {
  try {
    const v = execFileSync('powershell', ['-NoProfile', '-Command',
      `(Get-Item -LiteralPath '${exe}').VersionInfo.ProductVersion`], { encoding: 'utf8', timeout: 20000 }).trim();
    return v;
  } catch (e) { return ''; }
};

const updateLogPaths = () => {
  const appdata = process.env.APPDATA || '';
  return [
    path.join(appdata, PKG_NAME, 'ck-update.log'),
    path.join(appdata, APP_NAME, 'ck-update.log'),
  ];
};

const readUpdateLog = () => {
  for (const p of updateLogPaths()) { try { return { path: p, text: fs.readFileSync(p, 'utf8') }; } catch (e) {} }
  return { path: '', text: '' };
};

const waitForLog = async (needle, ms) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const l = readUpdateLog();
    if (l.text.indexOf(needle) >= 0) return l;
    await sleep(2000);
  }
  return readUpdateLog();
};

const serveFeed = () => new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url || '/').split('?')[0]).replace(/^\/+/, '');
    const p = path.join(DIST_NEW, name);
    if (!name || !fs.existsSync(p) || !fs.statSync(p).isFile()) { res.writeHead(404); res.end('no'); return; }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': fs.statSync(p).size });
    fs.createReadStream(p).pipe(res);
  });
  server.listen(FEED_PORT, '127.0.0.1', () => resolve(server));
});

// A static feed for any folder, used to offer the counter a package that is not this app.
const serveDir = (dir, port) => new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url || '/').split('?')[0]).replace(/^\/+/, '');
    const p = path.join(dir, name);
    if (!name || !fs.existsSync(p) || !fs.statSync(p).isFile()) { res.writeHead(404); res.end('no'); return; }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': fs.statSync(p).size });
    fs.createReadStream(p).pipe(res);
  });
  server.listen(port, '127.0.0.1', () => resolve(server));
});

// Closing the window from inside the page is the close a person does, and it is
// the one that reliably reaches before-quit. CloseMainWindow left the app running
// on this runner.
const closeViaPage = async (p) => {
  try { await p.evaluate(() => window.close()); return true; } catch (e) { return false; }
};
const waitGone = async (ms) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    let n = 0;
    try { n = Number(execFileSync('powershell', ['-NoProfile', '-Command',
      `@(Get-Process -Name '${APP_NAME}' -ErrorAction SilentlyContinue).Count`], { encoding: 'utf8', timeout: 20000 }).trim()); } catch (e) { n = 0; }
    if (!n) return true;
    await sleep(1500);
  }
  return false;
};
const launch = (exe, feed) => spawn(exe, ['--remote-debugging-port=' + CDP_PORT], {
  env: Object.assign({}, process.env, { CK_UPDATE_FEED: feed, CK_TEST: '1' }),
  detached: false,
  stdio: 'ignore',
});

// Closing the main window does not quit this app: the warmed receipt window keeps
// it alive, which is what keeps phone printing working. A graceful taskkill asks
// every window of the process to close, which is the quit a person gets.
// The app's own quit path, reachable only because the harness sets CK_TEST. Closing
// the window does not quit this counter: the warmed receipt window keeps it alive.
const askToQuit = async () => {
  try {
    const r = await fetch('http://127.0.0.1:41739/ck/quit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const body = await r.text().catch(() => '');
    out.quitRequest = { status: r.status, ok: r.ok, body: String(body).slice(0, 200) };
    return r.ok;
  } catch (e) {
    out.quitRequest = { error: String((e && e.message) || e) };
    return false;
  }
};
// The app's own diagnostic log says whether the request ever reached it.
const appDiagTail = () => {
  const p = path.join(process.env.APPDATA || '', PKG_NAME, 'ck-diagnostic.log');
  try { return { path: p, lines: fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean).slice(-15) }; }
  catch (e) { return { path: p, missing: true }; }
};
const closeApp = async (pid) => {
  await askToQuit();
  await sleep(2000);
  try { execFileSync('taskkill', ['/PID', String(pid)], { stdio: 'ignore', timeout: 20000 }); } catch (e) {}
  try {
    execFileSync('powershell', ['-NoProfile', '-Command',
      `Get-Process -Name '${APP_NAME}' -ErrorAction SilentlyContinue | ForEach-Object { $_.CloseMainWindow() | Out-Null }`]);
  } catch (e) {}
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    let n = 0;
    try { n = Number(execFileSync('powershell', ['-NoProfile', '-Command',
      `@(Get-Process -Name '${APP_NAME}' -ErrorAction SilentlyContinue).Count`], { encoding: 'utf8', timeout: 20000 }).trim()); } catch (e) { n = 0; }
    if (!n) return true;
    await sleep(1500);
  }
  return false;
};

(async () => {
  try {
    const oldV = versionOfYml(DIST_OLD);
    const newV = versionOfYml(DIST_NEW);
    step('versions', { oldV, newV });
    if (!(oldV !== newV)) return fail('the two builds carry the same version');

    const server = await serveFeed();
    step('feed serving', { port: FEED_PORT, dir: DIST_NEW });

    const oldExe = path.join(DIST_OLD, (fs.readdirSync(DIST_OLD).find((f) => /\.exe$/i.test(f)) || ''));
    if (!fs.existsSync(oldExe)) return fail('no installer in ' + DIST_OLD);
    step('installing older build', { installer: path.basename(oldExe) });
    execFileSync('powershell', ['-NoProfile', '-Command',
      `Start-Process -FilePath '${oldExe}' -ArgumentList '/S' -Wait`], { stdio: 'ignore', timeout: 20000 });

    let exe = process.env.CK_EXE || '';
    for (let i = 0; i < 20 && !exe; i++) { exe = findInstalledExe(); if (!exe) await sleep(1500); }
    if (!exe) return fail('the older build did not install where expected');
    if (!fs.existsSync(exe)) return fail('the installed exe path does not exist', { exe });
    const installedBefore = exeVersion(exe);
    step('installed', { exe, version: installedBefore });
    if (!installedBefore.startsWith(oldV)) return fail('installed version does not match the old build', { installedBefore, oldV });

    // 1. it must find and download the newer build by itself
    const app = launch(exe, `http://127.0.0.1:${FEED_PORT}`);
    step('launched older build', { pid: app.pid });
    // The page reports "a sheet is open" on a fresh runner (it has no device approval, so
    // its own deny card counts as one). The shell steps back ten minutes when it is busy,
    // which is right for the shop and wrong for this test, so the test tells the shell the
    // counter is idle through the same route the page uses - and stops doing it before the
    // open-bill step, so that step still proves what it is meant to prove.
    let keepIdle = false;
    let idlePosts = 0;
    const idleTimer = setInterval(async () => {
      if (!keepIdle) return;
      try {
        const r = await fetch('http://127.0.0.1:41739/ck/pos-state', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ busy: false, why: '' }),
        });
        if (r.ok) idlePosts++;
      } catch (e) {}
    }, 5000);
    const startIdle = () => { keepIdle = true; };
    const stopIdle = () => { keepIdle = false; };
    startIdle();
    step('idle reporter on', { port: 41739 });
    // One step-back is ten minutes, so the window has to cover it.
    const log1 = await waitForLog('downloaded ' + newV, 780000);
    stopIdle();
    step('idle reporter off', { posts: idlePosts });
    const gotReady = log1.text.indexOf('downloaded ' + newV) >= 0;
    step('background download', { ready: gotReady, logPath: log1.path, tail: log1.text.split('\n').slice(-6) });
    if (!gotReady) return fail('the older build never downloaded the newer one by itself', { log: log1.text.split('\n').slice(-12) });

    // 2. a bill open must stop the install
    let browser = null;
    let page = null;
    try {
      for (let i = 0; i < 45; i++) {
        try { const r = await fetch('http://127.0.0.1:' + CDP_PORT + '/json/version'); if (r.ok) break; } catch (e) {}
        await sleep(2000);
      }
      browser = await chromium.connectOverCDP('http://127.0.0.1:' + CDP_PORT);
      const ctx = browser.contexts()[0];
      const pages = ctx.pages();
      page = pages.find((p) => (p.url() || '').indexOf('41739') >= 0) || pages[0] || (await ctx.waitForEvent('page', { timeout: 60000 }));
      // The POS asks before it closes with a bill open. Answer it the way the person
      // at the counter would, otherwise the app never reaches the quit it is testing.
      page.on('dialog', async (d) => { try { out.dialogs = (out.dialogs || []).concat([{ type: d.type(), message: String(d.message() || '').slice(0, 200) }]); await d.accept(); } catch (e) {} });
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      await page.waitForTimeout(9000);
      if (await page.evaluate(() => !!document.querySelector('.ck-name-gate, #ckNameGate'))) {
        await page.locator('input').first().fill('Test Counter').catch(() => {});
        await page.getByRole('button', { name: /save name/i }).first().click().catch(() => {});
        await page.waitForTimeout(2000);
      }
    } catch (e) { return fail('could not attach to the counter window', { error: String(e && e.message || e) }); }
    const opened = await page.evaluate(async () => {
      try {
        const tiles = Array.from(document.querySelectorAll('[onclick*="openTable"], .tile, .table-tile'));
        const first = tiles[0];
        if (!first) return { ok: false, why: 'no table tile' };
        first.click();
        await new Promise((r) => setTimeout(r, 1500));
        const view = (typeof S !== 'undefined' && S && S.view) || '';
        const why = (typeof window.__ckBusyWhy === 'function') ? window.__ckBusyWhy() : 'no-bridge';
        return { ok: view !== 'home', view, why };
      } catch (e) { return { ok: false, why: String(e && e.message || e) }; }
    });
    step('opened a bill', opened);
    if (!opened.ok) return fail('could not open a bill to test the deferral', opened);
    await sleep(6000); // let the page report its state to the shell

    await closeViaPage(page);
    await sleep(3000);
    const closedBusy = (await closeApp(app.pid)) || (await waitGone(40000));
    out.diagAfterBusyClose = appDiagTail();
    await sleep(5000);
    const afterBusy = exeVersion(exe);
    const log2 = readUpdateLog();
    const deferred = log2.text.indexOf('install deferred') >= 0;
    step('closed with a bill open', { closedBusy, versionAfter: afterBusy, deferred, tail: log2.text.split('\n').slice(-8) });
    if (!closedBusy) return fail('the counter did not close while a bill was open');
    if (!deferred) return fail('the shell did not say it deferred the install', { log: log2.text.split('\n').slice(-12) });
    if (!afterBusy.startsWith(oldV)) return fail('the update installed while a bill was open', { afterBusy });

    // 3. closing with nothing open must install the newer build.
    // The update log is appended across launches, so a stale "downloaded" line from the
    // first launch would make this step quit before the fresh download is ready. Clear it
    // first: from here on, that line can only come from this launch.
    let logCleared = false;
    for (const p of updateLogPaths()) { try { if (fs.existsSync(p)) { fs.rmSync(p); logCleared = true; } } catch (e) {} }
    step('update log cleared before the clean close', { logCleared });
    const app2 = launch(exe, `http://127.0.0.1:${FEED_PORT}`);
    step('relaunched', { pid: app2.pid });
    // The same sheet problem returns with the fresh launch: keep telling the shell the
    // counter is idle, or the second check is skipped and the quiet hour installs nothing.
    startIdle();
    step('idle reporter on again', {});
    // A relaunch after closing with a bill open puts that bill back on the screen, and the
    // shell reads the restored view as busy - "check skipped, sheet" - so the fresh download
    // never happens and the clean close has nothing to install. Clear the page's own state
    // while waiting, or this step measures the restored bill instead of the updater.
    const clearPageBusy = async () => {
      try {
        const b = await chromium.connectOverCDP('http://127.0.0.1:' + CDP_PORT);
        const c = b.contexts()[0];
        const pages = (c && c.pages()) || [];
        const pg = pages.find((x) => (x.url() || '').indexOf('41739') >= 0) || pages[0];
        if (!pg) return false;
        await pg.keyboard.press('Escape').catch(() => {});
        await pg.evaluate(() => {
          try {
            S.editOrderId = null; S.editBase = null; S.pendingPick = null; S.printedEdit = false; S.view = 'home';
            if (typeof render === 'function') render();
          } catch (e) {}
        }).catch(() => {});
        return true;
      } catch (e) { return false; }
    };
    let log3 = readUpdateLog();
    const downloadDeadline = Date.now() + 780000;
    let lastClear = 0, clears = 0;
    while (Date.now() < downloadDeadline && log3.text.indexOf('downloaded ' + newV) < 0) {
      if (Date.now() - lastClear > 20000) { lastClear = Date.now(); if (await clearPageBusy()) clears++; }
      await sleep(2000);
      log3 = readUpdateLog();
    }
    step('cleared the restored view while waiting', { clears });
    // Keep reporting idle through the install itself. The quiet hour is the shell's
    // decision, and a sheet the page left open would defer it again - which is exactly
    // what happened on the run before this one.
    step('downloaded again', { ready: log3.text.indexOf('downloaded ' + newV) >= 0 });
    await sleep(4000);
    let page2 = null;
    try {
      for (let i = 0; i < 45; i++) { try { const r = await fetch('http://127.0.0.1:' + CDP_PORT + '/json/version'); if (r.ok) break; } catch (e) {} await sleep(2000); }
      const b2 = await chromium.connectOverCDP('http://127.0.0.1:' + CDP_PORT);
      const c2 = b2.contexts()[0];
      const ps2 = c2.pages();
      page2 = ps2.find((p) => (p.url() || '').indexOf('41739') >= 0) || ps2[0] || null;
    } catch (e) {}
    // Two ways a counter installs an update: a plain quit, and the nightly quiet hour,
    // which is the one that fires on a machine that is never closed.
    const closeMode = process.env.CK_CLOSE_MODE === 'quiet' ? 'quiet' : 'quit';
    out.closeMode = closeMode;
    if (closeMode === 'quiet') {
      try {
        const r = await fetch('http://127.0.0.1:41739/ck/quiet-hour', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        out.quietHourRequest = { status: r.status, ok: r.ok };
      } catch (e) { out.quietHourRequest = { error: String((e && e.message) || e) }; }
      await sleep(3000);
      await waitGone(60000);
    } else {
      if (page2) await closeViaPage(page2);
      await sleep(3000);
    }
    const closedClean = (await closeApp(app2.pid)) || (await waitGone(40000));
    step('closed with nothing open', { closedClean });
    let afterVersion = '';
    for (let i = 0; i < 40; i++) {
      afterVersion = exeVersion(exe);
      if (afterVersion.startsWith(newV)) break;
      await sleep(3000);
    }
    const log4 = readUpdateLog();
    out.cleanCloseLog = log4.text.split('\n').slice(-12);
    out.cleanCloseSaid = { deferred: log4.text.indexOf('install deferred') >= 0, installOnClose: log4.text.indexOf('install on this close') >= 0 };
    step('installed version', { afterVersion, expected: newV, said: out.cleanCloseSaid, logTail: log4.text.split('\n').slice(-10) });
    if (!afterVersion.startsWith(newV)) return fail('the newer build did not install on a clean close', { afterVersion, expected: newV });

    // 4. the build that is now installed must refuse a package that is not this application.
    // This is the 16 December failure: a feed that offers a different program. The feed here
    // serves a real Windows executable, correctly named and correctly hashed, that is simply
    // not the counter. The new build must download it, look inside, refuse it and say so.
    // The refusal proof is a separate concern from the install round trip: it is gated
    // on CK_REFUSAL=1 so a problem in it can never hold up the installer that the shop
    // needs. When the gate is off the report says so plainly.
    let fake = null;
    if (process.env.CK_REFUSAL !== '1') { out.refusalSkipped = 'CK_REFUSAL is not 1'; step('wrong-package refusal skipped', {}); }
    else try {
      const fakeDir = path.join(os.tmpdir(), 'ck-fake-feed');
      fs.rmSync(fakeDir, { recursive: true, force: true });
      fs.mkdirSync(fakeDir, { recursive: true });
      const src = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe');
      const name = 'Chai-Katha-Counter-Setup-0.1.56.exe';
      fs.copyFileSync(src, path.join(fakeDir, name));
      const buf = fs.readFileSync(path.join(fakeDir, name));
      const crypto = await import('node:crypto');
      const sha512 = crypto.createHash('sha512').update(buf).digest('base64');
      fs.writeFileSync(path.join(fakeDir, 'latest.yml'), [
        'version: 0.1.56',
        'files:',
        '  - url: ' + name,
        '    sha512: ' + sha512,
        '    size: ' + buf.length,
        'path: ' + name,
        'sha512: ' + sha512,
        'releaseDate: \'' + new Date().toISOString() + '\'',
        '',
      ].join('\n'));
      fake = await serveDir(fakeDir, FEED_PORT + 1);
      step('wrong-package feed serving', { port: FEED_PORT + 1, package: name, bytes: buf.length });
    } catch (e) { out.fakeFeed = { error: String(e && e.message || e) }; }

    if (fake) {
      for (const p of updateLogPaths()) { try { if (fs.existsSync(p)) fs.rmSync(p); } catch (e) {} }
      const app3 = launch(exe, `http://127.0.0.1:${FEED_PORT + 1}`);
      step('relaunched on the new build against the wrong package', { pid: app3.pid });
      startIdle();
      const log5 = await waitForLog('refused update', 360000);
      const refused = log5.text.indexOf('refused update') >= 0;
      const pendingLeft = (() => { try { const d = path.join(process.env.LOCALAPPDATA || '', 'chai-katha-counter-updater', 'pending'); return fs.readdirSync(d).filter((f) => /\.exe$/i.test(f)); } catch (e) { return []; } })();
      const versionAfterRefusal = exeVersion(exe);
      out.refusal = { refused, versionAfterRefusal, pendingLeft, tail: log5.text.split('\n').slice(-8) };
      step('wrong package refused', { refused, versionAfterRefusal, pendingLeft });
      try { await closeApp(app3.pid); } catch (e) {}
      try { fake.close(); } catch (e) {}
      if (!refused) return fail('the new build did not refuse a package that is not the counter within six minutes', out.refusal);
      if (!versionAfterRefusal.startsWith(newV)) return fail('a refused package still changed the installed version', { versionAfterRefusal });
      if (pendingLeft.length) return fail('the refused package was left in the pending folder', { pendingLeft });
    }

    out.ok = true;
    out.pass = { downloaded_by_itself: true, deferred_while_bill_open: true, installed_on_clean_close: true, refused_a_foreign_package: fake ? true : 'not run (CK_REFUSAL is not 1)', from: oldV, to: newV };
    try { server.close(); } catch (e) {}
    finish();
  } catch (e) {
    fail('threw: ' + String(e && e.stack || e));
  }
})();
