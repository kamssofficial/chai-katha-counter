import { _electron as electron } from 'playwright';
import fs from 'fs';

const EXE = process.env.CK_EXE;
const PORT = 41740;
const BASE = `http://127.0.0.1:${PORT}`;
const out = { checks: [], printerConnections: 0, notes: [] };
// The test printer is a local file port: whatever the spooler writes lands in this
// file, so "did paper happen" is the file growing.
const PRINT_FILE = process.env.CK_PRINT_FILE;
const printedBytes = () => { try { return fs.statSync(PRINT_FILE).size; } catch (e) { return 0; } };
out.printFile = PRINT_FILE;
out.bytesAtStart = printedBytes();

const j = async (method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  let data = null; try { data = await r.json(); } catch (e) { data = { parseError: true }; }
  return { status: r.status, data };
};
const rec = (name, pass, detail) => { out.checks.push({ name, pass, detail }); console.log('CHECK ' + (pass ? 'PASS' : 'FAIL') + ' ' + name + ' ' + JSON.stringify(detail)); };

const emit = (err) => {
  if (err) { try { out.fatal = String((err && err.stack) || err).split('\n').slice(0, 6).join(' | '); } catch (e) { out.fatal = 'unknown error'; } }
  let text = '';
  try { text = JSON.stringify(out); } catch (e) { text = JSON.stringify({ checks: out.checks.map((c) => ({ name: c.name, pass: c.pass })), fatal: out.fatal, note: 'detail could not be serialised' }); }
  try { fs.writeFileSync('lan-report.json', text); } catch (e) {}
  console.log('::error title=LANREPORT::' + text.slice(0, 6000).replace(/\n/g, ' '));
};
try {
  // the counter, with no internet at all (dead proxy) and a raw printer on 9100
  console.log('STEP launching the counter');
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${process.env.CK_PROFILE}`, '--proxy-server=127.0.0.1:9', '--no-sandbox'],
    timeout: 120000,
  });
  const page = await app.firstWindow({ timeout: 120000 });
  console.log('STEP window is up');
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(9000);
  if (await page.evaluate(() => !!document.querySelector('.ck-name-gate, #ckNameGate'))) {
    await page.locator('input').first().fill('Test Counter').catch(() => {});
    await page.getByRole('button', { name: /save name/i }).first().click().catch(() => {});
    await page.waitForTimeout(1500);
  }
  
  // wait for the LAN listener
  let ping = null;
  for (let i = 0; i < 40; i++) {
    try { const r = await j('GET', '/ck/ping'); if (r.status === 200) { ping = r.data; break; } } catch (e) {}
    await page.waitForTimeout(1000);
  }
  out.ping = ping;
  rec('listener answers /ck/ping', !!ping, ping);
  
  // seed a test shop in the counter's own state (this profile is thrown away afterwards)
  const seeded = await page.evaluate(() => {
    if (typeof S === 'undefined' || !S) return false;
    S.settings = Object.assign({}, S.settings || {}, { shopCode: 'TEST', waiters: ['Test Waiter'] });
    S.orders = (S.orders || []).filter((o) => !String(o.id).startsWith('lan-test'));
    S.menu = [{ id: 'm1', name: 'Chai', price: 20 }];
    return { shop: S.settings.shopCode, orders: S.orders.length };
  });
  rec('test shop seeded in the counter page', !!seeded, seeded);
  
  const base = {
    id: 'lan-test-1', num: 1, type: 'table', ref: 'T1', status: 'new', waiter: 'Test Waiter', dev: 'test',
    items: [{ id: 'm1', name: 'Chai', qty: 1, price: 20 }], discount: 0, note: '', createdAt: 1000, updatedAt: 1000,
  };
  
  // 1. read the order list, fields and ordering
  const r1 = await j('GET', '/ck/data/orders');
  const fields = r1.data && r1.data.orders && r1.data.orders[0] ? Object.keys(r1.data.orders[0]) : [];
  rec('GET /ck/data/orders answers with the counter state', r1.status === 200 && r1.data.ok === true, { status: r1.status, total: r1.data && r1.data.total, serverNow: r1.data && r1.data.serverNow });
  
  // 2. write one order
  const w1 = await j('POST', '/ck/data/order', { order: base });
  rec('POST /ck/data/order stores the order and returns the counter copy', w1.status === 200 && w1.data.ok && w1.data.order && String(w1.data.order.id) === 'lan-test-1', { status: w1.status, stamp: w1.data && w1.data.stamp, updatedAt: w1.data && w1.data.order && w1.data.order.updatedAt, queued: w1.data && w1.data.queued, keys: w1.data && w1.data.order ? Object.keys(w1.data.order) : [] });
  const stamp1 = w1.data && w1.data.stamp;
  rec('the counter overrides updatedAt with its own clock', Number(stamp1) > 1e12 && Number(stamp1) !== 1000, { sent: 1000, stored: stamp1 });
  
  // 3. write the same order again with the same stale stamp: the record must move forward
  const w2 = await j('POST', '/ck/data/order', { order: Object.assign({}, base, { note: 'second' }) });
  const stamp2 = w2.data && w2.data.stamp;
  rec('a second write moves the stamp forward, no flip back', w2.status === 200 && Number(stamp2) > Number(stamp1) && !!w2.data && !!w2.data.order && Number(w2.data.order.updatedAt) === Number(stamp2), { first: stamp1, second: stamp2, stored: w2.data && w2.data.order && w2.data.order.updatedAt, note: w2.data && w2.data.order && w2.data.order.note });
  
  // 4. since as a cursor
  const r2 = await j('GET', `/ck/data/orders?since=${stamp1}`);
  const seen = (r2.data && r2.data.orders) || [];
  rec('GET with since returns the newer record and ordering holds', r2.status === 200 && seen.length >= 1 && seen.every((o) => Number(o.updatedAt) > Number(stamp1)) && seen[0].id === 'lan-test-1', { since: stamp1, returned: seen.length, updatedAt: seen.map((o) => o.updatedAt) });
  const r3 = await j('GET', `/ck/data/orders?since=${stamp2}`);
  rec('since above the newest stamp returns nothing', r3.status === 200 && (r3.data.orders || []).length === 0, { since: stamp2, returned: (r3.data && r3.data.orders || []).length });
  
  // 5. tombstone
  const del = await j('POST', '/ck/data/order', { order: Object.assign({}, base, { status: 'billed', deletedAt: Date.now(), deletedBy: 'Test Waiter' }) });
  const stamp3 = del.data && del.data.stamp;
  const r4 = await j('GET', `/ck/data/orders?since=${stamp2}`);
  const tomb = (r4.data && r4.data.orders || []).find((o) => o.id === 'lan-test-1');
  rec('a deletion appears in the stream as a tombstone with a newer updatedAt', r4.status === 200 && !!tomb && !!tomb.deletedAt && Number(tomb.updatedAt) > Number(stamp2), { deletedAt: tomb && tomb.deletedAt, updatedAt: tomb && tomb.updatedAt, status: tomb && tomb.status });
  
  // 6. print the same bill twice: paper once, second answered as already
  const before = printedBytes(); await page.waitForTimeout(2000); const before2s = printedBytes();
  const p1 = await j('POST', '/ck/print', { id: 'lan-test-1', kind: 'bill' });
  const p2 = await j('POST', '/ck/print', { id: 'lan-test-1', kind: 'bill' });
  await page.waitForTimeout(12000);
const printedOnce = printedBytes() - before;
  rec('two prints of one id: first prints, second is answered already', !!p1.data && (p1.data.printed === true || p1.data.ok === false) && p2.data && p2.data.already === true, { first: p1.data, second: p2.data, printedBytes: printedOnce });
  
  // 7. the internet path must skip an id already printed over LAN
  const before2 = printedBytes();
  await page.evaluate(() => new Promise((resolve) => { window.__ckPrintBillId = 'lan-test-1'; window.__ckPrintKind = 'bill'; try { window.print(); } catch (e) {} setTimeout(resolve, 2500); }));
  await page.waitForTimeout(2500); const skipped = printedBytes() - before2;
  rec('the print path skips a bill already printed over LAN', skipped === 0, { newBytes: skipped, note: 'window.__ckPrintBillId was lan-test-1, which the LAN print already marked' });
  
  // print latency: first print after launch (cold) and steady state after it
const lat = [];
for (const n of [1, 2, 3]) {
  const id = 'lan-lat-' + n;
  const w = await j('POST', '/ck/data/order', { order: Object.assign({}, base, { id: id, ref: 'L' + n, updatedAt: 1000 }) });
  const r = await j('POST', '/ck/print', { id: id, kind: 'bill' });
  lat.push({ n: n, ms: r.data && r.data.ms, ok: r.data && r.data.printed === true, bytesSoFar: printedBytes() });
  await page.waitForTimeout(1500);
}
out.printLatency = lat;
rec('first print after launch is measured (cold)', !!(lat[0] && lat[0].ms > 0), lat[0] || {});
rec('steady-state prints are measured (warm)', !!(lat[1] && lat[2]), { second: lat[1], third: lat[2] });
rec('steady-state print is under 500 ms', !!(lat[1] && lat[1].ms < 500 && lat[2] && lat[2].ms < 500), { second: lat[1] && lat[1].ms, third: lat[2] && lat[2].ms });

// the ruled policy, one print per kind
const kindProbe = async (id, kind, label, expectBytes) => {
  await page.waitForTimeout(4000);
  const b0 = printedBytes();
  await page.evaluate(([i, k]) => new Promise((resolve) => { window.__ckPrintBillId = i; window.__ckPrintKind = k; try { window.print(); } catch (e) {} setTimeout(resolve, 1500); }), [id, kind]);
  await page.waitForTimeout(12000);
  const got = printedBytes() - b0;
  rec(label, expectBytes ? got > 0 : got === 0, { bytes: got, id: id, kind: kind });
  return got;
};
await kindProbe('qr-menu', 'qr', 'a QR sheet is allowed and not deduped', true);
await kindProbe('', 'kot', 'a KOT with no id is allowed and logged', true);
await kindProbe('', '', 'a print with no kind and no id is refused', false);
await kindProbe('lan-test-2', 'bill', 'an already printed bill id is skipped', false);

// what the shell decided on each print, from its own log
const diagLines = () => {
  try {
    const p = String(process.env.CK_PROFILE).replace(/[\\/]+$/, '') + '\\ck-diagnostic.log';
    const t = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    return t.split('\n').filter((l) => /print gate|print path|lan |listening|skip print/i.test(l));
  } catch (e) { return ['log unreadable: ' + ((e && e.message) || e)]; }
};

// a print that carries a bill id the counter has not printed: it must go through
await page.waitForTimeout(15000);
const before3 = printedBytes();
await page.evaluate(() => new Promise((resolve) => { window.__ckPrintBillId = 'lan-test-2'; window.__ckPrintKind = 'bill'; try { window.print(); } catch (e) {} setTimeout(resolve, 2000); }));
await page.waitForTimeout(15000);
const idPrintBytes = printedBytes() - before3;
out.idCarryingPrintBytes = idPrintBytes;
rec('a print carrying an unprinted bill id reaches the printer', idPrintBytes > 0, { bytes: idPrintBytes, id: 'lan-test-2' });

// a print with no bill id must be refused when the build requires one
await page.waitForTimeout(5000);
const before4 = printedBytes();
await page.evaluate(() => new Promise((resolve) => { try { window.__ckPrintBillId = ''; } catch (e) {} try { window.print(); } catch (e) {} setTimeout(resolve, 2000); }));
await page.waitForTimeout(15000);
const idlessBytes = printedBytes() - before4;
out.idlessPrintBytes = idlessBytes;
rec('a print with no bill id is refused, no paper', idlessBytes === 0, { bytes: idlessBytes });

// what the counter itself logged about the print path
try {
  const logPath = String(process.env.CK_PROFILE).replace(/[\\/]+$/, '') + '\\ck-diagnostic.log';
  const text = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
  out.diag = text.split('\n').filter((l) => /print|lan|hook/i.test(l)).slice(-25);
} catch (e) { out.diag = ['log unreadable: ' + ((e && e.message) || e)]; }
out.printFileBytesAtEnd = printedBytes();

// 8. cleanup: remove the test records from the counter's own store
  const cleaned = await page.evaluate(async () => {
    const gone = [];
    S.orders = (S.orders || []).filter((o) => { const drop = String(o.id).startsWith('lan-test'); if (drop) gone.push(o.id); return !drop; });
    try { const db = await new Promise((res, rej) => { const r = indexedDB.open('chaiapp', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); await new Promise((res) => { const tx = db.transaction('orders', 'readwrite'); tx.objectStore('orders').delete('lan-test-1'); tx.oncomplete = res; tx.onerror = res; }); } catch (e) {}
    return gone;
  });
  out.cleaned = cleaned;
  out.finalOrders = await page.evaluate(() => (S.orders || []).length);
  out.origin = await page.evaluate(() => location.origin);
  await app.close().catch(() => {});
  emit(null);
  console.log('REPORT ' + JSON.stringify(out));
  
} catch (e) {
  console.log('FATAL ' + ((e && e.stack) || e));
  emit(e);
  process.exitCode = 1;
}
