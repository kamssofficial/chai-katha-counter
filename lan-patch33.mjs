// 0.1.56: the live page can print again.
//
// The page asks the shell for its receipt document over IPC, on the channel 'ck:print-doc'.
// The preload offered it, the injected page bridge forwarded to it, and nothing in the shell
// ever answered it: the channel had no handler at all. So the promise rejected, the page showed
// "Print failed - check the printer, then print again", and no paper came out. The packaged page
// only escaped because it reaches the loopback POST route, which does have a handler.
//
// Two changes, belt and braces on the one path that puts paper out:
//   main.js        registers 'ck:print-doc' and hands it to the same receipt handler the POST
//                  route uses (globalThis.__ckPrintDocHandler, set by lan13.js).
//   pagebridge.js  if the IPC promise rejects anyway, it falls back to the POST it already has,
//                  so a missing handler prints slowly instead of printing nothing.
//
// Run after lan-patch30.mjs, on the same tree.
import fs from 'fs';

const read = (f) => fs.readFileSync(f, 'utf8');
const write = (f, s) => fs.writeFileSync(f, s);
const must = (ok, why) => { if (!ok) { console.error('0.1.56 PATCH FAILED: ' + why); process.exit(1); } };
const log = (m) => console.log('lan-patch33: ' + m);

// ---- main.js: answer the channel the page actually calls ----
let main = read('main.js');
const anchor = `ipcMain.handle('ck:printer-info', async (event) => {
  if (!fromMain(event)) return null;
  try { return await probePrinter(); } catch (e) { return null; }
});`;
must(main.includes(anchor), 'the printer-info handler is not where this patch expects it');
must(!main.includes("ipcMain.handle('ck:print-doc'"), 'main.js already answers ck:print-doc');

const handler = anchor + `

// 0.1.56: the page asks for its receipt document over IPC, on 'ck:print-doc'. The preload
// offered that channel from 0.1.15 and nothing ever answered it, so the live page's print
// path died on a rejected promise and showed "Print failed" while printing nothing. The
// document goes to the same receipt handler the POST route uses: raw slip first, document
// second, printed marker kept, so the two routes cannot disagree about what was printed.
ipcMain.handle('ck:print-doc', async (event, html) => {
  if (!fromMain(event)) return { ok: false, reason: 'not allowed' };
  try {
    const h = globalThis.__ckPrintDocHandler;
    if (typeof h !== 'function') return { ok: false, reason: 'no receipt print handler yet' };
    return await h(String(html || ''));
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e).slice(0, 200) };
  }
});`;

main = main.replace(anchor, handler);
must(main.includes("ipcMain.handle('ck:print-doc'"), 'the print-doc handler did not apply');
must(main.includes('globalThis.__ckPrintDocHandler'), 'the handler does not route to the receipt handler');
try { new Function(main); } catch (e) { must(false, 'main.js does not parse after the patch: ' + e.message); }
write('main.js', main);
log('main.js answers ck:print-doc and routes it to the receipt handler');

// ---- pagebridge.js: a rejected IPC promise falls back to the POST ----
let bridge = read('pagebridge.js');
const oldWrapper = `    var __ckIpcDoc = window.ckPrintDoc;
    window.ckPrintDoc = function(html){
      if (typeof __ckIpcDoc === 'function') { try { return __ckIpcDoc(html); } catch (e) {} }
      try{
        return fetch((window.__ckShellBase || '') + '/ck/printdoc', { method:'POST', headers:{'content-type':'text/html; charset=utf-8'}, body:String(html||'') })
          .then(function(r){ return r.json(); })
          .catch(function(e){ return { ok:false, reason:'post failed: '+String((e&&e.message)||e) }; });
      }catch(e){ return Promise.resolve({ ok:false, reason:'no fetch' }); }
    };`;
must(bridge.includes(oldWrapper), 'the page bridge wrapper is not where this patch expects it');

const newWrapper = `    var __ckIpcDoc = window.ckPrintDoc;
    window.ckPrintDoc = function(html){
      var __ckPostDoc = function(){
        try{
          return fetch((window.__ckShellBase || '') + '/ck/printdoc', { method:'POST', headers:{'content-type':'text/html; charset=utf-8'}, body:String(html||'') })
            .then(function(r){ return r.json(); })
            .catch(function(e){ return { ok:false, reason:'post failed: '+String((e&&e.message)||e) }; });
        }catch(e){ return Promise.resolve({ ok:false, reason:'no fetch' }); }
      };
      if (typeof __ckIpcDoc === 'function') {
        try {
          var __ckP = __ckIpcDoc(html);
          if (__ckP && typeof __ckP.then === 'function') {
            /* 0.1.56: a channel with no handler rejects. Print slowly rather than not at all.
               A refusal from a handler that exists is passed through untouched, so a printer
               that says no is never retried into a second slip. */
            return __ckP.then(function(r){ return r; }, function(){ return __ckPostDoc(); });
          }
          if (__ckP) return __ckP;
        } catch (e) {}
      }
      return __ckPostDoc();
    };`;

bridge = bridge.replace(oldWrapper, newWrapper);
must(bridge.includes('__ckPostDoc'), 'the page bridge fallback did not apply');
must(bridge.includes('return __ckP.then(function(r){ return r; }, function(){ return __ckPostDoc(); });'), 'the bridge does not fall back on a rejected IPC promise');
write('pagebridge.js', bridge);
log('pagebridge falls back to the loopback POST when the IPC answer rejects');

// ---- package.json: this build is 0.1.56 ----
let pkg = JSON.parse(read('package.json'));
// Only the 0.1.55 line moves. The older build the updater test installs (CK_VERSION 0.1.51)
// must keep its own version, or the round trip has nothing to update from.
if (pkg.version === '0.1.55') {
  pkg.version = '0.1.56';
  write('package.json', JSON.stringify(pkg, null, 2) + '\n');
  log('version 0.1.56');
} else {
  log('version left at ' + pkg.version + ' (not the 0.1.55 line)');
}

console.log('PATCH OK: 0.1.56 answers ck:print-doc, the bridge falls back to the POST, version 0.1.56');
