// 0.1.56: route the page's sole window.print() path through raw ESC/POS first.
import fs from 'fs';
const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const write = (p, s) => fs.writeFileSync(p, s);
const must = (v, m) => { if (!v) throw new Error(m); };

let lan = read('lan13.js');
const oldGo = "          const go = (why) => { logf('print gate: allowing ' + (key || '(no id)') + (why ? ' - ' + why : '')); const wrapped = (ok, reason) => { if (ok && key && kind !== 'qr' && kind !== 'test') markPrinted(key); try { cb(ok, reason); } catch (e) {} }; try { return origPrint.call(wc, options, wrapped); } catch (e) { logf('print gate: printer call failed ' + ((e && e.message) || e)); try { cb(false, 'print failed'); } catch (e2) {} } };";
must(lan.includes(oldGo), 'the WebContents print gate go() anchor is missing');
const newGo = [
"          const go = (why, targetId, targetKind) => {",
"            const pid = String(targetId || '');",
"            const pkind = String(targetKind || kind || '').toLowerCase();",
"            const pkey = pid ? pid + ':' + (pkind || 'bill') : key;",
"            logf('print gate: allowing ' + (pkey || '(no id)') + (why ? ' - ' + why : ''));",
"            const fallback = () => {",
"              const wrapped = (ok, reason) => { if (ok && pkey && pkind !== 'qr' && pkind !== 'test') markPrinted(pkey); try { cb(ok, reason); } catch (e) {} };",
"              try { return origPrint.call(wc, options, wrapped); }",
"              catch (e) { logf('print gate: printer call failed ' + ((e && e.message) || e)); try { cb(false, 'print failed'); } catch (e2) {} }",
"            };",
"            // window.print() is the only page-facing print API. Turn its bill/KOT",
"            // request into ESC/POS here; Chromium's document print is only a fallback",
"            // when raw printing cannot be completed.",
"            if ((pkind === 'bill' || pkind === 'kot') && pid) {",
"              Promise.resolve().then(async () => {",
"                try {",
"                  const job = await jobFor(pid, pkind);",
"                  if (job) {",
"                    job.kind = pkind;",
"                    const raw = await printRaw(job);",
"                    if (raw.ok) { markPrinted(pkey); logf('window.print raw ' + pkey + ' ' + raw.bytes + ' bytes in ' + raw.ms + ' ms'); try { cb(true); } catch (e) {} return; }",
"                    if (raw.device) { logf('window.print not printed for ' + pkey + ': ' + (raw.reason || 'the device did not take it')); try { cb(false, raw.reason || 'the printer did not take the slip'); } catch (e) {} return; }",
"                    logf('window.print raw unavailable for ' + pkey + ': ' + (raw.reason || 'unknown') + '; using document fallback');",
"                  } else { logf('window.print has no receipt data for ' + pkey + '; using document fallback'); }",
"                } catch (e) { logf('window.print raw attempt failed for ' + pkey + ': ' + ((e && e.message) || e)); }",
"                fallback();",
"              });",
"              return;",
"            }",
"            return fallback();",
"          };"
].join('\n');
lan = lan.replace(oldGo, newGo);
const oldId = "            if (id) return go('');";
must(lan.includes(oldId), 'identified bill/KOT print branch is missing');
lan = lan.replace(oldId, "            if (id) return go('', id, kind || 'bill');");
const oldDerived = "              return go('id read from the counter screen: ' + dkey);";
must(lan.includes(oldDerived), 'derived bill print branch is missing');
lan = lan.replace(oldDerived, "              return go('id read from the counter screen: ' + dkey, derived, kind || 'bill');");
const oldNoKind = "              return go('no kind, id read from the counter screen: ' + dkey);";
must(lan.includes(oldNoKind), 'no-kind derived bill branch is missing');
lan = lan.replace(oldNoKind, "              return go('no kind, id read from the counter screen: ' + dkey, derived, 'bill');");
write('lan13.js', lan);

let test = read('lan-test16.mjs');
const oldBridge = "  out.bridge = await page.evaluate(() => ({ ckPrintDoc: typeof window.ckPrintDoc, stats: typeof window.__ckDocStats }));";
// The source may already carry the page-print check this patch used to add; when it does,
// there is nothing to rewrite and the patch passes rather than failing on its own work.
if (test.includes(oldBridge)) {
  test = test.replace(oldBridge, "  out.bridge = await page.evaluate(() => ({ shellPrint: window.__ckPrintIsShell === true, printType: typeof window.print, stats: typeof window.__ckDocStats }));");
}
const oldPass = "    bridge_installed: out.bridge && out.bridge.ckPrintDoc === 'function',";
if (test.includes(oldPass)) {
  test = test.replace(oldPass, "    bridge_installed: out.bridge && out.bridge.shellPrint === true && out.bridge.printType === 'function',");
}
write('lan-test16.mjs', test);

let pre = read('preload.js');
const storageStart = "const _setItem = localStorage.setItem.bind(localStorage);";
const storageEnd = "};\n\n// Printer geometry";
must(pre.includes(storageStart) && pre.includes(storageEnd), 'preload storage wrapper anchors are missing');
if (!pre.includes('try {\n  const _setItem = localStorage.setItem.bind(localStorage);')) {
  pre = pre.replace(storageStart, "try {\n  " + storageStart).replace(storageEnd, "};\n} catch (e) {}\n\n// Printer geometry");
}
must(pre.includes('try {\n  const _setItem = localStorage.setItem.bind(localStorage);'), 'preload storage access is not guarded');
write('preload.js', pre);

console.log('lan-patch30: window.print routes bill/KOT jobs to raw ESC/POS; bridge gate verifies the shell print marker');
