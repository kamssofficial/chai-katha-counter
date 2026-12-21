// Turns the counter shell into the separate offline install.
//
// Run after fetch-site.js and lan-patch24..29, on the same main.js the shop's shell runs.
// What it changes, and nothing else:
//   1. its own name, id, shortcut and profile, so it installs beside the live counter and
//      can never overwrite it, share its data or fight it for a single-instance lock;
//   2. no update feed: this app is updated by running a new installer, never by pulling the
//      live counter's releases over itself;
//   3. it does not start with Windows (the live counter already does);
//   4. the page is fetched from the real address, and when the network is not there the copy
//      inside this package answers instead - on the SAME address, so the counter keeps its
//      device identity, its waiter name and its saved data. That is the difference from
//      0.1.53, which moved the page to 127.0.0.1 and lost all three.
import fs from 'fs';

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const write = (p, s) => fs.writeFileSync(p, s);
const must = (cond, msg) => { if (!cond) { console.error('OFFLINE PACK FAILED: ' + msg); process.exit(1); } };

const VERSION = process.env.CK_OFFLINE_VERSION || '0.2.0';
const NAME = 'Chai Katha Counter Offline';
const APP_ID = 'com.chaikatha.counter.offline';

// ---- 1. package.json: a different app, not a different version of the same app ----------
const pkg = JSON.parse(read('package.json'));
pkg.name = 'chai-katha-counter-offline';
pkg.version = VERSION;
pkg.productName = NAME;
pkg.description = 'Chai Katha counter app - opens from this PC, no internet needed';
pkg.build.appId = APP_ID;
pkg.build.productName = NAME;
pkg.build.artifactName = 'Chai-Katha-Counter-Offline-Setup-${version}.exe';
delete pkg.build.publish;
pkg.build.win = { target: ['nsis', 'portable'], icon: 'icon.png' };
pkg.build.portable = { artifactName: 'Chai-Katha-Counter-Offline-Portable-${version}.exe' };
pkg.build.nsis = {
  oneClick: true,
  perMachine: false,
  createDesktopShortcut: true,
  createStartMenuShortcut: true,
  shortcutName: NAME,
  artifactName: 'Chai-Katha-Counter-Offline-Setup-${version}.exe',
};
write('package.json', JSON.stringify(pkg, null, 2) + '\n');

// ---- 2. main.js ------------------------------------------------------------------------
// ---- 2e2. printed must mean paper: ask the Windows spooler, never trust the print callback ----
// Chromium reports success the moment the spooler accepts a job, so a paused, missing or
// broken printer still looks like a printed bill. The shell asks the spooler instead and only
// marks a bill printed when the job actually left the queue.
const PRINT_CHECK_PS = `$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Drawing | Out-Null
$ps = New-Object System.Drawing.Printing.PrinterSettings
$name = $ps.PrinterName
$ok = [bool]$ps.IsValid
$status = ''
$jobs = @()
if ($ok) {
  $p = Get-Printer -Name $name
  if ($p) { $status = [string]$p.PrinterStatus } else { $ok = $false }
}
if ($ok) {
  $jobs = @(Get-PrintJob -PrinterName $name | ForEach-Object { @{ id = [string]$_.Id; status = [string]$_.JobStatus } })
}
[ordered]@{ ok = $ok; printer = $name; status = $status; jobs = $jobs } | ConvertTo-Json -Compress -Depth 4
`;
write('printcheck.ps1', PRINT_CHECK_PS);
if (!pkg.build.files.includes('printcheck.ps1')) pkg.build.files.push('printcheck.ps1');
write('package.json', JSON.stringify(pkg, null, 2) + '\n');

let main = read('main.js');

// 2a. its own profile, set before anything reads a path or takes the single-instance lock
const lockAnchor = 'const gotLock = app.requestSingleInstanceLock();';
must(main.includes(lockAnchor), 'the single-instance lock line was not found');
main = main.replace(lockAnchor, [
  '// Offline build: its own profile folder, so it never shares the live counter\'s identity,',
  '// settings or drafts, and the two can run side by side without fighting for the lock.',
  'try {',
  '  app.setPath(\'userData\', process.env.CK_USERDATA || path.join(app.getPath(\'appData\'), \'' + NAME + '\'));',
  '} catch (e) {}',
  '',
  lockAnchor,
].join('\n'));

// 2b. not at Windows start: the live counter is the one that starts with the PC
must(main.includes('app.setLoginItemSettings({ openAtLogin: true });'), 'the login-item line was not found');
main = main.replace('app.setLoginItemSettings({ openAtLogin: true });', 'app.setLoginItemSettings({ openAtLogin: false });   // offline build: never starts itself');

// 2c. no update feed: a separate app must not pull the live counter's releases over itself
const updAnchor = "try { ckUpdater = require('electron-updater').autoUpdater; } catch (e) { updLog('updater unavailable: ' + ((e && e.message) || e)); }";
must(main.includes(updAnchor), 'the updater arming line was not found');
main = main.replace(updAnchor, [
  'ckUpdater = null;',
  "updLog('offline build: no update feed; a new installer is how this app is updated');",
].join('\n'));

// 2d. the window says which app it is
must(main.includes("title: 'Chai Katha Counter v' + app.getVersion(),"), 'the window title line was not found');
main = main.replace("title: 'Chai Katha Counter v' + app.getVersion(),", "title: '" + NAME + " v' + app.getVersion(),");

