// Applies the 0.1.40 shell changes to the checked-out repo, and refuses to
// continue if any marker is missing or any patch did not land.
import fs from 'fs';

// GitHub Actions checks out on Windows with CRLF line endings; every anchor below is
// written with LF, so normalise on read and write LF back.
const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const must = (cond, msg) => { if (!cond) { console.error('PATCH FAILED: ' + msg); process.exit(1); } };

let main = read('main.js');

// 1. the counter page's own port
if (main.includes("server.listen(0, '127.0.0.1'")) {
  main = main.replace("server.listen(0, '127.0.0.1'", "server.listen(41739, '127.0.0.1'");
} else {
  must(main.includes('server.listen(41739'), 'neither listen(0) nor listen(41739) found');
}

// 2. sandbox off for the counter window only: a sandboxed preload has no
//    localStorage, so preload.js threw on its first line and the page lost
//    window.print, ckLog, ckPrinterInfo and the identity mirror.
if (!/webPreferences:\s*\{[^}]*sandbox:\s*false/.test(main)) {
  const re = /(\n([ \t]*)contextIsolation: false,)/;
  must(re.test(main), 'webPreferences anchor not found');
  main = main.replace(re, '$1\n$2sandbox: false,');
}
must(/sandbox:\s*false/.test(main), 'sandbox:false did not apply');

// 3. the local server takes the receipt document the page builds, and prints it.
const serveAnchor = "        let p = decodeURIComponent(u.pathname);\n        if (p === '/' || p === '') p = '/index.html';\n";
must(main.includes(serveAnchor), 'serve anchor not found');
const route = serveAnchor + [
  "        if (req.method === 'POST' && p === '/ck/printdoc') {",
  "          let body = '';",
  "          req.on('data', (c) => { body += c; if (body.length > 4000000) { try { req.destroy(); } catch (e) {} } });",
  "          req.on('end', async () => {",
  "            let out = { ok: false, reason: 'no receipt print handler yet' };",
  "            try { const h = globalThis.__ckPrintDocHandler; if (typeof h === 'function') out = await h(body); } catch (e) { out = { ok: false, reason: String((e && e.message) || e) }; }",
  "            try { const s2 = JSON.stringify(out); res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(s2) }); res.end(s2); } catch (e) {}",
  "          });",
  "          return;",
  "        }",
  "",
].join('\n');
main = main.replace(serveAnchor, route);

// 4. start the LAN module, and give the page its receipt-print bridge.
const anchor = 'mainWindow.loadURL(APP_URL);';
must(main.includes(anchor), 'loadURL anchor not found');
must(!main.includes("require('./lan13.js')"), 'lan module already injected');
const block = [
  "  let ckShop = '';",
  "  setTimeout(() => { try { mainWindow.webContents.executeJavaScript(\"(typeof S!=='undefined'&&S&&S.settings&&S.settings.shopCode)||''\").then((v) => { ckShop = v || ''; }).catch(() => {}); } catch (e) {} }, 8000);",
  "  try { require('./lan13.js').start({ app: app, getWindow: () => mainWindow, shop: () => ckShop, log: (m) => ckDiag(m) }); } catch (e) { ckDiag('lan start failed ' + ((e && e.message) || e)); }",
  "  const CK_BRIDGE_SRC = require('./pagebridge.js');",
  "  const ckBridge = () => { try { if (!mainWindow || mainWindow.isDestroyed()) return; mainWindow.webContents.executeJavaScript(CK_BRIDGE_SRC, true).then((r) => ckDiag('page bridge: ' + r)).catch((e) => ckDiag('page bridge failed: ' + ((e && e.message) || e))); } catch (e) {} };",
  "  try { mainWindow.webContents.on('did-finish-load', ckBridge); } catch (e) {}",
  "  setTimeout(ckBridge, 3000);",
  "  setTimeout(ckBridge, 15000);",
].join('\n');
main = main.replace(anchor, anchor + '\n' + block);
fs.writeFileSync('main.js', main);

const after = read('main.js');
must(after.includes('server.listen(41739'), 'port patch did not apply');
must(after.includes("require('./lan13.js')"), 'lan require did not apply');
must(after.includes('/ck/printdoc'), 'printdoc route did not apply');
must(after.includes('CK_BRIDGE_SRC'), 'bridge injection did not apply');

// 5. the preload offers the same bridge for builds where it does load.
let pl = read('preload.js');
if (!pl.includes('__ckPreload')) {
  pl += "\nwindow.__ckPreload = 'v1';\nwindow.__ckPrintIsShell = (typeof window.print === 'function');\n";
  fs.writeFileSync('preload.js', pl);
}
must(read('preload.js').includes('__ckPreload'), 'preload marker did not apply');
if (!pl.includes('window.ckPrintDoc')) {
  pl += [
    '',
    '// The page hands the shell the receipt document it already built; the shell prints',
    '// that document in its own receipt window instead of printing the counter page.',
    'window.ckPrintDoc = function (html) {',
    "  try { return ipcRenderer.invoke('ck:print-doc', String(html || '')); } catch (e) { return Promise.resolve({ ok: false, reason: 'no bridge' }); }",
    '};',
    '',
  ].join('\n');
  fs.writeFileSync('preload.js', pl);
}
must(read('preload.js').includes('window.ckPrintDoc'), 'ckPrintDoc did not apply');

// 6. package: version, dependency, and every file the shell requires at runtime.
const pkg = JSON.parse(read('package.json'));
pkg.version = '0.1.43';
pkg.dependencies = Object.assign({}, pkg.dependencies || {}, { 'bonjour-service': '^1.3.0' });
const files = (pkg.build && pkg.build.files) || [];
for (const f of ['lan13.js', 'pagebridge.js']) if (!files.includes(f)) files.push(f);
// The installer's file name must be exactly the name latest.yml advertises, or an
// updater that reads the feed asks for a file that is not there. Pin it.
const win = Object.assign({}, (pkg.build && pkg.build.win) || {}, { artifactName: 'Chai-Katha-Counter-Setup-${version}.${ext}' });
pkg.build = Object.assign({}, pkg.build || {}, { files: files, win: win });
fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2));
const pkg2 = JSON.parse(read('package.json'));
must(pkg2.version === '0.1.43', 'version is ' + pkg2.version);
must((pkg2.build.files || []).includes('lan13.js'), 'lan13.js missing from build.files');
must((pkg2.build.files || []).includes('pagebridge.js'), 'pagebridge.js missing from build.files');
must((pkg2.build.win || {}).artifactName === 'Chai-Katha-Counter-Setup-${version}.${ext}', 'artifactName not pinned');

new Function(read('main.js'));
console.log('PATCH OK: port 41739, lan13 wired, sandbox off, printdoc route, page bridge, artifact name pinned, version 0.1.43');
