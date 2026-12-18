// Applies the 0.1.26 shell changes to the checked-out repo, and refuses to
// continue if any marker is missing or any patch did not land.
import fs from 'fs';

const read = (p) => fs.readFileSync(p, 'utf8');
const must = (cond, msg) => { if (!cond) { console.error('PATCH FAILED: ' + msg); process.exit(1); } };

let main = read('main.js');
if (main.includes("server.listen(0, '127.0.0.1'")) {
  main = main.replace("server.listen(0, '127.0.0.1'", "server.listen(41739, '127.0.0.1'");
} else {
  must(main.includes('server.listen(41739'), 'neither listen(0) nor listen(41739) found');
}

const anchor = 'mainWindow.loadURL(APP_URL);';
must(main.includes(anchor), 'loadURL anchor not found');
must(!main.includes("require('./lan12.js')"), 'lan module already injected');
const block = [
  "  let ckShop = '';",
  "  setTimeout(() => { try { mainWindow.webContents.executeJavaScript(\"(typeof S!=='undefined'&&S&&S.settings&&S.settings.shopCode)||''\").then((v) => { ckShop = v || ''; }).catch(() => {}); } catch (e) {} }, 8000);",
  "  try { require('./lan12.js').start({ app: app, getWindow: () => mainWindow, shop: () => ckShop, log: (m) => ckDiag(m) }); } catch (e) { ckDiag('lan start failed ' + ((e && e.message) || e)); }",
].join('\r\n');
main = main.replace(anchor, anchor + '\r\n' + block);
fs.writeFileSync('main.js', main);

const after = read('main.js');
must(after.includes('server.listen(41739'), 'port patch did not apply');
must(after.includes("require('./lan12.js')"), 'lan require did not apply');
must(after.includes('ckShop'), 'shop getter did not apply');

// The preload never loaded in the shipped build: Electron sandboxes renderers by
// default, and a sandboxed preload has no localStorage, so preload.js threw a
// DOMException on its first line and the page lost window.print, ckLog, ckPrinterInfo
// and the identity mirror. Turn the sandbox off for the counter window only.
let pre = read('main.js');
if (!/webPreferences:\s*\{[^}]*sandbox:\s*false/.test(pre)) {
  const re = /(\n([ \t]*)contextIsolation: false,)/;
  must(re.test(pre), 'webPreferences anchor not found');
  pre = pre.replace(re, '$1\n$2sandbox: false,');
  fs.writeFileSync('main.js', pre);
}
must(/sandbox:\s*false/.test(read('main.js')), 'sandbox:false did not apply');

// The page prints its receipt through window.ckPrintDoc(html) when the shell offers
// it, and falls back to printing the whole page when it does not. Offer it.
let pl = read('preload.js');
if (!pl.includes('window.ckPrintDoc')) {
  pl += [
    "",
    "// The page hands the shell the receipt document it already built; the shell prints",
    "// that document in its own receipt window instead of printing the counter page.",
    "window.ckPrintDoc = function (html) {",
    "  try { return ipcRenderer.invoke('ck:print-doc', String(html || '')); } catch (e) { return Promise.resolve({ ok: false, reason: 'no bridge' }); }",
    "};",
    "",
  ].join("\n");
  fs.writeFileSync('preload.js', pl);
}
must(read('preload.js').includes('window.ckPrintDoc'), 'ckPrintDoc did not apply');

const pkg = JSON.parse(read('package.json'));
pkg.version = '0.1.39';
pkg.dependencies = Object.assign({}, pkg.dependencies || {}, { 'bonjour-service': '^1.3.0' });
// electron-builder only packs the files listed here; lan.js has to be on the list
// or the require at runtime finds nothing and the LAN endpoint never starts.
const files = (pkg.build && pkg.build.files) || [];
if (!files.includes('lan12.js')) files.push('lan12.js');
pkg.build = Object.assign({}, pkg.build || {}, { files });
fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2));
const pkg2 = JSON.parse(read('package.json'));
must(pkg2.version === '0.1.39', 'version is ' + pkg2.version);
must(pkg2.dependencies['bonjour-service'], 'bonjour-service missing');
must((pkg2.build.files || []).includes('lan12.js'), 'lan12.js missing from build.files');

new Function(read('main.js'));
console.log('PATCH OK: port 41739, lan12 wired, sandbox off, ckPrintDoc bridge, version 0.1.39');