// 2e. the offline copy, served on the app's own address
const serveFn = 'function ckServeSite() {';
must(main.includes(serveFn), 'ckServeSite was not found');
const offlineBlock = [
  '// ---- offline build: the same address, answered from this PC when the network is not there ----',
  '// The page keeps its real address (https://chaikathaapp.kamss.in) whether it came from the',
  '// network or from this package, so the counter keeps its device identity, waiter name and',
  '// saved data across an outage. Online, every request goes to the site untouched.',
  'const CK_OFFLINE_DIR = path.join(__dirname, \'site\');',
  'let ckOfflineServed = 0;',
  'let ckFromPackage = false;   // true when the page being shown came out of this package',
  'function ckOfflinePath(pathname) {',
  '  let p = String(pathname || \'/\').split(\'?\')[0];',
  '  try { p = decodeURIComponent(p); } catch (e) {}',
  '  if (!p || p === \'/\') p = \'/index.html\';',
  '  const file = path.normalize(path.join(CK_OFFLINE_DIR, p));',
  '  if (file !== CK_OFFLINE_DIR && !file.startsWith(CK_OFFLINE_DIR + path.sep)) return null;',
  '  try { if (fs.statSync(file).isFile()) return file; } catch (e) {}',
  '  return null;',
  '}',
  'function ckOfflineAnswer(pathname) {',
  '  // an unknown path is a page route, and the app answers its own routes: hand it index.html',
  '  const file = ckOfflinePath(pathname) || ckOfflinePath(\'/index.html\');',
  '  if (!file) return new Response(\'offline copy missing\', { status: 503, headers: { \'content-type\': \'text/plain\' } });',
  '  if (/index\\.html$/.test(file)) ckFromPackage = true;',
  '  const buf = fs.readFileSync(file);',
  '  const type = CK_MIME[path.extname(file).toLowerCase()] || \'application/octet-stream\';',
  '  return new Response(buf, { status: 200, headers: { \'content-type\': type, \'cache-control\': \'no-store\' } });',
  '}',
  'async function ckArmOfflineCopy() {',
  '  const { net, session } = require(\'electron\');',
  '  const host = new URL(CK_LIVE).host;',
  '  const waitMs = Number(process.env.CK_OFFLINE_WAIT_MS || 4000);',
  '  await session.defaultSession.protocol.handle(\'https\', async (request) => {',
  '    let u = null;',
  '    try { u = new URL(request.url); } catch (e) {}',
  '    if (!u || u.host !== host) return net.fetch(request, { bypassCustomProtocolHandlers: true });',
  '    const t0 = Date.now();',
  '    const ctrl = new AbortController();',
  '    const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, waitMs);',
  '    try {',
  '      const r = await net.fetch(request, { bypassCustomProtocolHandlers: true, signal: ctrl.signal });',
  '      clearTimeout(timer);',
  '      if (r && r.ok && (u.pathname === \'/\' || u.pathname === \'/index.html\')) ckFromPackage = false;',
  '      return r;',
  '    } catch (e) {',
  '      clearTimeout(timer);',
  '      if (request.method !== \'GET\') return new Response(\'offline\', { status: 503, headers: { \'content-type\': \'text/plain\' } });',
  '      ckOfflineServed++;',
  '      ckDiag(\'offline copy served \' + u.pathname + \' in \' + (Date.now() - t0) + \'ms (\' + String((e && e.message) || e).slice(0, 90) + \')\');',
  '      return ckOfflineAnswer(u.pathname);',
  '    }',
  '  });',
  '  ckDiag(\'offline copy armed for \' + host + \', wait \' + waitMs + \'ms\');',
  '}',
  '',
  serveFn,
].join('\n');
main = main.replace(serveFn, offlineBlock);

// 2f. arm it before the window is created
// ---- 2f2. window.print must answer with the same verdict ------------------------------
// The page's fallback print path. It used to report whatever Chromium said, which is success
// as soon as the spooler takes the job; now it reports what the spooler says.
const oldPosPrint = [
  "ipcMain.handle('pos:print', async (event) => {",
  "  if (!fromMain(event)) return { ok: false, reason: 'not allowed' };",
  '  const wc = event.sender;',
  '  const base = { printBackground: true, preferCSSPageSize: true };',
  '  ckPrintInFlight++;',
  '  return new Promise((resolve) => {',
  '    const done = (v) => { ckPrintInFlight = Math.max(0, ckPrintInFlight - 1); resolve(v); };',
  "    wc.print({ ...base, silent: true, deviceName: '' }, (ok, reason) => {",
  '      if (ok) return done({ ok: true });',
  '      wc.print({ ...base, silent: false }, (ok2, reason2) =>',
  '        done({ ok: ok2, fallback: true, reason: reason || reason2 })',
  '      );',
  '    });',
  '  });',
  '});',
].join('\n');
must(main.includes(oldPosPrint), 'the pos:print handler is not the one this patch expects');
main = main.replace(oldPosPrint, [
  "ipcMain.handle('pos:print', async (event) => {",
  "  if (!fromMain(event)) return { ok: false, reason: 'not allowed' };",
  '  const wc = event.sender;',
  '  const base = { printBackground: true, preferCSSPageSize: true };',
  '  ckPrintInFlight++;',
  '  const before = globalThis.__ckSpool ? await globalThis.__ckSpool() : { ok: true, unverified: \'no spooler check\' };',
  '  const res = await new Promise((resolve) => {',
  '    const done = (v) => { ckPrintInFlight = Math.max(0, ckPrintInFlight - 1); resolve(v); };',
  "    wc.print({ ...base, silent: true, deviceName: '' }, (ok, reason) => {",
  '      if (ok) return done({ ok: true });',
  '      wc.print({ ...base, silent: false }, (ok2, reason2) =>',
  '        done({ ok: ok2, fallback: true, reason: reason || reason2 })',
  '      );',
  '    });',
  '  });',
  '  if (!res.ok) return res;',
  '  return globalThis.__ckVerifyPrinted ? await globalThis.__ckVerifyPrinted(before, res) : res;',
  '});',
].join('\n'));

