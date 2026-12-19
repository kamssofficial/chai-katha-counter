// 0.1.55: the page tells the shell about an open bill over the shell's own channel, not the network.
//
// What the shell's log said on the last run, in the page's own words:
//   Refused to connect to 'http://127.0.0.1:41739/ck/pos-state' because it violates the following
//   Content Security Policy directive: "connect-src 'self' https://*.supabase.co wss://*.supabase.co"
// The shell's server was up the whole time - "shell server for the page: http://127.0.0.1:41739" is
// in the same log - but the page's own security policy forbids it from connecting there. No header
// the shell sends can change that; the policy is the page's.
//
// So the two things the page sends go through the preload's IPC channel instead, which no browser
// policy can block: the open-bill state, and the receipt document when the preload offers one.
// The HTTP routes stay as they are for the case where the page is served from the PC.
// Run after lan-patch24..28.
import fs from 'fs';

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const write = (p, s) => fs.writeFileSync(p, s);
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

let main = read('main.js');
let pre = read('preload.js');
let bridge = read('pagebridge.js');

// ---- 1. the shell takes the open-bill state over IPC ---------------------------
const handlerAnchor = "  ipcMain.handle('ck:update-now', (event) => ckInstallNow(event));";
must(main.includes(handlerAnchor), 'the update-now handler is not where it was');
must(!main.includes('ck:pos-state-ipc'), 'the pos-state IPC handler is already there');
must(!main.includes("ipcMain.handle('ck:print-doc'"), 'the receipt IPC handler is already there');
const printHandler = [
  "  ipcMain.handle('ck:print-doc', async (event, html) => {",
  "    if (!fromMain(event)) return { ok: false, reason: 'not allowed' };",
  "    if (typeof html !== 'string' || !html.trim() || html.length > 4000000) return { ok: false, reason: 'invalid receipt document' };",
  "    const doc = new BrowserWindow({ show: false, width: 400, height: 800, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } });",
  "    ckPrintInFlight++;",
  "    try {",
  "      await doc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));",
  "      const printed = await new Promise((resolve) => doc.webContents.print({ silent: true, printBackground: true, deviceName: '' }, (ok, reason) => resolve({ ok: !!ok, reason: reason || '' })));",
  "      return printed.ok ? { ok: true } : { ok: false, reason: printed.reason || 'silent receipt print failed' };",
  "    } catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }",
  "    finally { ckPrintInFlight = Math.max(0, ckPrintInFlight - 1); try { if (!doc.isDestroyed()) doc.destroy(); } catch (e) {} }",
  "  });",
].join('\\n');
main = main.replace(handlerAnchor, handlerAnchor + '\\n' + printHandler);
main = main.replace(handlerAnchor, handlerAnchor + '\n' + [
  '  // 0.1.55: the page cannot reach the loopback server - its own Content Security Policy forbids',
  '  // it - so the open-bill state comes through the preload instead. Same shape as the HTTP route.',
  "  ipcMain.handle('ck:pos-state-ipc', (event, msg) => {",
  '    if (!fromMain(event)) return { ok: false };',
  '    const m = msg || {};',
  "    globalThis.__ckPosBusy = { busy: !!m.busy, why: String(m.why || ''), at: Date.now() };",
  '    return { ok: true };',
  '  });',
].join('\n'));

// ---- 2. the preload offers it to the page --------------------------------------
must(pre.includes('window.ckUpdateNow'), 'the preload is not the one this patch expects');
if (!pre.includes('window.ckPosState')) {
  pre = pre.replace(/\s*$/, '\n') + [
    '',
    '// 0.1.55: the page reports whether a bill is open. The loopback HTTP route is blocked by the',
    "// page's own Content Security Policy, so this goes over IPC, which no page policy can stop.",
    'window.ckPosState = function (busy, why) {',
    "  try { return ipcRenderer.invoke('ck:pos-state-ipc', { busy: !!busy, why: String(why || '') }); }",
    "  catch (e) { return Promise.resolve({ ok: false }); }",
    '};',
    ''
  ].join('\n');
}

// ---- 3. the page's bridge uses it, and keeps the preload's print path ----------
const pollOld = "fetch((window.__ckShellBase || '') + '/ck/pos-state', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ busy: !!why, why: why }) }).catch(function(){});";
must(bridge.includes(pollOld), 'the busy poller is not where it was');
bridge = bridge.replace(pollOld, [
  "if (typeof window.ckPosState === 'function') { try { window.ckPosState(!!why, why); } catch (e) {} }",
  "          else { fetch((window.__ckShellBase || '') + '/ck/pos-state', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ busy: !!why, why: why }) }).catch(function(){}); }",
].join(' '));

const docOld = '    window.ckPrintDoc = function(html){';
must(bridge.includes(docOld), 'the print bridge is not where it was');
bridge = bridge.replace(docOld, [
  '    // 0.1.55: the preload already offers a print path over IPC, and the page\'s own security',
  '    // policy blocks the loopback POST. Keep the preload\'s, and fall back to the POST only if',
  '    // there is none.',
  '    var __ckIpcDoc = window.ckPrintDoc;',
  '    window.ckPrintDoc = function(html){',
  '      if (typeof __ckIpcDoc === \'function\') { try { return __ckIpcDoc(html); } catch (e) {} }',
].join('\n'));

// ---- 4. prove it ---------------------------------------------------------------
must(main.includes("ipcMain.handle('ck:pos-state-ipc'"), 'the IPC handler did not apply');
must(main.includes("ipcMain.handle('ck:print-doc'"), 'the receipt IPC handler did not apply');
must(pre.includes('window.ckPosState'), 'the preload did not get the channel');
must(bridge.includes('window.ckPosState(!!why, why)'), 'the poller does not use the channel');
must(bridge.includes('var __ckIpcDoc = window.ckPrintDoc;'), 'the print bridge does not keep the preload path');

write('main.js', main);
write('preload.js', pre);
write('pagebridge.js', bridge);
console.log('lan-patch29: the open-bill state and the receipt document go over IPC, not the blocked loopback');
