// Printed must mean paper. This drives the separate offline counter through the printer
// states a runner can actually make, and writes down what the board says after each one:
//   healthy   - a working printer: the bill prints and is marked printed, with timings
//   paused    - the printer is paused: the bill must NOT be marked printed, and must stay
//               on the board with a way to print it again
//   missing   - no printer at all: same
//   error     - the printer's port cannot be written: same
// Nothing here talks to the network: every launch runs behind a dead proxy, so no shop row
// can be read or written.
import { _electron as electron } from 'playwright';
import { execFile } from 'child_process';
import path from 'path';
import fs from 'fs';

const EXE = process.env.CK_EXE;
const ROOT = process.env.CK_PROFILE;
const PRINT_FILE = process.env.CK_PRINT_FILE;
const DRIVER = process.env.CK_PRINT_DRIVER || 'Generic / Text Only';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bytes = () => { try { return fs.statSync(PRINT_FILE).size; } catch (e) { return 0; } };
const report = { at: new Date().toISOString(), cases: {} };
fs.mkdirSync('shots', { recursive: true });
const save = () => { try { fs.writeFileSync('print-states.json', JSON.stringify(report, null, 1)); } catch (e) {} };

const ps = (cmd) => new Promise((res) => {
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
    { timeout: 60000, windowsHide: true }, (e, out, err) => res(String(out || err || (e && e.message) || '').trim()));
});
const printerStatus = async () => (await ps("(Get-Printer -Name CKTest -ErrorAction SilentlyContinue).PrinterStatus"));
// The shell prints silently to the default printer, so every case runs with the test printer
// as the only printer there is: otherwise a paused or missing test printer just lets the print
// go to "Microsoft Print to PDF" and every state looks healthy.
const onlyTestPrinter = () => ps("Get-Printer | Where-Object { $_.Name -ne 'CKTest' } | ForEach-Object { Remove-Printer -Name $_.Name -ErrorAction SilentlyContinue }; Start-Sleep -Seconds 1; (Get-Printer | Select-Object -ExpandProperty Name) -join ','");
const setDefaultPrinter = () => ps("$p = Get-CimInstance Win32_Printer -Filter \"Name='CKTest'\"; if ($p) { Invoke-CimMethod -InputObject $p -MethodName SetDefaultPrinter | Out-Null }; Start-Sleep -Milliseconds 800; (Get-CimInstance Win32_Printer | Where-Object { $_.Default -eq $true } | Select-Object -ExpandProperty Name)");

async function counterPage(app) {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    for (const w of app.windows()) {
      let u = ''; try { u = w.url() || ''; } catch (e) {}
      if (/chaikathaapp\.kamss\.in|127\.0\.0\.1/.test(u)) return w;
    }
    await sleep(1000);
  }
  return app.firstWindow({ timeout: 30000 });
}

// What the board says: which orders exist, which of them the page counts as printed.
const boardState = (page) => page.evaluate(() => {
  const printed = (S.orders || []).filter((o) => { try { return !!printedBillAt(o); } catch (e) { return false; } }).length;
  const cards = document.querySelectorAll('.printed-bills *, .printedsec *').length;
  return {
    orders: (S.orders || []).length,
    printedOrders: printed,
    printedCards: document.querySelectorAll('#ckPrintedGrid [data-ckbill]').length,
    view: (typeof S !== 'undefined' && S && S.view) || '',
    failMsg: (() => { try { const el = document.querySelector('.ckfailmsg'); return el ? (el.innerText || '').replace(/\s+/g, ' ').slice(0, 140) : ''; } catch (e) { return ''; } })(),
    retryBtn: (() => { try { return [...document.querySelectorAll('.ckfailmsg button')].map((b) => (b.innerText || '').trim()).join('|'); } catch (e) { return ''; } })(),
    tables: document.querySelectorAll('.grid.tables > *').length,
    text: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 160),
  };
});

async function takeBill(page, table) {
  return page.evaluate(async (t) => {
    const lines = () => Object.values(S.cart || {}).filter((x) => x && x.qty > 0).length;
    try { openTable(t); } catch (e) { return 'openTable failed'; }
    await new Promise((r) => setTimeout(r, 1200));
    for (const m of (S.menu || []).slice(0, 14)) {
      if (lines() >= 2) break;
      try { chgQty(m.id, 1); } catch (e) {}
      await new Promise((r) => setTimeout(r, 220));
      try { if (document.getElementById('sheetRoot').children.length) closeSheet(); } catch (e) {}
      await new Promise((r) => setTimeout(r, 120));
    }
    return lines();
  }, table);
}

