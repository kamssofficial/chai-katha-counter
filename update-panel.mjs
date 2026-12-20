// The Settings half of updates, proved from the page side: can it ask for a check, what does the
// check answer, and what does install-now say when there is nothing ready or the counter is busy.
//
// Run on the Windows runner with the built shell. It never installs anything: it asks, and reads
// the answers. The install path itself is proved by updater-test.mjs.
import { _electron as electron } from 'playwright';
import fs from 'fs';
import path from 'path';

const EXE = process.env.CK_EXE;
const BASE = 'http://127.0.0.1:41740';
const out = {};

const emit = (e) => {
  try { if (e) out.fatal = String((e && e.stack) || e).split('\n').slice(0, 6).join(' | '); } catch (_) {}
  try { fs.writeFileSync('update-panel-report.json', JSON.stringify(out)); } catch (_) {}
  try { console.log('::error title=UPDATEPANEL::' + JSON.stringify({ pass: out.pass || null, summary: out.summary || null, fatal: out.fatal || null }).slice(0, 9000).replace(/\n/g, ' ')); } catch (_) {}
};
process.on('uncaughtException', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });
process.on('unhandledRejection', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const profile = path.join(process.env.CK_PROFILE, 'panel');
  fs.mkdirSync(profile, { recursive: true });
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${profile}`, '--no-sandbox'],
    env: Object.assign({}, process.env),
    timeout: 120000,
  });
  const page = await app.firstWindow({ timeout: 120000 });
  page.setDefaultTimeout(30000);
  await page.waitForLoadState('domcontentloaded');
  await sleep(9000);

  out.bridge = await page.evaluate(() => ({
    state: typeof window.ckUpdateState,
    check: typeof window.ckUpdateCheck,
    install: typeof window.ckUpdateInstall,
    now: typeof window.ckUpdateNow,
    on: typeof window.ckOnUpdate,
  }));

  // Nothing is ready on a fresh install, so install-now must refuse cleanly rather than throw.
  out.installNothingReady = await page.evaluate(async () => {
    try { return await window.ckUpdateInstall(); } catch (e) { return { threw: String((e && e.message) || e) }; }
  });

  // A real check against the real feed, through the shell, asked from the page.
  const t0 = Date.now();
  out.check = await page.evaluate(async () => {
    try { return await window.ckUpdateCheck(); } catch (e) { return { threw: String((e && e.message) || e) }; }
  });
  out.checkMs = Date.now() - t0;

  // With a bill open the shell must refuse the check, not queue it behind one.
  //
  // The page tells the shell about an open bill through its own bridge, which reads
  // window.__ckBusyWhy every few seconds. Posting busy state straight at the shell raced that
  // poller - the next tick reported "nothing open" and put the shell back to idle, which is why
  // this check failed three runs in a row. Set what a real open bill sets, and let the page's own
  // bridge report it, exactly as it does in the shop.
  const setBusy = (why) => page.evaluate((w) => {
    window.__ckBusyWhy = function () { return w; };
    return true;
  }, why);
  await setBusy('test bill open');
  await sleep(6000);
  // A visible sheet alone is not a bill/print/sync and must not stall update checks.
  // The page bridge's ckPosState is fire-and-forget: it returns undefined on this build. What
  // proves the sheet case is not its return value but that the call did not throw and that the
  // check that follows is still answered - the pair with the bill case below is the guard.
  out.sheetSeen = await page.evaluate(async () => {
    try { await window.ckPosState(true, 'sheet'); return { ok: true, sent: true }; }
    catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }
  });
  out.checkWhileSheet = await page.evaluate(async () => {
    try { return await window.ckUpdateCheck(); } catch (e) { return { threw: String((e && e.message) || e) }; }
  });
  // Exercise the same preload IPC method used by the live page, not the CSP-blocked loopback URL.
  out.busySeen = await page.evaluate(async () => {
    try { await window.ckPosState(true, 'test bill open'); return { ok: true, sent: true }; }
    catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }
  });
  out.checkWhileBusy = await page.evaluate(async () => {
    try { return await window.ckUpdateCheck(); } catch (e) { return { threw: String((e && e.message) || e) }; }
  });
  await setBusy('');
  await sleep(800);

  try { await Promise.race([app.close(), sleep(8000)]); } catch (e) {}

  out.summary = {
    bridge: out.bridge,
    installNothingReady: out.installNothingReady,
    check: out.check,
    checkMs: out.checkMs,
    checkWhileBusy: out.checkWhileBusy,
    sheetSeen: out.sheetSeen || '',
    checkWhileSheet: out.checkWhileSheet,
    busySeen: out.busySeen || '',
  };
  // An empty feed is a real state: when no normal release exists, the shell's check answers
  // "No published versions on GitHub" and there is no version to name. That is accepted only when
  // the repository's own listing shows zero non-prerelease releases at that moment, so the moment a
  // normal release exists again the same cell demands a version again, with nothing to remember to
  // change. The branch taken and the count are recorded either way.
  // The listing is read up to three times, ten seconds apart, because the runner's shared address
  // runs into GitHub's unauthenticated limit. A limit that does not clear is recorded with the
  // rate-limit headers, so a red says the listing could not be read and never pretends the feed is
  // empty. The pass conditions below are the same either way.
  const feedListing = await (async () => {
    const tries = [];
    for (let i = 0; i < 3; i++) {
      try {
        const r = await fetch('https://api.github.com/repos/kamssofficial/chai-katha-counter/releases?per_page=100', { headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'ck-panel-test' } });
        if (!r.ok) {
          tries.push({ attempt: i + 1, why: 'HTTP ' + r.status, remaining: r.headers.get('x-ratelimit-remaining'), reset: r.headers.get('x-ratelimit-reset') });
          if (i < 2) await new Promise((res) => setTimeout(res, 10000));
          continue;
        }
        const all = await r.json();
        const normal = all.filter((x) => x && x.draft === false && x.prerelease === false);
        return { ok: true, total: all.length, normal: normal.length, tags: normal.map((x) => x.tag_name), attempts: i + 1, tries: tries };
      } catch (e) {
        tries.push({ attempt: i + 1, why: String((e && e.message) || e) });
        if (i < 2) await new Promise((res) => setTimeout(res, 10000));
      }
    }
    return { ok: false, why: tries.length ? tries[tries.length - 1].why : 'no attempt', attempts: tries.length, tries: tries };
  })();
  const saysNoVersions = !!(out.check && /no published versions/i.test(String(out.check.reason || out.check.error || '')));
  const feedEmpty = !!(feedListing.ok && feedListing.normal === 0);
  const emptyBranch = saysNoVersions && feedEmpty;
  out.feed = { listing: feedListing, saysNoVersions: saysNoVersions, branch: emptyBranch ? 'feed-empty-with-proof' : 'feed-answered' };
  console.log('::notice title=PANELFEED::' + JSON.stringify({ branch: out.feed.branch, saysNoVersions: saysNoVersions, listing: feedListing }));
  out.pass = {
    bridge_exposes_check: out.bridge.check === 'function',
    bridge_exposes_install: out.bridge.install === 'function',
    install_refuses_when_nothing_ready: !!(out.installNothingReady && out.installNothingReady.ok === false && String(out.installNothingReady.reason || '').length > 0),
    check_answers: !!(out.check && ((out.check.ok === true && String(out.check.current || '').length > 0 && typeof out.check.updateAvailable === 'boolean') || emptyBranch)),
    check_names_the_feed_version: !!(out.check && ((out.check.ok === true && String(out.check.version || '').length > 0) || emptyBranch)),
    check_refused_while_busy: !!(out.busySeen && out.busySeen.ok === true && out.checkWhileBusy && out.checkWhileBusy.ok === false && /busy|bill|open|print|sync/i.test(String(out.checkWhileBusy.reason || ''))),
    check_not_refused_for_nonblocking_sheet: !!(out.sheetSeen && out.sheetSeen.ok === true && out.checkWhileSheet && (out.checkWhileSheet.ok === true || emptyBranch)),
  };
  // ---- the three update states, driven one at a time -------------------------------
  // A check can end one of three ways and the shop has to be able to tell them apart: a newer
  // build is coming, there is nothing newer, or the check could not be made. The third is the one
  // that used to wear the second one's words. Each state is driven through the shell's own feed
  // hook, and what the panel is told is recorded word for word.
  out.pass = out.pass || {};
  const http = await import('http');
  const stub = (version) => new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (String(req.url || '').indexOf('latest.yml') >= 0) {
        const body = ['version: ' + version, 'files:', '  - url: app.exe', '    sha512: ' + 'A'.repeat(86) + '==', '    size: 1024', 'path: app.exe', 'sha512: ' + 'A'.repeat(86) + '==', "releaseDate: '2026-12-20T00:00:00.000Z'", ''].join('\n');
        res.writeHead(200, { 'content-type': 'text/yaml', 'content-length': Buffer.byteLength(body) });
        return res.end(body);
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('no');
    });
    server.listen(0, '127.0.0.1', () => resolve({ server: server, url: 'http://127.0.0.1:' + server.address().port + '/' }));
  });
  const stubs = { newer: await stub('9.9.9'), current: await stub('0.0.1') };
  // A port nothing listens on: the check has to fail, not answer.
  const deadUrl = 'http://127.0.0.1:41897/';

  const drive = async (name, feedUrl) => {
    const prof = path.join(process.env.CK_PROFILE, 'panel-' + name);
    fs.mkdirSync(prof, { recursive: true });
    let app2 = null;
    const r = { feed: feedUrl, answer: null, state: null, err: null };
    try {
      app2 = await electron.launch({
        executablePath: EXE,
        args: ['--user-data-dir=' + prof, '--no-sandbox'],
        env: Object.assign({}, process.env, { CK_UPDATE_FEED: feedUrl }),
        timeout: 120000,
      });
      const pg = await app2.firstWindow({ timeout: 120000 });
      pg.setDefaultTimeout(30000);
      await pg.waitForLoadState('domcontentloaded');
      await sleep(9000);
      const a = await pg.evaluate(async () => {
        try { return await window.ckUpdateCheck(); } catch (e) { return { threw: String((e && e.message) || e) }; }
      });
      await sleep(1500);
      const st = await pg.evaluate(async () => {
        try { return await window.ckUpdateState(); } catch (e) { return null; }
      });
      r.answer = a;
      r.state = st;
    } catch (e) { r.err = String((e && e.message) || e); }
    try { if (app2) await Promise.race([app2.close(), sleep(8000)]); } catch (e) {}
    return r;
  };

  out.states = {};
  out.states.newer = await drive('newer', stubs.newer.url);
  out.states.current = await drive('current', stubs.current.url);
  out.states.unreachable = await drive('unreachable', deadUrl);
  try { stubs.newer.server.close(); } catch (e) {}
  try { stubs.current.server.close(); } catch (e) {}

  const msgOf = (r) => {
    const a = (r && r.answer) || {};
    const s = (r && r.state) || a.state || {};
    return String(a.message || s.message || a.reason || s.error || '');
  };
  const newerMsg = msgOf(out.states.newer);
  const currentMsg = msgOf(out.states.current);
  const unreachMsg = msgOf(out.states.unreachable);
  out.messages = { newer: newerMsg, current: currentMsg, unreachable: unreachMsg };

  const newerA = (out.states.newer && out.states.newer.answer) || {};
  const currentA = (out.states.current && out.states.current.answer) || {};
  const unreachA = (out.states.unreachable && out.states.unreachable.answer) || {};
  const unreachS = (out.states.unreachable && (out.states.unreachable.state || unreachA.state)) || {};

  out.pass.update_check_newer_says_downloading = !!(newerA.ok === true && newerA.updateAvailable === true && /downloading/i.test(newerMsg));
  out.pass.update_check_current_says_latest = !!(currentA.ok === true && currentA.updateAvailable === false && /latest version/i.test(currentMsg));
  out.pass.update_check_unreachable_says_could_not_check = !!(
    (/could not check/i.test(unreachMsg) || /could not check/i.test(String(unreachA.reason || ''))) &&
    !/no published versions/i.test(String(unreachA.reason || unreachMsg)) &&
    unreachS.reachable === false
  );
  out.pass.update_check_three_messages_differ = !!(
    newerMsg && currentMsg && unreachMsg &&
    newerMsg !== currentMsg && newerMsg !== unreachMsg && currentMsg !== unreachMsg
  );

  emit();
} catch (e) {
  emit(e);
}
setTimeout(() => process.exit(0), 500);
process.on('beforeExit', () => process.exit(0));
