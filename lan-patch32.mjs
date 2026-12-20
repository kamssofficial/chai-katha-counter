// 0.1.58: the update check says which of three things happened, and never lets "I could not
// reach GitHub" read as "there is nothing new". A counter that quietly reports no update when
// its check failed is worse than one that says the check failed.
//
//   update available  -> "Update <version> is downloading"
//   up to date        -> "You have the latest version"
//   could not check   -> "Could not check for updates: GitHub could not be reached"
//
// electron-updater answers "No published versions on GitHub" both when the feed is genuinely
// empty and when GitHub refuses the request, so the shell probes the releases API itself before
// it repeats that sentence to the shop.
import fs from 'fs';
const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const write = (p, s) => fs.writeFileSync(p, s);
const must = (v, m) => { if (!v) throw new Error(m); };

let main = read('main.js');

// ---- 1. the state carries a sentence and whether the feed was reachable ----
const stateOld = "const ckUpdateState = { phase: 'idle', version: '', percent: 0, error: '', checkedAt: 0, current: app.getVersion(), disabled: false, ready: false };";
must(main.includes(stateOld), 'update state literal is not where expected');
const stateNew = [
  "const ckUpdateState = { phase: 'idle', version: '', percent: 0, error: '', checkedAt: 0, current: app.getVersion(), disabled: false, ready: false, message: '', reachable: true };",
  "  // What the shop reads in Settings. Three states, three sentences, and the third one never",
  "  // wears the second one's words.",
  "  const ckSayLatest = () => { ckUpdateState.message = 'You have the latest version'; ckUpdateState.reachable = true; };",
  "  const ckSayChecking = () => { ckUpdateState.message = 'Checking for updates'; };",
  "  const ckSayAvailable = (v) => { ckUpdateState.message = 'Update ' + (v || '') + ' is downloading'; ckUpdateState.reachable = true; };",
  "  const ckSayReady = (v) => { ckUpdateState.message = 'Update ' + (v || '') + ' is ready; it installs when the counter closes'; ckUpdateState.reachable = true; };",
  "  const ckSayNoVersions = () => { ckUpdateState.message = 'No published versions on GitHub'; ckUpdateState.reachable = true; };",
  "  const ckSayUnreachable = () => { ckUpdateState.message = 'Could not check for updates: GitHub could not be reached'; ckUpdateState.reachable = false; };",
  "  const ckSayOther = (m) => { ckUpdateState.message = String(m || ''); };",
  "  // Our own read of the releases listing, used only to tell an empty feed apart from a feed",
  "  // that refused to answer. No dependency on what electron-updater decided to call the error.",
  "  const ckProbeListing = () => new Promise((resolve) => {",
  "    try {",
  "      const https = require('https');",
  "      const req = https.get({",
  "        host: 'api.github.com',",
  "        path: '/repos/kamssofficial/chai-katha-counter/releases?per_page=100',",
  "        headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'chai-katha-counter' },",
  "        timeout: 6000,",
  "      }, (res) => {",
  "        let body = '';",
  "        res.on('data', (c) => { body += c; if (body.length > 400000) { try { res.destroy(); } catch (e) {} } });",
  "        res.on('end', () => {",
  "          if (res.statusCode !== 200) return resolve({ ok: false, why: 'HTTP ' + res.statusCode });",
  "          try {",
  "            const all = JSON.parse(body || '[]');",
  "            const normal = (Array.isArray(all) ? all : []).filter((x) => x && !x.draft && !x.prerelease);",
  "            resolve({ ok: true, normal: normal.length });",
  "          } catch (e) { resolve({ ok: false, why: 'unreadable listing' }); }",
  "        });",
  "      });",
  "      req.on('timeout', () => { try { req.destroy(); } catch (e) {} resolve({ ok: false, why: 'timed out' }); });",
  "      req.on('error', (e) => resolve({ ok: false, why: String((e && e.message) || e) }));",
  "    } catch (e) { resolve({ ok: false, why: String((e && e.message) || e) }); }",
  "  });",
  "  const ckClassifyFailure = async (why) => {",
  "    const m = String(why || '');",
  "    const net = /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|net::ERR|socket hang up|HttpError: (?:4\\d\\d|5\\d\\d)|status code (?:4\\d\\d|5\\d\\d)/i.test(m);",
  "    if (net) { ckSayUnreachable(); return ckUpdateState.message; }",
  "    if (/no published versions/i.test(m)) {",
  "      const p = await ckProbeListing();",
  "      if (!p.ok) { updLog('listing unreadable while the feed said no versions: ' + p.why); ckSayUnreachable(); return ckUpdateState.message; }",
  "      if (p.normal === 0) { ckSayNoVersions(); return ckUpdateState.message; }",
  "      ckSayOther('GitHub lists ' + p.normal + ' published version(s) but the update feed could not be read');",
  "      return ckUpdateState.message;",
  "    }",
  "    ckSayOther(m);",
  "    return ckUpdateState.message;",
  "  };",
].join('\n');
main = main.replace(stateOld, stateNew);

