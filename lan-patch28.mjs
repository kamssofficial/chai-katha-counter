// 0.1.58: keep the loopback bridge server running for the packaged page and live refreshes.
// Run after lan-patch24..27.
import fs from 'fs';
const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const write = (p, s) => fs.writeFileSync(p, s);
const must = (v, m) => { if (!v) throw new Error(m); };
let main = read('main.js');
const uses = (main.match(/await ckServeSite\(\)/g) || []).length;
must(uses === 1, 'expected one startup ckServeSite call, found ' + uses);
main = main.split('await ckServeSite()').join('await ckShellServer()');
const fnAnchor = 'function ckServeSite() {';
must(main.includes(fnAnchor), 'ckServeSite is not where it was');
must(!main.includes('__ckShellOrigin'), 'shell server is already memoised');
main = main.replace(fnAnchor, [
  "let __ckShellOrigin = '';",
  'const ckShellServer = async () => {',
  '  if (__ckShellOrigin) return __ckShellOrigin;',
  '  __ckShellOrigin = await ckServeSite();',
  '  return __ckShellOrigin;',
  '};',
  '',
  fnAnchor
].join('\n'));
const anchor = "ckDiag('counter page is the packaged page: ' + APP_URL + ' version=' + ckSiteVersion);";
must(main.includes(anchor), 'packaged-first startup marker missing');
main = main.replace(anchor, [
  anchor,
  "      try { ckDiag('shell server for the page: ' + (await ckShellServer())); }",
  "      catch (e) { ckDiag('shell server failed: ' + ((e && e.message) || e)); }"
].join('\n'));
must(main.includes("ckDiag('shell server for the page: '"), 'shell server is not started at launch');
must((main.match(/await ckServeSite\(\)/g) || []).length === 1, 'unexpected direct server start remains');
write('main.js', main);
console.log('lan-patch28: one persistent loopback server starts with the packaged page');
