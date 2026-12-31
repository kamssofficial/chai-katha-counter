// 0.1.56: the ledger opens in the window that carries the pendrive bridge, and the updater
// refuses any package that is not this application.
//
// Why the ledger change: the page opens the ledger with location.href, which replaces the
// counter window with a page that has no bridge. Without the bridge the page falls back to
// the browser's file picker, and that picker asks for a permission nobody at the counter can
// answer. The bridge only exists in the ledger view the shell creates itself, so a navigation
// to the ledger is turned into that view.
//
// Why the ledger address changes: the owner gate reads the device approval stored for the
// ledger's own origin, and the only screen that writes that approval is the counter app, on
// the origin the app serves. A ledger on any other origin can never be approved from that
// machine, so the address is the app's own origin plus /ledger/.
//
// Why the updater check: on 16 December an update installed a different program over the
// counter. The feed is now pinned to this application's artifact name, and the package itself
// is opened and its product name read before anything installs. Anything else is deleted and
// reported, never run.
// Run after lan-patch24..29.
import fs from 'fs';

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const write = (p, s) => fs.writeFileSync(p, s);
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

let main = read('main.js');
must(!main.includes('ckLedgerOverlayRoute'), 'lan-patch30 is already applied');

// ---- 1. the ledger comes from the page this app serves --------------------------
const oldBase = "const LEDGER_BASE = process.env.CK_LEDGER_URL || 'https://chai-katha-ledger.pages.dev/';";
must(main.includes(oldBase), 'the LEDGER_BASE line is not where it was');
main = main.replace(oldBase, "let LEDGER_BASE = process.env.CK_LEDGER_URL || '';   // set at launch: the page this app serves, plus /ledger/");

const originAnchor = "    } else {\n      APP_ORIGIN = new URL(APP_URL).origin;\n    }";
must(main.includes(originAnchor), 'the APP_ORIGIN anchor is not where it was');
main = main.replace(originAnchor, originAnchor + [
  '',
  '    // ckLedgerOverlayRoute: same origin as the page, so the device approval the app already',
  '    // holds applies to the ledger too. A ledger on another origin could never be approved here.',
  "    if (!LEDGER_BASE) LEDGER_BASE = APP_ORIGIN + '/ledger/';",
].join('\n'));

// ---- 2. a tap on the ledger opens the bridge view, not a replacement for the POS ---
const navAnchor = "  mainWindow.webContents.on('will-navigate', (e, u) => {\n    if (!u.startsWith(APP_ORIGIN)) e.preventDefault();\n  });";
must(main.includes(navAnchor), 'the counter window will-navigate handler is not where it was');
main = main.replace(navAnchor, [
  "  mainWindow.webContents.on('will-navigate', (e, u) => {",
  '    // ckLedgerOverlayRoute: the ledger belongs in the view that has the pendrive bridge.',
  '    if (LEDGER_BASE && String(u).startsWith(LEDGER_BASE)) {',
  '      e.preventDefault();',
  "      try { openLedger(u); } catch (err) { ckDiag('ledger overlay open failed: ' + ((err && err.message) || err)); }",
  '      return;',
  '    }',
  '    if (!u.startsWith(APP_ORIGIN)) e.preventDefault();',
  '  });',
].join('\n'));

// ---- 3. the updater refuses anything that is not this application ----------------
const autoAnchor = '    ckUpdater.autoDownload = true;';
must(main.includes(autoAnchor), 'the autoDownload line is not where it was');
main = main.replace(autoAnchor, '    ckUpdater.autoDownload = false;   // 0.1.56: download only after the package is identified');

const availAnchor = "    ckUpdater.on('update-available', (i) => { ckUpdateState.phase = 'downloading'; ckUpdateState.version = (i && i.version) || ''; ckUpdateState.percent = 0; pushUpdateState(); updLog('available ' + ckUpdateState.version); });";
must(main.includes(availAnchor), 'the update-available handler is not where it was');