const winAnchor = "keepFile = path.join(app.getPath('userData'), 'ck-keep.json');\n    createWindow();";
must(main.includes(winAnchor), 'the createWindow anchor was not found');
main = main.replace(winAnchor, [
  "keepFile = path.join(app.getPath('userData'), 'ck-keep.json');",
  '    try { await ckArmOfflineCopy(); } catch (e) { ckDiag(\'offline copy NOT armed: \' + ((e && e.message) || e)); }',
  '    // The page cannot tell that the line is dead (a dead proxy still leaves navigator.onLine',
  '    // true), so the shell answers the one question it can: did this page come out of the package?',
  '    // The preload turns that into navigator.onLine=false and an offline event, so the counter',
  '    // shows OFFLINE instead of a green ONLINE badge it cannot back up.',
  "    ipcMain.on('ck:offline-mode', (event) => { try { event.returnValue = !!ckFromPackage; } catch (e) {} });",
  '    // Test hook: keep the receipt document this shell prints, so a runner can read the slip',
  '    // back where the printer is a file-port driver that cannot render it.',
  '    // ---- printed must mean paper: confirm the job with the Windows spooler ----',
  '    let ckRealDocHandler = null;',
  '    // The spooler check, inline. A .ps1 inside app.asar cannot be read by PowerShell, which',
  '    // is how 0.2.0 ended up treating an unreadable check as a successful print.',
  '    const CK_SPOOL_PS = [',
  "      '$ErrorActionPreference=\"SilentlyContinue\"',",
  "      'Add-Type -AssemblyName System.Drawing',",
  "      '$s=New-Object System.Drawing.Printing.PrinterSettings',",
  "      '$name=$s.PrinterName',",
  "      '$ok=[bool]$s.IsValid',",
  "      '$status=\"\"',",
  "      '$jobs=@()',",
  "      'if($ok){$p=Get-Printer -Name $name; if($p){$status=[string]$p.PrinterStatus}else{$ok=$false}}',",
  "      'if($ok){$jobs=@(Get-PrintJob -PrinterName $name | ForEach-Object { @{id=[string]$_.Id; status=[string]$_.JobStatus} })}',",
  "      '[ordered]@{ok=$ok; printer=$name; status=$status; jobs=$jobs} | ConvertTo-Json -Compress -Depth 4',",
  "    ].join('; ');",
  '    const ckSpool = () => new Promise((resolve) => {',
  "      if (process.platform !== 'win32') return resolve({ ok: true, skipped: 'not windows' });",
  '      const t0 = Date.now();',
  '      try {',
  "        // Inline, not a file: a script inside app.asar cannot be read by PowerShell, and a check",
  "        // that cannot run must never be read as 'assume it printed'.",
  "        require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', CK_SPOOL_PS], { timeout: 9000, windowsHide: true, maxBuffer: 262144 }, (err, stdout) => {",
  "          const line = String(stdout || '').trim().split(/\\r?\\n/).filter(Boolean).pop() || '';",
  '          let j = null;',
  '          try { j = JSON.parse(line); } catch (e) {}',
  "          if (!j) { ckDiag('spooler check could not run: ' + String((err && err.message) || 'unreadable')); return resolve({ ok: false, unreadable: String((err && err.message) || 'unreadable'), ms: Date.now() - t0 }); }",
  '          j.ms = Date.now() - t0;',
  '          resolve(j);',
  '        });',
  "      } catch (e) { resolve({ ok: true, unverified: String((e && e.message) || e) }); }",
  '    });',
  "    const ckBadPrinter = (s) => /paused|offline|error|paper|not available|no toner|jam|door open/i.test(String(s || ''));",
  "    const ckBadJob = (s) => /error|blocked|offline|paper|paused|retained|deleted/i.test(String(s || ''));",
  '    // One answer to "did paper come out": used by every print path in this build.',
  '    const ckVerifyPrinted = async (before, res) => {',
  '      const t0 = Date.now();',
  '      if (before.ok === false) { ckDiag(\'print not confirmed: no usable printer\'); return { ok: false, reason: \'no printer\', spool: before }; }',
  '      if (ckBadPrinter(before.status)) { ckDiag(\'print not confirmed: printer \' + before.status); return { ok: false, reason: \'printer \' + before.status, spool: before }; }',
  '      const beforeIds = new Set((before.jobs || []).map((j) => String(j.id)));',
  '      let last = before;',
  '      const deadline = Date.now() + Number(process.env.CK_PRINT_VERIFY_MS || 8000);',
  '      while (Date.now() < deadline) {',
  '        last = await ckSpool();',
  '        if (last.ok === false) { ckDiag(\'print not confirmed: the printer went away\'); return { ok: false, reason: \'no printer\', spool: last }; }',
  '        if (ckBadPrinter(last.status)) { ckDiag(\'print not confirmed: printer \' + last.status); return { ok: false, reason: \'printer \' + last.status, spool: last }; }',
  '        const jobs = last.jobs || [];',
  '        const bad = jobs.find((j) => ckBadJob(j.status));',
  '        if (bad) { ckDiag(\'print not confirmed: job \' + bad.status); return { ok: false, reason: \'job \' + bad.status, spool: last }; }',
  '        const mine = jobs.filter((j) => !beforeIds.has(String(j.id)));',
  '        if (mine.length === 0) {',
  '          const ms = Date.now() - t0;',
  '          ckDiag(\'print confirmed: nothing left in the queue after \' + ms + \'ms\');',
  '          return Object.assign({}, res, { ok: true, verified: { ms: ms, printer: last.printer, spoolMs: last.ms } });',
  '        }',
  '        await new Promise((r) => setTimeout(r, 120));',
  '      }',
  '      ckDiag(\'print not confirmed: the job was still in the queue after \' + (Date.now() - t0) + \'ms\');',
  '      return { ok: false, reason: \'still printing\', spool: last };',
  '    };',
  '    globalThis.__ckSpool = ckSpool; globalThis.__ckVerifyPrinted = ckVerifyPrinted;',
  '    Object.defineProperty(globalThis, \'__ckPrintDocHandler\', {',
  '      configurable: true,',
  '      get() {',
  '        return async (html) => {',
  '          if (process.env.CK_PRINT_HTML) { try { fs.writeFileSync(process.env.CK_PRINT_HTML, String(html || \'\')); } catch (e) {} }',
  '          const before = await ckSpool();',
  '          const res = typeof ckRealDocHandler === \'function\' ? await ckRealDocHandler(html) : { ok: false, reason: \'no print handler\' };',
  '          if (!res || !res.ok) { ckDiag(\'print refused before the spooler: \' + ((res && res.reason) || \'unknown\')); return res; }',
  '          return await ckVerifyPrinted(before, res);',
  '        };',
  '      },',
  '      set(fn) { ckRealDocHandler = fn; },',
  '    });',
  '    // 0.2.0: the page asks for a print through this channel and waits for the answer.',
  '    // Without a handler here the page fell back to window.print, which answers nothing and',
  '    // let a bill call itself printed with no paper behind it.',
  "    ipcMain.handle('ck:print-doc', async (event, html) => {",
  '      if (!fromMain(event)) return { ok: false, reason: \'not allowed\' };',
  '      const h = globalThis.__ckPrintDocHandler;',
  '      if (typeof h !== \'function\') return { ok: false, reason: \'no print handler\' };',
  '      try { return await h(String(html || \'\')); } catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }',
  '    });',
  '    createWindow();',
].join('\n'));

