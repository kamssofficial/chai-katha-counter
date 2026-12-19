// 0.1.55: the shell's own server has to be running even though the page comes from the site.
//
// lan-patch26 put the page back on the live site, which stopped the shell from starting the little
// server it used to start because it used to serve the page itself. The page still posts to that
// server on 127.0.0.1:41739 - the receipt document, and whether a bill is open every few seconds.
// With the server down those posts fail with "Failed to fetch", the shell never learns a bill is
// open, and an update could install over one. That is what the Settings gate caught, and what the
// update round-trip test caught at the same time.
//
// So: start the server at launch, keep one instance of it, and let the offline fallback reuse the
// same one instead of starting a second.
// Run after lan-patch24..27.
import fs from 'fs';

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const write = (p, s) => fs.writeFileSync(p, s);
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

let main = read('main.js');

// ---- 1. one server, remembered ------------------------------------------------
const uses = (main.match(/await ckServeSite\(\)/g) || []).length;
must(uses === 1, 'expected exactly one ckServeSite call, found ' + uses);
main = main.split('await ckServeSite()').join('await ckShellServer()');

const fnAnchor = 'function ckServeSite() {';
must(main.includes(fnAnchor), 'ckServeSite is not where it was');
must(!main.includes('__ckShellOrigin'), 'the shell server is already memoised');
main = main.replace(fnAnchor, [
  "let __ckShellOrigin = '';",
  '// 0.1.55: the page posts to this server from whatever address it is loaded from, so it has to',
  '// be running for the whole session and there must only ever be one of it.',
  'const ckShellServer = async () => {',
  '  if (__ckShellOrigin) return __ckShellOrigin;',
  '  __ckShellOrigin = await ckServeSite();',
  '  return __ckShellOrigin;',
  '};',
  '',
  fnAnchor,
].join('\n'));

// ---- 2. start it at launch, whether or not the page is local ------------------
const live = "ckDiag('counter page is the live site: ' + APP_URL);";
must(main.includes(live), 'the live-page line is not where it was');
main = main.replace(live, [
  live,
  '      // 0.1.55: the page posts its receipt document and its "a bill is open" state to this',
  '      // server on loopback. It has to be up even though the page itself comes from the site;',
  '      // without it those posts have nowhere to go and the shell never sees an open bill.',
  "      try { ckDiag('shell server for the page: ' + (await ckShellServer())); }",
  "      catch (e) { ckDiag('shell server failed: ' + ((e && e.message) || e)); }",
].join('\n'));

// ---- 3. prove it ---------------------------------------------------------------
must(main.includes("ckDiag('shell server for the page: '"), 'the startup call did not apply');
const left = (main.match(/await ckServeSite\(\)/g) || []).length;
must(left === 1 && main.includes('__ckShellOrigin = await ckServeSite();'), 'a direct ckServeSite call is left outside the memo');
must(main.includes('const ckShellServer = async () => {'), 'the memo did not apply');

write('main.js', main);
console.log('lan-patch28: the shell server starts at launch and the page can post to it again');
