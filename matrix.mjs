// The Windows and printer matrix, measured on a runner against two targets:
//   L - the live page inside the shell (what he runs)
//   P - the page the shell carries in its package (the local-origin path)
// Each cell reports what reached the printer, what the page was told, and whether the bill
// was closed anyway. Verification only: nothing is published and no live site is touched.
import { _electron as electron } from 'playwright';
import { execSync, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const EXE = process.env.CK_EXE;
const PRINT_FILE = process.env.CK_PRINT_FILE;
const DUMP = process.env.CK_RAW_DUMP || '';
const TARGET = (process.env.CK_TARGET || 'P').toUpperCase();
const LIVE = process.env.CK_LIVE_URL || 'https://chaikathaapp.kamss.in/?station=1&paper=80';
const LAN = 'http://127.0.0.1:41740';
const out = { target: TARGET, cells: [], fatal: null };

const emit = (e) => {
  try { if (e) out.fatal = String((e && e.stack) || e).split('\n').slice(0, 5).join(' | '); } catch (_) {}
  try { fs.writeFileSync('matrix-report-' + TARGET + '.json', JSON.stringify(out)); } catch (_) {}
  try { console.log('::error title=MATRIX-' + TARGET + '::' + JSON.stringify(out).slice(0, 14000).replace(/\n/g, ' ')); } catch (_) {}
};
process.on('uncaughtException', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });
process.on('unhandledRejection', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A page.evaluate has no timeout of its own: a page that awaits a print acknowledgement
// that never comes would hang the whole run. Every evaluate goes through this.
const ev = async (page, fn, arg, ms) => {
  const limit = ms || 25000;
  try {
    return await Promise.race([
      page.evaluate(fn, arg),
      sleep(limit).then(() => ({ __timeout: limit })),
    ]);
  } catch (e) { return { __error: String((e && e.message) || e) }; }
};

// Hard stop: a run that cannot finish still reports what it has.
const WATCHDOG = Number(process.env.CK_WATCHDOG_MS || 900000);
setTimeout(() => { try { out.watchdog = 'stopped at ' + WATCHDOG + ' ms'; } catch (e) {} emit(new Error('watchdog')); process.exit(0); }, WATCHDOG);
const size = (p) => { try { return fs.statSync(p).size; } catch (e) { return 0; } };
const truncate = () => { try { fs.writeFileSync(PRINT_FILE, ''); } catch (e) {} try { fs.unlinkSync(DUMP); } catch (e) {} };
const ps = (cmd) => { try { return String(execSync('powershell -NoProfile -Command "' + cmd.replace(/"/g, '\\"') + '"', { encoding: 'utf8', timeout: 40000 })).trim().slice(0, 300); } catch (e) { return 'ERR ' + String((e && e.message) || e).slice(0, 200); } };
const paperText = (buf) => {
  const keep = [];
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x1b) { const n = buf[i + 1]; i += (n === 0x40 ? 1 : 2); continue; }
    if (b === 0x1d) { const n = buf[i + 1]; i += (n === 0x56 ? 3 : 2); continue; }
    keep.push(b);
  }
  return Buffer.from(keep).toString('latin1').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
};
const readAll = () => {
  const r = { port: size(PRINT_FILE), raw: 0, head: '', escpos: false, text: '', pdf: false };
  try { const b = fs.readFileSync(PRINT_FILE); r.pdf = b.slice(0, 5).toString('latin1') === '%PDF-'; r.head = b.slice(0, 24).toString('hex'); } catch (e) {}
  try { const d = fs.readFileSync(DUMP); if (d.length) { r.raw = d.length; r.escpos = d[0] === 0x1b; r.head = d.slice(0, 24).toString('hex'); r.text = paperText(d).slice(0, 700); } } catch (e) {}
  return r;
};

const launch = async (name, extraEnv, blockNet) => {
  const profile = path.join(process.env.CK_PROFILE, name);
  fs.mkdirSync(profile, { recursive: true });
  const env = Object.assign({}, process.env, extraEnv || {});
  if (TARGET === 'P') delete env.CK_URL; else env.CK_URL = LIVE;
  ps('rundll32 printui.dll,PrintUIEntry /y /n "CKTest"');
  const args = ['--user-data-dir=' + profile, '--no-sandbox'];
  if (blockNet) args.push('--proxy-server=127.0.0.1:9');
  const app = await electron.launch({ executablePath: EXE, args: args, env: env, timeout: 150000 });
  const page = await app.firstWindow({ timeout: 150000 });
  page.setDefaultTimeout(25000);
  const logs = [];
  page.on('console', (m) => { try { logs.push(m.type() + ':' + m.text().slice(0, 200)); } catch (_) {} });
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(12000);
  if (await page.evaluate(() => !!document.querySelector('.ck-name-gate, #ckNameGate')).catch(() => false)) {
    await page.locator('input').first().fill('Test Counter').catch(() => {});
    await page.getByRole('button', { name: /save name/i }).first().click().catch(() => {});
    await sleep(1500);
  }
  const where = await page.evaluate(() => ({ url: location.href, origin: location.origin, hasS: typeof S !== 'undefined' })).catch((e) => ({ err: String(e && e.message) }));
  return { app, page, logs, where };
};

const seedShop = async (page) => ev(page, () => {
  try {
    if (typeof S === 'undefined' || !S) return 'no state';
    S.settings = Object.assign({}, S.settings || {}, { shopCode: 'TEST', shopName: 'Chai Katha', shopAddress: 'Near KSRTC Bus Stand Nayaks Road Kasaragod', waiters: ['Test Waiter'] });
    S.menu = [{ id: 'm1', name: 'Kadak Chai', price: 15 }];
    S.orders = []; S.cart = {}; S.kotPrint = false;
    return 'ok';
  } catch (e) { return String((e && e.message) || e); }
}, null, 15000);

const toast = (page) => ev(page, () => {
  const t = document.body ? document.body.innerText : '';
  const m = t.match(/[^\n]*(print|Print|printed|queued|saved|Saved)[^\n]*/g) || [];
  return m.slice(0, 4).join(' | ').slice(0, 240);
}, null, 12000);

const billFlow = async (page, ref) => {
  const t0 = Date.now();
  const r = await ev(page, async (rf) => {
    try {
      openTable(rf);
      await new Promise((r2) => setTimeout(r2, 350));
      chgQty('m1', 1); chgQty('m1', 1);
      const resp = await saveBillAndPrint();
      return { resp: JSON.stringify(resp === undefined ? null : resp).slice(0, 300), orders: (S.orders || []).length, cart: Object.keys(S.cart || {}).length };
    } catch (e) { return { err: String((e && e.message) || e) }; }
  }, ref, 30000);
  const ms = Date.now() - t0;
  await sleep(4000);
  const paper = readAll();
  const told = await toast(page);
  const closed = await ev(page, (rf) => {
    try {
      const o = (S.orders || []).filter((x) => String(x.ref) === String(rf)).pop();
      return { order: o ? { id: o.id, status: o.status } : null, cart: Object.keys(S.cart || {}).length, view: S.view };
    } catch (e) { return { err: String((e && e.message) || e) }; }
  }, ref, 15000);
  return { ms, pageResp: r, told, closed, paper };
};

const kotFlow = async (page, ref) => {
  const t0 = Date.now();
  const r = await ev(page, async (rf) => {
    try {
      S.kotPrint = false;
      openTable(rf);
      await new Promise((r2) => setTimeout(r2, 350));
      chgQty('m1', 1);
      await saveOrderOnly();
      const o = (S.orders || []).filter((x) => String(x.ref) === String(rf)).pop();
      if (!o) return { err: 'no order' };
      const resp = await printKOT(o.id);
      return { order: o.id, resp: JSON.stringify(resp === undefined ? null : resp).slice(0, 200) };
    } catch (e) { return { err: String((e && e.message) || e) }; }
  }, ref, 30000);
  const ms = Date.now() - t0;
  await sleep(4000);
  return { ms, pageResp: r, told: await toast(page), paper: readAll() };
};

const cell = (name, data) => {
  out.cells.push(Object.assign({ cell: name, target: TARGET }, data));
  console.log('CELL ' + name + ' ' + JSON.stringify({ port: data.paper && data.paper.port, raw: data.paper && data.paper.raw, mode: data.mode || '', told: String(data.told || '').slice(0, 80) }));
};

const main = async () => {
  // ---- cell 1: printer switched off
  {
    const p = await launch('c1', {}, TARGET === 'P');
    await seedShop(p.page);
    ps('Remove-Printer -Name CKTest -ErrorAction SilentlyContinue');
    const r = await billFlow(p.page, 'D1');
    ps('Add-Printer -Name CKTest -DriverName "Generic / Text Only" -PortName "' + PRINT_FILE + '" -ErrorAction SilentlyContinue');
    cell('printer-off', Object.assign({ note: 'CKTest removed before the print' }, r));
    await p.app.close().catch(() => {});
  }

  // ---- cell 2: out of paper, stood in for by a paused printer
  {
    const p = await launch('c2', {}, TARGET === 'P');
    await seedShop(p.page);
    ps("Invoke-CimMethod -InputObject (Get-CimInstance Win32_Printer -Filter \"Name='CKTest'\") -MethodName Pause | Out-Null");
    const r = await billFlow(p.page, 'D2');
    const jobs = ps('Get-PrintJob -PrinterName CKTest | Select-Object Id,Size,JobStatus | ConvertTo-Json -Compress');
    ps("Invoke-CimMethod -InputObject (Get-CimInstance Win32_Printer -Filter \"Name='CKTest'\") -MethodName Resume | Out-Null");
    ps('Get-PrintJob -PrinterName CKTest | Remove-PrintJob -ErrorAction SilentlyContinue');
    cell('out-of-paper', Object.assign({ note: 'paused printer stands in for a paper-out sensor', jobs: jobs }, r));
    await p.app.close().catch(() => {});
  }

  // ---- cell 3: wrong paper width
  {
    const p = await launch('c3', {}, TARGET === 'P');
    await seedShop(p.page);
    const before = ps('(Get-PrintConfiguration -PrinterName CKTest).PaperSize');
    ps('Set-PrintConfiguration -PrinterName CKTest -PaperSize Letter -ErrorAction SilentlyContinue');
    const r = await billFlow(p.page, 'D3');
    const dots = await ev(p.page, () => { try { return thermalPaper().dots; } catch (e) { return -1; } }, null, 12000);
    ps('Set-PrintConfiguration -PrinterName CKTest -PaperSize ' + (before || 'Letter') + ' -ErrorAction SilentlyContinue');
    cell('wrong-paper-width', Object.assign({ note: 'printer paper set to Letter, thermalPaper dots ' + dots }, r));
    await p.app.close().catch(() => {});
  }

  // ---- cell 4: spooler stopped
  {
    const p = await launch('c4', {}, TARGET === 'P');
    await seedShop(p.page);
    ps('Stop-Service Spooler -Force');
    const r = await billFlow(p.page, 'D4');
    ps('Start-Service Spooler');
    cell('spooler-stopped', Object.assign({ note: 'spooler service stopped before the print' }, r));
    await p.app.close().catch(() => {});
  }

  // ---- cell 5: a second printer set as default
  {
    const p = await launch('c5', {}, TARGET === 'P');
    await seedShop(p.page);
    ps('Add-Printer -Name CKTest2 -DriverName "Microsoft Print To PDF" -PortName "' + path.join(process.env.RUNNER_TEMP || '.', 'ck2.pdf') + '" -ErrorAction SilentlyContinue');
    ps('rundll32 printui.dll,PrintUIEntry /y /n "CKTest2"');
    const r = await billFlow(p.page, 'D5');
    ps('rundll32 printui.dll,PrintUIEntry /y /n "CKTest"');
    ps('Remove-Printer -Name CKTest2 -ErrorAction SilentlyContinue');
    cell('second-printer-default', Object.assign({ note: 'CKTest2 (PDF) made default; CKTest port read' }, r));
    await p.app.close().catch(() => {});
  }

  // ---- cell 6: the shell restarted mid-bill
  {
    const p = await launch('c6', {}, TARGET === 'P');
    await seedShop(p.page);
    truncate();
    const inflight = p.page.evaluate(async () => {
      try { openTable('D6'); await new Promise((r) => setTimeout(r, 350)); chgQty('m1', 1); return JSON.stringify(await saveBillAndPrint()); }
      catch (e) { return 'err ' + String((e && e.message) || e); }
    }).catch((e) => 'killed ' + String(e && e.message));
    await sleep(500);
    try { execSync('taskkill /IM "Chai Katha Counter.exe" /F /T', { timeout: 20000 }); } catch (e) {}
    const first = await Promise.race([inflight, sleep(4000).then(() => 'no answer')]);
    await p.app.close().catch(() => {});
    const again = await launch('c6b', {}, TARGET === 'P');
    const state = await again.page.evaluate(() => {
      try {
        const o = (S.orders || []).filter((x) => String(x.ref) === 'D6').pop();
        return { order: o ? { id: o.id, status: o.status } : null, orders: (S.orders || []).length };
      } catch (e) { return { err: String((e && e.message) || e) }; }
    }).catch(() => ({}));
    const paper = readAll();
    cell('shell-restarted-mid-bill', { note: 'process tree killed 500 ms into the print, then relaunched', pageResp: first, told: '', closed: state, paper });
    await again.app.close().catch(() => {});
  }

  // ---- cell 7: the PC restarted mid-bill - not testable on a runner
  cell('pc-restarted-mid-bill', { note: 'NOT TESTED: a runner cannot restart the machine mid-job. The shell restart above is the nearest stand-in, and the duplicate guard it exercises lives in memory only.', paper: { port: 0, raw: 0 } });

  // ---- cell 8: the page reloaded mid-bill
  {
    const p = await launch('c8', {}, TARGET === 'P');
    await seedShop(p.page);
    truncate();
    const inflight = p.page.evaluate(async () => {
      try { openTable('D8'); await new Promise((r) => setTimeout(r, 350)); chgQty('m1', 1); return JSON.stringify(await saveBillAndPrint()); }
      catch (e) { return 'err ' + String((e && e.message) || e); }
    }).catch((e) => 'reload cut it ' + String(e && e.message));
    await sleep(300);
    await p.page.reload({ timeout: 30000 }).catch(() => {});
    const first = await Promise.race([inflight, sleep(6000).then(() => 'no answer')]);
    await sleep(3000);
    const paper = readAll();
    cell('page-reloaded-mid-bill', { note: 'page.reload 300 ms into the print', pageResp: first, told: '', closed: {}, paper });
    await p.app.close().catch(() => {});
  }

  // ---- cell 9: an update arriving while a bill is open
  {
    const p = await launch('c9', {}, TARGET === 'P');
    await seedShop(p.page);
    await ev(p.page, async () => { try { openTable('D9'); await new Promise((r) => setTimeout(r, 350)); chgQty('m1', 1); } catch (e) {} }, null, 20000);
    await sleep(6000);
    let diag = [];
    try {
      const f = path.join(process.env.CK_PROFILE, 'c9', 'ck-diagnostic.log');
      diag = fs.readFileSync(f, 'utf8').split(/\r?\n/).filter((l) => /update|reload|busy|skipped/i.test(l)).slice(-8);
    } catch (e) { diag = ['no log']; }
    cell('update-while-bill-open', { note: 'a bill open in the cart; the update watch read from the shell log', pageResp: '', told: '', closed: {}, paper: { port: 0, raw: 0 }, diag: diag });
    await p.app.close().catch(() => {});
  }

  // ---- cell 10: two prints tapped at once
  {
    const p = await launch('c10', {}, TARGET === 'P');
    await seedShop(p.page);
    truncate();
    const t0 = Date.now();
    const r = await ev(p.page, async () => {
      try {
        openTable('D10a'); await new Promise((r2) => setTimeout(r2, 350)); chgQty('m1', 1);
        const a = saveBillAndPrint();
        openTable('D10b'); await new Promise((r2) => setTimeout(r2, 350)); chgQty('m1', 1);
        const b = saveBillAndPrint();
        const both = await Promise.all([a, b]);
        return both.map((x) => JSON.stringify(x === undefined ? null : x).slice(0, 160));
      } catch (e) { return ['err ' + String((e && e.message) || e)]; }
    }, null, 60000);
    const ms = Date.now() - t0;
    await sleep(5000);
    const paper = readAll();
    const slips = (paper.text.match(/Kadak Chai/g) || []).length;
    cell('two-prints-at-once', { note: 'two tables printed concurrently; Kadak Chai appears ' + slips + ' time(s) in what reached the printer', ms, pageResp: r, told: await toast(p.page), closed: {}, paper });
    await p.app.close().catch(() => {});
  }

  // ---- cell 11: a print while the internet is down
  {
    const p = await launch('c11', {}, true);
    const seeded = await seedShop(p.page);
    const r = await billFlow(p.page, 'D11');
    cell('internet-down', Object.assign({ note: 'network blocked by a dead proxy at launch; page origin ' + ((p.where && p.where.origin) || '?') + ', seed ' + seeded }, r));
    await p.app.close().catch(() => {});
  }

  // ---- cell 12: the LAN server unreachable from a foreign origin
  {
    const p = await launch('c12', {}, TARGET === 'P');
    await seedShop(p.page);
    let foreign = '', allowed = '';
    try {
      const a = await fetch(LAN + '/ck/ping', { headers: { origin: 'https://example.com' } });
      foreign = a.status + ' acao=' + (a.headers.get('access-control-allow-origin') || 'none');
    } catch (e) { foreign = 'error ' + String(e && e.message).slice(0, 80); }
    try {
      const b = await fetch(LAN + '/ck/ping', { headers: { origin: 'http://127.0.0.1:41739' } });
      allowed = b.status + ' acao=' + (b.headers.get('access-control-allow-origin') || 'none');
    } catch (e) { allowed = 'error ' + String(e && e.message).slice(0, 80); }
    let lanPrint = '';
    try {
      const c = await fetch(LAN + '/ck/print', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://example.com' }, body: JSON.stringify({ id: 'x', kind: 'bill' }) });
      lanPrint = c.status + ' acao=' + (c.headers.get('access-control-allow-origin') || 'none');
    } catch (e) { lanPrint = 'error ' + String(e && e.message).slice(0, 80); }
    cell('lan-unreachable', { note: 'foreign origin vs the allow-list', foreign: foreign, allowed: allowed, lanPrint: lanPrint, told: '', closed: {}, paper: { port: 0, raw: 0 } });
    await p.app.close().catch(() => {});
  }

  // ---- cell 13: a slip longer than one page
  {
    const p = await launch('c13', {}, TARGET === 'P');
    await seedShop(p.page);
    truncate();
    const t0 = Date.now();
    const r = await ev(p.page, async () => {
      try {
        S.menu = Array.from({ length: 40 }, (_, i) => ({ id: 'm' + (i + 1), name: 'Item ' + (i + 1) + ' with a longer name', price: 10 + i }));
        openTable('D13');
        await new Promise((r2) => setTimeout(r2, 350));
        for (const it of S.menu) chgQty(it.id, 1);
        return JSON.stringify(await saveBillAndPrint()).slice(0, 200);
      } catch (e) { return 'err ' + String((e && e.message) || e); }
    }, null, 60000);
    const ms = Date.now() - t0;
    await sleep(5000);
    const paper = readAll();
    const last = paper.text.includes('Item 40') || paper.text.includes('Total') || paper.text.includes('TOTAL');
    cell('slip-longer-than-one-page', { note: '40 lines on one bill; the tail of the slip is ' + (last ? 'present' : 'MISSING'), ms, pageResp: r, told: await toast(p.page), closed: {}, paper });
    await p.app.close().catch(() => {});
  }

  // ---- cell 14: a KOT immediately after a bill
  {
    const p = await launch('c14', {}, TARGET === 'P');
    await seedShop(p.page);
    truncate();
    const t0 = Date.now();
    const r = await ev(p.page, async () => {
      try {
        openTable('D14'); await new Promise((r2) => setTimeout(r2, 350)); chgQty('m1', 1); chgQty('m1', 1);
        const bill = await saveBillAndPrint();
        openTable('D15'); await new Promise((r2) => setTimeout(r2, 350)); chgQty('m1', 1);
        await saveOrderOnly();
        const o = (S.orders || []).filter((x) => String(x.ref) === 'D15').pop();
        const kot = o ? await printKOT(o.id) : 'no order';
        return [JSON.stringify(bill === undefined ? null : bill).slice(0, 140), JSON.stringify(kot === undefined ? null : kot).slice(0, 140)];
      } catch (e) { return ['err ' + String((e && e.message) || e)]; }
    }, null, 60000);
    const ms = Date.now() - t0;
    await sleep(5000);
    const paper = readAll();
    cell('kot-after-bill', { note: 'a bill then a KOT back to back; the port holds ' + paper.port + ' bytes, the raw hook ' + paper.raw, ms, pageResp: r, told: await toast(p.page), closed: {}, paper });
    await p.app.close().catch(() => {});
  }
  // ---- cell 15: a bill and a KOT back to back, both slips counted
  {
    const p = await launch('c15', {}, TARGET === 'P');
    await seedShop(p.page);
    truncate();
    const t0 = Date.now();
    const bill = await billFlow(p.page, 'D20');
    const billPaper = bill.paper;
    truncate();
    const kot = await kotFlow(p.page, 'D21');
    const kotPaper = kot.paper;
    cell('bill-and-kot', { note: 'a bill then a KOT, each read separately', ms: Date.now() - t0,
      pageResp: { bill: bill.pageResp, kot: kot.pageResp },
      told: { bill: bill.told, kot: kot.told },
      closed: { bill: bill.closed },
      paper: { port: billPaper.port + kotPaper.port, raw: billPaper.raw + kotPaper.raw,
        head: billPaper.head, escpos: billPaper.escpos,
        text: ('BILL: ' + billPaper.text.slice(0, 300) + ' || KOT: ' + kotPaper.text.slice(0, 300)).slice(0, 700),
        billPort: billPaper.port, billRaw: billPaper.raw, kotPort: kotPaper.port, kotRaw: kotPaper.raw } });
    await p.app.close().catch(() => {});
  }
};

// ---- print measurement: the four numbers, on the packaged page ----
// Runs after the matrix, so a measurement problem can never change the matrix verdict.
const measure = async () => {
  if (TARGET !== 'P') { console.log('CKMEASURE skipped: packaged target only'); return; }
  try {
    const script = path.join(process.cwd(), 'measure-print.mjs');
    if (!fs.existsSync(script)) { console.log('CKMEASURE skipped: measure-print.mjs is not in this checkout'); return; }
    const r = spawnSync(process.execPath, [script, '--app', EXE, '--label', 'packaged'], {
      timeout: 420000, encoding: 'utf8', env: { ...process.env },
    });
    const text = String(r.stdout || '') + String(r.stderr || '');
    const line = text.split(/\r?\n/).filter((l) => l.startsWith('CKMEASURE')).pop() || '';
    try {
      fs.writeFileSync('measure-report-' + TARGET + '.json',
        JSON.stringify({ status: r.status, signal: r.signal, line, tail: text.slice(-4000) }, null, 1));
    } catch (_) {}
    console.log('CKMEASURE-' + TARGET + ' ' + (line || text.slice(-2500)));
  } catch (e) {
    try { console.log('CKMEASURE error ' + String((e && e.message) || e)); } catch (_) {}
  }
};

// ---- the shell's own log, so the print path each cell took is in the job log ----
// Without this the report shows bytes that never arrived and says nothing about why.
const dumpShellLogs = async () => {
  try {
    const root = process.env.CK_PROFILE || '';
    if (!root) { console.log('CKLOG skipped: no CK_PROFILE'); return; }
    const files = [];
    const walk = (d, depth) => {
      if (depth > 4) return;
      let names = [];
      try { names = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const n of names) {
        const p2 = path.join(d, n.name);
        if (n.isDirectory()) walk(p2, depth + 1);
        else if (n.name === 'ck-diagnostic.log') files.push(p2);
      }
    };
    walk(root, 0);
    console.log('CKLOG files=' + files.length);
    for (const f of files) {
      let lines = [];
      try { lines = fs.readFileSync(f, 'utf8').split(/\r?\n/); } catch (e) { continue; }
      const keep = lines.filter((l) => /\[lan\] print|print doc|raw slip|print gate|print path|print ok|print failed|print doc printed|print doc raw/i.test(l)).slice(-25);
      if (!keep.length) continue;
      console.log('CKLOG ' + path.basename(path.dirname(f)) + ' (' + keep.length + ')');
      for (const l of keep) console.log('CKLOG| ' + l.slice(0, 300));
    }
  } catch (e) { try { console.log('CKLOG error ' + String((e && e.message) || e)); } catch (_) {} }
};

main().then(() => measure()).then(() => dumpShellLogs()).then(() => emit(null)).catch((e) => { emit(e); measure().then(() => dumpShellLogs()); });
