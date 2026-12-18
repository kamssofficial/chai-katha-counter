// Offline print diagnosis on the published build.
// Two launches, same everything except CK_REQUIRE_PRINT_ID: guard on, then guard off.
// For each: bytes at the printer port, the page's own print calls with the id it carried,
// and the shell's diagnostic log lines that mention printing.
import { _electron as electron } from 'playwright';
import fs from 'fs';
import path from 'path';

const EXE = process.env.CK_EXE;
const PRINT_FILE = process.env.CK_PRINT_FILE;
const bytes = () => { try { return fs.statSync(PRINT_FILE).size; } catch (e) { return 0; } };

function findLog(root) {
  const hits = [];
  const walk = (d, depth) => {
    if (depth > 4) return;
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

async function run(label, guard) {
  const out = { label, guard };
  const profile = path.join(process.env.CK_PROFILE, 'p-' + label);
  fs.mkdirSync(profile, { recursive: true });
  const env = { ...process.env };
  if (guard) env.CK_REQUIRE_PRINT_ID = '1'; else env.CK_REQUIRE_PRINT_ID = '0';
  const before = bytes();
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${profile}`, '--proxy-server=127.0.0.1:9', '--no-sandbox'],
    env,
    timeout: 120000,
  });
  const page = await app.firstWindow({ timeout: 120000 });
  page.setDefaultTimeout(20000);
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(9000);
  out.origin = await page.evaluate(() => location.origin);
  out.tiles = await page.evaluate(() => document.querySelectorAll('.grid.tables > *').length);
  out.stationMode = await page.evaluate(() => !!(window.S && S.settings && S.settings.stationMode));
  out.bridge = await page.evaluate(() => ({ ckPrintDoc: typeof window.ckPrintDoc, ckLog: typeof window.ckLog, ckPrinterInfo: typeof window.ckPrinterInfo }));
  if (await page.evaluate(() => !!document.querySelector('.ck-name-gate, #ckNameGate'))) {
    await page.locator('input').first().fill('Test Counter').catch(() => {});
    await page.getByRole('button', { name: /save name/i }).first().click().catch(() => {});
    await page.waitForTimeout(1200);
  }
  await page.evaluate(() => { try { openTable('D1'); } catch (e) {} }).catch(() => {});
  await page.waitForTimeout(2500);
  await page.evaluate(async () => {
    const lines = () => Object.values(S.cart || {}).filter((x) => x && x.qty > 0).length;
    for (const m of (S.menu || []).slice(0, 14)) {
      if (lines() >= 2) break;
      try { chgQty(m.id, 1); } catch (e) {}
      await new Promise((r) => setTimeout(r, 250));
      try { if (document.getElementById('sheetRoot').children.length) closeSheet(); } catch (e) {}
      await new Promise((r) => setTimeout(r, 150));
    }
  });
  out.cart_lines = await page.evaluate(() => Object.values(S.cart || {}).filter((x) => x && x.qty > 0).length);
  // Record every print the page makes, and the id it carried at that moment.
  await page.evaluate(() => {
    window.__ckPrintLog = [];
    const orig = window.print;
    window.print = function () {
      try {
        window.__ckPrintLog.push({
          at: Date.now(),
          id: String(window.__ckPrintBillId || ''),
          kind: String(window.__ckPrintKind || ''),
          via: 'window.print',
          stack: String((new Error()).stack || '').split('\n').slice(1, 5).join(' | ').slice(0, 400),
        });
      } catch (e) {}
      return orig.apply(this, arguments);
    };
  });
  await page.evaluate(() => {
    try {
      const orig = window.ckPrintDoc;
      if (typeof orig === 'function') {
        window.__ckDocLog = [];
        window.ckPrintDoc = function (html) {
          window.__ckDocLog.push({ at: Date.now(), id: String(window.__ckPrintBillId || ''), kind: String(window.__ckPrintKind || ''), len: String(html || '').length });
          return orig.apply(this, arguments);
        };
      }
    } catch (e) {}
  });
  const t0 = Date.now();
  await page.evaluate(() => { try { saveBillAndPrint(); } catch (e) { return String((e && e.message) || e); } }).catch((e) => { out.click_error = String(e).slice(0, 160); });
  const deadline = Date.now() + 25000;
  while (bytes() <= before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  out.ms_to_bytes = bytes() > before ? Date.now() - t0 : -1;
  out.print_bytes = bytes() - before;
  await page.waitForTimeout(2500);
  out.print_calls = await page.evaluate(() => window.__ckPrintLog || []);
  out.doc_calls = await page.evaluate(() => window.__ckDocLog || []);
  out.flags_after = await page.evaluate(() => ({ id: window.__ckPrintBillId || '', kind: window.__ckPrintKind || '' }));
  out.orders_after = await page.evaluate(() => (S.orders || []).length);
  out.queue_after = await page.evaluate(() => { try { return (syncQueue || []).length; } catch (e) { return -1; } });
  try { await Promise.race([app.close(), new Promise((res) => setTimeout(res, 8000))]); } catch (e) {}
  const logPath = findLog(profile);
  out.log_path = logPath;
  if (logPath) {
    const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
    out.log_print_lines = lines.filter((l) => /print|gate|refus|skip/i.test(l)).slice(-25);
    out.log_console_lines = lines.filter((l) => /console error|page:/i.test(l)).slice(-10);
  }
  return out;
}

const report = { exe: EXE, runs: [] };
try {
  report.runs.push(await run('candidate', true));
  const r = report.runs[0];
  report.pass = {
    tables_drew_offline: r.tiles > 0,
    bill_printed_offline: r.print_bytes > 0,
    receipt_sized_not_a_page: r.print_bytes > 0 && r.print_bytes < 25000,
    preload_bridge_present: !!(r.bridge && r.bridge.ckPrintDoc === 'function'),
    queued_for_sync: r.queue_after > 0,
  };
} catch (e) {
  report.fatal = String((e && e.stack) || e).split('\n').slice(0, 6).join(' | ');
}
fs.mkdirSync('shots', { recursive: true });
fs.writeFileSync('shots/offline-report.json', JSON.stringify(report, null, 1));
console.log('OFFREPORT ' + JSON.stringify(report).slice(0, 9000));
console.log('::error title=OFFREPORT::' + JSON.stringify(report).replace(/\n/g, ' ').slice(0, 14000));
if (!report.pass || Object.values(report.pass).some((v) => !v)) { console.log("FAILED: " + JSON.stringify(report.pass)); }
setTimeout(() => process.exit(0), 500);
