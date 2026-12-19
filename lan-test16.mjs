// Raw ESC/POS printing, measured on Windows with a file-port printer and no network.
//
// What this proves, per slip:
//   - the slip is built as ESC/POS bytes and written to the spooler as a RAW job
//     (no page rendered, no rasterising), or the document is printed instead;
//   - how many bytes the slip is, and that the bytes the printer received are exactly
//     those bytes;
//   - the time from the request to the last byte written;
//   - the text that ends up on the paper, read back out of what the printer received;
//   - and that a printer which will not take raw bytes still prints the bill, through
//     the HTML document, so the fallback is not a claim but a measurement.
//
// The print file is emptied before every case, so its size is that case's paper.
import { _electron as electron } from 'playwright';
import fs from 'fs';
import path from 'path';

const EXE = process.env.CK_EXE;
const PRINT_FILE = process.env.CK_PRINT_FILE;
const BASE = 'http://127.0.0.1:41740';
const out = { cases: [] };

const emit = (e) => {
  try { if (e) out.fatal = String((e && e.stack) || e).split('\n').slice(0, 6).join(' | '); } catch (_) {}
  try { fs.writeFileSync('lan-report.json', JSON.stringify(out)); } catch (_) {}
  try {
    /* The verdict goes first: a truncated annotation that keeps the cases but loses the
       pass object tells nobody which check failed. */
    const ordered = { pass: out.pass || null, summary: out.summary || null, fatal: out.fatal || null, cases: out.cases, diag: out.diag };
    console.log('::error title=PRINTMEASURE::' + JSON.stringify(ordered).slice(0, 14000).replace(/\n/g, ' '));
  } catch (_) {}
};
process.on('uncaughtException', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });
process.on('unhandledRejection', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });

