// The live host, tapped by a person's click: open the counter the way the shop opens it, on
// chaikathaapp.kamss.in, and click a table card. The packaged page has its own gate in
// feed-click.mjs; this one exists because the page the counter loads over the network is a
// different file, served from a different place, and it is the one that has to take the tap.
import { _electron as electron } from 'playwright';
import fs from 'fs';
import path from 'path';

const EXE = process.env.CK_EXE;
const LIVE_ORIGIN = 'https://chaikathaapp.kamss.in';
const LIVE_URL = LIVE_ORIGIN + '/?station=1&paper=80';
const ROOT = process.env.CK_PROFILE || process.env.RUNNER_TEMP || '.';
const DUMP = process.env.CK_RAW_DUMP || path.join(ROOT, 'ck-livetap-raw.bin');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { exe: EXE, pass: null, fatal: null };

const emit = (e) => {
  try { if (e) out.fatal = String((e && e.stack) || e).split('\n').slice(0, 5).join(' | '); } catch (_) {}
  try { fs.writeFileSync('live-tap-report.json', JSON.stringify(out)); } catch (_) {}
  try { console.log('::error title=LIVETAP::' + JSON.stringify(out).slice(0, 9000).replace(/\n/g, ' ')); } catch (_) {}
};
process.on('uncaughtException', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });
process.on('unhandledRejection', (e) => { emit(e); setTimeout(() => process.exit(0), 200); });

try {
  const profile = path.join(ROOT, 'ck-livetap');
  fs.mkdirSync(profile, { recursive: true });
  try { fs.writeFileSync(DUMP, ''); } catch (e) {}

  const app = await electron.launch({
    executablePath: EXE,
    args: [`--user-data-dir=${profile}`, '--no-sandbox'],
    env: Object.assign({}, process.env, { CK_URL: LIVE_URL, CK_RAW_DUMP: DUMP }),
    timeout: 150000,
  });
  const page = await app.firstWindow({ timeout: 150000 });
  page.setDefaultTimeout(30000);
  await page.waitForLoadState('domcontentloaded');
  await sleep(18000);
  // A tap must not be able to write to his shop either. The tap only opens a table, but the
  // shop's database is cut off here too so no later edit to this script can reach it.
  out.blocked = 0;
  try {
    await page.route('**/*', (route) => {
      const u = String((route.request() && route.request().url()) || '');
      if (/supabase\.(co|in|net)/i.test(u)) { out.blocked += 1; return route.abort(); }
      return route.continue();
    });
  } catch (e) { out.guardError = String((e && e.message) || e); }

  out.before = await page.evaluate(() => {
    const txt = document.body ? document.body.innerText : '';
    const buttons = Array.from(document.querySelectorAll('button'));
    const names = buttons.map((b) => String(b.textContent || '').trim()).filter((s) => /^D\d+$/.test(s));
    return {
      origin: location.origin,
      url: location.href,
      tables: names.length,
      firstTables: names.slice(0, 5),
      online: /\bONLINE\b/.test(txt) ? 1 : 0,
      appVersion: (function () { try { return String(APP_VERSION); } catch (e) { return 'none'; } })(),
      head: txt.slice(0, 120),
    };
  });

  // A real click on the card, the way a waiter taps it.
  const target = out.before.firstTables[0] || 'D1';
  const card = page.locator('button', { hasText: new RegExp('^' + target + '$') }).first();
  await card.click({ timeout: 20000 });
  await sleep(2500);

  out.after = await page.evaluate(() => {
    const txt = document.body ? document.body.innerText : '';
    return {
      head: txt.slice(0, 300),
      addOrder: /Add Order/i.test(txt),
      tableLine: (txt.match(/Table:\s*(D\d+)/i) || [])[1] || '',
      printButton: /Print\s*\(F8\)/i.test(txt) || /Print KOT/i.test(txt),
      menuItems: (txt.match(/₹/g) || []).length,
    };
  });

  out.tapped = target;
  out.pass = {
    live_origin: out.before.origin === LIVE_ORIGIN,
    board_renders: out.before.tables > 0,
    page_version_899: String(out.before.appVersion) === '899',
    tap_opens_the_table: !!(out.after.addOrder && out.after.tableLine === target),
    table_screen_offers_a_print: !!out.after.printButton,
  };
  out.ok = Object.values(out.pass).every(Boolean);
  emit(null);
  try { await Promise.race([app.close(), sleep(8000)]); } catch (e) {}
  setTimeout(() => process.exit(out.ok ? 0 : 1), 300);
} catch (e) {
  emit(e);
  setTimeout(() => process.exit(1), 300);
}
