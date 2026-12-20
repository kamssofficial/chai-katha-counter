// The two-sided startup, measured: the packaged page boots on its own, and the live copy
// is refreshed over it only while the counter is genuinely idle.
//
// Runs on a Windows runner against the installed candidate. The live origin is replaced by
// a local feed (CK_LIVE_BASE) that serves the packaged page itself with its version raised
// by one, so the shipped refresh path runs end to end and the version the counter must end
// up reporting is known exactly. The page itself stays offline (a dead proxy), which is the
// shop with no internet.
//
// Four cells, and the last two are there to show the first two can fail:
//   startup_refresh_happens_when_idle             idle + higher feed  -> the counter reports the feed version
//   refresh_waits_for_an_open_bill                bill open           -> no refresh; bill closed -> refresh
//   zero_threshold_still_refuses_with_bill_open   CK_IDLE_SEC=0, bill open -> still no refresh, then refresh after close
//   equal_version_does_not_refresh                feed version equal  -> the idle cell must come out false
//
// Env:
//   CK_EXE        the installed counter exe
//   CK_PROFILE    root folder for the four profiles (one per launch)
//   CK_FEED_PORT  port for the local feed, default 41881
//   CK_IDLE_SEC_TEST  idle threshold in seconds for the idle runs, default 6
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const EXE = process.env.CK_EXE;
const PROFILE_ROOT = process.env.CK_PROFILE || path.join(process.env.RUNNER_TEMP || '.', 'ck-startup');
const FEED_PORT = Number(process.env.CK_FEED_PORT || 41881);
const IDLE = Number(process.env.CK_IDLE_SEC_TEST || 6);
const SHELL_BASE = 'http://127.0.0.1:41739';
const OPEN_BILL_WAIT = 90000;    // longer than the shell's 60s watcher tick
const CLOSED_WAIT = 150000;      // watcher tick + download + reload
const IDLE_WAIT = 150000;

// The files the shell downloads for a live copy. Kept identical to CK_SITE_FILES in the
// shell: a mismatch shows up as an HTTP error in the refresh, never as a silent pass.
const SITE_FILES = ['app.css', 'app.js', 'chai-logo-145.png', 'chai-mark-256.png', 'fonts.css',
  'fonts/fraunces-latin.woff2', 'fonts/inter-latin-ext.woff2', 'fonts/inter-latin.woff2', 'icon.png',
  'index.html', 'manifest.webmanifest', 'menu-bhel-puri.webp', 'menu-chicken-burger.webp',
  'menu-dahi-papadi-chaat.webp', 'menu-dahi-puri.webp', 'menu-dynamite-momos.webp', 'menu-green-apple.webp',
  'menu-kadak-chai.webp', 'menu-pacha-manga.webp', 'menu-pani-puri.webp', 'menu-papaya.webp',
  'menu-peri-peri-momos.webp', 'menu-pineapple-mint.webp', 'menu-watermelon.webp', 'qr.js',
  'supabase.min.js', 'sw.js', 'version.json'];

// The shell's own idle test, copied so a refusal can be explained. Diagnostic only: the
// verdict below never reads it.
const SAFE_JS = `(async()=>{try{
      if(S.view!=='home'||S.editOrderId||S.pendingPick||S.printedEdit)return 'busy-view';
      if(Object.values(S.cart||{}).some(x=>x.qty>0))return 'busy-cart';
      if((document.getElementById('homeQuickIn')?.value||'').trim())return 'busy-typing';
      if(stationBusy||stationQueue.length||missedJobs.length||pendingPrints||orderActionBusy||syncFlushPromise||syncQueue.length)return 'busy-work';
      if(Object.values(draftStore().items||{}).some(d=>!ckDeletedDraft(d)&&(d.pendingPick||Object.values(d.cart||{}).some(x=>x.qty>0))))return 'busy-draft';
      if((await ckCounterPending()).length)return 'busy-counterjobs';
      if(!persistDraft())return 'busy-persist';
      return 'idle';}catch(e){return 'err'}})()`;

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { startedAt: new Date().toISOString(), runs: [], pass: {}, fatal: null };

