// What the order screen is really made of, on the packaged page and on the live page, so the
// walkthrough can target it properly. Verification only: nothing is saved.
import { _electron as electron } from 'playwright';
import fs from 'fs';
const EXE = process.env.CK_EXE;
const out = { packaged: {}, live: {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = () => {
  try { fs.writeFileSync('probe2.json', JSON.stringify(out)); } catch (_) {}
  try { console.log('::error title=PROBE2::' + JSON.stringify(out).slice(0, 13000).replace(/\n/g, ' ')); } catch (_) {}
};
setTimeout(() => { emit(); process.exit(0); }, Number(process.env.CK_WATCHDOG_MS || 600000));

const dump = (page) => page.evaluate(() => {
  const vis = (n) => n && n.offsetParent !== null && n.getBoundingClientRect().width > 4;
  const t = (n) => (n.innerText || n.value || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  const buttons = [...document.querySelectorAll('button,[role=button],a,input,[data-ck-add],[onclick]')]
    .filter(vis).map((n) => ({ tag: n.tagName.toLowerCase(), cls: (n.className || '').toString().slice(0, 40), text: t(n), ph: n.getAttribute && (n.getAttribute('placeholder') || ''), id: n.id || '' }))
    .filter((x) => x.text || x.ph).slice(0, 90);
  const cartish = [...document.querySelectorAll('button,div,a,[role=button]')]
    .filter((n) => vis(n) && /cart|checkout|bill|save|print|kot/i.test(t(n)))
    .map((n) => ({ tag: n.tagName.toLowerCase(), cls: (n.className || '').toString().slice(0, 50), text: t(n) })).slice(0, 40);
  return {
    view: (typeof S !== 'undefined' && S && S.view) || '',
    orderType: (typeof S !== 'undefined' && S && S.orderType) || '',
    orderRef: (typeof S !== 'undefined' && S && S.orderRef) || '',
    menuItems: (typeof S !== 'undefined' && S && S.menu) ? S.menu.length : -1,
    cartKeys: (typeof S !== 'undefined' && S && S.cart) ? Object.keys(S.cart).length : -1,
    inputs: [...document.querySelectorAll('input')].filter(vis).map((n) => ({ ph: n.getAttribute('placeholder') || '', cls: (n.className || '').toString().slice(0, 30) })).slice(0, 12),
    buttons: buttons,
    cartish: cartish,
    head: (document.body.innerText || '').slice(0, 400),
  };
});

const run = async (label, blockNet) => {
  const env = Object.assign({}, process.env);
  delete env.CK_URL;
  const args = ['--no-sandbox', '--user-data-dir=' + (process.env.CK_PROFILE + '-' + label)];
  if (blockNet) args.push('--proxy-server=127.0.0.1:9');
  const app = await electron.launch({ executablePath: EXE, args, env, timeout: 150000 });
  const page = await app.firstWindow({ timeout: 150000 });
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(16000);
  await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; w.maximize(); });
  await sleep(1500);
  if (blockNet) {
    const fx = JSON.parse(fs.readFileSync('menu-fixture.json', 'utf8'));
    await page.evaluate((demo) => {
      try {
        S.settings = Object.assign({}, S.settings || {}, demo.settings);
        S.menu = demo.menu.slice(); S.orders = []; S.cart = {};
        if (typeof render === 'function') render();
      } catch (e) {}
    }, fx).catch(() => {});
    await sleep(2500);
  }
  out[label].home = await dump(page).catch((e) => ({ err: String(e && e.message) }));
  await page.evaluate(() => { try { openTable('D1'); } catch (e) {} }).catch(() => {});
  await sleep(2500);
  out[label].order = await dump(page).catch((e) => ({ err: String(e && e.message) }));
  await app.close().catch(() => {});
};

try {
  await run('packaged', true);
  await run('live', false);
} catch (e) { out.fatal = String((e && e.stack) || e).slice(0, 400); }
emit();
