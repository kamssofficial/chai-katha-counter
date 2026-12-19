// 0.1.55: report POS activity over preload IPC, but leave printing on window.print().
//
// The live page's fast print path is window.print(), intercepted by lan13.js and converted
// to a raw ESC/POS slip. Offering ckPrintDoc makes the page choose the slow document path
// instead, so this patch deliberately removes that function from both preload and page bridge.
// The local HTTP printdoc route remains for a page served from this PC as a fallback.
//
// The page's CSP blocks loopback fetches from the live site. POS busy reports therefore use
// preload IPC. Only bill/print/sync activity blocks update checks; a continuous busy state
// may defer checks for at most one hour. Actual installs remain blocked while activity is live.
// Run after lan-patch24..28.
import fs from 'fs';

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const write = (p, s) => fs.writeFileSync(p, s);
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

let main = read('main.js');
let pre = read('preload.js');
let bridge = read('pagebridge.js');

// ---- 1. one shared, timestamped POS-busy record -------------------------------
const handlerAnchor = "  ipcMain.handle('ck:update-now', (event) => ckInstallNow(event));";
must(main.includes(handlerAnchor), 'the update-now handler is not where it was');
must(!main.includes('ck:pos-state-ipc'), 'the pos-state IPC handler is already there');
must(!main.includes("ipcMain.handle('ck:print-doc'"), 'unexpected receipt IPC handler already exists');

const busyIpc = [
  '  // Preserve the start of a continuous blocking interval; renderer heartbeats must not reset its age.',
  '  globalThis.__ckSetPosBusy = (busy, why) => {',
  '    const now = Date.now();',
  "    const reason = String(why || '');",
  '    const blocking = !!busy && /(bill|print|sync)/i.test(reason);',
  '    const previous = globalThis.__ckPosBusy;',
  "    const wasBlocking = !!(previous && previous.busy && /(bill|print|sync)/i.test(String(previous.why || '')));",
  '    const since = blocking ? (wasBlocking && Number(previous.since) > 0 ? Number(previous.since) : now) : 0;',
  '    globalThis.__ckPosBusy = { busy: !!busy, why: reason, at: now, since };',
  '  };',
  "  ipcMain.handle('ck:pos-state-ipc', (event, msg) => {",
  '    if (!fromMain(event)) return { ok: false };',
  '    const m = msg || {};',
  '    globalThis.__ckSetPosBusy(!!m.busy, m.why);',
  '    return { ok: true };',
  '  });'
].join('\n');
main = main.replace(handlerAnchor, handlerAnchor + '\n' + busyIpc);

// Keep install protection strict, but ignore non-blocking page UI such as a startup sheet.
const busyGuard = /  const ckPosBusy = \(\) => \{[\s\S]*?\n  \};/;
must(busyGuard.test(main), 'the updater busy guard anchor is missing');
main = main.replace(busyGuard, [
  '  const ckPosBusy = () => {',
  '    try {',
  '      const b = globalThis.__ckPosBusy;',
  "      if (b && b.busy && /(bill|print|sync)/i.test(String(b.why || ''))) return String(b.why || 'pos busy');",
  '    } catch (e) {}',
  "    try { if (ckPrintInFlight > 0) return 'printing'; } catch (e) {}",
  "    return '';",
  '  };'
].join('\n'));

// A check may defer for a genuine bill/print/sync, but not indefinitely.
const oldCheck = [
  '      const busy = ckPosBusy();',
  "      if (busy) { updLog('check skipped, ' + busy); setTimeout(ckCheck, 10 * 60 * 1000); return; }"
].join('\n');
must(main.includes(oldCheck), 'the scheduled update-check guard is missing');
main = main.replace(oldCheck, [
  '      const busy = ckPosBusy();',
  '      const b = globalThis.__ckPosBusy;',
  '      const busyFor = busy && b && Number(b.since) > 0 ? Date.now() - Number(b.since) : 0;',
  '      const busyLimitReached = !!(busy && busyFor >= 60 * 60 * 1000);',
  "      if (busy && !busyLimitReached) { updLog('check skipped, ' + busy); setTimeout(ckCheck, 10 * 60 * 1000); return; }",
  "      if (busyLimitReached) updLog('busy limit reached after one hour; checking anyway, ' + busy);"
].join('\n'));

