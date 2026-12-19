// What the preview page puts on the printer, through the real shell, on Windows.
//
// The failure this is built for: on 19 Dec the page began inserting its own receipt-document print
// and a bill stopped reaching the printer as a raw slip - either nothing arrived, or a document of
// hundreds of kilobytes did. This points a working shell at a preview build of the page and prints
// a bill and a KOT the way the counter does, then reports exactly what reached the printer.
//
// Pass: a raw slip of a few hundred bytes, ESC/POS, with the item line and the total in it.
// Fail: nothing at all, or a PDF/document of hundreds of kilobytes.
import { _electron as electron } from 'playwright';
import fs from 'fs';
import { execSync } from 'child_process';
import path from 'path';

const EXE = process.env.CK_EXE;
const PRINT_FILE = process.env.CK_PRINT_FILE;
const RAW_DUMP = process.env.CK_RAW_DUMP;
const PREVIEW = process.env.CK_PREVIEW || 'https://chai-katha-origin-test.pages.dev/?station=1&paper=80';
const LOCAL = process.env.CK_LOCAL === '1';

const out = { preview: PREVIEW, cases: [], pass: null, fatal: null };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const emit = (e) => {
  try { if (e) out.fatal = String((e && e.stack) || e).split('\n').slice(0, 6).join(' | '); } catch (_) {}
  try { fs.writeFileSync('preview-print-report.json', JSON.stringify(out)); } catch (_) {}
  try { console.log('::error title=PREVIEWPRINT::' + JSON.stringify(out).slice(0, 12000).replace(/\n/g, ' ')); } catch (_) {}
};
process.on('uncaughtException', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });
process.on('unhandledRejection', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });

const size = (p) => { try { return fs.statSync(p).size; } catch (e) { return 0; } };
const truncate = () => { try { fs.writeFileSync(PRINT_FILE, ''); } catch (e) {} try { fs.writeFileSync(RAW_DUMP, ''); } catch (e) {} };

// ESC/POS control bytes out, the paper text back.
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

// What arrived, whichever way it arrived.
const readPaper = (label) => {
  const doc = { label: label, docBytes: size(PRINT_FILE), rawBytes: size(RAW_DUMP), head: '', text: '', pdf: false, escpos: false };
  try {
    const b = fs.readFileSync(PRINT_FILE);
    doc.pdf = b.slice(0, 5).toString('latin1') === '%PDF-';
    doc.head = b.slice(0, 24).toString('hex');
  } catch (e) {}
  try {
    const r = fs.readFileSync(RAW_DUMP);
    if (r.length) {
      doc.escpos = r[0] === 0x1b || r.includes(0x1b);
      doc.head = r.slice(0, 24).toString('hex');
      doc.text = paperText(r).slice(0, 500);
      doc.rawBytes = r.length;
    }
  } catch (e) {}
  return doc;
};

// What the spooler was actually handed, even when the driver swallows the job.
const jobs = () => {
  try {
    const r = execSync('powershell -NoProfile -Command "Get-PrintJob -PrinterName CKTest | Select-Object Id,Size,DocumentName,JobStatus | ConvertTo-Json -Compress"', { encoding: 'utf8', timeout: 25000 }).trim();
    return r || 'none';
  } catch (e) { return 'ERR ' + String((e && e.message) || e).slice(0, 160); }
};

const waitForPrint = async (ms) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (size(PRINT_FILE) > 0 || size(RAW_DUMP) > 0) return Date.now() - t0;
    await sleep(250);
  }
  return -1;
};

