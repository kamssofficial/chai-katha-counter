// 0.1.55: the counter renders the live site again, the way 0.1.22 did.
//
// What went wrong in 0.1.53: the shell served the page out of the copy inside the package, from
// 127.0.0.1:41739, and that copy is frozen at build time. A counter on 0.1.53 showed the board as
// it was on the day of the build - no orders - and no page fix shipped after that build could ever
// reach it. The shop installed it and had to go back to 0.1.22 to get its board back.
//
// What this changes:
//   1. the page address is the live site, always, exactly as 0.1.22 had it;
//   2. the copy inside the package is kept, but only as a fallback: it is loaded when the live
//      page actually fails to load, never when the network is fine;
//   3. the window icon: this repo has no icon.png at its root, so the build used Electron's own
//      icon and the window showed it. The page's icon is fetched with the page, so take that one.
// Run after lan-patch24.mjs and lan-patch25.mjs.
import fs from 'fs';
import path from 'path';

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const write = (p, s) => fs.writeFileSync(p, s);
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

let main = read('main.js');

// ---- 1. the live site is the page, not the copy in the package -----------------
const oldDefault = /( *)if \(!APP_URL\) \{\n[\s\S]*?\n\1\} else \{\n/;
must(oldDefault.test(main), 'the page-address block was not found');
const m = main.match(oldDefault);
const ind = m[1];
const liveBlock = [
  ind + 'if (!APP_URL) {',
  ind + '  // 0.1.55: the counter renders the live site, exactly as 0.1.22 did. The copy inside this',
  ind + '  // package is only for when the site cannot be reached: a page frozen at build time must',
  ind + '  // never be what the shop looks at while the network is fine.',
  ind + "  APP_URL = CK_LIVE;",
  ind + '  APP_ORIGIN = new URL(APP_URL).origin;',
  ind + "  ckDiag('counter page is the live site: ' + APP_URL);",
  ind + '} else {',
  ''
].join('\n');
main = main.replace(oldDefault, liveBlock);

// the live address, named once
if (!main.includes('const CK_LIVE')) {
  const anchor = "let APP_URL = process.env.CK_URL || '';";
  must(main.includes(anchor), 'APP_URL declaration not found');
  main = main.replace(anchor, anchor + "\nconst CK_LIVE = 'https://chaikathaapp.kamss.in/?station=1&paper=80';");
}

// ---- 2. the copy in the package is the fallback, used only when the page fails to load ----
const oldFail = /( *)wc\.on\('did-fail-load', \(e, code, desc, url\) => ckDiag\('page load FAILED ' \+ code \+ ' ' \+ desc \+ ' ' \+ url\)\);\n/;
must(oldFail.test(main), 'the did-fail-load handler was not found');
const f = main.match(oldFail);
const find = f[1];
const newFail = [
  find + "wc.on('did-fail-load', async (e, code, desc, url, isMainFrame) => {",
  find + "  ckDiag('page load FAILED ' + code + ' ' + desc + ' ' + url);",
  find + '  // -3 is an aborted load (a redirect, a reload), not the site being down',
  find + '  if (code === -3 || isMainFrame === false) return;',
  find + '  if (wc.__ckOfflineCopy) return;',
  find + '  wc.__ckOfflineCopy = true;',
  find + '  try {',
  find + '    const origin = await ckServeSite();',
  find + "    ckDiag('site unreachable, opening the copy in this package: ' + origin);",
  find + '    APP_ORIGIN = origin;',
  find + "    wc.loadURL(origin + '/?station=1&paper=80');",
  find + '  } catch (err) {',
  find + "    ckDiag('no copy in this package either: ' + ((err && err.message) || err));",
  find + '  }',
  find + '});',
  ''
].join('\n');
main = main.replace(oldFail, newFail);

// ---- 3. the window icon: use the page's own icon when the root has none ----------
const oldIcon = /icon: path\.join\(__dirname, 'icon\.png'\),/;
must(oldIcon.test(main), 'the window icon line was not found');
main = main.replace(oldIcon, "icon: ckWindowIcon(),");
const iconFn = [
  '// 0.1.55: this repo has no icon.png at its root, so the build used Electron\'s own icon and the',
  '// window showed a generic one. The page\'s icon is fetched with the page; use it.',
  'function ckWindowIcon() {',
  "  const candidates = [path.join(__dirname, 'icon.png'), path.join(__dirname, 'site', 'icon.png')];",
  '  for (const p of candidates) {',
  '    try { if (fs.existsSync(p)) return p; } catch (e) {}',
  '  }',
  '  return undefined;',
  '}',
  ''
].join('\n');
const fnAnchor = 'function ckServeSite() {';
must(main.includes(fnAnchor), 'ckServeSite declaration not found');
main = main.replace(fnAnchor, iconFn + fnAnchor);

// ---- 4. put the page's icon where the installer and the window both look for it ----
// electron-builder reads icon.png from the project root; without it the exe carries Electron's.
const iconSrc = path.join('site', 'icon.png');
let iconNote = 'no site/icon.png to copy';
if (fs.existsSync(iconSrc)) {
  const buf = fs.readFileSync(iconSrc);
  let w = 0;
  let h = 0;
  if (buf.slice(0, 8).toString('latin1') === '\u0089PNG\r\n\u001a\n' || buf.slice(1, 4).toString('latin1') === 'PNG') {
    w = buf.readUInt32BE(16);
    h = buf.readUInt32BE(20);
  }
  must(w >= 256 && h >= 256, 'the page icon is ' + w + 'x' + h + ', too small for a Windows app icon');
  fs.copyFileSync(iconSrc, 'icon.png');
  iconNote = 'icon.png from the page, ' + w + 'x' + h + ', ' + buf.length + ' bytes';
} else {
  must(false, 'site/icon.png is missing, so the build would carry Electron\'s own icon');
}

// ---- 5. prove the patch landed ------------------------------------------------
must(main.includes('APP_URL = CK_LIVE;'), 'the live page address did not apply');
must(!/APP_URL = origin \+ '\/\?station=1&paper=80';/.test(main.split("if (!APP_URL) {")[1].split('} else {')[0]), 'the copy in the package is still the default page');
must(main.includes('ckWindowIcon()'), 'the window icon did not apply');
must(main.includes('__ckOfflineCopy'), 'the offline fallback did not apply');
must(!main.includes("icon: path.join(__dirname, 'icon.png'),"), 'the old icon line is still there');

write('main.js', main);
console.log('lan-patch26: page is the live site, the copy is only the fallback, window icon from the page (' + iconNote + ')');