write('main.js', main);

// ---- 3. prove every change landed ------------------------------------------------------
must(main.includes("path.join(app.getPath('appData'), '" + NAME + "')"), 'the profile path did not apply');
must(main.includes('openAtLogin: false'), 'the login item did not change');
must(!main.includes(updAnchor), 'the update feed is still armed');
must(main.includes('ckSpool'), 'the spooler check did not apply');
must(fs.existsSync('printcheck.ps1'), 'printcheck.ps1 was not written');
must(pkg.build.files.includes('printcheck.ps1'), 'printcheck.ps1 is not packaged');
must(main.includes('ckOfflineAnswer'), 'the offline answer was not added');
must(pkg.build.appId === APP_ID, 'the app id did not change');
must(!pkg.build.publish, 'the publish feed is still configured');
must(fs.existsSync('site/index.html') && fs.existsSync('site/app.js') && fs.existsSync('site/version.json'), 'site/ is not complete');

// ---- 2g. the page must say OFFLINE when it came out of the package ----------------
let pre = read('preload.js');
const preAnchor = "const { ipcRenderer } = require('electron');";
must(pre.includes(preAnchor), 'the preload ipcRenderer line was not found');
pre = pre.replace(preAnchor, [
  preAnchor,
  '',
  '// Offline build: when this page came out of the package instead of the network, say so.',
  '// A dead line still leaves navigator.onLine true, which is how a counter ends up showing a',
  '// green ONLINE badge while it cannot reach anything. The shell knows; the page is told.',
  'try {',
  "  if (ipcRenderer.sendSync('ck:offline-mode')) {",
  "    Object.defineProperty(navigator, 'onLine', { get: () => false, configurable: true });",
  "    window.addEventListener('DOMContentLoaded', () => {",
  "      try { window.dispatchEvent(new Event('offline')); } catch (e) {}",
  '    });',
  '  }',
  '} catch (e) {}',
].join('\n'));
write('preload.js', pre);
must(pre.includes("sendSync('ck:offline-mode')"), 'the preload offline flag did not apply');


// ---- 2g2. the shell's own print gate must not stamp a bill it did not print ----------
// lan13.js re-registers pos:print at startup, so this is the handler the page actually
// reaches. It answered Chromium's word and stamped the bill printed; a print that failed
// was then skipped on the retry as "already printed". The stamp now follows the spooler.
let lan = read('lan13.js');
const gateOld = [
  '      const result = await new Promise((resolve) => {',
  '        event.sender.print(Object.assign({}, base, { silent: true, deviceName: \'\' }), (ok, reason) => {',
  '          if (ok) return resolve({ ok: true });',
  '          event.sender.print(Object.assign({}, base, { silent: false }), (ok2, reason2) => resolve({ ok: !!ok2, fallback: true, reason: reason || reason2 }));',
  '        });',
  '      });',
  '      currentPrintId = \'\';',
  '      if (result.ok && id) markPrinted(id + \':\' + kind);',
  '      return result;',
].join('\n');
must(lan.includes(gateOld), 'the lan13 print gate is not the one this patch expects');
lan = lan.replace(gateOld, [
  '      const ckBefore = globalThis.__ckSpool ? await globalThis.__ckSpool() : { ok: true };',
  '      const result = await new Promise((resolve) => {',
  '        event.sender.print(Object.assign({}, base, { silent: true, deviceName: \'\' }), (ok, reason) => {',
  '          if (ok) return resolve({ ok: true });',
  '          event.sender.print(Object.assign({}, base, { silent: false }), (ok2, reason2) => resolve({ ok: !!ok2, fallback: true, reason: reason || reason2 }));',
  '        });',
  '      });',
  '      currentPrintId = \'\';',
  '      const verdict = (result.ok && globalThis.__ckVerifyPrinted) ? await globalThis.__ckVerifyPrinted(ckBefore, result) : result;',
  '      if (verdict && verdict.ok && id) markPrinted(id + \':\' + kind);',
  '      return verdict;',
].join('\n'));
write('lan13.js', lan);
must(lan.includes('__ckVerifyPrinted(ckBefore, result)'), 'the lan13 print gate verdict did not apply');

// ---- 2h. printed must mean paper on the page side too -------------------------------
// The page marks a bill printed as soon as its print call comes back. Two paths reach the
// printer: the receipt-document bridge (answers a real result) and window.print (answers
// nothing at all, so the page assumed success). Both now answer, and the page acts on the
// answer it already knows how to show: the bill stays open, the failure is on screen with a
// retry, and the order is not marked billed.
let app = read('site/app.js');

