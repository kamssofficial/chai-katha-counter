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
//   equal_version_does_not_refresh                feed version equal  -> the feed is asked, the refresh is refused on the version
//   activation_aborts_when_a_bill_opens           bill opened mid-download -> no activation, old copy still served
//   activation_keeps_the_bill_intact              the bill is still there, on the old copy
//   activation_retries_on_the_next_idle_window    bill closed -> the refresh lands
//
// The shell's own watcher runs on a 60s timer. Each run first gives the timer its chance to
// fire on its own; if nothing happens the test asks the shell for the reason (the real
// powerMonitor idle seconds, whether the page reported its busy state, whether the feed was
// asked for anything) and then calls the shell's own __ckIdleWatch hook once, which is the
// same function the timer calls and still has to pass the same idle and busy checks.
//
// Env:
//   CK_EXE        the installed counter exe
//   CK_PROFILE    root folder for the profiles and the feeds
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
const TICK_WAIT = 75000;     // one 60s watcher tick, plus the download and reload
const HOOK_WAIT = 30000;     // after calling the watcher hook directly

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

// What the shell thinks it has, while a bill is open. A refresh under an open bill is the fault
// that broke his counter, so when the guard does not hold the report has to name the broken link:
// the page's own busy reason, whether the page's ckPosState call was accepted, and the shell's
// record of the POS state that the updater's check reads.
const busyProbe = async (app, page) => {
  const out = { page: null, shell: null, shellAfter: null };
  try {
    out.page = await page.evaluate(async () => {
      const o = {};
      try { o.why = (typeof window.__ckBusyWhy === 'function') ? String(window.__ckBusyWhy() || '') : 'no-bridge'; } catch (e) { o.why = 'err'; }
      try { o.ckPosState = typeof window.ckPosState; } catch (e) { o.ckPosState = 'err'; }
      try { o.posResult = await window.ckPosState(true, o.why || 'bill'); } catch (e) { o.posErr = String((e && e.message) || e); }
      return o;
    });
  } catch (e) { out.page = { err: String((e && e.message) || e) }; }
  const readShell = async () => {
    try {
      return await app.evaluate(async () => {
        try { return { pos: JSON.parse(JSON.stringify(globalThis.__ckPosBusy || null)) }; }
        catch (e) { return { err: String((e && e.message) || e) }; }
      });
    } catch (e) { return { err: String((e && e.message) || e) }; }
  };
  out.shell = await readShell();
  await sleep(6000);
  out.shellAfter = await readShell();
  return out;
};
const report = { startedAt: new Date().toISOString(), runs: [], pass: {}, fatal: null };