// ---- 2. every event sets its own sentence ----------------------------------
const ev = [
  ["ckUpdater.on('checking-for-update', () => { ckUpdateState.phase = 'checking'; ckUpdateState.checkedAt = Date.now(); pushUpdateState(); updLog('checking'); });",
   "ckUpdater.on('checking-for-update', () => { ckUpdateState.phase = 'checking'; ckUpdateState.checkedAt = Date.now(); ckSayChecking(); pushUpdateState(); updLog('checking'); });"],
  ["ckUpdater.on('update-available', (i) => { ckUpdateState.phase = 'downloading'; ckUpdateState.version = (i && i.version) || ''; ckUpdateState.percent = 0; pushUpdateState(); updLog('available ' + ckUpdateState.version); });",
   "ckUpdater.on('update-available', (i) => { ckUpdateState.phase = 'downloading'; ckUpdateState.version = (i && i.version) || ''; ckUpdateState.percent = 0; ckSayAvailable(ckUpdateState.version); pushUpdateState(); updLog('available ' + ckUpdateState.version); });"],
  ["ckUpdater.on('update-not-available', () => { ckUpdateState.phase = 'current'; ckUpdateState.checkedAt = Date.now(); pushUpdateState(); updLog('not available'); });",
   "ckUpdater.on('update-not-available', () => { ckUpdateState.phase = 'current'; ckUpdateState.checkedAt = Date.now(); ckUpdateState.error = ''; ckSayLatest(); pushUpdateState(); updLog('not available'); });"],
  ["ckUpdater.on('update-downloaded', (i) => { ckUpdateState.phase = 'ready'; ckUpdateState.ready = true; ckUpdateState.version = (i && i.version) || ckUpdateState.version; ckUpdateState.percent = 100; pushUpdateState(); updLog('downloaded ' + ckUpdateState.version + ', installs when the counter closes'); });",
   "ckUpdater.on('update-downloaded', (i) => { ckUpdateState.phase = 'ready'; ckUpdateState.ready = true; ckUpdateState.version = (i && i.version) || ckUpdateState.version; ckUpdateState.percent = 100; ckSayReady(ckUpdateState.version); pushUpdateState(); updLog('downloaded ' + ckUpdateState.version + ', installs when the counter closes'); });"],
  ["ckUpdater.on('error', (e) => { ckUpdateState.phase = 'error'; ckUpdateState.error = String((e && e.message) || e); pushUpdateState(); updLog('error ' + ckUpdateState.error); });",
   "ckUpdater.on('error', async (e) => { ckUpdateState.phase = 'error'; ckUpdateState.error = await ckClassifyFailure(String((e && e.message) || e)); pushUpdateState(); updLog('error ' + ckUpdateState.error); });"],
];
for (const [a, b] of ev) {
  must(main.includes(a), 'update event line is not where expected: ' + a.slice(0, 60));
  main = main.replace(a, b);
}

// ---- 3. the page's check answers with the same sentence --------------------
const reCatch = /\n([ \t]*)\} catch \(e\) \{\n([ \t]*)const why = String\(\(e && e\.message\) \|\| e\);\n[ \t]*updLog\('check asked by the page failed: ' \+ why\);\n[ \t]*return \{ ok: false, reason: why, state: ckUpdateState \};\n[ \t]*\}/;
must(reCatch.test(main), 'the page check catch block is not where expected');
main = main.replace(reCatch, (whole, i1, i2) => [
  '',
  i1 + '} catch (e) {',
  i2 + 'const raw = String((e && e.message) || e);',
  i2 + 'const why = await ckClassifyFailure(raw);',
  i2 + "ckUpdateState.error = why;",
  i2 + "ckUpdateState.phase = 'error';",
  i2 + 'pushUpdateState();',
  i2 + "updLog('check asked by the page failed: ' + raw + ' -> ' + why);",
  i2 + 'return { ok: false, reason: why, raw: raw, reachable: ckUpdateState.reachable, state: ckUpdateState };',
  i1 + '}',
].join('\n'));

// the success answer carries the sentence too
const okOld = "    return { ok: true, current: app.getVersion(), version: v || '', updateAvailable: newer, state: ckUpdateState };";
must(main.includes(okOld), 'the page check success line is not where expected');
main = main.replace(okOld, "    if (!newer) ckSayLatest();\n" + okOld.replace('state: ckUpdateState', 'message: ckUpdateState.message, reachable: ckUpdateState.reachable, state: ckUpdateState'));

// ---- 3b. an older feed version is not an update -----------------------------
// The page's check used to answer "update available" whenever the feed's version string merely
// differed from this build's, so a feed serving 0.0.1 told a 0.1.55 counter there was an update.
const newerOld = "    const newer = !!(v && v !== app.getVersion());";
must(main.includes(newerOld), 'the newer computation is not where expected');
main = main.replace(newerOld, "    const newer = !!(v && ckIsNewer(v, app.getVersion()));");
const helperAnchor = "  const ckClassifyFailure = async (why) => {";
must(main.includes(helperAnchor), 'the classifier anchor is not where expected');
main = main.replace(helperAnchor, [
  "  const ckVerParts = (v) => String(v || '').replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);",
  "  const ckIsNewer = (a, b) => { const A = ckVerParts(a), B = ckVerParts(b); for (let i = 0; i < 3; i++) { if ((A[i] || 0) > (B[i] || 0)) return true; if ((A[i] || 0) < (B[i] || 0)) return false; } return false; };",
  helperAnchor,
].join('\n'));
must(main.includes('const newer = !!(v && ckIsNewer(v, app.getVersion()));'), 'the ordered comparison did not apply');
must(main.includes('const ckIsNewer = (a, b) =>'), 'the version comparison helper did not apply');

// ---- 4. prove the patch landed --------------------------------------------
must(main.includes("ckSayUnreachable"), 'the unreachable sentence did not apply');
must(main.includes("Could not check for updates: GitHub could not be reached"), 'the unreachable text did not apply');
must(main.includes("You have the latest version"), 'the up-to-date text did not apply');
must(main.includes("is downloading"), 'the update-available text did not apply');
must(main.includes('ckProbeListing'), 'the listing probe did not apply');
must(main.includes("const ckClassifyFailure = async (why) => {"), 'the classifier did not apply');
must(main.includes("ckUpdater.on('error', async (e) =>"), 'the error handler did not take the classifier');

write('main.js', main);
console.log('lan-patch32: three update states, three sentences; a failed check can no longer read as an empty feed');