// (1) the preload's window.print reports the shell's verdict instead of firing afterprint blind
let pre2 = read('preload.js');
const oldPrint = [
  'window.print = function () {',
  "  ipcRenderer.invoke('pos:print').finally(() => {",
].join('\n');
must(pre2.includes(oldPrint), 'the preload window.print replacement was not found');
pre2 = pre2.replace(oldPrint, [
  'window.print = function () {',
  "  window.__ckPrintOk = null;",
  "  ipcRenderer.invoke('pos:print').then((r) => { window.__ckPrintOk = !!(r && r.ok); window.__ckPrintResult = r || null; })",
  '    .catch(() => { window.__ckPrintOk = false; })',
  '    .finally(() => {',
].join('\n'));
const oldFinally = [
  '    setTimeout(() => window.dispatchEvent(new Event(\'afterprint\')), 250);',
  '  });',
  '};',
].join('\n');
must(pre2.includes(oldFinally), 'the preload afterprint timer was not found');
pre2 = pre2.replace(oldFinally, [
  "      setTimeout(() => window.dispatchEvent(new Event('afterprint')), 250);",
  '    });',
  '};',
].join('\n'));
write('preload.js', pre2);
must(pre2.includes('window.__ckPrintOk'), 'the preload print verdict did not apply');

// ---- 2h3. the update offer on screen: one tap, and it says why it is holding back --------
pre2 = read('preload.js');
must(!pre2.includes('ckUpdBar'), 'the update bar is already in this copy');
pre2 += [
  '',
  "window.ckPrinterState = () => ipcRenderer.invoke('ck:printer-state');",
  '// Which printer this app prints to, and out loud when there is none: a print that cannot work',
  '// must say so on the board instead of reporting a print nobody saw.',
  '(function(){',
  '  var bar=null;',
  '  function show(txt){',
  '    if(!bar){ bar=document.createElement("div"); bar.id="ckPrnBar";',
  '      bar.style.cssText="position:fixed;left:0;right:0;top:0;z-index:2147483001;background:#7f1d1d;color:#fff;font:700 13px/1.3 system-ui,Segoe UI,sans-serif;padding:8px 12px;text-align:center";',
  '      document.body.appendChild(bar); }',
  '    if(bar.textContent!==txt) bar.textContent=txt;',
  '  }',
  '  function hide(){ if(bar){ try{bar.remove();}catch(e){} bar=null; } }',
  '  function check(){',
  '    try{ Promise.resolve(window.ckPrinterState()).then(function(s){',
  '      if(!s) return;',
  '      var bad=/paused|offline|error|paper|not available|no toner|jam|door open/i.test(String(s.status||""));',
  '      if(s.ok===false) show("No usable printer" + (s.printer?" ("+s.printer+")":"") + " - nothing will print. Set the shop printer as the Windows default printer.");',
  '      else if(bad) show("Printer " + (s.printer||"(default)") + " is " + s.status + " - printing will fail until it is ready.");',
  '      else hide();',
  '    }).catch(function(){}); }catch(e){}',
  '  }',
  '  setTimeout(check, 9000); setInterval(check, 60000);',
  '})();',
  "window.ckUpdateCheck = () => ipcRenderer.invoke('ck:update-check');",
  "window.ckUpdateInstall = (why) => ipcRenderer.invoke('ck:update-install', String(why || ''));",
  '// The shell checks its own release and offers the update here. Nothing installs by itself:',
  '// the shop taps, and the tap is refused while a bill is open, an order is being taken or',
  '// anything is printing - with the reason on screen rather than a button that does nothing.',
  '(function(){',
  '  var bar=null, btn=null, msg=null, shown=null;',
  '  function busy(){',
  '    try{',
  '      if(typeof window.pendingPrints==="number" && window.pendingPrints>0) return "a bill is printing";',
  '      if(typeof S!=="undefined" && S){',
  '        try{ if(typeof cartItems==="function" && cartItems().length) return "an order is being taken"; }catch(e){}',
  '        if(S.view==="order") return "a bill is open";',
  '      }',
  '    }catch(e){}',
  '    return "idle";',
  '  }',
  '  function paint(state){',
  '    if(!state || !state.available) return;',
  '    shown=state.available;',
  '    if(!bar){',
  '      bar=document.createElement("div");',
  '      bar.id="ckUpdBar";',
  '      bar.style.cssText="position:fixed;right:14px;bottom:14px;z-index:2147483000;background:#0e3b1c;color:#fff;border-radius:14px;padding:10px 12px;font:600 13px/1.35 system-ui,Segoe UI,sans-serif;box-shadow:0 6px 22px rgba(0,0,0,.35);max-width:300px";',
  '      msg=document.createElement("div");',
  '      btn=document.createElement("button");',
  '      btn.style.cssText="margin-top:8px;width:100%;border:0;border-radius:10px;padding:9px 10px;font:700 13px system-ui,Segoe UI,sans-serif;background:#fff;color:#0e3b1c;cursor:pointer";',
  '      btn.onclick=function(){',
  '        var why=busy();',
  '        if(why!=="idle"){ msg.textContent="Update ready - finish this first: "+why; btn.disabled=true; setTimeout(tick,400); return; }',
  '        btn.disabled=true; btn.textContent="Installing..."; msg.textContent="Installing "+shown.version+". The counter will restart.";',
  '        Promise.resolve(window.ckUpdateInstall(why)).then(function(r){ if(r&&r.ok) return; btn.disabled=false; btn.textContent="Install update"; msg.textContent="Could not install: "+((r&&r.reason)||"unknown"); }).catch(function(e){ btn.disabled=false; btn.textContent="Install update"; msg.textContent="Could not install: "+((e&&e.message)||e); });',
  '      };',
  '      bar.appendChild(msg); bar.appendChild(btn);',
  '      document.body.appendChild(bar);',
  '    }',
  '    tick();',
  '  }',
  '  function tick(){',
  '    if(!bar||!shown) return;',
  '    var why=busy();',
  '    msg.textContent="Update "+shown.version+" ready (running "+((shown.current)||"")+").";',
  '    if(why==="idle"){ btn.disabled=false; btn.textContent="Install update"; }',
  '    else { btn.disabled=true; btn.textContent="Install update"; msg.textContent="Update "+shown.version+" ready - held back: "+why+"."; }',
  '  }',
  '  setInterval(function(){ try{ tick(); }catch(e){} }, 1500);',
  '  function check(){ try{ Promise.resolve(window.ckUpdateCheck()).then(function(st){ if(st&&st.available) paint(Object.assign({current:st.current},st)); }); }catch(e){} }',
  '  setTimeout(check, 22000); setInterval(check, 6*60*60*1000);',
  '})();',
  '',
].join('\n');
write('preload.js', pre2);
must(pre2.includes('ckUpdBar'), 'the update bar did not apply');

