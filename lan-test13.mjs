// Latency and receipt-path test for the candidate shell.
// Three launches against the same installed build, all offline (dead proxy):
//   A  no pre-warm, file receipt   -> the cold first print this work removes
//   B  pre-warm,    file receipt   -> 0.1.38's path with a warm window
//   C  pre-warm,    inner receipt  -> the new path
// For each: request-to-printer-call for the first print after launch and for three
// prints after it, bytes at the printer port, and the printed text so the two
// receipt paths can be compared character for character.
import { _electron as electron } from 'playwright';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const EXE = process.env.CK_EXE;
const PRINT_FILE = process.env.CK_PRINT_FILE;
const PORT = 41740;
const BASE = `http://127.0.0.1:${PORT}`;
const out = { runs: [] };

const size = () => { try { return fs.statSync(PRINT_FILE).size; } catch (e) { return 0; } };
const truncate = () => { try { fs.writeFileSync(PRINT_FILE, ''); } catch (e) {} };
const readText = () => { try { return fs.readFileSync(PRINT_FILE, 'utf8'); } catch (e) { return ''; } };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

const j = async (method, p, body) => {
  const r = await fetch(BASE + p, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  let data = null; try { data = await r.json(); } catch (e) { data = { parseError: true }; }
  return { status: r.status, data };
};

const rec = (run, name, pass, detail) => {
  const c = { name, pass, detail };
  run.checks.push(c);
  console.log('CHECK ' + (pass ? 'PASS' : 'FAIL') + ' ' + run.label + ' ' + name + ' ' + JSON.stringify(detail));
};

const ORDER = {
  id: 'lan-lat-1', num: 1, type: 'table', ref: 'D1', status: 'new', waiter: 'Test Waiter', dev: 'test',
  items: [{ id: 'm1', name: 'Chad Chai', qty: 2, price: 20 }], discount: 0, note: '', createdAt: 1000, updatedAt: 1000,
};

async function launch(cfg) {
  const profile = path.join(process.env.CK_PROFILE, cfg.label);
  fs.mkdirSync(profile, { recursive: true });
  const env = Object.assign({}, process.env, { CK_RECEIPT_MODE: cfg.mode, CK_RECEIPT_WARM: cfg.warm ? '1' : '0' });
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${profile}`, '--proxy-server=127.0.0.1:9', '--no-sandbox'],
    env,
    timeout: 120000,
  });
  const page = await app.firstWindow({ timeout: 120000 });
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(9000);
  if (await page.evaluate(() => !!document.querySelector('.ck-name-gate, #ckNameGate'))) {
    await page.locator('input').first().fill('Test Counter').catch(() => {});
    await page.getByRole('button', { name: /save name/i }).first().click().catch(() => {});
    await page.waitForTimeout(1500);
  }
  return { app, page, profile };
}

async function run(cfg) {
  const r = { label: cfg.label, mode: cfg.mode, warm: cfg.warm, checks: [], prints: [] };
  const { app, page, profile } = await launch(cfg);
  // the LAN listener
  let ping = null;
  for (let i = 0; i < 40; i++) {
    try { const p = await j('GET', '/ck/ping'); if (p.status === 200) { ping = p.data; break; } } catch (e) {}
    await page.waitForTimeout(1000);
  }
  r.ping = ping;
  rec(r, 'listener answers /ck/ping', !!ping, ping);
  // seed the shop and one table bill, and open that table so the receipt has a print area
  const seeded = await page.evaluate((order) => {
    if (typeof S === 'undefined' || !S) return false;
    S.settings = Object.assign({}, S.settings || {}, { shopCode: 'TEST', shopName: 'Chai Katha', waiters: ['Test Waiter'] });
    S.orders = (S.orders || []).filter((o) => !String(o.id).startsWith('lan-lat'));
    S.menu = [{ id: 'm1', name: 'Chad Chai', price: 20 }];
    S.orders.push(JSON.parse(JSON.stringify(order)));
    return { shop: S.settings.shopCode, orders: S.orders.length };
  }, ORDER);
  rec(r, 'test shop and one bill seeded in the counter page', !!seeded, seeded);
  // What the page hands the printer, before any table is open and after one is:
  // that document is the paper, so its size is the whole question.
  r.docLenHome = await page.evaluate(() => { try { return ckReceiptDocHTML().length; } catch (e) { return -1; } });
  await page.getByText('D1', { exact: true }).first().click().catch(() => {});
  await page.waitForTimeout(2000);
  r.docLenTable = await page.evaluate(() => { try { return ckReceiptDocHTML().length; } catch (e) { return -1; } });
  rec(r, 'receipt document measured with and without a table open', r.docLenHome > 0 && r.docLenTable > 0, { home: r.docLenHome, table: r.docLenTable });

  // first print after launch, with the printer file emptied first
  truncate();
  const t0 = Date.now();
  const first = await j('POST', '/ck/print', { id: ORDER.id, kind: 'bill' });
  r.firstPrint = { ms: first.data && first.data.ms, wall: Date.now() - t0, data: first.data };
  await page.waitForTimeout(2500);
  r.firstBytes = size();
  r.firstText = { len: readText().length, sha: sha(readText()), head: readText().slice(0, 120) };
  r.prints.push({ n: 1, cold: true, ms: first.data && first.data.ms, ok: first.data && first.data.printed === true, t: first.data && first.data.t, bytes: r.firstBytes });
  rec(r, 'the first print after launch reaches the printer', !!(first.data && first.data.printed === true) && r.firstBytes > 0, { ms: first.data && first.data.ms, bytes: r.firstBytes, t: first.data && first.data.t });

  // three more prints: steady state
  for (const n of [2, 3, 4]) {
    const id = 'lan-lat-' + n;
    await j('POST', '/ck/data/order', { order: Object.assign({}, ORDER, { id, updatedAt: 1000 }) });
    const before = size();
    const p = await j('POST', '/ck/print', { id, kind: 'bill' });
    await page.waitForTimeout(900);
    r.prints.push({ n, ms: p.data && p.data.ms, ok: p.data && p.data.printed === true, t: p.data && p.data.t, bytes: size() - before });
  }
  const warmMs = r.prints.filter((p) => !p.cold).map((p) => p.ms);
  rec(r, 'three steady-state prints measured', warmMs.length === 3 && warmMs.every((m) => m > 0), warmMs);
  rec(r, 'every steady-state print is under 500 ms', warmMs.every((m) => m < 500), warmMs);

  // the counter's own Print bill carries no id in its payload: the gate must still print it
  if (cfg.checkCounterPrint) {
    const before = size();
    await page.evaluate(() => new Promise((resolve) => {
      try { S.view = 'tablebill'; S.billTable = 'D1'; } catch (e) {}
      try { window.__ckPrintBillId = ''; window.__ckPrintKind = 'bill'; } catch (e) {}
      try { window.print(); } catch (e) {}
      setTimeout(resolve, 2000);
    }));
    await page.waitForTimeout(8000);
    const got = size() - before;
    r.counterPrintBytes = got;
    rec(r, "the counter's own bill print (no id in the payload) reaches the printer", got > 0, { bytes: got });
  }

  const logPath = path.join(profile, 'ck-diagnostic.log');
  try {
    const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
    r.diag = lines.filter((l) => /print gate|receipt window|lan |skip print|inner receipt/i.test(l)).slice(-30);
  } catch (e) { r.diag = ['log unreadable']; }
  try { await Promise.race([app.close(), new Promise((res) => setTimeout(res, 8000))]); } catch (e) {}
  return r;
}

try {
  out.runs.push(await run({ label: 'A-nowarm-file', mode: 'file', warm: false }));
  out.runs.push(await run({ label: 'B-warm-file', mode: 'file', warm: true }));
  out.runs.push(await run({ label: 'C-warm-inner', mode: 'inner', warm: true, checkCounterPrint: true }));
  const A = out.runs[0], B = out.runs[1], C = out.runs[2];
  out.comparison = {
    cold_no_warm_file: A.prints[0] && A.prints[0].ms,
    cold_warm_file: B.prints[0] && B.prints[0].ms,
    cold_warm_inner: C.prints[0] && C.prints[0].ms,
    warm_file: B.prints.filter((p) => !p.cold).map((p) => p.ms),
    warm_inner: C.prints.filter((p) => !p.cold).map((p) => p.ms),
    text_file_sha: B.firstText && B.firstText.sha,
    text_inner_sha: C.firstText && C.firstText.sha,
    text_same: !!(B.firstText && C.firstText && B.firstText.sha === C.firstText.sha && B.firstText.len > 0),
    bytes_file: B.firstBytes,
    bytes_inner: C.firstBytes,
  };
  out.pass = {
    both_paths_print: out.runs.every((r) => r.firstBytes > 0),
    warm_under_500: out.comparison.warm_inner.every((m) => m < 500),
    cold_under_500: (C.prints[0] && C.prints[0].ms) < 500,
    same_receipt_text: out.comparison.text_same,
    counter_print_prints: (C.counterPrintBytes || 0) > 0,
  };
} catch (e) {
  out.fatal = String((e && e.stack) || e).split('\n').slice(0, 6).join(' | ');
}
try { fs.writeFileSync('lan-report.json', JSON.stringify(out)); } catch (e) {}
console.log('::error title=LANREPORT::' + JSON.stringify(out).slice(0, 14000).replace(/\n/g, ' '));
console.log('REPORT ' + JSON.stringify(out.comparison || {}) + ' PASS ' + JSON.stringify(out.pass || {}));
if (!out.pass || Object.values(out.pass).some((v) => !v)) { console.log('NOT ALL GREEN: ' + JSON.stringify(out.pass)); }
setTimeout(() => process.exit(0), 500);
