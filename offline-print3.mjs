import { _electron as electron } from 'playwright';
import net from 'net';
import fs from 'fs';

const EXE = process.env.CK_EXE;
fs.mkdirSync('shots', { recursive: true });
const out = { mode: 'offline-bundled', prints: [] };

// The test printer is a file port: bytes at the port are the paper.
const PRINT_FILE = process.env.CK_PRINT_FILE;
const bytes = () => { try { return fs.statSync(PRINT_FILE).size; } catch (e) { return 0; } };
const arrivals = [];
let watcher = setInterval(() => { const b = bytes(); if (b > 0) arrivals.push(Date.now()); }, 25);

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
const beforeBytes = bytes();
arrivals.length = 0;
const t0 = Date.now();
await page.locator('.bigsend').first().click({ timeout: 20000 }).catch((e) => { out.click_error = String(e).slice(0, 160); });
const deadline = Date.now() + 30000;
while (bytes() <= beforeBytes && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
out.print_to_printer_bytes_ms = bytes() > beforeBytes ? Date.now() - t0 : -1;
out.print_bytes = bytes() - beforeBytes;
await page.waitForTimeout(3000);
out.orders_after = await page.evaluate(() => (S.orders || []).length);
out.queue_after = await page.evaluate(() => (syncQueue || []).length);
await page.screenshot({ path: 'shots/offline-print.png' });
await app.close();
clearInterval(watcher);
fs.writeFileSync('shots/report.json', JSON.stringify(out, null, 1));
console.log('OFFLINEPRINT ' + JSON.stringify(out));
console.log('::error title=OFFREPORT::' + JSON.stringify(out).slice(0, 6000).replace(/\n/g, ' '));
const fail = [];
if (!(out.tiles > 0)) fail.push('tables did not draw offline');
if (!(out.cart_lines >= 1)) fail.push('no items in the cart offline');
if (!(out.print_to_printer_bytes_ms >= 0)) fail.push('no bytes reached the printer');
if (!(out.print_bytes > 0)) fail.push('the printer port stayed empty');
if (fail.length) { console.log('FAILED: ' + fail.join(' | ')); process.exit(1); }
console.log('OFFLINE PRINT PASSED');
