// Diagnostic only. Why does the receipt print blank on the runner, when the same
// document renders with real text in a plain Chromium print?
//
// The receipt document the shell prints is built after the page's prepareThermalPrint,
// which injects a thermal CSS block. That block hides every body child that is not
// #printArea, because on the page the receipt lives inside #printArea. A document
// built from the job alone has no such wrapper, so the printed page comes out empty.
//
// This prints three documents through the shell's own print path and reports what the
// printer port actually received each time:
//   a: built without prepareThermalPrint (no thermal block)
//   b: built after prepareThermalPrint (what the gate prints today)
//   c: b, with the body wrapped in #printArea the way the page itself prints it
// It never publishes and writes nothing to the shop.
import { _electron as electron } from 'playwright';
import fs from 'fs';
import path from 'path';

const EXE = process.env.CK_EXE;
const PF = process.env.CK_PRINT_FILE;
const out = { prints: [] };

const size = () => { try { return fs.statSync(PF).size; } catch (e) { return 0; } };
const trunc = () => { try { fs.writeFileSync(PF, ''); } catch (e) {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const head = () => { try { const b = fs.readFileSync(PF); return { size: b.length, pdf: b.slice(0, 5).toString('latin1') }; } catch (e) { return { err: String((e && e.message) || e) }; } };
const emit = () => { try { console.log('::error title=DIAGREPORT::' + JSON.stringify(out).slice(0, 13000).replace(/\n/g, ' ')); } catch (e) {} };

const wrapReceipt = (html) => {
  try {
    const m = html.match(/<body([^>]*)>([\s\S]*)<\/body>/i);
    if (!m) return html;
    if (/^\s*<div[^>]+id=["']printArea["']/i.test(m[2])) return html;
    if (!m[2] || m[2].replace(/\s+/g, '').length < 20) return html;
    return html.slice(0, m.index) + '<body' + m[1] + '><div id="printArea">' + m[2] +
      '</div><style>#printArea{display:block!important}</style></body></html>';
  } catch (e) { return html; }
};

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

  out.printers = await app.evaluate(async ({ BrowserWindow }) => {
    try {
      const w = BrowserWindow.getAllWindows()[0];
      const list = await w.webContents.getPrintersAsync();
      return list.map((p) => ({ name: p.name, isDefault: p.isDefault }));
    } catch (e) { return { err: String((e && e.message) || e) }; }
  });

  const order = { id: 'diag-1', num: 1, type: 'table', ref: 'D1', status: 'new', waiter: 'Test Waiter', dev: 'test',
    items: [{ id: 'm1', name: 'Kadak Chai', qty: 2, price: 15 }], discount: 0, note: '', createdAt: 1000, updatedAt: 1000 };

  const buildDoc = (o, prepare) => page.evaluate(async (a) => {
    try {
      S.settings = Object.assign({}, S.settings || {}, { shopCode: 'TEST', shopName: 'Chai Katha', waiters: ['Test Waiter'] });
      S.menu = [{ id: 'm1', name: 'Kadak Chai', price: 15 }];
      S.orders = (S.orders || []).filter((x) => !String(x.id).startsWith('diag-'));
      S.orders.push(JSON.parse(JSON.stringify(a.o)));
      if (a.prepare && typeof prepareThermalPrint === 'function') await prepareThermalPrint(a.o);
      const doc = ckReceiptDocHTML(a.o);
      return { doc: doc, tp: !!document.getElementById('thermalPage'), tpText: (document.getElementById('thermalPage') || { textContent: '' }).textContent.length };
    } catch (e) { return { doc: 'ERR ' + String((e && e.message) || e), tp: false, tpText: 0 }; }
  }, { o: o, prepare: prepare });

  const doPrint = async (label, doc) => {
    trunc(); await sleep(300);
    const t = Date.now();
    const resp = await page.evaluate((d) => window.ckPrintDoc(d), doc).catch((e) => ({ err: String((e && e.message) || e) }));
    await sleep(4000);
    const rec = { label: label, docLen: doc.length, ms: Date.now() - t, resp: resp, file: head() };
    out.prints.push(rec);
    return rec;
  };

  const a = await buildDoc(order, false);
  out.docA = { len: a.doc.length, tp: a.tp, tpText: a.tpText };
  await doPrint('a-no-thermal', a.doc);

  const b = await buildDoc(order, true);
  out.docB = { len: b.doc.length, tp: b.tp, tpText: b.tpText };
  out.thermalSample = (b.doc.match(/@media print[\s\S]{0,220}/) || [''])[0];
  await doPrint('b-after-prepare', b.doc);

  const c = wrapReceipt(b.doc);
  out.docC = { len: c.length };
  await doPrint('c-wrapped', c);

  emit();
  try { await app.close(); } catch (e) {}
  setTimeout(() => process.exit(0), 300);
})().catch((e) => { out.fatal = String((e && e.stack) || e).slice(0, 1500); emit(); setTimeout(() => process.exit(0), 300); });
