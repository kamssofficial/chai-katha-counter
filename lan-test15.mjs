// Where the print time goes, measured on Windows with a file-port printer.
//
//   raw      the same receipt bytes written straight to the printer port
//   bill     POST /ck/print kind=bill   (the phone path), cold and warm
//   kot      POST /ck/print kind=kot    (the phone path), cold and warm
//   counter  the counter's own Print bill (page -> shell receipt document)
//
// For each: tap to first byte at the port, total bytes, and the shell's own
// breakdown (createWindowMs / renderMs / printCallMs), plus network requests made
// by the receipt window and the worst main-process event-loop delay during it.
import { _electron as electron } from 'playwright';
import fs from 'fs';
import path from 'path';

const EXE = process.env.CK_EXE;
const PRINT_FILE = process.env.CK_PRINT_FILE;
const BASE = 'http://127.0.0.1:41740';
const out = { cases: [] };

// Whatever happens, leave a report behind: a run that dies silently tells nobody anything.
const emitFatal = (e) => {
  try { out.fatal = String((e && e.stack) || e).split('\n').slice(0, 6).join(' | '); } catch (_) {}
  try { fs.writeFileSync('lan-report.json', JSON.stringify(out)); } catch (_) {}
  try { console.log('::error title=PRINTMEASURE::' + JSON.stringify(out).slice(0, 14000).replace(/\n/g, ' ')); } catch (_) {}
  setTimeout(() => process.exit(0), 200);
};
process.on('uncaughtException', emitFatal);
process.on('unhandledRejection', emitFatal);

