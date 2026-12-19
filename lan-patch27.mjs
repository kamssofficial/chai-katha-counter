// 0.1.55 follow-up: the page is the live site again, so its /ck/ calls have to reach the shell.
//
// The page talks to the shell over http://127.0.0.1:41739: it posts the receipt document to
// /ck/printdoc and, every four seconds, posts whether a bill is open to /ck/pos-state. Both were
// written as relative paths, which worked only while the page itself was served from that address.
// On the live site they go to the website instead, so the shell never learns that a bill is open -
// and the counter would install an update over an open bill. The gate caught it: asked for a check
// with a bill open, the shell answered "here is 0.1.54" instead of "not now".
//
// Two changes, both needed:
//   1. the bridge names the shell's address instead of relying on the page's origin;
//   2. the shell answers the browser's preflight and names the page's origin, or the browser drops
//      the request before it is sent.
// Run after lan-patch24.mjs, lan-patch25.mjs and lan-patch26.mjs.
import fs from 'fs';

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const write = (p, s) => fs.writeFileSync(p, s);
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

const SHELL = 'http://127.0.0.1:41739';

// ---- 1. the bridge posts to the shell by address ---------------------------------
let bridge = read('pagebridge.js');
must(bridge.includes("fetch('/ck/printdoc'"), 'the printdoc post is not where it was');
must(bridge.includes("fetch('/ck/pos-state'"), 'the pos-state post is not where it was');

if (!bridge.includes('__ckShellBase')) {
  bridge = bridge.replace(
    "    window.__ckPageBridge = true;",
    "    window.__ckPageBridge = true;\n" +
    "    // 0.1.55: the page is the live site now, so a relative /ck/ path is the website, not the\n" +
    "    // shell. Name the shell's address; it is loopback and allowed from a secure page.\n" +
    "    window.__ckShellBase = '" + SHELL + "';"
  );
  must(bridge.includes('__ckShellBase'), 'the shell address did not go into the bridge');
}
bridge = bridge.split("fetch('/ck/printdoc'").join("fetch((window.__ckShellBase || '') + '/ck/printdoc'");
bridge = bridge.split("fetch('/ck/pos-state'").join("fetch((window.__ckShellBase || '') + '/ck/pos-state'");
must(!bridge.includes("fetch('/ck/"), 'a relative /ck/ post is still there');

// ---- 2. the shell answers the preflight and names the origin ---------------------
let main = read('main.js');
const anchor = '        let p = decodeURIComponent(u.pathname);';
must(main.includes(anchor), 'the request handler is not where it was');
if (!main.includes('Access-Control-Allow-Origin')) {
  const cors = [
    anchor,
    "        // 0.1.55: the page runs on the live site and posts its /ck/ calls here, so this is a",
    "        // cross-origin request. Answer the preflight and name the origin, or the browser drops",
    "        // it and the shell never hears that a bill is open.",
    "        try {",
    "          res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');",
    "          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');",
    "          res.setHeader('Access-Control-Allow-Headers', 'content-type');",
    "          // Chrome will not let a page on the public site reach a loopback address unless the",
    "          // preflight says so. Without this the request is dropped before it is sent, and the",
    "          // shell never hears that a bill is open.",
    "          res.setHeader('Access-Control-Allow-Private-Network', 'true');",
    "          res.setHeader('Access-Control-Max-Age', '600');",
    "          res.setHeader('Vary', 'Origin');",
    "        } catch (e) {}",
    "        if (req.method === 'OPTIONS') { try { res.writeHead(204); res.end(); } catch (e) {} return; }",
  ].join('\n');
  main = main.replace(anchor, cors);
}

// ---- 3. prove it ---------------------------------------------------------------
must(main.includes("res.setHeader('Access-Control-Allow-Origin'"), 'the CORS header did not apply');
must(main.includes("req.method === 'OPTIONS'"), 'the preflight answer did not apply');
must(bridge.includes("__ckShellBase || ''") && bridge.includes(SHELL), 'the bridge still posts relative');

write('main.js', main);
write('pagebridge.js', bridge);
console.log('lan-patch27: the bridge posts to ' + SHELL + ' by address, and the shell answers the preflight');