const emit = (why) => {
  if (why) report.fatal = String((why && why.stack) || why).split('\n').slice(0, 6).join(' | ');
  report.finishedAt = new Date().toISOString();
  try { fs.writeFileSync('startup-refresh-report.json', JSON.stringify(report, null, 1)); } catch (e) {}
  // Only what a person needs to judge a run, so the annotation is never cut off before the
  // last cell. The full report, with every feed request and the log tails, is in the file.
  const slim = report.runs.map((r) => ({
    name: r.name, packaged: r.packaged, feed: r.feed, thresholdSec: r.thresholdSec,
    versionBefore: r.versionBefore, versionAfter: r.versionAfter, servedAfter: r.servedAfter,
    refreshLine: r.refreshLine, timerDone: !!(r.timer && r.timer.done),
    hook: r.hook || null, hits: r.hits, hitsWhileOpen: r.hitsWhileOpen,
    refreshedWhileOpen: r.refreshedWhileOpen, equalRefusedWithEvidence: r.equalRefusedWithEvidence,
    idleSeconds: r.shell && r.shell.idleSeconds, busy: r.shell && r.shell.busy,
    originLine: r.originLine, failures: (r.failures || []).slice(-3),
    abort: r.abort || null, retry: r.retry ? { refreshLine: r.retry.refreshLine, hits: r.retry.hits, timerDone: !!(r.retry.timer && r.retry.timer.done), hook: r.retry.hook || null } : null,
    siteVersionsAfter: r.siteVersionsAfter || null,
  }));
  const ordered = { pass: report.pass, summary: report.summary || null, runs: slim, fatal: report.fatal };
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

const feed = { dir: '', ready: false, hits: 0, asked: [], delayMs: 0 };
const server = http.createServer(async (req, res) => {
  const rel = decodeURIComponent(String(req.url || '/').split('?')[0]).replace(/^\/+/, '') || 'index.html';
  if (!feed.ready) { res.writeHead(503, { 'cache-control': 'no-store' }); res.end('feed not ready'); return; }
  feed.hits++;
  if (feed.asked.length < 40 && !feed.asked.includes(rel)) feed.asked.push(rel);
  const file = path.join(feed.dir, rel);
  if (!path.resolve(file).startsWith(path.resolve(feed.dir))) { res.writeHead(403); res.end('no'); return; }
  // A slow feed is how a bill gets opened inside the download, between the shell's idle
  // check before it starts and the checks before it activates what it downloaded.
  if (feed.delayMs) await sleep(feed.delayMs);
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
  for (const rel of SITE_FILES) {
    const r = await httpGet(SHELL_BASE + '/' + rel.split('/').map(encodeURIComponent).join('/'));
    if (r.status !== 200) throw new Error('packaged ' + rel + ' HTTP ' + r.status);
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, r.body);
  }
  return { files: SITE_FILES.length, version: String(JSON.parse(fs.readFileSync(path.join(dir, 'version.json'), 'utf8')).version || '') };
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

// The same launch, without wiping the profile: used for the cold start, where the point is that
// the next launch finds what the last one left on disk.
const launchKeep = async (name, env) => {
  const profile = path.join(PROFILE_ROOT, name);
  fs.mkdirSync(profile, { recursive: true });
  await portFree();
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${profile}`, '--no-sandbox', '--proxy-server=127.0.0.1:9'],
    env: Object.assign({}, process.env, { CK_LIVE_BASE: `http://127.0.0.1:${FEED_PORT}/` }, env || {}),
    timeout: 120000,
  });
  // A relaunch that cannot produce a window is a fault to see, not to wait out: 45 seconds is
  // plenty for this app on a warm profile, and a longer wait only hides which launch stalled.
  const page = await app.firstWindow({ timeout: 45000 });
  page.setDefaultTimeout(20000);
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(9000);
  console.log('LAUNCHED ' + name + ' profile=' + profile);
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
const updateLog = (profile) => {
  try { return fs.readFileSync(path.join(profile, 'ck-update.log'), 'utf8').split(/\r?\n/).filter(Boolean); }
  catch (e) { return []; }
};
const refreshLines = (profile) => diag(profile).filter((l) => /live page refreshed and activated version=/.test(l));
const originLine = (profile) => diag(profile).filter((l) => /idle refresh origin:/.test(l)).pop() || '';
const refreshFailures = (profile) => updateLog(profile).filter((l) => /packaged-page refresh failed|fresh reload/.test(l));
// What the shell has in its own site-versions folder. A staged copy left there after an abort
// would be picked up as the newest page on the next launch, so it is worth recording.
const siteVersions = (profile) => {
  try { return fs.readdirSync(path.join(profile, 'site-versions')); } catch (e) { return []; }
};

// What the shell itself thinks: the real idle seconds, the env it got, and whether the page
// has ever reported its busy state. This is what tells a shell fault from a test fault.
const shellView = async (app) => {
  try {
    return await app.evaluate(({ powerMonitor }) => ({
      idleSeconds: (() => { try { return powerMonitor.getSystemIdleTime(); } catch (e) { return 'err: ' + String((e && e.message) || e); } })(),
      liveBase: process.env.CK_LIVE_BASE || '(unset)',
      idleEnv: process.env.CK_IDLE_SEC === undefined ? '(unset)' : String(process.env.CK_IDLE_SEC),
      busy: globalThis.__ckPosBusy || null,
      hasWatcherHook: typeof globalThis.__ckIdleWatch === 'function',
    }));
  } catch (e) { return { err: String((e && e.message) || e) }; }
};

// The shell's own watcher, the same function its timer calls. Every idle and busy check
// still runs; this only removes the wait for the next 60s tick.
const runWatcherHook = async (app) => {
  try {
    return await app.evaluate(async () => {
      if (typeof globalThis.__ckIdleWatch !== 'function') return { ran: false, why: 'no hook' };
      const t0 = Date.now();
      try { await globalThis.__ckIdleWatch(); return { ran: true, ms: Date.now() - t0 }; }
      catch (e) { return { ran: false, why: String((e && e.message) || e) }; }
    });
  } catch (e) { return { ran: false, why: String((e && e.message) || e) }; }
};

// Poll until the shell records the refresh, so a reload mid-poll is not mistaken for an answer.
const waitRefresh = async (profile, feedVersion, ms) => {
  const t0 = Date.now();
  let last = { line: '' };
  while (Date.now() - t0 < ms) {
    last = { line: refreshLines(profile).pop() || '' };
    if (last.line.includes('version=' + feedVersion)) return Object.assign({ done: true }, last);
    await sleep(3000);
  }
  return Object.assign({ done: false }, last);
};

// The idle cell, used by run A and, unchanged, by the negative run D. It is the same
// function both times on purpose: if it cannot come out false, it proves nothing.
const idleCell = (run, feedVersion) => !!(run.refreshLine && run.versionAfter === feedVersion && run.servedAfter === feedVersion);

// One run of the shell against the feed: give the timer its chance, then, if nothing
// happened, record what the shell saw and call the watcher once by hand.
const drive = async (app, profile, feedVersion, opts) => {
  const hitsBefore = feed.hits;
  const timer = await waitRefresh(profile, feedVersion, opts.waitMs || TICK_WAIT);
  const out = { timer: timer, shell: await shellView(app), hitsBefore: hitsBefore };
  if (!timer.done) {
    out.hook = await runWatcherHook(app);
    out.hookWait = await waitRefresh(profile, feedVersion, HOOK_WAIT);
    out.shellAfterHook = await shellView(app);
  }
  out.hits = feed.hits - hitsBefore;
  out.asked = feed.asked.slice(0, 40);
  out.originLine = originLine(profile);
  out.failures = refreshFailures(profile);
  out.refreshLine = refreshLines(profile).pop() || '';
  return out;
};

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
  // The equal feed is a copy of the packaged page before the version is raised. Copied after
  // the bump it would be a second higher feed, and the equal-version cell would be measuring
  // a refresh instead of a refusal.
  fs.cpSync(feedHigh, feedEqual, { recursive: true });
  const raised = bump(feedHigh, Number(packaged) + 1);
  feed.dir = feedHigh;
  feed.ready = true;
  await seedShop(a.page);
  const feedHighVersion = String(Number(packaged) + 1);
  console.log('FEED packaged=' + packaged + ' high=' + feedHighVersion + ' files=' + fetched.files);
  const aState = await pageState(a.page);
  const aVersionBefore = await pageVersion(a.page);
  const aDrive = await drive(a.app, a.profile, feedHighVersion, { waitMs: TICK_WAIT });
  await a.page.waitForTimeout(3000);
  const aRun = Object.assign({
    name: 'idle-higher-feed', packaged: packaged, feed: feedHighVersion, thresholdSec: IDLE,
    stateBefore: aState, versionBefore: aVersionBefore,
    versionAfter: await pageVersion(a.page), servedAfter: await shellVersion().catch((e) => 'shell: ' + String(e && e.message)),
  }, aDrive);
  report.runs.push(aRun);
  await a.app.close().catch(() => {});

  // ---- run A2: the prune, the cold start it has to survive, and the copies that must not be taken.
  // Wrapped: a cell that throws is a red cell with its reason recorded, not a job that dies with no
  // numbers. Each step logs as it starts, so a stall names itself in the log.
  const pruneRun = { name: 'prune-and-cold-start' };
  report.runs.push(pruneRun);
  try {
  const svRoot = path.join(a.profile, 'site-versions');
  const vA = feedHighVersion;
  const seeded = [];
  for (let i = 1; i <= 5; i++) {
    const v = String(Number(vA) - i);
    const dir = path.join(svRoot, v);
    try { fs.cpSync(path.join(svRoot, vA), dir, { recursive: true }); bump(dir, v); seeded.push(v); } catch (e) { seeded.push('err:' + v); }
  }
  const seededBefore = siteVersions(a.profile).filter((n) => /^\d+$/.test(n)).sort();
  const a2Feed = String(Number(vA) + 1);
  bump(feedHigh, Number(a2Feed));
  const a2 = await launchKeep('idle', { CK_IDLE_SEC: String(IDLE) });
  await waitShell();
  await seedShop(a2.page);
  const a2Drive = await drive(a2.app, a2.profile, a2Feed, { waitMs: TICK_WAIT });
  await a2.page.waitForTimeout(5000);
  const afterPrune = siteVersions(a.profile).filter((n) => /^\d+$/.test(n)).map(Number).sort((x, y) => y - x);
  Object.assign(pruneRun, {
    seeded: seeded, seededBefore: seededBefore, feed: a2Feed,
    activated: a2Drive.refreshLine || '', served: await pageVersion(a2.page),
    dirsAfter: afterPrune.map(String),
    pruneLog: diag(a.profile).filter((l) => /pruned old page version=/.test(l)),
  });
  console.log('PRUNE dirs=' + JSON.stringify(afterPrune));
  await a2.app.close().catch(() => {});

  // Cold start with the feed unreachable: the next launch must serve the refreshed page off disk.
  feed.ready = false;
  const cold = await launchKeep('idle', { CK_IDLE_SEC: String(IDLE) });
  await waitShell();
  const coldVersion = await pageVersion(cold.page);
  const coldDiag = diag(cold.profile).filter((l) => /active packaged page version=/.test(l)).pop() || '';
  pruneRun.coldStart = { served: coldVersion, diag: coldDiag, dirs: siteVersions(cold.profile).filter((n) => /^\d+$/.test(n)) };
  await cold.app.close().catch(() => {});

  // A staged copy that died halfway: valid version.json, no index.html. The next launch must ignore it.
  const stageBad = path.join(svRoot, '.stage-' + (Number(a2Feed) + 500) + '-1');
  try {
    fs.cpSync(path.join(svRoot, a2Feed), stageBad, { recursive: true });
    bump(stageBad, Number(a2Feed) + 500);
    fs.rmSync(path.join(stageBad, 'index.html'), { force: true });
  } catch (e) { pruneRun.stageErr = String((e && e.message) || e); }
  feed.ready = true;
  const staged = await launchKeep('idle', { CK_IDLE_SEC: String(IDLE) });
  await waitShell();
  const stagedVersion = await pageVersion(staged.page);
  pruneRun.partialStage = { served: stagedVersion, dirs: siteVersions(staged.profile) };
  await staged.app.close().catch(() => {});

  // One directory the shell cannot delete: held open, then an activation that would prune it.
  const vLock = String(Number(a2Feed) - 3);
  const lockDir = path.join(svRoot, vLock);
  let lockFd = null;
  try {
    fs.cpSync(path.join(svRoot, a2Feed), lockDir, { recursive: true });
    bump(lockDir, Number(vLock));
    lockFd = fs.openSync(path.join(lockDir, 'index.html'), 'r');
  } catch (e) { pruneRun.lockErr = String((e && e.message) || e); }
  const a3Feed = String(Number(a2Feed) + 1);
  bump(feedHigh, Number(a3Feed));
  const a3 = await launchKeep('idle', { CK_IDLE_SEC: String(IDLE) });
  await waitShell();
  await seedShop(a3.page);
  const a3Drive = await drive(a3.app, a3.profile, a3Feed, { waitMs: TICK_WAIT });
  await a3.page.waitForTimeout(5000);
  const a3Version = await pageVersion(a3.page);
  pruneRun.locked = {
    dir: vLock, stillThere: siteVersions(a.profile).includes(vLock),
    activated: a3Drive.refreshLine || '', served: a3Version,
    pruneFailLine: updateLog(a.profile).filter((l) => /prune could not remove|prune skipped/.test(l)).pop() || '',
    dirs: siteVersions(a.profile).filter((n) => /^\d+$/.test(n)),
  };
  await a3.app.close().catch(() => {});
  try { if (lockFd !== null) fs.closeSync(lockFd); } catch (e) {}

  // The boot scan with 5, 50 and 500 version directories, so its cost is measured rather than claimed.
  pruneRun.bootScan = {};
  for (const n of [5, 50, 500]) {
    const prof = 'boot' + n;
    const root = path.join(PROFILE_ROOT, prof, 'site-versions');
    fs.rmSync(path.join(PROFILE_ROOT, prof), { recursive: true, force: true });
    fs.mkdirSync(root, { recursive: true });
    for (let i = 0; i < n; i++) {
      const v = 1000 + i;
      const d = path.join(root, String(v));
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'version.json'), JSON.stringify({ version: String(v) }));
      fs.writeFileSync(path.join(d, 'app.js'), 'APP_VERSION="' + v + '";\n');
      fs.writeFileSync(path.join(d, 'index.html'), '<!doctype html><meta charset="utf-8"><title>boot scan</title>');
    }
    const t0 = Date.now();
    const bootApp = await launchKeep(prof, { CK_IDLE_SEC: String(IDLE) });
    const upMs = await waitShell().then(() => Date.now() - t0).catch(() => -1);
    const served = await pageVersion(bootApp.page).catch(() => 'unreadable');
    pruneRun.bootScan[n] = { launchToShellMs: upMs, served: served };
    await bootApp.app.close().catch(() => {});
  }

  } catch (e) {
    pruneRun.error = String((e && e.stack) || e).split('\n').slice(0, 4).join(' | ');
    console.log('PRUNE-ERROR ' + pruneRun.error);
  }

  const declared = typeof afterPrune !== 'undefined';
  report.pass.prune_keeps_the_newest_three = declared && afterPrune.length === 3 && afterPrune.indexOf(Number(a2Feed)) === 0 && afterPrune.indexOf(Number(vA)) === 1;
  report.pass.cold_start_serves_the_refreshed_page = typeof coldVersion !== 'undefined' && coldVersion === a2Feed && /source=userData/.test(String(coldDiag));
  report.pass.partial_stage_is_not_served = typeof stagedVersion !== 'undefined' && stagedVersion === a2Feed;
  report.pass.locked_directory_does_not_stop_activation = typeof a3Version !== 'undefined' && a3Version === String(Number(a2Feed) + 1) && !!(pruneRun.locked && pruneRun.locked.stillThere === true);

  // The prune block above raised the feed to a higher version for its own activations. Put it back
  // before the bill cells run: they assert against the feed's original version, and a feed left
  // higher makes them measure a refresh that was never theirs to see.
  try { bump(feedHigh, Number(feedHighVersion)); feed.dir = feedHigh; feed.ready = true; } catch (e) { console.log('FEED-RESTORE-ERROR ' + String((e && e.message) || e)); }

  // ---- run B: a bill open holds the refresh, closing it releases it.
  const b = await launch('bill', { CK_IDLE_SEC: String(IDLE) });
  await waitShell();
  await seedShop(b.page);
  const bOpen = await openBill(b.page);
  const bHitsBefore = feed.hits;
  const bWhileOpen = await waitRefresh(b.profile, feedHighVersion, TICK_WAIT);
  const bHookOpen = await runWatcherHook(b.app);            // the guard, driven by hand
  const bWhileOpenHook = await waitRefresh(b.profile, feedHighVersion, 15000);
  const bVersionWhileOpen = await pageVersion(b.page);
  const bStateWhileOpen = await pageState(b.page);
  // Counted here, before the bill is closed: this is the number of times the shell asked the
  // feed while a bill was open. Counted after the close it would include the refresh itself.
  const bHitsWhileOpen = feed.hits - bHitsBefore;
  const bBusyProbe = await busyProbe(b.app, b.page);
  const bClosed = await closeBill(b.page);
  const bDrive = await drive(b.app, b.profile, feedHighVersion, { waitMs: TICK_WAIT });
  await b.page.waitForTimeout(3000);
  const bRun = Object.assign({
    name: 'bill-open-then-closed', packaged: packaged, feed: feedHighVersion, thresholdSec: IDLE,
    billOpenState: bOpen, busyProbe: bBusyProbe, refreshedWhileOpen: !!(bWhileOpen.line || bWhileOpenHook.line),
    whileOpenLine: bWhileOpen.line || bWhileOpenHook.line || '', hookWhileOpen: bHookOpen,
    hitsWhileOpen: bHitsWhileOpen,
    versionWhileOpen: bVersionWhileOpen, stateWhileOpen: bStateWhileOpen, billClosedState: bClosed,
    versionAfter: await pageVersion(b.page), servedAfter: await shellVersion().catch(() => ''),
  }, bDrive);
  report.runs.push(bRun);
  await b.app.close().catch(() => {});

  // ---- run C: the same, with the idle threshold at zero. Idle is always satisfied, so a
  // refusal here can only come from the bill.
  const c = await launch('zero', { CK_IDLE_SEC: '0' });
  await waitShell();
  await seedShop(c.page);
  const cOpen = await openBill(c.page);
  const cHitsBefore = feed.hits;
  const cWhileOpen = await waitRefresh(c.profile, feedHighVersion, TICK_WAIT);
  const cHookOpen = await runWatcherHook(c.app);
  const cWhileOpenHook = await waitRefresh(c.profile, feedHighVersion, 15000);
  const cVersionWhileOpen = await pageVersion(c.page);
  const cStateWhileOpen = await pageState(c.page);
  const cHitsWhileOpen = feed.hits - cHitsBefore;
  const cBusyProbe = await busyProbe(c.app, c.page);
  const cClosed = await closeBill(c.page);
  const cDrive = await drive(c.app, c.profile, feedHighVersion, { waitMs: TICK_WAIT });
  await c.page.waitForTimeout(3000);
  const cRun = Object.assign({
    name: 'zero-threshold-bill-open', packaged: packaged, feed: feedHighVersion, thresholdSec: 0,
    billOpenState: cOpen, busyProbe: cBusyProbe, refreshedWhileOpen: !!(cWhileOpen.line || cWhileOpenHook.line),
    whileOpenLine: cWhileOpen.line || cWhileOpenHook.line || '', hookWhileOpen: cHookOpen,
    hitsWhileOpen: cHitsWhileOpen,
    versionWhileOpen: cVersionWhileOpen, stateWhileOpen: cStateWhileOpen, billClosedState: cClosed,
    versionAfter: await pageVersion(c.page), servedAfter: await shellVersion().catch(() => ''),
  }, cDrive);
  report.runs.push(cRun);
  await c.app.close().catch(() => {});

  // ---- run D: the feed is not newer. The idle cell above must come out false here, or it
  // is measuring nothing.
  feed.dir = feedEqual;
  const d = await launch('equal', { CK_IDLE_SEC: String(IDLE) });
  await waitShell();
  await seedShop(d.page);
  const dDrive = await drive(d.app, d.profile, packaged, { waitMs: TICK_WAIT });
  await d.page.waitForTimeout(3000);
  const dRun = Object.assign({
    name: 'equal-version', packaged: packaged, feed: packaged, thresholdSec: IDLE,
    versionAfter: await pageVersion(d.page), servedAfter: await shellVersion().catch(() => ''),
  }, dDrive);
  dRun.cellWouldSay = idleCell(dRun, packaged);
  dRun.equalRefusedWithEvidence = dRun.hits > 0 && !dRun.refreshLine && dRun.versionAfter === packaged;
  report.runs.push(dRun);
  await d.app.close().catch(() => {});

  // ---- run E: the activation safety. A bill is opened while the download is in flight, so
  // the shell's own checks have to abort before it switches the served copy. Three things
  // must hold: the refresh aborts, the bill survives untouched on the old copy, and the next
  // idle window retries and lands.
  const e = await launch('activation', { CK_IDLE_SEC: String(IDLE) });
  await waitShell();
  await seedShop(e.page);
  feed.dir = feedHigh;
  feed.delayMs = 200;
  feed.ready = true;
  const eHitsBefore = feed.hits;
  const eHook = e.app.evaluate(async () => {
    const t0 = Date.now();
    try { await globalThis.__ckIdleWatch(); return { ok: true, ms: Date.now() - t0 }; }
    catch (err) { return { ok: false, ms: Date.now() - t0, err: String((err && err.message) || err) }; }
  });
  // Open the bill as soon as the shell has started downloading, not on a guessed delay.
  let eServedFirst = 0;
  for (let i = 0; i < 120; i++) {
    eServedFirst = feed.hits - eHitsBefore;
    if (eServedFirst >= 2) break;
    await sleep(100);
  }
  const eOpen = await openBill(e.page);
  const eHookResult = await eHook;
  await sleep(3000);
  const eAbort = {
    served: await shellVersion().catch((err) => 'shell: ' + String(err && err.message)),
    version: await pageVersion(e.page),
    state: await pageState(e.page),
    refreshLine: refreshLines(e.profile).pop() || '',
    failures: refreshFailures(e.profile).slice(-4),
    siteVersions: siteVersions(e.profile),
    servedFirst: eServedFirst,
    hook: eHookResult,
  };
  const eRun = Object.assign({ name: 'bill-opens-during-download', packaged: packaged, feed: feedHighVersion, thresholdSec: IDLE, billOpenState: eOpen, abort: eAbort }, { hits: feed.hits - eHitsBefore });
  report.runs.push(eRun);

  // The next idle window: close the bill, take the delay off the feed, and let the shell retry.
  feed.delayMs = 0;
  const eClosed = await closeBill(e.page);
  const eDrive = await drive(e.app, e.profile, feedHighVersion, { waitMs: TICK_WAIT });
  await e.page.waitForTimeout(3000);
  eRun.billClosedState = eClosed;
  eRun.retry = eDrive;
  eRun.versionAfter = await pageVersion(e.page);
  eRun.servedAfter = await shellVersion().catch(() => '');
  eRun.refreshLine = refreshLines(e.profile).pop() || '';
  eRun.siteVersionsAfter = siteVersions(e.profile);
  await e.app.close().catch(() => {});

  report.pass = {
    // The prune, the cold start it survives, a half-written stage that must not be served, and a
    // directory the shell cannot delete: each is a gate, and each can come out false.
    // Read from the recorded run object, not from the block's own consts: those live inside the
    // try, so a check written against them comes out false even when the work was done.
    prune_keeps_the_newest_three: (function () {
      const d = (pruneRun.dirsAfter || []).map(Number);
      return d.length === 3 && d[0] === Number(pruneRun.feed) && d[1] === Number(pruneRun.feed) - 1;
    })(),
    cold_start_serves_the_refreshed_page: !!(pruneRun.coldStart && pruneRun.coldStart.served === pruneRun.feed && /source=userData/.test(String(pruneRun.coldStart.diag || ''))),
    partial_stage_is_not_served: !!(pruneRun.partialStage && pruneRun.partialStage.served === pruneRun.feed),
    locked_directory_does_not_stop_activation: !!(pruneRun.locked && pruneRun.locked.served === String(Number(pruneRun.feed) + 1) && pruneRun.locked.stillThere === true),
    // The counter reports the feed's version after an idle refresh, and the shell serves it.
    startup_refresh_happens_when_idle: idleCell(aRun, feedHighVersion),
    // A bill open stops the refresh - on the timer and when the watcher is called by hand -
    // and closing it lets the refresh through.
    refresh_waits_for_an_open_bill: !bRun.refreshedWhileOpen && !!bRun.refreshLine && bRun.versionAfter === feedHighVersion,
    // With idle always satisfied the bill alone still holds it, and releasing it refreshes.
    zero_threshold_still_refuses_with_bill_open: !cRun.refreshedWhileOpen && !!cRun.refreshLine && cRun.versionAfter === feedHighVersion,
    // A bill opened mid-download: the shell must abort, keep serving the old copy, and leave
    // the bill exactly as it was. All three, or the activation is not safe.
    activation_aborts_when_a_bill_opens: !eAbort.refreshLine && eAbort.served === packaged &&
      eAbort.version === packaged && eAbort.servedFirst >= 2,
    activation_keeps_the_bill_intact: eAbort.state && eAbort.state.cart === 1 && eAbort.state.view === 'order' &&
      eAbort.version === packaged,
    // And the next idle window has to finish the job.
    activation_retries_on_the_next_idle_window: !!eRun.refreshLine && eRun.versionAfter === feedHighVersion &&
      eRun.servedAfter === feedHighVersion,
    // The feed is not newer: the refresh must have been attempted - the feed asked - and
    // refused on the version, not skipped because nothing runs. A run where the feed is
    // never asked fails this cell even though the version also stays put.
    equal_version_does_not_refresh: dRun.hits > 0 && !dRun.refreshLine &&
      dRun.versionAfter === packaged && dRun.servedAfter === packaged,
  };
  report.summary = {
    packagedVersion: packaged, feedVersion: feedHighVersion,
    idleAfter: aRun.versionAfter, billOpenAfter: bRun.versionAfter, zeroAfter: cRun.versionAfter,
    equalAfter: dRun.versionAfter, raisedFrom: raised.from, raisedTo: raised.to,
    activationAbortServed: eAbort.served, activationAbortVersion: eAbort.version,
    activationRetryAfter: eRun.versionAfter, activationStaged: eAbort.siteVersions,
  };
  emit(null);
};

run().catch((e) => emit(e));
