// Chai Katha counter: measure the real print path, per step, on Windows.
//
// What it answers, in numbers:
//   1. tap -> page asks the shell to print            (page_ms)
//   2. shell print call -> shell hands bytes to the spooler (shell_ms, from the shell's own log)
//   3. tap -> bytes land at the printer port          (paper_ms)
//   4. how many copies came out for one click          (copies)
//
// It runs the packaged app with its own user-data folder, offline (proxy to a dead port),
// so nothing reaches the live shop data. It prints to whatever the Windows default printer
// is; the caller sets up a file-port printer and passes CK_PRINT_FILE.
//
// Usage: node measure-print.mjs --app "<path to Chai Katha Counter.exe>" [--label live]
// Env:   CK_PRINT_FILE  file the printer port writes to (required)
import { _electron as electron } from 'playwright';
import fs from 'fs';
import path from 'path';
import os from 'os';

const args = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const APP = argOf('app', process.env.CK_EXE || '');
const LABEL = argOf('label', 'app');
const LIVE = args.includes('--live');
const PRINT_FILE = process.env.CK_PRINT_FILE || '';
if (!APP) { console.error('NO_APP: pass --app "<exe path>"'); process.exit(2); }
if (!PRINT_FILE) { console.error('NO_PRINT_FILE: set CK_PRINT_FILE to the file-port printer output'); process.exit(2); }

const bytes = () => { try { return fs.statSync(PRINT_FILE).size; } catch (e) { return 0; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findLog(root) {
  const hits = [];
  const walk = (d, depth) => {
    if (depth > 5) return;
    let names = [];
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const n of names) {
      const p = path.join(d, n.name);
      if (n.isDirectory()) walk(p, depth + 1);
      else if (n.name === 'ck-diagnostic.log') hits.push(p);
    }
  };
  walk(root, 0);
  return hits[0] || '';
}

async function waitForGrowth(from, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const b = bytes();
    if (b > from) return { grew: true, at: Date.now(), bytes: b };
    await sleep(10);
  }
  return { grew: false, at: Date.now(), bytes: bytes() };
}