// The offline/local page still uses HTTP. Give it the same timestamp semantics as IPC.
const oldHttpSet = "globalThis.__ckPosBusy = { busy: !!msg.busy, why: String(msg.why || ''), at: Date.now() };";
must(main.includes(oldHttpSet), 'the local pos-state HTTP route is missing');
main = main.replace(oldHttpSet, 'globalThis.__ckSetPosBusy(!!msg.busy, msg.why);');

// ---- 2. preload exposes busy state only; it must not expose document printing --
pre = pre.replace(/\n?window\.ckPrintDoc\s*=\s*function\s*\([^)]*\)\s*\{[\s\S]*?\n\};\s*/g, '\n');
must(!pre.includes('window.ckPrintDoc'), 'preload still exposes the document print function');
if (!pre.includes('window.ckPosState')) {
  pre = pre.replace(/\s*$/, '\n') + [
    '',
    '// The live page CSP blocks loopback HTTP; report POS state over preload IPC.',
    'window.ckPosState = function (busy, why) {',
    "  try { return ipcRenderer.invoke('ck:pos-state-ipc', { busy: !!busy, why: String(why || '') }); }",
    "  catch (e) { return Promise.resolve({ ok: false }); }",
    '};',
    ''
  ].join('\n');
}

// ---- 3. bridge reports bill/print/sync, never offers ckPrintDoc ---------------
const docBlock = /\n    window\.ckPrintDoc = function\(html\)\{[\s\S]*?\n    \};\n/;
must(docBlock.test(bridge), 'the pagebridge document-print function is not where expected');
bridge = bridge.replace(docBlock, '\n');
must(!bridge.includes('window.ckPrintDoc'), 'pagebridge still exposes the document print function');

const pollOld = "fetch('/ck/pos-state', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ busy: !!why, why: why }) }).catch(function(){});";
must(bridge.includes(pollOld), 'the busy poller is not where it was');
bridge = bridge.replace(pollOld, [
  "if (typeof window.ckPosState === 'function') { try { window.ckPosState(!!why, why); } catch (e) {} }",
  "          else { fetch('/ck/pos-state', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ busy: !!why, why: why }) }).catch(function(){}); }"
].join(' '));

must(bridge.includes("return 'view';"), 'active bill view reason is missing');
must(bridge.includes("return 'cart';"), 'active cart reason is missing');
bridge = bridge.replace("return 'view';", "return 'bill';");
bridge = bridge.replace("return 'cart';", "return 'bill';");

// ---- 4. fail the patch if either invariant was not applied --------------------
must(main.includes("ipcMain.handle('ck:pos-state-ipc'"), 'the busy IPC handler did not apply');
must(main.includes('busyFor >= 60 * 60 * 1000'), 'the one-hour update-check cap did not apply');
must(main.includes('/(bill|print|sync)/i.test(String(b.why || \'\'))'), 'the updater does not filter non-blocking UI states');
must(pre.includes('window.ckPosState'), 'the preload did not expose the busy IPC channel');
const printDocAssignment = /window\\.ckPrintDoc\\s*=\\s*function/;
must(!printDocAssignment.test(pre), 'preload still defines the document print function');
must(!printDocAssignment.test(bridge), 'pagebridge still defines the document print function');
must(bridge.includes("return 'bill';"), 'active bill/cart states are not classified as bill activity');

write('main.js', main);
write('preload.js', pre);
write('pagebridge.js', bridge);
console.log('lan-patch29: busy reports use IPC; document printing is not offered; update checks have a one-hour busy cap');
