// Diagnostic only. Why does the receipt print blank on the runner, when the same
// document renders with real text in a plain Chromium print?
// It prints the page's own receipt document twice: once through the shell's path
// (the inner DOM swap) and once loaded from a file in a fresh window, and reports
// what the printer port actually received, what the receipt window held, and which
// printers Electron sees. It never publishes and writes nothing to the shop.
import { _electron as electron } from 'playwright';
import fs from 'fs';
import path from 'path';

const EXE = process.env.CK_EXE;
const PF = process.env.CK_PRINT_FILE;
const out = {};

const size = () => { try { return fs.statSync(PF).size; } catch (e) { return 0; } };
const trunc = () => { try { fs.writeFileSync(PF, ''); } catch (e) {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const head = () => { try { const b = fs.readFileSync(PF); return { size: b.length, pdf: b.slice(0, 5).toString('latin1'), ascii: b.slice(0, 90).toString('latin1').replace(/[^\x20-\x7e]/g, '.') }; } catch (e) { return { err: String((e && e.message) || e) }; } };
const emit = () => { try { console.log('::error title=DIAGREPORT::' + JSON.stringify(out).slice(0, 13000).replace(/\n/g, ' ')); } catch (e) {} };

(async () => {
  const profile = path.join(process.env.CK_PROFILE, 'run');
  fs.mkdirSync(profile, { recursive: true });
  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${profile}`, '--proxy-server=127.0.0.1:9', '--no-sandbox'],
    env: Object.assign({}, process.env),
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

  const order = { id: 'diag-1', num: 1, type: 'table', ref: 'D1', status: 'new', waiter: 'Test Waiter', dev: 'test',
    items: [{ id: 'm1', name: 'Kadak Chai', qty: 2, price: 15 }], discount: 0, note: '', createdAt: 1000, updatedAt: 1000 };
  const doc = await page.evaluate((o) => {
    try {
      S.settings = Object.assign({}, S.settings || {}, { shopCode: 'TEST', shopName: 'Chai Katha', waiters: ['Test Waiter'] });
      S.menu = [{ id: 'm1', name: 'Kadak Chai', price: 15 }];
      S.orders = (S.orders || []).filter((x) => !String(x.id).startsWith('diag-'));
      S.orders.push(JSON.parse(JSON.stringify(o)));
      return ckReceiptDocHTML(o);
    } catch (e) { return 'ERR ' + String((e && e.message) || e); }
  }, order);
  out.docLen = doc.length;
  out.docHead = doc.slice(0, 160);
  out.docHasPrintAreaId = doc.indexOf('id="printArea"') >= 0;
  const docPath = path.join(process.env.RUNNER_TEMP || process.env.TEMP || '/tmp', 'ck-diag-doc.html');
  fs.writeFileSync(docPath, doc, 'utf8');
  out.docPath = docPath;

  out.printers = await app.evaluate(async ({ BrowserWindow }) => {
    try {
      const w = BrowserWindow.getAllWindows()[0];
      const list = await w.webContents.getPrintersAsync();
      return list.map((p) => ({ name: p.name, displayName: p.displayName, isDefault: p.isDefault }));
    } catch (e) { return { err: String((e && e.message) || e) }; }
  });

  // 1. the shell's own path: the inner DOM swap inside the warm receipt window
  trunc(); await sleep(300);
  const t1 = Date.now();
  const r1 = await page.evaluate((d) => window.ckPrintDoc(d), doc).catch((e) => ({ err: String((e && e.message) || e) }));
  await sleep(4000);
  out.inner = { ms: Date.now() - t1, resp: r1, file: head() };

  out.windows = await app.evaluate(async ({ BrowserWindow }) => {
    const res = [];
    for (const w of BrowserWindow.getAllWindows()) {
      const rec = { url: '', visible: false };
      try { rec.url = w.webContents.getURL(); rec.visible = w.isVisible(); } catch (e) {}
      try {
        rec.state = await w.webContents.executeJavaScript('(()=>{const b=document.body;const f=b&&b.firstElementChild;return {bodyLen:b?b.innerHTML.length:-1,textLen:b?b.innerText.length:-1,text:(b?b.innerText:"").slice(0,140),headLen:document.head.innerHTML.length,firstTag:f?f.tagName:"",firstDisplay:f?getComputedStyle(f).display:"",styles:document.querySelectorAll("style").length}})()', true);
      } catch (e) { rec.stateErr = String((e && e.message) || e); }
      res.push(rec);
    }
    return res;
  });

  // 2. the same document loaded from a file, printed from a fresh window
  trunc(); await sleep(300);
  const t2 = Date.now();
  const r2 = await app.evaluate(async ({ BrowserWindow }, p) => {
    const w = new BrowserWindow({ show: false });
    try { await w.loadFile(p); } catch (e) { return { err: String((e && e.message) || e) }; }
    await new Promise((r) => setTimeout(r, 400));
    return await new Promise((res) => {
      try {
        w.webContents.print({ silent: true, printBackground: true, preferCSSPageSize: true, deviceName: '' }, (ok, reason) => res({ ok: !!ok, reason: reason || '' }));
      } catch (e) { res({ err: String((e && e.message) || e) }); }
    });
  }, docPath);
  await sleep(4000);
  out.fileMode = { ms: Date.now() - t2, resp: r2, file: head() };

  emit();
  try { await app.close(); } catch (e) {}
  setTimeout(() => process.exit(0), 300);
})().catch((e) => { out.fatal = String((e && e.stack) || e).slice(0, 1500); emit(); setTimeout(() => process.exit(0), 300); });