async function run() {
  const out = { label: LABEL, app: APP, exeVersion: '', steps: {}, log: [] };
  const profile = path.join(os.tmpdir(), 'ck-measure-' + LABEL + '-' + Date.now());
  fs.mkdirSync(profile, { recursive: true });
  const app = await electron.launch({
    executablePath: APP,
    args: LIVE
      ? [`--user-data-dir=${profile}`, '--no-sandbox']
      : [`--user-data-dir=${profile}`, '--proxy-server=127.0.0.1:9', '--no-sandbox'],
    timeout: 180000,
  });
  const page = await app.firstWindow({ timeout: 180000 });
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(9000);

  out.exeVersion = await page.evaluate(() => {
    try { return (window.ckAppVersion && window.ckAppVersion()) || document.querySelector('.ver')?.textContent || ''; } catch (e) { return ''; }
  });
  out.origin = await page.evaluate(() => location.origin);
  // Does this shell offer the fast path at all? This is the single fact that decides
  // whether the page prints the bill or the whole window.
  out.has_ckPrintDoc = await page.evaluate(() => typeof window.ckPrintDoc === 'function');
  out.has_ckPrintIsShell = await page.evaluate(() => !!window.__ckPrintIsShell);

  // Name gate on a fresh profile.
  if (await page.evaluate(() => !!document.querySelector('.ck-name-gate, #ckNameGate'))) {
    await page.locator('input').first().fill('Measure Counter').catch(() => {});
    await page.getByRole('button', { name: /save name/i }).first().click().catch(() => {});
    await page.waitForTimeout(1500);
  }

  // Record every print the page issues, and which path it took.
  await page.evaluate(() => {
    window.__ckMeasure = [];
    const rec = (path, extra) => { try { window.__ckMeasure.push(Object.assign({ path, at: Date.now(), id: String(window.__ckPrintBillId || ''), kind: String(window.__ckPrintKind || '') }, extra || {})); } catch (e) {} };
    const wp = window.print;
    window.print = function () { rec('window.print'); return wp.apply(this, arguments); };
    if (typeof window.ckPrintDoc === 'function') {
      const doc = window.ckPrintDoc;
      window.ckPrintDoc = function (html) { rec('ckPrintDoc', { docLen: String(html || '').length }); return doc.apply(this, arguments); };
    }
  });

  // --- Bill ---------------------------------------------------------------
  const openTable = async () => {
    const t = page.getByText('D1', { exact: true }).first();
    await t.click({ timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(2500);
    await page.evaluate(async () => {
      const lines = () => Object.values(S.cart || {}).filter((x) => x && x.qty > 0).length;
      for (const m of (S.menu || []).slice(0, 14)) {
        if (lines() >= 2) break;
        try { chgQty(m.id, 1); } catch (e) {}
        await new Promise((r) => setTimeout(r, 250));
        try { if (document.getElementById('sheetRoot')?.children.length) closeSheet(); } catch (e) {}
        await new Promise((r) => setTimeout(r, 150));
      }
    });
    await page.waitForTimeout(500);
  };

  await openTable();
  out.steps.cart_lines = await page.evaluate(() => Object.values(S.cart || {}).filter((x) => x && x.qty > 0).length);

  const pressAndMeasure = async (name) => {
    const before = bytes();
    const t0 = Date.now();
    const pageCallsBefore = await page.evaluate(() => (window.__ckMeasure || []).length);
    await page.locator('.bigsend').first().click({ timeout: 25000 }).catch((e) => { out.steps[name + '_click_error'] = String(e).slice(0, 160); });
    const first = await waitForGrowth(before, 30000);
    const pageCalls = await page.evaluate(() => (window.__ckMeasure || []).slice(-4));
    const tPage = pageCalls.length ? pageCalls[0].at - t0 : -1;
    // watch a further 6 s: one click must not produce a second slip
    const after = bytes();
    const more = await waitForGrowth(after, 6000);
    out.steps[name] = {
      click_to_page_print_ms: tPage,
      click_to_paper_ms: first.grew ? first.at - t0 : -1,
      bytes_first_job: first.bytes - before,
      page_calls: pageCalls.length - pageCallsBefore,
      path_used: pageCalls.map((c) => c.path).join(','),
      extra_job_within_6s: more.grew,
      extra_bytes: more.grew ? more.bytes - after : 0,
    };
    return out.steps[name];
  };

  const bill1 = await pressAndMeasure('bill_1');
  await page.waitForTimeout(2000);

  // A deliberate reprint of the same bill, if the screen offers one: the shop must still be
  // able to print a second copy on purpose. Report it, do not judge it.
  const reprintBtn = page.getByRole('button', { name: /print|reprint|again/i }).first();
  out.steps.bill_reprint = { offered: await reprintBtn.count().then((n) => n > 0).catch(() => false) };
  if (out.steps.bill_reprint.offered) {
    const before = bytes();
    const t0 = Date.now();
    await reprintBtn.click({ timeout: 15000 }).catch(() => {});
    const g = await waitForGrowth(before, 20000);
    out.steps.bill_reprint.click_to_paper_ms = g.grew ? g.at - t0 : -1;
    out.steps.bill_reprint.bytes = g.grew ? g.bytes - before : 0;
    out.steps.bill_reprint.same_as_first_job = g.grew ? (g.bytes - before) === bill1.bytes_first_job : null;
  }

  // --- KOT ----------------------------------------------------------------
  const kotBtn = page.getByRole('button', { name: /\bKOT\b/i }).first();
  out.steps.kot_offered = await kotBtn.count().then((n) => n > 0).catch(() => false);
  if (out.steps.kot_offered) {
    const before = bytes();
    const t0 = Date.now();
    await kotBtn.click({ timeout: 15000 }).catch(() => {});
    const g = await waitForGrowth(before, 30000);
    const after = bytes();
    const more = await waitForGrowth(after, 6000);
    out.steps.kot = {
      click_to_paper_ms: g.grew ? g.at - t0 : -1,
      bytes: g.grew ? g.bytes - before : 0,
      extra_job_within_6s: more.grew,
    };
    // second press of KOT: the same items must not print a second KOT
    const before2 = bytes();
    await kotBtn.click({ timeout: 15000 }).catch(() => {});
    const g2 = await waitForGrowth(before2, 12000);
    out.steps.kot_second_press = { bytes: g2.grew ? g2.bytes - before2 : 0, printed_again: g2.grew };
  }

  out.print_calls_all = await page.evaluate(() => (window.__ckMeasure || []).map((c) => ({ path: c.path, id: c.id, kind: c.kind, docLen: c.docLen || 0 })));
  out.orders = await page.evaluate(() => (S.orders || []).length);
  await page.screenshot({ path: path.join('/tmp', 'ck-measure-' + LABEL + '.png') }).catch(() => {});
  await app.close().catch(() => {});

  const logPath = findLog(profile);
  if (logPath) {
    const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
    out.log = lines.filter((l) => /\[lan\] print|print doc|raw slip|print path|listening on|advertising|pairing/i.test(l)).slice(-40);
    // pull the shell's own per-step numbers for the last jobs
    out.shell_print_steps = lines.filter((l) => /print (ok|failed)|print doc printed|print doc raw/.test(l)).slice(-10);
  }
  return out;
}

const report = { ran_at: new Date().toISOString(), printer_file: PRINT_FILE, result: null };
try { report.result = await run(); } catch (e) { report.fatal = String((e && e.stack) || e).split('\n').slice(0, 8).join(' | '); }
fs.mkdirSync('/tmp/ck-measure', { recursive: true });
fs.writeFileSync('/tmp/ck-measure/report-' + LABEL + '.json', JSON.stringify(report, null, 1));
console.log('CKMEASURE ' + JSON.stringify(report));