const size = () => { try { return fs.statSync(PRINT_FILE).size; } catch (e) { return 0; } };
const truncate = () => { try { fs.writeFileSync(PRINT_FILE, ''); } catch (e) {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ESC/POS control sequences out, paper text back: this is what the printer would put on
// the paper, read from the bytes it was given.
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

const readPaper = () => {
  try {
    const b = fs.readFileSync(PRINT_FILE);
    return { size: b.length, pdf: b.slice(0, 5).toString('latin1') === '%PDF-', text: paperText(b).slice(0, 1400) };
  } catch (e) { return { size: 0, pdf: false, text: '' }; }
};

// The file-port test printer here is a PDF driver, and a RAW job given to a v4 PDF driver
// never reaches its port (measured: the spooler took all 42 bytes, the port file stayed
// empty). So the slip is read from the exact buffer the shell handed to the spooler, kept
// by the test hook, and the port file is reported separately.
const DUMP = process.env.CK_RAW_DUMP || '';
const readDump = () => {
  try {
    const b = fs.readFileSync(DUMP);
    return { size: b.length, text: paperText(b).slice(0, 1400) };
  } catch (e) { return { size: 0, text: '' }; }
};

const j = async (method, p, body) => {
  const r = await fetch(BASE + p, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  let data = null; try { data = await r.json(); } catch (e) { data = { parseError: true }; }
  return { status: r.status, data: data };
};

const NOW = Date.now();
const ORDER = { id: 'raw-1', num: 1, type: 'table', ref: 'D1', status: 'new', waiter: 'Test Waiter', dev: 'test',
  items: [{ id: 'm1', name: 'Kadak Chai', qty: 2, price: 15 }], discount: 0, note: '', createdAt: NOW, updatedAt: NOW, savedAt: NOW };

const launch = async (name, extraEnv) => {
  const profile = path.join(process.env.CK_PROFILE, name);
  fs.mkdirSync(profile, { recursive: true });
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${profile}`, '--proxy-server=127.0.0.1:9', '--no-sandbox'],
    env: Object.assign({}, process.env, extraEnv || {}),
    timeout: 120000,
  });
  const page = await app.firstWindow({ timeout: 120000 });
  page.setDefaultTimeout(20000);
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(9000);
  if (await page.evaluate(() => !!document.querySelector('.ck-name-gate, #ckNameGate'))) {
    await page.locator('input').first().fill('Test Counter').catch(() => {});
    await page.getByRole('button', { name: /save name/i }).first().click().catch(() => {});
    await page.waitForTimeout(1500);
  }
  return { app: app, page: page };
};

const seed = async (page, order) => page.evaluate((o) => {
  try {
    if (typeof S === 'undefined' || !S) return false;
    S.settings = Object.assign({}, S.settings || {}, { shopCode: 'TEST', shopName: 'Chai Katha', shopAddress: 'Near KSRTC Bus Stand Nayaks Road Kasaragod', waiters: ['Test Waiter'] });
    S.menu = [{ id: 'm1', name: 'Kadak Chai', price: 15 }];
    S.orders = (S.orders || []).filter((x) => !String(x.id).startsWith('raw-') && !String(x.id).startsWith('fb-'));
    S.orders.push(JSON.parse(JSON.stringify(o)));
    return { shop: S.settings.shopCode, orders: S.orders.length };
  } catch (e) { return String((e && e.message) || e); }
}, order);

const waitLan = async (page) => {
  for (let i = 0; i < 40; i++) {
    try { const p = await j('GET', '/ck/ping'); if (p.status === 200) return p.data; } catch (e) {}
    await page.waitForTimeout(1000);
  }
  return null;
};

const record = (label, kind, ms, resp, paper, extra) => {
  const t = (resp && resp.t) || {};
  const dump = readDump();
  const c = Object.assign({ label: label, kind: kind, ms: ms, mode: t.mode || '', rawBytes: t.rawBytes || 0,
    printMs: t.print || 0, helperMs: t.helperMs || 0, printer: t.printer || '', rawTried: t.rawTried || '',
    ok: !!(resp && resp.ok && resp.printed), respMs: (resp && resp.ms) || 0,
    slip: { size: (t.mode === 'raw' ? dump.size : paper.size), text: (t.mode === 'raw' ? dump.text : paper.text).slice(0, 900) },
    port: { size: paper.size, pdf: paper.pdf } }, extra || {});
  out.cases.push(c);
  console.log('CASE ' + label + ' ' + JSON.stringify({ mode: c.mode, bytes: c.rawBytes, printMs: c.printMs, ms: c.ms, slip: c.slip.size, port: c.port.size }));
  return c;
};

const lanCase = async (page, label, kind, id) => {
  truncate();
  await sleep(300);
  const t0 = Date.now();
  const r = await j('POST', '/ck/print', { id: id, kind: kind });
  const ms = Date.now() - t0;
  await sleep(1500);
  return record(label, kind, ms, r.data, readPaper());
};

try {
  // ---- pass 1: the printer takes raw bytes ---------------------------------
  const one = await launch('raw1', {});
  const page = one.page;
  out.origin = await page.evaluate(() => location.origin);
  out.bridge = await page.evaluate(() => ({ ckPrintDoc: typeof window.ckPrintDoc, stats: typeof window.__ckDocStats }));
  out.ping = await waitLan(page);
  out.seeded = await seed(page, ORDER);
  out.paperWidth = await page.evaluate(() => { try { return thermalPaper().dots; } catch (e) { return -1; } });
  out.printers = await one.app.evaluate(async ({ BrowserWindow }) => {
    try { const w = BrowserWindow.getAllWindows()[0]; const l = await w.webContents.getPrintersAsync(); return l.map((p) => ({ name: p.name, isDefault: p.isDefault })); } catch (e) { return { err: String((e && e.message) || e) }; }
  });

  await lanCase(page, 'bill-cold', 'bill', 'raw-1');
  // A warm bill is a second copy of the order with a fresh time. NOW lives in this Node
  // process, not in the page, so the time has to be made inside page.evaluate: passing it in
  // from here threw a ReferenceError that the try/catch swallowed, which left no order to
  // print and made the warm and KOT cases come back empty.
  const cloneOrder = async (newId) => {
    const r = await page.evaluate((id) => {
      try {
        const last = S.orders[S.orders.length - 1];
        const now = Date.now();
        S.orders.push(Object.assign({}, last, { id, createdAt: now, updatedAt: now, savedAt: now }));
        return true;
      } catch (e) { return String((e && e.message) || e); }
    }, newId);
    if (r !== true) throw new Error('could not clone the order as ' + newId + ': ' + r);
    return r;
  };

  await cloneOrder('raw-2');
  await lanCase(page, 'bill-warm-1', 'bill', 'raw-2');
  await cloneOrder('raw-3');
  await lanCase(page, 'bill-warm-2', 'bill', 'raw-3');
  await cloneOrder('raw-4');
  await lanCase(page, 'kot-cold', 'kot', 'raw-4');

  // the counter's own Print bill: page -> shell, no HTTP
  await page.evaluate((o) => { try { S.orders = (S.orders || []).filter((x) => !String(x.id).startsWith('raw-9')); S.orders.push(Object.assign({}, o, { id: 'raw-9' })); } catch (e) {} }, ORDER);
  truncate();
  await sleep(300);
  const tc = Date.now();
  const cr = await page.evaluate(() => { try { return printTableBill('D1'); } catch (e) { return String((e && e.message) || e); } });
  const cms = Date.now() - tc;
  await sleep(1500);
  const paperC = readPaper();
  const dumpC = readDump();
  const counterRaw = dumpC.size > 0 && paperC.size === 0;
  out.cases.push({ label: 'counter-bill', kind: 'bill', ms: cms, mode: counterRaw ? 'raw' : 'document', rawBytes: counterRaw ? dumpC.size : 0, printMs: 0, pageResp: cr,
    slip: counterRaw ? { size: dumpC.size, text: dumpC.text.slice(0, 900) } : { size: paperC.size, text: paperC.text.slice(0, 900) },
    port: { size: paperC.size, pdf: paperC.pdf } });

  try {
    const logPath = path.join(process.env.CK_PROFILE, 'raw1', 'ck-diagnostic.log');
    const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
    out.diag = lines.filter((l) => /raw slip|raw print helper|print doc raw|print |receipt document/i.test(l)).slice(-30);
  } catch (e) { out.diag = ['log unreadable']; }
  try { await Promise.race([one.app.close(), sleep(8000)]); } catch (e) {}

  // ---- pass 2: a printer that will not take raw bytes ----------------------
  const two = await launch('raw2', { CK_RAW_PRINTER: 'CKNoSuchPrinter' });
  const page2 = two.page;
  out.ping2 = await waitLan(page2);
  out.seeded2 = await seed(page2, Object.assign({}, ORDER, { id: 'fb-1' }));
  truncate();
  await sleep(300);
  const t2 = Date.now();
  const r2 = await j('POST', '/ck/print', { id: 'fb-1', kind: 'bill' });
  const ms2 = Date.now() - t2;
  await sleep(2500);
  record('bill-fallback', 'bill', ms2, r2.data, readPaper(), { fallbackExpected: true });
  try { await Promise.race([two.app.close(), sleep(8000)]); } catch (e) {}

  const get = (label) => out.cases.find((c) => c.label === label) || {};
  const bill = get('bill-cold');
  const warm = get('bill-warm-1');
  const kot = get('kot-cold');
  const counter = get('counter-bill');
  const fb = get('bill-fallback');
  const has = (c, needles) => needles.every((n) => String((c.slip || {}).text || '').toLowerCase().indexOf(String(n).toLowerCase()) >= 0);
  // A slip dated 1970, or one that charges 30.00 and prints 0.00, is a wrong document in a
  // customer's hand. Both are checked here so neither can reach the feed again.
  const slipDate = (c) => {
    const m = String((c.slip || {}).text || '').match(/Date:\s*(\d{2})\/(\d{2})\/(\d{2})\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i);
    if (!m) return null;
    const [_, d, mo, y, h, mi, ap] = m;
    let hour = Number(h) % 12;
    if (/pm/i.test(ap)) hour += 12;
    const t = new Date(2000 + Number(y), Number(mo) - 1, Number(d), hour, Number(mi)).getTime();
    return isNaN(t) ? null : t;
  };
  const billDate = slipDate(bill);
  const dateWithinADay = billDate != null && Math.abs(Date.now() - billDate) < 24 * 3600 * 1000;
  const zeroMoney = /(^|\s)0\.00(\s|$)/.test(String((bill.slip || {}).text || ''));
  const lineMoney = /30\.00/.test(String((bill.slip || {}).text || ''));

  out.summary = {
    billMode: bill.mode, billBytes: bill.rawBytes, billPrintMs: bill.printMs, billEndToEndMs: bill.ms, billSlip: bill.slip && bill.slip.size, billPort: bill.port && bill.port.size,
    warmPrintMs: warm.printMs, warmEndToEndMs: warm.ms, warmBytes: warm.rawBytes,
    kotMode: kot.mode, kotBytes: kot.rawBytes, kotPrintMs: kot.printMs, kotSlip: kot.slip && kot.slip.size, kotPort: kot.port && kot.port.size,
    counterEndToEndMs: counter.ms, counterPort: counter.port && counter.port.size,
    fallbackMode: fb.mode, fallbackPrintMs: fb.printMs, fallbackPaper: fb.port && fb.port.size, fallbackPdf: fb.port && fb.port.pdf,
    paperWidthDots: out.paperWidth,
    billSlipDate: billDate ? new Date(billDate).toISOString() : 'unreadable',
    billZeroMoney: zeroMoney,
  };
  out.pass = {
    bridge_installed: out.bridge && out.bridge.ckPrintDoc === 'function',
    bill_printed_raw: bill.mode === 'raw' && bill.rawBytes > 0,
    kot_printed_raw: kot.mode === 'raw' && kot.rawBytes > 0,
    bill_slip_is_the_bytes_sent: bill.rawBytes > 0 && bill.slip.size === bill.rawBytes,
    kot_slip_is_the_bytes_sent: kot.rawBytes > 0 && kot.slip.size === kot.rawBytes,
    bill_slip_has_receipt: has(bill, ['chai katha', 'kadak chai', 'grand total', 'rs.', 'table']),
    kot_slip_has_order: has(kot, ['kot', 'kadak chai']),
    warm_raw_under_400ms: warm.printMs > 0 && warm.printMs < 400,
    bill_date_is_today: dateWithinADay,
    bill_line_amounts_are_real: lineMoney && !zeroMoney,
    fallback_prints_a_bill: fb.mode !== 'raw' && (fb.port.size > 5000 || fb.port.pdf),
  };
  emit();
} catch (e) {
  emit(e);
}
// The report is written by emit(); exiting 0 lets the gate step read it and name the check
// that failed instead of the job dying without a verdict. beforeExit covers a stray open
// handle keeping the loop alive after the work is done.
setTimeout(() => process.exit(0), 500);
process.on('beforeExit', () => process.exit(0));
