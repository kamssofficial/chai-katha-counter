// Injected into the counter page by main.js after it loads.
//
// It carries the page-side helpers only. It deliberately does not define
// window.ckPrintDoc: that document bridge was removed because window.print through
// the shell's print gate is the only path that has ever put bytes on the printer
// port, while the document post failed on both origins once the bridge installed.
// Do not restore it.
module.exports = `(function(){
  try{
    if (window.__ckPageBridge) return 'already';
    window.__ckPageBridge = true;
    // 0.1.55: the page is the live site now, so a relative /ck/ path is the website, not the
    // shell. Name the shell's address; it is loopback and allowed from a secure page.
    window.__ckShellBase = 'http://127.0.0.1:41739';
    // No window.ckPrintDoc here, on any origin: see the note at the top of this file.
    var shellBase = String(window.__ckShellBase || '');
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
        if (S.view !== 'home' || S.editOrderId || S.pendingPick || S.printedEdit) return 'bill';
        if (Object.values(S.cart || {}).some(function(x){ return x && x.qty > 0; })) return 'bill';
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
