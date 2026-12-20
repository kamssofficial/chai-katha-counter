// Injected into the counter page by main.js after it loads.
//
// Why this exists: the page prints its receipt document by calling
// window.ckPrintDoc(html) when the shell offers it, and otherwise falls back to
// window.print(), which prints the whole counter page through the print
// stylesheet - a full A4 raster that takes seconds. The preload bridge that was
// supposed to offer it did not load in the shipped build, so the shell offers it
// from here instead: same origin as the page, a POST to the shell's own local
// server, which works with no internet at all.
module.exports = `(function(){
  try{
    if (window.__ckPageBridge) return 'already';
    window.__ckPageBridge = true;
    // The document bridge is for the packaged loopback page only. The live
    // origin keeps its window.print override because its CSP blocks loopback fetches.
    var shellBase = String(window.__ckShellBase || '');
    var shellUrl = null;
    try { shellUrl = new URL(shellBase); } catch (e) {}
    if (shellUrl && shellUrl.protocol === 'http:' && shellUrl.hostname === '127.0.0.1' &&
        !shellUrl.username && !shellUrl.password && shellUrl.pathname === '/' && !shellUrl.search && !shellUrl.hash &&
        window.location && window.location.origin === shellUrl.origin) {
      window.ckPrintDoc = function(html){
        try{
          return fetch(shellBase + '/ck/printdoc', { method:'POST', headers:{'content-type':'text/html; charset=utf-8'}, body:String(html||'') })
            .then(function(r){ return r.json(); })
            .catch(function(e){ return { ok:false, reason:'post failed: '+String((e&&e.message)||e) }; });
        }catch(e){ return Promise.resolve({ ok:false, reason:'no fetch' }); }
      };
    }
    // Sizes of the pieces of the receipt document, so a large document can be
    // explained instead of guessed at.
    window.__ckDocStats = function(){
      try{
        var doc = (typeof ckReceiptDocHTML==='function') ? ckReceiptDocHTML() : '';
        var m = doc.match(/<style>([\\s\\S]*?)<\\/style>/);
        var tp = document.getElementById('thermalPage');
        var a = document.getElementById('printArea');
        return { preload:(typeof window.__ckPreload!=='undefined'?window.__ckPreload:'missing'), doc:doc.length, style:(m?m[1].length:-1), tp:(tp?tp.textContent.length:-1), area:(a?a.outerHTML.length:-1),
                 fontFace:(doc.match(/@font-face/g)||[]).length, remote:(doc.match(/https?:\\/\\//g)||[]).length };
      }catch(e){ return { err:String((e&&e.message)||e) }; }
    };
    // 0.1.44: the shell installs a downloaded app update when the counter
    // closes, and only when nothing is open. Tell it, every few seconds, whether
    // the POS is in the middle of something.
    window.__ckBusyWhy = function(){
      try{
        if (typeof S === 'undefined') return 'no-state';
        if (S.view !== 'home' || S.editOrderId || S.pendingPick || S.printedEdit) return 'view';
        if (Object.values(S.cart || {}).some(function(x){ return x && x.qty > 0; })) return 'cart';
        if (typeof pendingPrints !== 'undefined' && pendingPrints) return 'printing';
        return '';
      }catch(e){ return 'err'; }
    };
    try{
      setInterval(function(){
        var why = '';
        try{ why = window.__ckBusyWhy() || ''; }catch(e){ why = 'err'; }
        try{ if(typeof window.ckPosState==='function') window.ckPosState(!!why, why); }catch(e){}
      }, 4000);
    }catch(e){}
    return 'installed';
  }catch(e){ return 'failed: '+String((e&&e.message)||e); }
})()`;
