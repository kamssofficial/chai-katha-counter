// 0.1.57: make the page wait for the shell's actual print result; never turn a failed spool into "printed".
import fs from 'fs';
const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const write = (p, s) => fs.writeFileSync(p, s);
const must = (v, m) => { if (!v) throw new Error(m); };

let pre = read('preload.js');
const ipcAnchor = "const { ipcRenderer } = require('electron');";
must(pre.includes(ipcAnchor), 'preload IPC anchor is missing');
if (!pre.includes('window.__ckPrintIsShell = true;')) {
  pre = pre.replace(ipcAnchor, ipcAnchor + "\nwindow.__ckPrintIsShell = true;\nwindow.__ckPrintSequence = 0;\nwindow.__ckPrintOutcomes = [];");
}
const printBlock = /window\.print = function \(\) \{[\s\S]*?\n\};/;
must(printBlock.test(pre), 'preload window.print wrapper is missing');
const newPrint = [
  'window.print = function () {',
  '  const seq = ++window.__ckPrintSequence;',
  '  const record = { seq: seq, promise: null };',
  "  record.promise = ipcRenderer.invoke('pos:print').then((result) => {",
  "    const value = result && typeof result === 'object' ? result : { ok: false, reason: 'printer returned no result' };",
  "    try { window.dispatchEvent(new CustomEvent('ckprintresult', { detail: value })); } catch (e) {}",
  "    if (value.ok) { try { window.dispatchEvent(new Event('afterprint')); } catch (e) {} }",
  '    return value;',
  '  }, (error) => {',
  "    const value = { ok: false, reason: String((error && error.message) || error || 'printer IPC failed') };",
  "    try { window.dispatchEvent(new CustomEvent('ckprintresult', { detail: value })); } catch (e) {}",
  '    return value;',
  '  });',
  '  window.__ckPrintOutcomes.push(record);',
  '  if (window.__ckPrintOutcomes.length > 50) window.__ckPrintOutcomes.shift();',
  '  return record.promise;',
  '};'
].join('\n');
pre = pre.replace(printBlock, newPrint);
const waiterAnchor = '// Mirror the identity keys (waiter name, device id) to a file via the main';
must(pre.includes(waiterAnchor), 'preload identity section anchor is missing');
if (!pre.includes('window.__ckDoPrintWaiter = true;')) {
  const waiter = [
    '// The page has a legacy 900 ms afterprint timeout. In the shell, that timeout is not',
    '// proof of paper: wrap its one print function and wait for the IPC result before the',
    '// caller may close a bill. This keeps the live page unchanged while making failure truthful.',
    'const ckInstallPrintResultWaiter = () => {',
    '  try {',
    '    if (window.__ckDoPrintWaiter) return true;',
    '    const original = window.doPrintHTML;',
    "    if (typeof original !== 'function') return false;",
    '    const wrapped = async function () {',
    '      const before = Number(window.__ckPrintSequence || 0);',
    '      const result = await original.apply(this, arguments);',
    '      if (window.__ckPrintIsShell !== true) return result;',
    '      const records = window.__ckPrintOutcomes || [];',
    '      const record = records.find((x) => x && Number(x.seq) > before);',
    "      if (!record) throw new Error('The shell did not receive the print request.');",
    '      const outcome = await record.promise;',
    '      window.__ckPrintOutcomes = records.filter((x) => x !== record);',
    "      if (!outcome || !outcome.ok) throw new Error((outcome && outcome.reason) || 'The printer did not accept the job.');",
    '      return result;',
    '    };',
    '    wrapped.__ckShellPrintWaiter = true;',
    '    window.doPrintHTML = wrapped;',
    '    window.__ckDoPrintWaiter = true;',
    '    return true;',
    '  } catch (e) { return false; }',
    '};',
    "window.addEventListener('DOMContentLoaded', ckInstallPrintResultWaiter, { once: true });",
    "window.addEventListener('load', ckInstallPrintResultWaiter, { once: true });",
    ''
  ].join('\n');
  pre = pre.replace(waiterAnchor, waiter + waiterAnchor);
}
must(pre.includes('window.__ckPrintIsShell = true;'), 'shell print marker did not apply');
must(pre.includes('window.__ckDoPrintWaiter = true;'), 'print result waiter did not apply');
must(pre.includes("new CustomEvent('ckprintresult'"), 'print result event did not apply');
write('preload.js', pre);