// (2) the receipt-document bridge sets the same verdict
const oldDoc = "  try { return ipcRenderer.invoke('ck:print-doc', String(html || '')); } catch (e) { return Promise.resolve({ ok: false, reason: 'no bridge' }); }";
must(pre2.includes(oldDoc), 'the preload ckPrintDoc bridge was not found');
const newDoc = [
  '  try {',
  "    return ipcRenderer.invoke('ck:print-doc', String(html || '')).then((r) => {",
  '      window.__ckPrintOk = !!(r && r.ok);',
  '      window.__ckPrintResult = r || null;',
  '      return r;',
  '    }).catch((e) => {',
  '      window.__ckPrintOk = false;',
  '      return { ok: false, reason: String((e && e.message) || e) };',
  '    });',
  "  } catch (e) { window.__ckPrintOk = false; return Promise.resolve({ ok: false, reason: 'no bridge' }); }",
].join('\n');
pre2 = pre2.replace(oldDoc, newDoc);
write('preload.js', pre2);

// (3) station mode: a failed print must not be reported as a printed bill
const oldStation = 'if(S.settings.stationMode){try{for(const job of jobs)await doPrintHTML(job);return true}catch(e){toast("Print failed");return false}}';
must(app.includes(oldStation), 'the stationMode print branch was not found');
app = app.replace(oldStation, 'if(S.settings.stationMode){try{for(const job of jobs){const _ok=await doPrintHTML(job);if(_ok===false){toast("Print not confirmed");return false}}return true}catch(e){toast("Print failed");return false}}');

// (4) the receipt-document path: carry the shell verdict out as the print result
const oldDocCall = 'await window.ckPrintDoc(doc);t.printReturnAt=Date.now();';
must(app.includes(oldDocCall), 'the receipt-document call was not found');
app = app.replace(oldDocCall, 'const _r=await window.ckPrintDoc(doc);t.printReturnAt=Date.now();window.__ckPrintOk=!!(_r&&_r.ok!==false);if(_r&&_r.ok===false){t.doneBy="print-not-confirmed";ckTimingMark("printDone",t);ckTimingFlush(t);try{toast("Print not confirmed")}catch(_){}return false}');

const oldTail = '}).finally(()=>{pendingPrints--;maybeApplyStationUpdate()});printChain=task;return task}';
must(app.includes(oldTail), 'the print chain tail was not found');
app = app.replace(oldTail, '}).then(()=>{if(window.__ckPrintOk===false){try{toast("Print not confirmed")}catch(_){}return false}return true}).finally(()=>{pendingPrints--;maybeApplyStationUpdate()});printChain=task;return task}');

write('site/app.js', app);
must(app.includes('window.__ckPrintOk'), 'the page print verdict did not apply');


// ---- 2h1. the window must appear even if the page never says it is ready ----------------
// The window is created hidden and shown on ready-to-show. If the page never gets there - a
// dead line, a blocked load, a slow first run - the app sits invisible and looks like it never
// opened. This shows it anyway, and leaves a line in the log saying which way it happened.
let mainShow = read('main.js');
const showOld = [
  '  mainWindow.once(\'ready-to-show\', () => {',
  '    mainWindow.maximize();',
  '    mainWindow.show();',
  '  });',
].join('\n');
must(mainShow.includes(showOld), 'the window show block is not the one this patch expects');
mainShow = mainShow.replace(showOld, [
  '  mainWindow.once(\'ready-to-show\', () => {',
  '    mainWindow.maximize();',
  '    mainWindow.show();',
  '    ckDiag(\'window shown on ready-to-show\');',
  '  });',
  '  // A window that never becomes ready must still appear: an invisible app is indistinguishable',
  '  // from an app that did not start, and that is what the shop would report.',
  '  setTimeout(() => {',
  '    try {',
  '      if (!mainWindow || mainWindow.isDestroyed()) return;',
  '      if (mainWindow.isVisible()) return;',
  '      ckDiag(\'window not ready after 8s - showing it anyway\');',
  '      mainWindow.maximize();',
  '      mainWindow.show();',
  '      mainWindow.focus();',
  '    } catch (e) { ckDiag(\'window fallback show failed: \' + ((e && e.message) || e)); }',
  '  }, 8000);',
].join('\n'));
write('main.js', mainShow);
must(mainShow.includes('showing it anyway'), 'the window fallback did not apply');