const HELPERS = [
  '    // 0.1.56: is this package this application? Checked twice: the artifact name in the',
  '    // feed, then the product name inside the file itself before anything installs.',
  '    const ckUpdateArtifactOk = (i) => {',
  '      try {',
  '        const files = (i && i.files) || [];',
  '        if (!files.length) return false;',
  '        return files.every((f) => /^Chai-Katha-Counter-Setup-[0-9A-Za-z.\\-]+\\.exe(\\.blockmap)?$/i.test(String((f && f.url) || f && f.path || "").split("/").pop() || ""));',
  '      } catch (e) { return false; }',
  '    };',
  '    const ckUpdateFile = () => {',
  '      try { const h = ckUpdater.downloadedUpdateHelper; if (h && h.file) return String(h.file); } catch (e) {}',
  '      try {',
  '        // electron-updater keeps pending downloads under LOCALAPPDATA for an NSIS build,',
  '        // and under APPDATA on some setups. Look in both.',
  '        const roots = [process.env.LOCALAPPDATA || "", path.dirname(app.getPath("userData"))].filter(Boolean);',
  '        let best = "", bestT = 0;',
  '        for (const base of roots) for (const n of fs.readdirSync(base)) {',
  '          if (!/-updater$/i.test(n)) continue;',
  '          const dir = path.join(base, n, "pending");',
  '          let names = [];',
  '          try { names = fs.readdirSync(dir); } catch (e) { continue; }',
  '          for (const f of names) {',
  '            if (!/\\.exe$/i.test(f)) continue;',
  '            const p = path.join(dir, f);',
  '            let t = 0;',
  '            try { t = fs.statSync(p).mtimeMs; } catch (e) { continue; }',
  '            if (t > bestT) { bestT = t; best = p; }',
  '          }',
  '        }',
  '        return best;',
  '      } catch (e) { return ""; }',
  '    };',
  '    const ckUpdateProduct = (exe) => {',
  '      try {',
  '        const out = require("child_process").execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",',
  '          "(Get-Item -LiteralPath \'" + String(exe).replace(/\'/g, "\'\'") + "\').VersionInfo.ProductName"],',
  '          { encoding: "utf8", timeout: 20000, windowsHide: true });',
  '        return String(out || "").trim();',
  '      } catch (e) { updLog("product check failed: " + ((e && e.message) || e)); return ""; }',
  '    };',
  '    const ckUpdateRefuse = (why) => {',
  '      ckUpdateState.phase = "error";',
  '      ckUpdateState.ready = false;',
  '      ckUpdateState.error = why;',
  '      pushUpdateState();',
  '      updLog("refused update: " + why);',
  '    };',
].join('\n');

const NEW_AVAIL = [
  "    ckUpdater.on('update-available', (i) => {",
  "      ckUpdateState.phase = 'checking';",
  "      ckUpdateState.version = (i && i.version) || '';",
  '      ckUpdateState.percent = 0;',
  '      pushUpdateState();',
  "      updLog('available ' + ckUpdateState.version);",
  '      if (!ckUpdateArtifactOk(i)) { ckUpdateRefuse("The update on the feed is not the Chai Katha Counter. Nothing was downloaded."); return; }',
  '      ckUpdateState.phase = "downloading";',
  '      pushUpdateState();',
  '      try { const r = ckUpdater.download(); if (r && r.catch) r.catch((e) => updLog("download failed " + ((e && e.message) || e))); }',
  '      catch (e) { updLog("download threw " + ((e && e.message) || e)); }',
  '    });',
].join('\n');
main = main.replace(availAnchor, HELPERS + '\n' + NEW_AVAIL);

const dlAnchor = "    ckUpdater.on('update-downloaded', (i) => { ckUpdateState.phase = 'ready'; ckUpdateState.ready = true; ckUpdateState.version = (i && i.version) || ckUpdateState.version; ckUpdateState.percent = 100; pushUpdateState(); updLog('downloaded ' + ckUpdateState.version + ', installs when the counter closes'); });";
must(main.includes(dlAnchor), 'the update-downloaded handler is not where it was');
const NEW_DL = [
  "    ckUpdater.on('update-downloaded', (i) => {",
  '      const exe = ckUpdateFile();',
  '      const product = exe ? ckUpdateProduct(exe) : "";',
  '      const nameOk = ckUpdateArtifactOk(i);',
  '      if (!exe || !nameOk || !/^Chai Katha Counter$/i.test(product)) {',
  '        try { if (exe) fs.unlinkSync(exe); } catch (e) {}',
  '        ckUpdateRefuse("This update is not the Chai Katha Counter. Nothing was installed.");',
  '        updLog("package check: exe=" + exe + " nameOk=" + nameOk + " product=" + product);',
  '        return;',
  '      }',
  "      ckUpdateState.phase = 'ready';",
  '      ckUpdateState.ready = true;',
  '      ckUpdateState.version = (i && i.version) || ckUpdateState.version;',
  '      ckUpdateState.percent = 100;',
  '      pushUpdateState();',
  "      updLog('downloaded ' + ckUpdateState.version + ', product name checked, installs when the counter closes');",
  '    });',
].join('\n');
main = main.replace(dlAnchor, NEW_DL);

// ---- 4. prove it ---------------------------------------------------------------
must(main.includes("if (!LEDGER_BASE) LEDGER_BASE = APP_ORIGIN + '/ledger/';"), 'the ledger address was not set');
must(main.includes('ckLedgerOverlayRoute'), 'the overlay route did not apply');
must(main.includes('ckUpdateArtifactOk'), 'the artifact check did not apply');
must(main.includes('ckUpdateProduct'), 'the package product check did not apply');
must(main.includes('ckUpdater.autoDownload = false;'), 'the updater still downloads before identifying the package');
must(!main.includes("'https://chai-katha-ledger.pages.dev/'"), 'the old ledger address is still in the shell');

write('main.js', main);
console.log('lan-patch30: ledger opens in the bridge view on the app\u2019s own origin; updater identifies the package before it installs');

// 0.1.56 runs next: the print-doc channel the live page asks for, and the bridge fallback.
await import('./lan-patch33.mjs');