async function runCase(name, setup, table) {
  const profile = path.join(ROOT, 'p-' + name);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
  fs.mkdirSync(profile, { recursive: true });
  const out = { name };
  let app = null;
  try {
    if (setup) out.setup = await setup();
    out.printerBefore = await printerStatus();
    app = await electron.launch({
      executablePath: EXE,
      args: ['--no-sandbox', '--proxy-server=127.0.0.1:9'],
      env: { ...process.env, CK_USERDATA: profile, CK_OFFLINE_WAIT_MS: '2500' },
      timeout: 180000,
    });
    const page = await counterPage(app);
    page.setDefaultTimeout(25000);
    await page.waitForLoadState('domcontentloaded').catch(() => {});
    await sleep(13000);
    if (await page.evaluate(() => !!document.querySelector('.ck-name-gate, #ckNameGate, .sheet.ckdlg'))) {
      await page.locator('.ck-name-gate input, #ckNameGate input, input').first().fill('Print Test').catch(() => {});
      await page.getByRole('button', { name: /save name/i }).first().click({ timeout: 8000 }).catch(() => {});
      await sleep(5000);
    }
    // The shell prints to the default printer, so the test printer must be the only one.
    out.printers = await onlyTestPrinter();
    out.defaultPrinter = await setDefaultPrinter();
    out.before = await boardState(page);
    out.cart = await takeBill(page, table);
    out.saveCall = await page.evaluate(() => { try { saveBill(); return 'saved'; } catch (e) { try { saveBillAndPrint(); return 'saved+printed'; } catch (e2) { return String((e2 && e2.message) || e2); } } }).catch((e) => String(e).slice(0, 160));
    let orderId = '';
    for (let i = 0; i < 40 && !orderId; i++) {
      orderId = await page.evaluate(() => { const o = (S.orders || [])[0]; return (o && (o.billId || o.id)) || ''; }).catch(() => '');
      if (!orderId) await sleep(250);
    }
    out.orderId = orderId;
    try { await page.evaluate(() => { try { go('home'); } catch (e) {} }); } catch (e) {}
    await sleep(1200);
    out.before = await boardState(page);
    const bytes0 = bytes();
    const t0 = Date.now();
    // the one-tap reprint on the printed-bills card: the path the shop actually uses
    out.printCall = await page.evaluate((id) => {
      try { reprintBill(id); return 'reprintBill'; }
      catch (e) {
        try { printBill(id); return 'printBill'; }
        catch (e2) { return String((e2 && e2.message) || e2); }
      }
    }, orderId).catch((e) => String(e).slice(0, 160));
    let marked = false;
    let failure = '';
    const deadline = Date.now() + 34000;
    while (Date.now() < deadline) {
      const st = await page.evaluate(() => {
        const grid = document.getElementById('ckPrintedGrid');
        const el = document.querySelector('.ckfailmsg');
        return {
          cards: document.querySelectorAll('#ckPrintedGrid [data-ckbill]').length,
          html: grid ? grid.innerHTML : '',
          fail: el ? (el.innerText || '').replace(/\s+/g, ' ').slice(0, 160) : '',
          retry: [...document.querySelectorAll('.ckfailmsg button')].map((b) => (b.innerText || '').trim()).join('|'),
        };
      }).catch(() => null);
      if (st) {
        if (st.cards > (out.before.printedCards || 0) || (st.html && out.orderId && st.html.includes(out.orderId))) { marked = true; out.failPanel = st.fail; break; }
        if (st.fail) { failure = st.fail; out.retryBtn = st.retry; break; }
      }
      await sleep(300);
    }
    out.ms_to_paper = bytes() > bytes0 ? Date.now() - t0 : -1;
    out.paper_bytes = bytes() - bytes0;
    await sleep(2000);
    out.after = await boardState(page);
    out.markedPrinted = marked || out.after.printedCards > (out.before.printedCards || 0);
    out.failureShown = failure || out.after.failMsg || '';
    out.ms_to_marked = marked ? Date.now() - t0 : -1;
    out.pagePrint = await page.evaluate(async () => {
      const before = { ok: window.__ckPrintOk, at: Date.now() };
      try { window.print(); } catch (e) { return { error: String((e && e.message) || e) }; }
      await new Promise((r) => setTimeout(r, 7000));
      return { ok: window.__ckPrintOk, result: window.__ckPrintResult || null, askedAt: before.at, ms: Date.now() - before.at };
    }).catch((e) => ({ error: String(e).slice(0, 160) }));
    out.printerAfter = await printerStatus();
    out.log = (() => { try { return fs.readFileSync(path.join(profile, 'ck-diagnostic.log'), 'utf8').split('\n').filter((l) => /print|spool|confirm/i.test(l)).slice(-12); } catch (e) { return []; } })();
    await page.screenshot({ path: 'shots/print-' + name + '.png' }).catch(() => {});
    // a failed bill must not block the next one: take a second bill on another table
    if (!out.markedPrinted) {
      out.secondBill = await takeBill(page, table === 'D1' ? 'D2' : 'D1');
      await page.evaluate(() => { try { saveBillAndPrint(); } catch (e) {} }).catch(() => {});
      await sleep(4000);
      out.afterSecond = await boardState(page);
      await page.screenshot({ path: 'shots/print-' + name + '-second.png' }).catch(() => {});
    }
  } catch (e) {
    out.fatal = String((e && e.stack) || e).split('\n').slice(0, 6).join(' | ');
  }
  try { await app?.close(); } catch (_) {}
  save();
  return out;
}