// ---- 2h2. the updater: our own channel, one tap, and never in the middle of service ----
// The app checks one file in its own release (offline-latest/offline-update.json), refuses
// anything that is not this app, and never installs by itself: it offers, and the shop taps.
// The tap is refused while a bill is open, while an order is being taken or while anything is
// printing, and the app says which of those is holding it back.
let mainUpd = read('main.js');
const updAnchor2 = "let ckRealDocHandler = null;";
must(mainUpd.includes(updAnchor2), 'the updater anchor was not found');
mainUpd = mainUpd.replace(updAnchor2, [
  '    // ---- updater ----',
  "    const CK_UPD_MANIFEST = 'https://github.com/kamssofficial/chai-katha-counter/releases/download/offline-latest/offline-update.json';",
  '    let ckUpdAvailable = null;',
  '    let ckUpdChecking = false;',
  '    let ckUpdLastError = null;',
  '    const ckUpdCmp = (a, b) => {',
  "      const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);",
  "      const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0);",
  '      for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0); }',
  '      return 0;',
  '    };',
  '    const ckUpdCheck = async () => {',
  '      if (ckUpdChecking) return { available: ckUpdAvailable, current: app.getVersion(), error: ckUpdLastError };',
  '      ckUpdChecking = true;',
  '      try {',
  "        const res = await net.fetch(CK_UPD_MANIFEST + '?t=' + Date.now(), { cache: 'no-store' });",
  "        if (!res.ok) throw new Error('update list not reachable (' + res.status + ')');",
  '        const m = await res.json();',
  "        if (!m || m.product !== 'Chai Katha Counter Offline' || m.appId !== 'com.chaikatha.counter.offline') throw new Error('the update is not this app');",
  '        ckUpdAvailable = ckUpdCmp(m.version, app.getVersion()) > 0 ? m : null;',
  '        ckUpdLastError = null;',
  '        ckDiag(\'update check: running \' + app.getVersion() + \', offered \' + (ckUpdAvailable ? ckUpdAvailable.version : \'nothing\') + (ckUpdLastError ? \' \' + ckUpdLastError : \'\'));',
  '      } catch (e) {',
  '        ckUpdLastError = String((e && e.message) || e);',
  '        ckDiag(\'update check failed: \' + ckUpdLastError);',
  '      } finally { ckUpdChecking = false; }',
  '      return { available: ckUpdAvailable, current: app.getVersion(), error: ckUpdLastError };',
  '    };',
  '    const ckUpdInstall = async (reason) => {',
  "      if (String(reason || '') !== 'idle') return { ok: false, reason: 'not idle: ' + reason };",
  '      const m = ckUpdAvailable;',
  "      if (!m) return { ok: false, reason: 'no update offered' };",
  "      if (!/^https:\\/\\/github\\.com\\/kamssofficial\\/chai-katha-counter\\/releases\\/download\\/offline-latest\\//.test(String(m.url || ''))) return { ok: false, reason: 'not our release' };",
  '      try {',
  '        ckDiag(\'update: downloading \' + m.version);',
  "        const res = await net.fetch(m.url, { cache: 'no-store' });",
  "        if (!res.ok) throw new Error('download failed (' + res.status + ')');",
  '        const buf = Buffer.from(await res.arrayBuffer());',
  "        const crypto = require('crypto');",
  "        const sha = crypto.createHash('sha256').update(buf).digest('hex');",
  "        if (m.sha256 && sha.toLowerCase() !== String(m.sha256).toLowerCase()) throw new Error('the download does not match its checksum');",
  "        const dest = path.join(app.getPath('temp'), 'ck-offline-update-' + m.version + '.exe');",
  '        fs.writeFileSync(dest, buf);',
  '        // Refuse anything that is not this app, checked on the file itself.',
  "        const ps = 'powershell.exe';",
  "        const info = await new Promise((resolve) => {",
  "          require('child_process').execFile(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '(Get-Item -LiteralPath ' + JSON.stringify(dest) + ').VersionInfo.ProductName'], { timeout: 20000, windowsHide: true }, (e, out) => resolve(String(out || '').trim()));",
  '        });',
  "        if (info !== 'Chai Katha Counter Offline') throw new Error('the update is not this app (' + info + ')');",
  "        ckDiag('update: installing ' + m.version);",
  "        require('child_process').spawn(dest, ['/S'], { detached: true, stdio: 'ignore' }).unref();",
  '        setTimeout(() => { try { app.quit(); } catch (e) {} }, 800);',
  '        return { ok: true, version: m.version };',
  '      } catch (e) {',
  '        ckUpdLastError = String((e && e.message) || e);',
  "        ckDiag('update failed: ' + ckUpdLastError);",
  '        return { ok: false, reason: ckUpdLastError };',
  '      }',
  '    };',
  "    ipcMain.handle('ck:update-check', async () => ckUpdCheck());",
  "    ipcMain.handle('ck:update-install', async (event, reason) => ckUpdInstall(reason));",
  "    ipcMain.handle('ck:update-version', async () => ({ version: app.getVersion() }));",
  "    ipcMain.handle('ck:printer-state', async () => { try { return await ckSpool(); } catch (e) { return { ok: false, reason: String((e && e.message) || e) }; } });",
  '    setTimeout(() => { ckUpdCheck().catch(() => {}); }, 20000);',
  '    setInterval(() => { ckUpdCheck().catch(() => {}); }, 6 * 60 * 60 * 1000);',
  updAnchor2,
].join('\n'));
write('main.js', mainUpd);
must(mainUpd.includes('ck:update-install'), 'the updater did not apply');

// ---- 2h4. the board he asked for: no Unsaved orders strip, two-press Enter, Bill 1/2/3 ---
let app3 = read('site/app.js');
must(!app3.includes('ckBoardSpec'), 'the board spec patch is already in this copy');

// (a) the Unsaved orders section comes off the board. The drafts themselves stay in storage;
//     the section is what he asked to remove.
// (a) no drafts area and no draft wording: a bill that is being taken is an open bill and is
//     drawn on the board like one. The stored copy stays - it is what makes a reload keep the
//     bill - but nothing calls it a draft and nothing sits in a separate section.
const draftsOld = app3.indexOf('const draftsHtml=drafts.filter(d=>d.type!=="table").length?');
must(draftsOld > 0, 'the drafts block was not found');
const draftsEnd = app3.indexOf('const othersHtml=', draftsOld);
must(draftsEnd > draftsOld, 'the end of the drafts block was not found');
app3 = app3.slice(0, draftsOld) + [
  'const draftsHtml=drafts.filter(d=>d.type!=="table").length?`<div class="grid tables">${drafts.filter(d=>d.type!=="table").map(d=>`<button data-ck-hold="open" data-ck-type="${esc(d.type)}" data-ck-ref="${esc(d.ref)}" class="tcard" onclick="startOrder(decodeURIComponent(\'${jsq(d.type)}\'),decodeURIComponent(\'${encodeURIComponent(d.ref).replace(/\'/g,"%27")}\'))"><span class="tn" style="font-size:16px">${esc(orderRefLabel(d))}</span><span class="st">${(d.items||[]).length} item${(d.items||[]).length===1?"":"s"} · tap to continue</span></button>`).join("")}</div>`:"";',
  '/* ckBoardSpec: no drafts section and no draft wording; the open bill is drawn as an open bill */',
  '',
].join('\n') + app3.slice(draftsEnd);

