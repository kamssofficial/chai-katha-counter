import { _electron as electron } from 'playwright';
import net from 'net';
import fs from 'fs';

const EXE = process.env.CK_EXE;
fs.mkdirSync('shots', { recursive: true });
const out = { mode: 'offline-bundled', prints: [] };

const arrivals = [];
const server = net.createServer((sock) => {
  let first = null;
  sock.on('data', (b) => { if (first === null) { first = Date.now(); arrivals.push(first); } });
  sock.on('error', () => {});
});
await new Promise((res) => server.listen(9100, '0.0.0.0', res));

// no CK_URL: the shell serves the page from inside the package. Dead proxy: no internet at all.
const app = await electron.launch({
  executablePath: EXE,
  args: [`--user-data-dir=${process.env.CK_PROFILE}`, '--proxy-server=127.0.0.1:9', '--no-sandbox'],
  env: { ...process.env },
  timeout: 120000,
});
const page = await app.firstWindow({ timeout: 120000 });
await page.waitForLoadState('domcontentloaded');
await page.waitForTimeout(10000);
out.origin = await page.evaluate(() => location.origin);
out.tiles = await page.evaluate(() => document.querySelectorAll('.grid.tables > *').length);

// first-run name gate
if (await page.evaluate(() => !!document.querySelector('.ck-name-gate, #ckNameGate'))) {
  await page.locator('input').first().fill('Test Counter').catch(() => {});
  await page.getByRole('button', { name: /save name/i }).first().click().catch(() => {});
  await page.waitForTimeout(1500);
}

// open a table and put two items in the cart, all with no network
await page.getByText('D1', { exact: true }).first().click();
await page.waitForTimeout(2500);
await page.evaluate(async () => {
  const lines = () => Object.values(S.cart || {}).filter((x) => x && x.qty > 0).length;
  for (const m of (S.menu || []).slice(0, 14)) {
    if (lines() >= 2) break;
    try { chgQty(m.id, 1); } catch (e) {}
    await new Promise((r) => setTimeout(r, 300));
    try { if (document.getElementById('sheetRoot').children.length) closeSheet(); } catch (e) {}
    await new Promise((r) => setTimeout(r, 200));
  }
});
out.cart_lines = await page.evaluate(() => Object.values(S.cart || {}).filter((x) => x && x.qty > 0).length);
out.orders_before = await page.evaluate(() => (S.orders || []).length);

// the real print action, no stubs, offline
const before = arrivals.length;
const t0 = Date.now();
await page.locator('.bigsend').first().click({ timeout: 20000 }).catch((e) => { out.click_error = String(e).slice(0, 160); });
const deadline = Date.now() + 25000;
while (arrivals.length === before && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
out.print_to_printer_bytes_ms = arrivals.length > before ? arrivals[arrivals.length - 1] - t0 : -1;
await page.waitForTimeout(3000);
out.orders_after = await page.evaluate(() => (S.orders || []).length);
out.queue_after = await page.evaluate(() => (syncQueue || []).length);
await page.screenshot({ path: 'shots/offline-print.png' });
await app.close();
server.close();
fs.writeFileSync('shots/report.json', JSON.stringify(out, null, 1));
console.log('OFFLINEPRINT ' + JSON.stringify(out));
const fail = [];
if (!(out.tiles > 0)) fail.push('tables did not draw offline');
if (!(out.cart_lines >= 1)) fail.push('no items in the cart offline');
if (!(out.print_to_printer_bytes_ms >= 0)) fail.push('no bytes reached the printer');
if (fail.length) { console.log('FAILED: ' + fail.join(' | ')); process.exit(1); }
console.log('OFFLINE PRINT PASSED');
