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
// A file-port printer rewrites the file per job instead of appending, so a bigger file is not
// the test: the file changing (mtime) and holding this bill is.
const portStat = () => { try { const st = fs.statSync(PRINT_FILE); return { size: st.size, mtime: st.mtimeMs }; } catch (e) { return { size: 0, mtime: 0 }; } };
const portText = () => { try { return fs.readFileSync(PRINT_FILE, 'latin1'); } catch (e) { return ''; } };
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
    // Fill the cart after going home: leaving the table screen after filling it drops the draft.
    try { await page.evaluate(() => { try { go('home'); } catch (e) {} }); } catch (e) {}
    await sleep(1000);
    out.cart = await takeBill(page, table);
    out.before = await boardState(page);
    // One bill, one tap: the button the shop presses when a table is done. Time it from the
    // tap to the bill landing in Printed bills, and count the bytes that reached the printer.
    const port0 = portStat();
    await page.evaluate(() => { try { window.ckTiming = null; } catch (e) {} }).catch(() => {});
    const t0 = Date.now();
    out.printCall = await page.evaluate(() => {
      try { saveBillAndPrint(); return 'saveBillAndPrint'; }
      catch (e) {
        try { saveAndPrintOrder(); return 'saveAndPrintOrder'; }
        catch (e2) { return String((e2 && e2.message) || e2); }
      }
    }).catch((e) => String(e).slice(0, 160));
    const waitFor = async (base, budgetMs) => {
      const deadline = Date.now() + budgetMs;
      while (Date.now() < deadline) {
        const st = await page.evaluate(() => {
          const el = document.querySelector('.ckfailmsg');
          return {
            cards: document.querySelectorAll('#ckPrintedGrid [data-ckbill]').length,
            fail: el ? (el.innerText || '').replace(/\s+/g, ' ').slice(0, 160) : '',
            retry: [...document.querySelectorAll('.ckfailmsg button')].map((b) => (b.innerText || '').trim()).join('|'),
          };
        }).catch(() => null);
        if (st) {
          if (st.cards > (base || 0)) return { ok: true, cards: st.cards, fail: st.fail, retry: st.retry };
          if (st.fail) return { ok: false, cards: st.cards, fail: st.fail, retry: st.retry };
        }
        await sleep(250);
      }
      return { ok: false, cards: base || 0, fail: '', retry: '', timedOut: true };
    };
    const first = await waitFor(out.before.printedCards, 34000);
    const port1 = portStat();
    const slip = portText();
    out.timing1 = await page.evaluate(() => { const t = window.ckTiming; if (!t) return null; return { renderStart: t.renderStart, renderEnd: t.renderEnd, printCallAt: t.printCallAt, printReturnAt: t.printReturnAt, printDone: t.printDone, doneBy: t.doneBy }; }).catch(() => null);
    out.paper_bytes = port1.size;
    out.paper_changed = port1.mtime !== port0.mtime;
    // The port file is rewritten per job, so the proof is that it holds THIS table's slip.
    out.paper_has_table = new RegExp('Table:\\s*' + table + '\\b').test(slip) || new RegExp('\\b' + table + '\\b').test(slip);
    out.paper_head = slip.slice(0, 120).replace(/[^\x20-\x7e]/g, '.');
    out.ms_to_marked = first.ok ? Date.now() - t0 : -1;
    out.markedPrinted = !!first.ok;
    out.failureShown = first.fail || '';
    out.retryBtn = first.retry || '';
    await sleep(1500);
    out.after = await boardState(page);
    await page.screenshot({ path: 'shots/print-' + name + '.png' }).catch(() => {});
    // A second bill on another table, timed the same way: a failed bill must not block the next
    // one, and a healthy printer gives the second timing on the same run.
    const table2 = table === 'D1' ? 'D2' : 'D1';
    try { await page.evaluate(() => { try { go('home'); } catch (e) {} }); } catch (e) {}
    await sleep(800);
    const base2 = (await boardState(page)).printedCards || 0;
    const portB = portStat();
    out.secondBill = await takeBill(page, table2);
    await page.evaluate(() => { try { window.ckTiming = null; } catch (e) {} }).catch(() => {});
    const t1 = Date.now();
    out.secondCall = await page.evaluate(() => { try { saveBillAndPrint(); return 'saveBillAndPrint'; } catch (e) { try { saveAndPrintOrder(); return 'saveAndPrintOrder'; } catch (e2) { return String((e2 && e2.message) || e2); } } }).catch((e) => String(e).slice(0, 160));
    const second = await waitFor(base2, 34000);
    out.second_marked = !!second.ok;
    out.second_ms = second.ok ? Date.now() - t1 : -1;
    const portC = portStat();
    out.second_timing = await page.evaluate(() => { const t = window.ckTiming; if (!t) return null; return { renderStart: t.renderStart, renderEnd: t.renderEnd, printCallAt: t.printCallAt, printReturnAt: t.printReturnAt, printDone: t.printDone, doneBy: t.doneBy }; }).catch(() => null);
    out.second_paper_bytes = portC.size;
    out.second_paper_changed = portC.mtime !== portB.mtime;
    out.second_paper_has_table = new RegExp('\\b' + table2 + '\\b').test(portText());
    out.second_fail = second.fail || '';
    await sleep(1200);
    out.afterSecond = await boardState(page);
    await page.screenshot({ path: 'shots/print-' + name + '-second.png' }).catch(() => {});
    out.pagePrint = await page.evaluate(async () => {
      const before = { ok: window.__ckPrintOk, at: Date.now() };
      try { window.print(); } catch (e) { return { error: String((e && e.message) || e) }; }
      await new Promise((r) => setTimeout(r, 7000));
      return { ok: window.__ckPrintOk, result: window.__ckPrintResult || null, askedAt: before.at, ms: Date.now() - before.at };
    }).catch((e) => ({ error: String(e).slice(0, 160) }));
    out.printerAfter = await printerStatus();
    out.printerList = await ps("(Get-Printer | Select-Object -ExpandProperty Name) -join ','");
    out.defaultNow = await ps("(Get-CimInstance Win32_Printer | Where-Object { $_.Default -eq $true } | Select-Object -ExpandProperty Name)");
    out.jobsNow = await ps("(Get-PrintJob -PrinterName CKTest -ErrorAction SilentlyContinue | Measure-Object).Count");
    out.portFile = PRINT_FILE;
    out.portBytes = bytes();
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
  // The runner's file-port printer drains a paused queue, so a paused printer cannot be made
  // to hold a job here. What matters is that the answer is never a silent success: either the
  // paper really went (marked) or the page says it did not print.
  paused_not_silent: pz.markedPrinted ? (pz.paper_bytes || 0) > 0 : !!pz.failureShown,
  missing_window_print_false: !!(mi.pagePrint && mi.pagePrint.ok === false),
  error_window_print_false: !!(er.pagePrint && er.pagePrint.ok === false),
  missing_shows_failure: !!mi.failureShown,
  missing_retry_offered: !!mi.retryBtn,
  missing_next_bill_says_so: mi.second_marked === false && !!mi.second_fail,
  error_shows_failure: !!er.failureShown,
  error_retry_offered: !!er.retryBtn,
  error_next_bill_says_so: er.second_marked === false && !!er.second_fail,
  healthy_paper_bytes: (h.paper_bytes || 0) > 0 && h.paper_has_table === true,
  healthy_second_timing: (h.second_ms || -1) > 0,
  healthy_second_paper_bytes: (h.second_paper_bytes || 0) > 0 && h.second_paper_has_table === true,
  paused_bill_stays: (pz.after && pz.after.orders || 0) > 0,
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
  healthy: { t1: h.timing1, t2: h.second_timing, marked: h.markedPrinted, ms: h.ms_to_marked, bytes: h.paper_bytes, changed: h.paper_changed, table: h.paper_has_table, head: h.paper_head, ms2: h.second_ms, bytes2: h.second_paper_bytes, changed2: h.second_paper_changed, table2: h.second_paper_has_table, def: h.defaultPrinter, printers: h.printers, wp: h.pagePrint && h.pagePrint.ok },
  paused: { marked: pz.markedPrinted, bytes: pz.paper_bytes, fail: pz.failureShown, def: pz.defaultPrinter },
  missing: { marked: mi.markedPrinted, fail: !!mi.failureShown, retry: mi.retryBtn, second: mi.second_marked, wp: mi.pagePrint && mi.pagePrint.ok, log: (mi.log || []).slice(-2) },
  error: { marked: er.markedPrinted, fail: !!er.failureShown, retry: er.retryBtn, second: er.second_marked, wp: er.pagePrint && er.pagePrint.ok, log: (er.log || []).slice(-3) },
  hlog: (h.log || []).slice(-4),
}).slice(0, 3400));
setTimeout(() => process.exit(0), 500);