const pausePrinter = () => ps("$p = Get-WmiObject Win32_Printer -Filter \"Name='CKTest'\"; if ($p) { $p.Pause() | Out-Null }; Start-Sleep -Seconds 1; (Get-Printer -Name CKTest).PrinterStatus");
const resumePrinter = () => ps("$p = Get-WmiObject Win32_Printer -Filter \"Name='CKTest'\"; if ($p) { $p.Resume() | Out-Null }; Start-Sleep -Seconds 1; (Get-Printer -Name CKTest).PrinterStatus");
const removePrinter = () => ps("Remove-Printer -Name CKTest -ErrorAction SilentlyContinue; Start-Sleep -Seconds 1; if (Get-Printer -Name CKTest -ErrorAction SilentlyContinue) { 'still there' } else { 'removed' }");
const addPrinter = (port) => ps("Add-Printer -Name CKTest -DriverName '" + DRIVER + "' -PortName '" + port + "' -ErrorAction SilentlyContinue; Start-Sleep -Seconds 1; (Get-Printer -Name CKTest).PrinterStatus");

try {
  report.cases.healthy = await runCase('healthy', null, 'D1');
  save();
  report.cases.paused = await runCase('paused', pausePrinter, 'D3');
  save();
  report.cases.missing = await runCase('missing', removePrinter, 'D4');
  save();
  report.cases.error = await runCase('error', async () => {
    await removePrinter();
    const badPort = path.join(process.env.RUNNER_TEMP || 'C:\\Windows\\Temp', 'no-such-dir', 'out.prn');
    await ps("Add-PrinterPort -Name '" + badPort + "' -ErrorAction SilentlyContinue | Out-Null");
    const st = await addPrinter(badPort);
    return { port: badPort, status: st };
  }, 'D5');
} catch (e) {
  report.fatal = String((e && e.stack) || e).slice(0, 600);
}

// put the runner's printer back the way the rest of the job expects it
await resumePrinter();
await removePrinter();
await addPrinter(PRINT_FILE);

const h = report.cases.healthy || {};
const pz = report.cases.paused || {};
const mi = report.cases.missing || {};
const er = report.cases.error || {};
report.pass = {
  healthy_prints: !!h.markedPrinted,
  healthy_window_print_ok: !!(h.pagePrint && h.pagePrint.ok === true),
  paused_window_print_false: !!(pz.pagePrint && pz.pagePrint.ok === false),
  missing_window_print_false: !!(mi.pagePrint && mi.pagePrint.ok === false),
  error_window_print_false: !!(er.pagePrint && er.pagePrint.ok === false),
  paused_shows_failure: !!pz.failureShown,
  paused_retry_offered: !!pz.retryBtn,
  healthy_paper_bytes: (h.paper_bytes || 0) > 0,
  paused_not_marked: pz.markedPrinted === false,
  paused_bill_stays: (pz.after && pz.after.orders || 0) > 0,
  paused_does_not_block: (pz.afterSecond && pz.afterSecond.orders || 0) > (pz.after && pz.after.orders || 0),
  missing_not_marked: mi.markedPrinted === false,
  missing_bill_stays: (mi.after && mi.after.orders || 0) > 0,
  error_not_marked: er.markedPrinted === false,
  error_bill_stays: (er.after && er.after.orders || 0) > 0,
};
report.verdict = Object.values(report.pass).every(Boolean) ? 'PASS' : 'FAIL';
save();
console.log('PRINTSTATES ' + JSON.stringify(report).slice(0, 12000));
console.log('::error title=PRINTSTATES::' + JSON.stringify({
  verdict: report.verdict, pass: report.pass,
  healthy: { marked: h.markedPrinted, paper: h.paper_bytes, ms_to_paper: h.ms_to_paper, ms_to_marked: h.ms_to_marked, windowPrint: h.pagePrint, after: h.after },
  paused: { marked: pz.markedPrinted, windowPrint: pz.pagePrint, after: pz.after, second: pz.afterSecond, log: pz.log },
  missing: { marked: mi.markedPrinted, windowPrint: mi.pagePrint, after: mi.after },
  error: { marked: er.markedPrinted, windowPrint: er.pagePrint, after: er.after, log: er.log },
}).slice(0, 14000));
setTimeout(() => process.exit(0), 500);