const emit = (why) => {
  if (why) report.fatal = String((why && why.stack) || why).split('\n').slice(0, 6).join(' | ');
  report.finishedAt = new Date().toISOString();
  try { fs.writeFileSync('startup-refresh-report.json', JSON.stringify(report, null, 1)); } catch (e) {}
  const ordered = { pass: report.pass, runs: report.runs, fatal: report.fatal };
  console.log('STARTUPREFRESH ' + JSON.stringify(ordered));
  try { console.log('::error title=STARTUPREFRESH::' + JSON.stringify(ordered).slice(0, 14000).replace(/\n/g, ' ')); } catch (e) {}
  const bad = Object.keys(report.pass).filter((k) => !report.pass[k]);
  console.log(bad.length ? 'STARTUP GATE FAILED: ' + bad.join(', ') : 'STARTUP GATE PASSED');
  process.exit(report.fatal || bad.length ? 1 : 0);
};
process.on('uncaughtException', (e) => emit('uncaught: ' + String((e && e.stack) || e)));
process.on('unhandledRejection', (e) => emit('unhandled rejection: ' + String((e && e.stack) || e)));

if (!EXE || !fs.existsSync(EXE)) emit('no counter exe at CK_EXE=' + EXE);

// ---------------------------------------------------------------- the feed

const feed = { dir: '', ready: false };
const server = http.createServer((req, res) => {
  if (!feed.ready) { res.writeHead(503, { 'cache-control': 'no-store' }); res.end('feed not ready'); return; }
  const rel = decodeURIComponent(String(req.url || '/').split('?')[0]).replace(/^\/+/, '') || 'index.html';
  const file = path.join(feed.dir, rel);
  if (!path.resolve(file).startsWith(path.resolve(feed.dir))) { res.writeHead(403); res.end('no'); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'cache-control': 'no-store' }); res.end('no'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(buf);
  });
});

const httpGet = (url, timeoutMs) => new Promise((resolve, reject) => {
  const req = http.get(url, { timeout: timeoutMs || 15000 }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
  });
  req.on('error', reject);
  req.on('timeout', () => req.destroy(new Error('timeout ' + url)));
});

// The version the shell is serving right now, from the shell's own server.
const shellVersion = async () => {
  const r = await httpGet(SHELL_BASE + '/version.json?ck=' + Date.now());
  if (r.status !== 200) throw new Error('shell version.json HTTP ' + r.status);
  return String(JSON.parse(r.body.toString('utf8')).version || '');
};

const waitShell = async () => {
  for (let i = 0; i < 60; i++) {
    try { const v = await shellVersion(); if (v) return v; } catch (e) {}
    await sleep(1000);
  }
  throw new Error('the shell server did not answer on ' + SHELL_BASE);
};

// Copy the page the shell is serving into a feed folder: the feed is the packaged page,
// byte for byte, so the refresh is measured against something the shop actually has.
const fetchSite = async (dir) => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const got = [];
  for (const rel of SITE_FILES) {
    const r = await httpGet(SHELL_BASE + '/' + rel.split('/').map(encodeURIComponent).join('/'));
    if (r.status !== 200) throw new Error('packaged ' + rel + ' HTTP ' + r.status);
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, r.body);
    got.push(rel);
  }
  return { files: got.length, version: String(JSON.parse(fs.readFileSync(path.join(dir, 'version.json'), 'utf8')).version || '') };
};