try {
  const profile = path.join(process.env.CK_PROFILE || '.', 'preview');
  fs.mkdirSync(profile, { recursive: true });
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${profile}`, '--no-sandbox'],
    env: (() => { const e = Object.assign({}, process.env); if (LOCAL) { delete e.CK_URL; } else { e.CK_URL = PREVIEW; } return e; })(),
    timeout: 150000,
  });
  const page = await app.firstWindow({ timeout: 150000 });
  const logs = [];
  page.on('console', (m) => { try { logs.push('page:' + m.type() + ':' + m.text().slice(0, 300)); } catch (_) {} });
  page.on('pageerror', (e) => { try { logs.push('pageerror:' + String(e).slice(0, 300)); } catch (_) {} });
  try { app.process().stdout.on('data', (d) => logs.push('shell:' + String(d).slice(0, 300))); } catch (_) {}
  try { app.process().stderr.on('data', (d) => logs.push('shellerr:' + String(d).slice(0, 300))); } catch (_) {}
  page.setDefaultTimeout(25000);
  await page.waitForLoadState('domcontentloaded');
  await sleep(16000);

  if (await page.evaluate(() => !!document.querySelector('.ck-name-gate, #ckNameGate'))) {
    await page.locator('input').first().fill('Test Counter').catch(() => {});
    await page.getByRole('button', { name: /save name/i }).first().click().catch(() => {});
    await sleep(1500);
  }

  out.page = await page.evaluate(async () => {
    let served = '';
    try { const r = await fetch('/version.json?cb=' + Date.now(), { cache: 'no-store' }); if (r.ok) served = String((await r.json()).version || ''); } catch (e) {}
    const txt = document.body ? document.body.innerText : '';
    return {
      url: location.href,
      origin: location.origin,
      servedVersion: served,
      printButtons: (txt.match(/^Print$/gm) || []).length,
      tables: (txt.match(/^D\d+$/gm) || []).length,
      online: /\bONLINE\b/.test(txt) ? 1 : 0,
      ckPrintDoc: typeof window.ckPrintDoc,
      windowPrint: /native code/i.test(String(window.print)) ? 'native' : 'replaced by the shell',
      head: txt.slice(0, 140),
    };
  });

  out.reach = await page.evaluate(async () => {
    const r = { printKind: typeof window.print, ckPrintDoc: typeof window.ckPrintDoc, thermalPaper: typeof window.thermalPaper, billPayload: typeof window.billPayload, hasS: typeof window.S };
    try { const a = await fetch('/ck/ping', { cache: 'no-store' }); r.selfPing = a.status; } catch (e) { r.selfPing = 'error ' + String((e && e.message) || e).slice(0, 120); }
    try { const b = await fetch('http://127.0.0.1:41739/ck/ping', { cache: 'no-store' }); r.loopbackPing = b.status; } catch (e) { r.loopbackPing = 'error ' + String((e && e.message) || e).slice(0, 120); }
    try { const c = await fetch('/ck/print', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'test' }) }); r.selfPrintRoute = c.status; } catch (e) { r.selfPrintRoute = 'error ' + String((e && e.message) || e).slice(0, 120); }
    return r;
  }).catch((e) => ({ error: String((e && e.message) || e) }));

  // 1. a real bill: open a table, add an item, press the page's own Save and print
  truncate();
  await page.evaluate(async () => {
    openTable('D1');
    await new Promise((r) => setTimeout(r, 300));
    chgQty('m1', 1);
    chgQty('m1', 1);
    return saveBillAndPrint();
  }).catch((e) => { out.cases.push({ label: 'bill', error: String((e && e.message) || e) }); });
  await waitForPrint(20000);
  { const c = readPaper('bill'); c.jobs = jobs(); out.cases.push(c); }

  // 2. a KOT on a second table
  truncate();
  await page.evaluate(async () => {
    S.kotPrint = false;
    openTable('D2');
    await new Promise((r) => setTimeout(r, 300));
    chgQty('m1', 1);
    await saveOrderOnly();
    const o = (S.orders || []).filter((x) => String(x.ref) === 'D2').pop();
    if (!o) return 'no order';
    return printKOT(o.id);
  }).catch((e) => { out.cases.push({ label: 'kot', error: String((e && e.message) || e) }); });
  await waitForPrint(20000);
  { const c = readPaper('kot'); c.jobs = jobs(); out.cases.push(c); }

  // 3. the shell's own raw gate on its own, with none of the page's print flow
  truncate();
  await page.evaluate(() => { try { window.print(); } catch (e) { return String(e); } return 'called'; })
    .then((r) => out.windowPrintCall = r).catch((e) => { out.windowPrintCall = 'error ' + String((e && e.message) || e); });
  await waitForPrint(20000);
  { const c = readPaper('windowprint'); c.jobs = jobs(); out.cases.push(c); }

  out.logs = logs.slice(-140);
  await app.close().catch(() => {});

  const verdict = (c) => !!(c && c.rawBytes > 100 && c.rawBytes < 4000 && c.escpos);
  const bill = out.cases.find((c) => c.label === 'bill') || {};
  const kot = out.cases.find((c) => c.label === 'kot') || {};
  out.pass = {
    billIsRawSlip: verdict(bill),
    kotIsRawSlip: verdict(kot),
    billBytes: bill.rawBytes || 0,
    kotBytes: kot.rawBytes || 0,
    billDocBytes: bill.docBytes || 0,
    kotDocBytes: kot.docBytes || 0,
    billHasText: /kadak chai/i.test(String(bill.text || '')),
    kotHasText: /kot/i.test(String(kot.text || '')),
  };
  emit(null);
} catch (e) {
  emit(e);
}
setTimeout(() => process.exit(0), 300);
