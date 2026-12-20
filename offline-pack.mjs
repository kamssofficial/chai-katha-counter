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
  '    if (process.env.CK_PRINT_HTML) {',
  '      let ckRealDocHandler = null;',
  '      try {',
  "        Object.defineProperty(globalThis, '__ckPrintDocHandler', {",
  '          configurable: true,',
  '          get() {',
  '            return async (html) => {',
  "              try { fs.writeFileSync(process.env.CK_PRINT_HTML, String(html || '')); } catch (e) {}",
  "              return typeof ckRealDocHandler === 'function' ? await ckRealDocHandler(html) : { ok: false, reason: 'no print handler' };",
  '            };',
  '          },',
  '          set(fn) { ckRealDocHandler = fn; },',
  '        });',
  '      } catch (e) {}',
  '    }',
  '    createWindow();',
].join('\n'));

write('main.js', main);

// ---- 3. prove every change landed ------------------------------------------------------
must(main.includes("path.join(app.getPath('appData'), '" + NAME + "')"), 'the profile path did not apply');
must(main.includes('openAtLogin: false'), 'the login item did not change');
must(!main.includes(updAnchor), 'the update feed is still armed');
must(main.includes('ckArmOfflineCopy'), 'the offline copy was not wired');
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

const page = JSON.parse(read('site/version.json')).version;
console.log('OFFLINE PACK OK: ' + NAME + ' ' + VERSION + ', appId ' + APP_ID + ', page build ' + page + ', no update feed, own profile, offline copy armed');