// Raise the feed's version the same way a real page release does: version.json and the
// APP_VERSION the page carries must agree, or the shell rejects the download as a mismatch.
const bump = (dir, toVersion) => {
  const vj = path.join(dir, 'version.json');
  const v = JSON.parse(fs.readFileSync(vj, 'utf8'));
  v.version = String(toVersion);
  fs.writeFileSync(vj, JSON.stringify(v));
  const aj = path.join(dir, 'app.js');
  const js = fs.readFileSync(aj, 'utf8');
  const m = js.match(/APP_VERSION\s*=\s*['"]?(\d+)/);
  if (!m) throw new Error('the feed app.js has no APP_VERSION to raise');
  fs.writeFileSync(aj, js.replace(/(APP_VERSION\s*=\s*['"]?)(\d+)/, (all, head) => head + String(toVersion)));
  const back = fs.readFileSync(aj, 'utf8').match(/APP_VERSION\s*=\s*['"]?(\d+)/);
  if (!back || back[1] !== String(toVersion)) throw new Error('the feed app.js did not take the new version');
  return { from: m[1], to: String(toVersion) };
};

// ---------------------------------------------------------------- the app

const portFree = async () => {
  for (let i = 0; i < 30; i++) {
    try { await httpGet(SHELL_BASE + '/version.json'); }
    catch (e) { if (String(e && e.message).includes('ECONNREFUSED')) return true; }
    await sleep(1000);
  }
  return false;
};

const launch = async (name, env) => {
  const profile = path.join(PROFILE_ROOT, name);
  fs.rmSync(profile, { recursive: true, force: true });
  fs.mkdirSync(profile, { recursive: true });
  await portFree();
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${profile}`, '--no-sandbox', '--proxy-server=127.0.0.1:9'],
    env: Object.assign({}, process.env, { CK_LIVE_BASE: `http://127.0.0.1:${FEED_PORT}/` }, env || {}),
    timeout: 120000,
  });
  const page = await app.firstWindow({ timeout: 120000 });
  page.setDefaultTimeout(20000);
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(9000);
  try {
    if (await page.evaluate(() => !!document.querySelector('.ck-name-gate, #ckNameGate'))) {
      await page.locator('input').first().fill('Test Counter').catch(() => {});
      await page.getByRole('button', { name: /save name/i }).first().click().catch(() => {});
      await page.waitForTimeout(1500);
    }
  } catch (e) {}
  return { app, page, profile };
};

const seedShop = (page) => page.evaluate(() => {
  try {
    if (typeof S === 'undefined' || !S) return 'no state';
    S.settings = Object.assign({}, S.settings || {}, { shopCode: 'TEST', shopName: 'Chai Katha',
      shopAddress: 'Near KSRTC Bus Stand Nayaks Road Kasaragod', waiters: ['Test Counter'] });
    S.menu = [{ id: 'm1', name: 'Kadak Chai', price: 15 }];
    S.orders = [];
    S.cart = {};
    S.kotPrint = false;
    S.view = 'home';
    S.editOrderId = null;
    S.editBase = null;
    S.pendingPick = null;
    S.printedEdit = null;
    if (typeof render === 'function') render();
    return 'ok';
  } catch (e) { return String((e && e.message) || e); }
});

const pageVersion = async (page) => {
  try { return await page.evaluate(() => { try { return String(APP_VERSION); } catch (e) { return ''; } }); }
  catch (e) { return ''; }
};

const pageState = async (page) => {
  try {
    return await page.evaluate(`(async () => {
      const why = (typeof window.__ckBusyWhy === 'function') ? String(window.__ckBusyWhy() || '') : 'no-bridge';
      let safe = '';
      try { safe = String(await ${SAFE_JS}); } catch (e) { safe = 'eval-failed: ' + String((e && e.message) || e); }
      let cart = -1;
      try { cart = Object.values(S.cart || {}).reduce((n, x) => n + ((x && x.qty) || 0), 0); } catch (e) {}
      let view = '';
      try { view = String(S.view); } catch (e) {}
      return { why: why, safe: safe, cart: cart, view: view };
    })()`);
  } catch (e) { return { err: String((e && e.message) || e) }; }
};

const openBill = async (page) => {
  await page.evaluate(() => { openTable('D1'); });
  await page.waitForTimeout(500);
  await page.evaluate(() => { chgQty('m1', 1); });
  await page.waitForTimeout(2000);
  return pageState(page);
};

const closeBill = async (page) => {
  const cleared = await page.evaluate(() => {
    try {
      S.view = 'home'; S.cart = {}; S.editOrderId = null; S.editBase = null;
      S.pendingPick = null; S.printedEdit = null; S.menuSearch = ''; S.orderType = null;
      if (typeof closeSheet === 'function') closeSheet();
      if (typeof render === 'function') render();
      return 'ok';
    } catch (e) { return String((e && e.message) || e); }
  });
  // The page reports its state every four seconds; give it one full round to say idle.
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(2000);
    const st = await pageState(page);
    if (st && st.why === '' && st.safe === 'idle') return Object.assign({ cleared: cleared }, st);
  }
  return Object.assign({ cleared: cleared }, await pageState(page));
};

const diag = (profile) => {
  try { return fs.readFileSync(path.join(profile, 'ck-diagnostic.log'), 'utf8').split(/\r?\n/).filter(Boolean); }
  catch (e) { return []; }
};
const refreshLines = (profile) => diag(profile).filter((l) => /live page refreshed and activated version=/.test(l));
const diagTail = (profile, n) => diag(profile).slice(-(n || 12));

// Poll until fn() says done, so a reload mid-poll is not mistaken for an answer.
const poll = async (ms, fn) => {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < ms) {
    try { last = await fn(); if (last && last.done) return last; } catch (e) { last = { err: String((e && e.message) || e) }; }
    await sleep(4000);
  }
  return last || {};
};

// The idle cell, used by run A and, unchanged, by the negative run D. It is the same
// function both times on purpose: if it cannot come out false, it proves nothing.
const idleCell = (run, feedVersion) => !!(run.refreshLine && run.versionAfter === feedVersion && run.servedAfter === feedVersion);

// ---------------------------------------------------------------- the runs

const run = async () => {
  if (!fs.existsSync(PROFILE_ROOT)) fs.mkdirSync(PROFILE_ROOT, { recursive: true });
  await new Promise((resolve, reject) => server.listen(FEED_PORT, '127.0.0.1', resolve).on('error', reject));
  const feedHigh = path.join(PROFILE_ROOT, 'feed-high');
  const feedEqual = path.join(PROFILE_ROOT, 'feed-equal');

  // ---- run A: idle, higher feed. Also the run that copies the packaged page into a feed.
  const a = await launch('idle', { CK_IDLE_SEC: String(IDLE) });
  const packaged = await waitShell();
  const fetched = await fetchSite(feedHigh);
  const raised = bump(feedHigh, Number(packaged) + 1);
  fs.cpSync(feedHigh, feedEqual, { recursive: true });
  feed.dir = feedHigh;
  feed.ready = true;
  await seedShop(a.page);
  const feedHighVersion = String(Number(packaged) + 1);
  console.log('FEED packaged=' + packaged + ' high=' + feedHighVersion + ' files=' + fetched.files);
  const aBefore = await pageState(a.page);
  const aVersionBefore = await pageVersion(a.page);
  const aPoll = await poll(IDLE_WAIT, async () => {
    const v = await pageVersion(a.page);
    const line = refreshLines(a.profile).pop() || '';
    return { done: !!(line && line.includes('version=' + feedHighVersion)), version: v, line: line };
  });
  await a.page.waitForTimeout(4000);
  const aRun = {
    name: 'idle-higher-feed', packaged: packaged, feed: feedHighVersion, thresholdSec: IDLE,
    stateBefore: aBefore, versionBefore: aVersionBefore,
    refreshLine: refreshLines(a.profile).pop() || '', versionAfter: await pageVersion(a.page),
    servedAfter: await shellVersion().catch((e) => 'shell: ' + String(e && e.message)),
    poll: aPoll, diag: diagTail(a.profile, 10),
  };
  report.runs.push(aRun);
  await a.app.close().catch(() => {});

  // ---- run B: a bill open holds the refresh, closing it releases it.
  const b = await launch('bill', { CK_IDLE_SEC: String(IDLE) });
  await waitShell();
  await seedShop(b.page);
  const bOpen = await openBill(b.page);
  const bSeen = await poll(OPEN_BILL_WAIT, async () => {
    const line = refreshLines(b.profile).pop() || '';
    return { done: !!line, line: line };
  });
  const bRun = {
    name: 'bill-open-then-closed', packaged: packaged, feed: feedHighVersion, thresholdSec: IDLE,
    billOpenState: bOpen, refreshedWhileOpen: !!bSeen.line, whileOpenLine: bSeen.line || '',
    versionWhileOpen: await pageVersion(b.page), servedWhileOpen: await shellVersion().catch(() => ''),
  };
  const bClosed = await closeBill(b.page);
  bRun.billClosedState = bClosed;
  const bPoll = await poll(CLOSED_WAIT, async () => {
    const line = refreshLines(b.profile).pop() || '';
    return { done: !!(line && line.includes('version=' + feedHighVersion)), line: line };
  });
  await b.page.waitForTimeout(4000);
  bRun.refreshLine = refreshLines(b.profile).pop() || '';
  bRun.versionAfter = await pageVersion(b.page);
  bRun.servedAfter = await shellVersion().catch(() => '');
  bRun.poll = bPoll;
  bRun.diag = diagTail(b.profile, 10);
  report.runs.push(bRun);
  await b.app.close().catch(() => {});

  // ---- run C: the same, with the idle threshold at zero. Idle is always satisfied, so a
  // refusal here can only come from the bill.
  const c = await launch('zero', { CK_IDLE_SEC: '0' });
  await waitShell();
  await seedShop(c.page);
  const cOpen = await openBill(c.page);
  const cSeen = await poll(OPEN_BILL_WAIT, async () => {
    const line = refreshLines(c.profile).pop() || '';
    return { done: !!line, line: line };
  });
  const cRun = {
    name: 'zero-threshold-bill-open', packaged: packaged, feed: feedHighVersion, thresholdSec: 0,
    billOpenState: cOpen, refreshedWhileOpen: !!cSeen.line, whileOpenLine: cSeen.line || '',
    versionWhileOpen: await pageVersion(c.page),
  };
  const cClosed = await closeBill(c.page);
  cRun.billClosedState = cClosed;
  const cPoll = await poll(CLOSED_WAIT, async () => {
    const line = refreshLines(c.profile).pop() || '';
    return { done: !!(line && line.includes('version=' + feedHighVersion)), line: line };
  });
  await c.page.waitForTimeout(4000);
  cRun.refreshLine = refreshLines(c.profile).pop() || '';
  cRun.versionAfter = await pageVersion(c.page);
  cRun.servedAfter = await shellVersion().catch(() => '');
  cRun.poll = cPoll;
  cRun.diag = diagTail(c.profile, 10);
  report.runs.push(cRun);
  await c.app.close().catch(() => {});

  // ---- run D: the feed is not newer. The idle cell above must come out false here, or it
  // is measuring nothing.
  feed.dir = feedEqual;
  const d = await launch('equal', { CK_IDLE_SEC: String(IDLE) });
  await waitShell();
  await seedShop(d.page);
  const dPoll = await poll(OPEN_BILL_WAIT + 30000, async () => {
    const line = refreshLines(d.profile).pop() || '';
    return { done: !!line, line: line };
  });
  await d.page.waitForTimeout(3000);
  const dRun = {
    name: 'equal-version', packaged: packaged, feed: packaged, thresholdSec: IDLE,
    refreshLine: refreshLines(d.profile).pop() || '', versionAfter: await pageVersion(d.page),
    servedAfter: await shellVersion().catch(() => ''), poll: dPoll, diag: diagTail(d.profile, 10),
  };
  dRun.cellWouldSay = idleCell(dRun, packaged);
  report.runs.push(dRun);
  await d.app.close().catch(() => {});

  report.pass = {
    // The counter reports the feed's version after an idle refresh, and the shell serves it.
    startup_refresh_happens_when_idle: idleCell(aRun, feedHighVersion),
    // A bill open stops the refresh, and closing it lets the refresh through.
    refresh_waits_for_an_open_bill: !bRun.refreshedWhileOpen && !!bRun.refreshLine && bRun.versionAfter === feedHighVersion,
    // With idle always satisfied the bill alone still holds it, and releasing it refreshes.
    zero_threshold_still_refuses_with_bill_open: !cRun.refreshedWhileOpen && !!cRun.refreshLine && cRun.versionAfter === feedHighVersion,
    // The idle cell can fail: with an equal version it does.
    equal_version_does_not_refresh: dRun.cellWouldSay === false,
  };
  report.summary = {
    packagedVersion: packaged, feedVersion: feedHighVersion,
    idleAfter: aRun.versionAfter, billOpenAfter: bRun.versionAfter, zeroAfter: cRun.versionAfter,
    equalAfter: dRun.versionAfter,
    raisedFrom: raised.from, raisedTo: raised.to,
  };
  emit(null);
};

run().catch((e) => emit(e));