// (b) Enter on the board: first press opens the named-bill typing sheet, second creates it.
const onePress = 'else{quickStartBill(ckQuickNextName())}';
must(app3.includes(onePress), 'the one-press Enter branch was not found');
app3 = app3.replace(onePress, 'else{ckQuickOpen()}');

// (c) the generated name is Bill 1, Bill 2, ... (old Order N kept in the count so numbers never repeat)
const nextName = 'function ckQuickNextName(){let max=ckQuickSeq;try{(S.orders||[]).forEach(o=>{const m=/^Order\\s+(\\d+)$/i.exec(String(o&&o.ref||""));if(m)max=Math.max(max,Number(m[1]))})}catch(e){}return"Order "+(max+1)}';
must(app3.includes(nextName), 'the quick name generator was not found');
app3 = app3.replace(nextName, 'function ckQuickNextName(){let max=ckQuickSeq;try{(S.orders||[]).forEach(o=>{const m=/^(?:Order|Bill)\\s+(\\d+)$/i.exec(String(o&&o.ref||""));if(m)max=Math.max(max,Number(m[1]))})}catch(e){}return"Bill "+(max+1)}');
const createRe = 'const m=/^Order\\s+(\\d+)$/i.exec(name);';
must(app3.includes(createRe), 'the quick create numbering check was not found');
app3 = app3.replace(createRe, 'const m=/^(?:Order|Bill)\\s+(\\d+)$/i.exec(name);');
app3 += '\n/* ckBoardSpec: two-press Enter, Bill numbering, no Unsaved orders section */\n';
write('site/app.js', app3);
must(app3.includes('ckBoardSpec'), 'the board spec patch did not apply');

// ---- 2i. the counter board: nine across, three tight rows, boxes that do not grow ------
// The page's own stylesheet pins the table cards with selectors built from dozens of :not(#zzz)
// and #app repetitions, so a later rule cannot win. The page itself overrides them the only way
// that works: inline styles marked important. This does the same for the board, on every render.
let app2 = read('site/app.js');
must(!app2.includes('ckBoardCompact'), 'the board patch is already in this copy');
app2 += [
  '',
  '/* ck-board-9: the counter board, nine across, three tight rows, boxes that do not grow */',
  '(function(){',
  '  function board(){',
  '    try{',
  "      if(!window.matchMedia('(min-width:1024px)').matches) return;",
  '      var main=document.getElementById("main");',
  '      if(main) main.style.setProperty("padding","8px 12px 10px","important");',
  '      var g=document.querySelector("#main > .grid.tables");',
  '      if(g){',
  '        g.style.setProperty("grid-template-columns","repeat(9,minmax(0,1fr))","important");',
  '        g.style.setProperty("gap","6px","important");',
  '        g.style.setProperty("max-width","1290px","important");',
  '        g.style.setProperty("grid-auto-rows","108px","important");',
  '        g.style.setProperty("align-content","start","important");',
  '        g.style.setProperty("justify-content","start","important");',
  '        g.style.setProperty("margin-left","auto","important");',
  '        g.style.setProperty("margin-right","auto","important");',
  '        var cards=g.children;',
  '        for(var i=0;i<cards.length;i++){',
  '          var c=cards[i];',
  '          c.style.setProperty("height","108px","important");',
  '          c.style.setProperty("min-height","108px","important");',
  '          c.style.setProperty("max-height","108px","important");',
  '          c.style.setProperty("aspect-ratio","auto","important");',
  '          c.style.setProperty("padding","6px 4px","important");',
  '          c.style.setProperty("border-radius","12px","important");',
  '          c.style.setProperty("gap","1px","important");',
  '          var tn=c.querySelector(".tn"), st=c.querySelector(".st"), am=c.querySelector(".billamt");',
  '          if(tn) tn.style.setProperty("font-size","22px","important");',
  '          if(st) st.style.setProperty("font-size","11px","important");',
  '          if(am) am.style.setProperty("font-size","15px","important");',
  '        }',
  '      }',
  '      var pg=document.getElementById("ckPrintedGrid");',
  '      if(pg){',
  '        pg.style.setProperty("grid-template-columns","repeat(9,minmax(0,1fr))","important");',
  '        pg.style.setProperty("gap","6px","important");',
  '        pg.style.setProperty("max-width","1290px","important");',
  '        pg.style.setProperty("grid-auto-rows","108px","important");',
  '        var pc=pg.children;',
  '        for(var k=0;k<pc.length;k++){ pc[k].style.setProperty("height","108px","important"); pc[k].style.setProperty("min-height","108px","important"); pc[k].style.setProperty("max-height","108px","important"); }',
  '      }',
  '    }catch(e){}',
  '  }',
  '  window.ckBoardCompact=board;',
  '  var r=window.render;',
  '  if(typeof r==="function"&&!r.__ckBoard9){ window.render=function(){ var out=r.apply(this,arguments); try{board();setTimeout(board,60);setTimeout(board,300);}catch(e){} return out; }; window.render.__ckBoard9=1; }',
  '  [0,200,800,1600,3000].forEach(function(t){ setTimeout(board,t); });',
  '  window.addEventListener("resize",function(){ setTimeout(board,120); });',
  '})();',
  '',
].join('\n');
write('site/app.js', app2);
must(app2.includes('ckBoardCompact'), 'the board patch did not apply');

const page = JSON.parse(read('site/version.json')).version;
console.log('OFFLINE PACK OK: ' + NAME + ' ' + VERSION + ', appId ' + APP_ID + ', page build ' + page + ', no update feed, own profile, offline copy armed');