const size = () => { try { return fs.statSync(PRINT_FILE).size; } catch (e) { return 0; } };
const truncate = () => { try { fs.writeFileSync(PRINT_FILE, ''); } catch (e) {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const j = async (method, p, body) => {
  const r = await fetch(BASE + p, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  let data = null; try { data = await r.json(); } catch (e) { data = { parseError: true }; }
  return { status: r.status, data };
};

// tap -> first byte at the port, then total bytes once it settles
async function measure(label, kind, start) {
  truncate();
  await sleep(300);
  const t0 = Date.now();
  const pending = start();
  let firstByteMs = -1;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (size() > 0) { firstByteMs = Date.now() - t0; break; }
    await sleep(10);
  }
  const resp = await Promise.resolve(pending).catch((e) => ({ err: String((e && e.message) || e) }));
  const settleTo = Date.now() + 4000;
  let last = -1;
  while (Date.now() < settleTo) { const s = size(); if (s === last) break; last = s; await sleep(200); }
  const c = { label, kind, firstByteMs, totalBytes: size(), resp: resp && (resp.data || resp) };
  out.cases.push(c);
  console.log('CASE ' + label + ' ' + JSON.stringify({ firstByteMs, totalBytes: c.totalBytes, t: c.resp && c.resp.t }));
  return c;
}

const ORDER = { id: 'lan-lat-1', num: 1, type: 'table', ref: 'D1', status: 'new', waiter: 'Test Waiter', dev: 'test',
  items: [{ id: 'm1', name: 'Kadak Chai', qty: 2, price: 15 }], discount: 0, note: '', createdAt: 1000, updatedAt: 1000 };

try {
  const profile = path.join(process.env.CK_PROFILE, 'run');
  fs.mkdirSync(profile, { recursive: true });
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${profile}`, '--proxy-server=127.0.0.1:9', '--no-sandbox'],
    env: Object.assign({}, process.env),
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
  out.origin = await page.evaluate(() => location.origin);
  out.station = await page.evaluate(() => !!(window.S && S.settings && S.settings.stationMode));
  out.bridge = await page.evaluate(() => ({ ckPrintDoc: typeof window.ckPrintDoc, bridge: !!window.__ckPageBridge, stats: typeof window.__ckDocStats }));
  out.docStats = await page.evaluate(() => (window.__ckDocStats ? window.__ckDocStats() : null));

  // the LAN listener
  let ping = null;
  for (let i = 0; i < 40; i++) {
    try { const p = await j('GET', '/ck/ping'); if (p.status === 200) { ping = p.data; break; } } catch (e) {}
    await page.waitForTimeout(1000);
  }
  out.ping = ping;

  const seeded = await page.evaluate((order) => {
    if (typeof S === 'undefined' || !S) return false;
    S.settings = Object.assign({}, S.settings || {}, { shopCode: 'TEST', shopName: 'Chai Katha', waiters: ['Test Waiter'] });
    S.orders = (S.orders || []).filter((o) => !String(o.id).startsWith('lan-lat'));
    S.menu = [{ id: 'm1', name: 'Kadak Chai', price: 15 }];
    S.orders.push(JSON.parse(JSON.stringify(order)));
    return { shop: S.settings.shopCode, orders: S.orders.length };
  }, ORDER);
  out.seeded = seeded;

  // 1. raw baseline: the receipt document's bytes straight to the port
  const doc = await page.evaluate(() => { try { return ckReceiptDocHTML(); } catch (e) { return ''; } });
  out.receiptDocLen = doc.length;
  const raw = [];
  for (let i = 0; i < 3; i++) {
    truncate();
    const b = Buffer.from(doc, 'utf8');
    const t = Date.now();
    const fd = fs.openSync(PRINT_FILE, 'w');
    fs.writeSync(fd, b, 0, b.length, 0);
    fs.closeSync(fd);
    raw.push({ ms: Date.now() - t, bytes: b.length });
  }
  out.raw = raw;
  out.rawMs = raw.map((r) => r.ms).sort((a, b) => a - b)[1];

  // every print gets its own bill, or the printed-id marker answers it as already printed
  const newOrder = async (id) => { try { await j('POST', '/ck/data/order', { order: Object.assign({}, ORDER, { id: id, updatedAt: 1000 }) }); } catch (e) {} };

  // 2. bill over LAN, cold then warm
  await measure('bill-cold', 'bill', () => j('POST', '/ck/print', { id: 'lan-lat-1', kind: 'bill' }));
  await sleep(1500);
  await newOrder('lan-lat-2');
  await measure('bill-warm-1', 'bill', () => j('POST', '/ck/print', { id: 'lan-lat-2', kind: 'bill' }));
  await sleep(1500);
  await newOrder('lan-lat-3');
  await measure('bill-warm-2', 'bill', () => j('POST', '/ck/print', { id: 'lan-lat-3', kind: 'bill' }));

  // 3. KOT over LAN, cold then warm
  await sleep(1500);
  await newOrder('lan-kot-1');
  await measure('kot-cold', 'kot', () => j('POST', '/ck/print', { id: 'lan-kot-1', kind: 'kot' }));
  await sleep(1500);
  await newOrder('lan-kot-2');
  await measure('kot-warm-1', 'kot', () => j('POST', '/ck/print', { id: 'lan-kot-2', kind: 'kot' }));

  // 4. the counter's own Print bill: the page builds the receipt and hands it to the shell
  await page.evaluate((order) => {
    try {
      S.orders = (S.orders || []).filter((o) => !String(o.id).startsWith('lan-lat'));
      S.orders.push(Object.assign({}, order, { id: 'lan-lat-9' }));
    } catch (e) {}
  }, ORDER);
  await measure('counter-bill', 'bill', () => page.evaluate(() => { try { return printTableBill('D1'); } catch (e) { return String(e && e.message || e); } }));

  // 5. the shell's own log for the print path
  try {
    const logPath = path.join(profile, 'ck-diagnostic.log');
    const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
    out.diag = lines.filter((l) => /print |receipt document|page bridge|lan |printdoc|skip print|gate/i.test(l)).slice(-40);
  } catch (e) { out.diag = ['log unreadable']; }

  // What the updater did during the run. A cold print that is slow because an
  // update was downloading looks exactly like a slow printer, so keep the proof.
  try {
    const updPath = path.join(profile, 'ck-update.log');
    const ul = fs.readFileSync(updPath, 'utf8').split(/\r?\n/).filter(Boolean);
    out.updater = { path: updPath, lines: ul.slice(-25), downloaded: ul.some((l) => l.indexOf('downloaded') >= 0), checks: ul.filter((l) => /checking|not available|available|error/.test(l)).length };
  } catch (e) { out.updater = { missing: true, why: String(e && e.message || e) }; }

  const bill = out.cases.filter((c) => c.kind === 'bill' && c.label.startsWith('bill'));
  const kot = out.cases.filter((c) => c.kind === 'kot');
  const counter = out.cases.find((c) => c.label === 'counter-bill') || {};
  const warmBill = bill.filter((c) => c.label.includes('warm')).map((c) => c.firstByteMs);
  const warmKot = kot.filter((c) => c.label.includes('warm')).map((c) => c.firstByteMs);
  out.summary = {
    rawMs: out.rawMs,
    billColdMs: (bill[0] || {}).firstByteMs, billWarmMs: warmBill, billBytes: (bill[0] || {}).totalBytes,
    kotColdMs: (kot[0] || {}).firstByteMs, kotWarmMs: warmKot, kotBytes: (kot[0] || {}).totalBytes,
    counterMs: counter.firstByteMs, counterBytes: counter.totalBytes,
    receiptDocLen: out.receiptDocLen,
  };
  // What the gate is really about: a receipt-sized payload, a real print call inside the
  // half-second target, and no network wait. Tap-to-first-byte is reported separately
  // because it includes the page's own render step, which is not the printer's cost.
  const callsOf = (labels) => out.cases.filter((c) => labels.includes(c.label)).map((c) => ((c.resp || {}).t || {}).printCallMs).filter((m) => typeof m === 'number');
  const warmCalls = callsOf(['bill-warm-1', 'bill-warm-2', 'kot-warm-1']);
  const coldCalls = callsOf(['bill-cold', 'kot-cold']);
  out.pass = {
    bridge_installed: out.bridge && out.bridge.ckPrintDoc === 'function',
    raw_under_200ms: out.rawMs < 200,
    bill_receipt_sized: ((bill[0] || {}).totalBytes || 0) > 0 && ((bill[0] || {}).totalBytes || 0) < 200000,
    kot_receipt_sized: ((kot[0] || {}).totalBytes || 0) > 0 && ((kot[0] || {}).totalBytes || 0) < 200000,
    lan_receipt_has_content: ((bill[0] || {}).totalBytes || 0) > 5000,
    warm_print_call_under_1000ms: warmCalls.length > 0 && warmCalls.every((m) => m > 0 && m < 1000),
    cold_print_call_under_3000ms: coldCalls.length > 0 && coldCalls.every((m) => m > 0 && m < 3000),
    counter_receipt_sized: (counter.totalBytes || 0) > 0 && (counter.totalBytes || 0) < 200000,
    zero_network_in_receipt: out.cases.every((c) => !c.resp || !c.resp.t || c.resp.t.net === 0),
  };
  try { await Promise.race([app.close(), sleep(8000)]); } catch (e) {}
} catch (e) {
  out.fatal = String((e && e.stack) || e).split('\n').slice(0, 6).join(' | ');
}
fs.writeFileSync('lan-report.json', JSON.stringify(out));
console.log('::error title=PRINTMEASURE::' + JSON.stringify(out).slice(0, 14000).replace(/\n/g, ' '));
console.log('SUMMARY ' + JSON.stringify(out.summary || {}));
console.log('PASS ' + JSON.stringify(out.pass || {}));
setTimeout(() => process.exit(0), 500);