let lan = read('lan13.js');
const oldLanPrint = [
"      const result = await new Promise((resolve) => {",
"        event.sender.print(Object.assign({}, base, { silent: true, deviceName: '' }), (ok, reason) => {",
"          if (ok) return resolve({ ok: true });",
"          event.sender.print(Object.assign({}, base, { silent: false }), (ok2, reason2) => resolve({ ok: !!ok2, fallback: true, reason: reason || reason2 }));",
"        });",
"      });"
].join('\n');
must(lan.includes(oldLanPrint), 'LAN print IPC fallback anchor is missing');
const newLanPrint = [
"      const result = await new Promise((resolve) => {",
"        event.sender.print(Object.assign({}, base, { silent: true, deviceName: '' }), (ok, reason) => {",
"          resolve(ok ? { ok: true } : { ok: false, reason: reason || 'printer refused the job' });",
"        });",
"      });"
].join('\n');
lan = lan.replace(oldLanPrint, newLanPrint);
must(!lan.includes("event.sender.print(Object.assign({}, base, { silent: false })"), 'LAN path still opens a print dialog after failure');
write('lan13.js', lan);

let main = read('main.js');
const oldMainPrint = [
"    wc.print({ ...base, silent: true, deviceName: '' }, (ok, reason) => {",
"      if (ok) return done({ ok: true });",
"      wc.print({ ...base, silent: false }, (ok2, reason2) =>",
"        done({ ok: ok2, fallback: true, reason: reason || reason2 })",
"      );",
"    });"
].join('\n');
must(main.includes(oldMainPrint), 'main-process print fallback anchor is missing');
const newMainPrint = [
"    wc.print({ ...base, silent: true, deviceName: '' }, (ok, reason) => {",
"      done(ok ? { ok: true } : { ok: false, reason: reason || 'printer refused the job' });",
"    });"
].join('\n');
main = main.replace(oldMainPrint, newMainPrint);
must(!main.includes("wc.print({ ...base, silent: false }"), 'main print path still opens a dialog after failure');
write('main.js', main);

let test = read('lan-test16.mjs');
const bridge = "  out.bridge = await page.evaluate(() => ({ shellPrint: window.__ckPrintIsShell === true, printType: typeof window.print, stats: typeof window.__ckDocStats }));";
must(test.includes(bridge), 'patch30 bridge measurement anchor is missing');
test = test.replace(bridge, "  out.bridge = await page.evaluate(() => ({ shellPrint: window.__ckPrintIsShell === true, printType: typeof window.print, printResultWaiter: window.__ckDoPrintWaiter === true, stats: typeof window.__ckDocStats }));");
const pass = "    bridge_installed: out.bridge && out.bridge.shellPrint === true && out.bridge.printType === 'function',";
if (test.includes(pass)) {
  test = test.replace(pass, "    bridge_installed: out.bridge && out.bridge.shellPrint === true && out.bridge.printType === 'function',\n    print_result_waiter_installed: out.bridge && out.bridge.printResultWaiter === true,");
} else if (!test.includes('print_result_waiter_installed')) {
  // The page-print verdict moved to the slip check; the waiter is recorded beside it. The
  // offline case carries that verdict now, so take whichever name the file uses.
  const anchor = test.includes('    offline_page_prints_raw:') ? '    offline_page_prints_raw:' : '    live_page_prints_raw:';
  must(test.includes(anchor), 'the page-print verdict line is not where expected');
  test = test.replace(anchor, "    print_result_waiter_installed: out.bridge && out.bridge.printResultWaiter === true,\n" + anchor);
}
write('lan-test16.mjs', test);

console.log('lan-patch31: shell print reports real IPC result; failed print stays failed and never opens a dialog');
