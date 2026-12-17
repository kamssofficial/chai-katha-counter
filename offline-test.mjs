import { _electron as electron } from 'playwright';
import fs from 'fs';
import assert from 'assert';

const EXE = process.env.CK_EXE;
const PROFILE = process.env.CK_PROFILE;
const EXPECT_ORIGIN = 'http://127.0.0.1:41739';
fs.mkdirSync('shots', { recursive: true });
const report = {};
const log = (k, v) => { report[k] = v; console.log(k + '=' + JSON.stringify(v)); };

async function launch() {
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${PROFILE}`, '--proxy-server=127.0.0.1:9', '--no-sandbox'],
    timeout: 120000,
  });
  const page = await app.firstWindow({ timeout: 120000 });
  await page.waitForLoadState('domcontentloaded');
  return { app, page };
}

async function mem(app, page, label) {
  const proc = await app.evaluate(({ app }) => {
    const m = app.getAppMetrics().map((x) => ({ type: x.type, ws: (x.memory && x.memory.workingSetSize) || 0, pb: (x.memory && x.memory.privateBytes) || 0 }));
    return { ws_mb: Math.round(m.reduce((a, x) => a + x.ws, 0) / 1024), pb_mb: Math.round(m.reduce((a, x) => a + x.pb, 0) / 1024), procs: m.length, by_type: m.map((x) => x.type + ':' + Math.round(x.ws / 1024) + 'MB') };
  }).catch(() => null);
  const heap = await page.evaluate(() => (performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null)).catch(() => null);
  const r = { ...(proc || {}), js_heap_mb: heap };
  log('mem_' + label, r);
  return r;
}

// ---------- run 1: offline, create a bill ----------
let { app, page } = await launch();
await page.waitForTimeout(9000);
log('title', await page.title());
log('origin_run1', await page.evaluate(() => location.origin));
log('online_flag', await page.evaluate(() => navigator.onLine));
log('tiles', await page.evaluate(() => document.querySelectorAll('.grid.tables > *').length));
await page.screenshot({ path: 'shots/01-tables.png' });
const memIdle = await mem(app, page, 'idle');

// first-run name gate, if present
const gateVisible = await page.evaluate(() => !!document.querySelector('.ck-name-gate, #ckNameGate'));
log('name_gate', gateVisible);
if (gateVisible) {
  const input = page.locator('input').first();
  await input.fill('Test Counter').catch(() => {});
  await page.getByRole('button', { name: /save name/i }).first().click().catch(() => {});
  await page.waitForTimeout(2000);
}

// open a table
await page.getByText('D1', { exact: true }).first().click();
await page.waitForTimeout(3000);
log('view_after_table', await page.evaluate(() => S.view));
log('table_ref', await page.evaluate(() => S.orderRef));

// add two items from the menu the app itself is showing
const names = await page.evaluate(() => (S.menu || []).slice(0, 2).map((m) => m.name));
log('menu_pick', names);
for (const n of names) {
  await page.getByText(n, { exact: true }).first().click({ timeout: 15000 }).catch((e) => log('click_err_' + n, String(e).slice(0, 120)));
  await page.waitForTimeout(1200);
}
log('cart_lines', await page.evaluate(() => Object.values(S.cart || {}).filter((x) => x && x.qty > 0).length));
const memOrder = await mem(app, page, 'order_open');
await page.screenshot({ path: 'shots/02-order.png' });

// save the bill through the app's own Save button
await page.getByRole('button', { name: 'Save', exact: true }).first().click({ timeout: 15000 }).catch((e) => log('save_click_err', String(e).slice(0, 200)));
await page.waitForTimeout(4000);
log('orders_run1', await page.evaluate(() => (S.orders || []).length));
log('queue_run1', await page.evaluate(() => (syncQueue || []).length));
log('receipt_fn', await page.evaluate(() => typeof ckReceiptDocHTML));
await page.screenshot({ path: 'shots/03-saved.png' });
await app.close();
await new Promise((r) => setTimeout(r, 3000));

// ---------- run 2: still offline, same profile ----------
({ app, page } = await launch());
await page.waitForTimeout(9000);
log('origin_run2', await page.evaluate(() => location.origin));
const orders2 = await page.evaluate(() => (S.orders || []).length);
const queue2 = await page.evaluate(() => (syncQueue || []).length);
const dbOrders = await page.evaluate(async () => (await dbAll('orders')).length);
log('orders_run2', orders2);
log('queue_run2', queue2);
log('db_orders_run2', dbOrders);
log('saved_req_ids', await page.evaluate(() => (syncQueue || []).map((x) => x.request).slice(0, 3)));
await page.screenshot({ path: 'shots/04-reopened.png' });
await app.close();

fs.writeFileSync('shots/report.json', JSON.stringify(report, null, 1));

assert.strictEqual(report.origin_run1, EXPECT_ORIGIN, 'run 1 origin is not the fixed local origin');
assert.strictEqual(report.origin_run2, EXPECT_ORIGIN, 'run 2 origin changed - data would not survive');
assert.ok(report.tiles > 0, 'tables screen drew no tables');
assert.ok(report.orders_run1 >= 1, 'no bill was created offline');
assert.ok(report.orders_run2 >= 1, 'the bill did not survive the restart');
assert.ok(report.queue_run2 >= 1, 'the queued write did not survive the restart');
if (memIdle && memIdle.ws_mb > 400) throw new Error('idle working set ' + memIdle.ws_mb + ' MB is above the 400 MB limit');
if (memIdle && memIdle.ws_mb > 300) console.log('WARNING: idle working set ' + memIdle.ws_mb + ' MB is above 300 MB');
console.log('ALL ASSERTIONS PASSED');
