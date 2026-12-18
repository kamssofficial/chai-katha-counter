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
console.log('PATCH OK: port 41739, lan module wired, version 0.1.39, bonjour-service and lan.js packaged');
