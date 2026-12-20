// Verdict on the feed build: install the published 0.1.54 installer, run it with no network, and
// ask the two questions that matter about that build - which page snapshot it ships, and whether a
// real click on a table card opens the table and prints from it.
//
// This is not a candidate test and it does not gate anything: it answers whether the build the feed
// currently serves has a board a finger can use.
import { _electron as electron } from 'playwright';
import fs from 'fs';
import path from 'path';

const EXE = process.env.CK_EXE;
const PROFILE = path.join(process.env.CK_PROFILE || process.env.RUNNER_TEMP || '.', 'feed054');
const DUMP = process.env.CK_RAW_DUMP || path.join(PROFILE, 'raw.dump');
const PORT = process.env.CK_PRINT_FILE || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { exe: EXE, printPort: PORT };
const emit = (fatal) => {
  if (fatal) out.fatal = String((fatal && fatal.stack) || fatal).split('\n').slice(0, 4).join(' | ');
  out.finishedAt = new Date().toISOString();
  try { fs.writeFileSync('feed-click-report.json', JSON.stringify(out)); } catch (e) {}
  console.log('::error title=FEEDCLICK::' + JSON.stringify(out).slice(0, 12000).replace(/\n/g, ' '));
};

const readFile = (p) => {
  try { const b = fs.readFileSync(p); return { size: b.length, head: b.slice(0, 400).toString('latin1').replace(/[^\x20-\x7e\n]/g, '.') }; }
  catch (e) { return { size: 0, head: '' }; }
};

(async () => {
  try {
    fs.mkdirSync(PROFILE, { recursive: true });
    try { fs.writeFileSync(DUMP, ''); } catch (e) {}
    try { if (PORT) fs.writeFileSync(PORT, ''); } catch (e) {}
    const app = await electron.launch({
      executablePath: EXE,
      args: [`--user-data-dir=${PROFILE}`, '--proxy-server=127.0.0.1:9', '--no-sandbox'],
      env: Object.assign({}, process.env, { CK_RAW_DUMP: DUMP }),
      timeout: 120000,
    });
    const page = await app.firstWindow({ timeout: 120000 });
    page.setDefaultTimeout(20000);
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(10000);
    if (await page.evaluate(() => !!document.querySelector('.ck-name-gate, #ckNameGate'))) {
      await page.locator('input').first().fill('Test Counter').catch(() => {});
      await page.getByRole('button', { name: /save name/i }).first().click().catch(() => {});
      await page.waitForTimeout(1500);
    }
    out.pageUrl = page.url();
    out.origin = await page.evaluate(() => location.origin);
    // The packaged page's own version marker, read from inside the install.
    out.pageVersion = await page.evaluate(() => { try { return String(APP_VERSION); } catch (e) { return 'no APP_VERSION'; } });
    out.globals = await page.evaluate(() => ({
      S: typeof S, chgQty: typeof chgQty, saveBillAndPrint: typeof saveBillAndPrint,
      view: (() => { try { return String(S.view); } catch (e) { return 'unreadable'; } })(),
      cards: (() => { try { return Array.isArray(S.tables) ? S.tables.length : 'no S.tables'; } catch (e) { return 'unreadable'; } })(),
    }));
    // The shell's own log line about which page snapshot it is serving, when this build has one.
    for (const p of [path.join(PROFILE, 'ck-diagnostic.log')]) {
      try {
        const log = fs.readFileSync(p, 'utf8').split(/\r?\n/);
        out.servedPageVersion = (log.filter((l) => l.indexOf('active packaged page version=') >= 0).pop() || '');
        out.appStartLine = (log.filter((l) => l.indexOf('app start version=') >= 0).pop() || '');
      } catch (e) { out.logErr = String((e && e.message) || e); }
    }

    // The click proof, the same one the candidate run uses: a real mouse click at the middle of
    // the D1 card, after asking the page what is actually at that point.
    await page.evaluate(() => { try { if (typeof goHome === 'function') goHome(); } catch (e) {} });
    await page.waitForTimeout(700);
    const spot = await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('div,button,a,td,li,span'));
      const cands = nodes.filter((n) => /^D1(\b|$)/.test(String(n.textContent || '').replace(/\s+/g, ' ').trim()) && String(n.textContent || '').replace(/\s+/g, ' ').trim().length <= 24);
      let card = null, bestArea = Infinity;
      for (const n of cands) { const r = n.getBoundingClientRect(); const a = r.width * r.height; if (r.width > 4 && r.height > 4 && a < bestArea) { card = n; bestArea = a; } }
      if (!card) return { err: 'no D1 card', text: document.body.innerText.slice(0, 500) };
      const r = card.getBoundingClientRect();
      const cx = Math.round(r.left + r.width / 2), cy = Math.round(r.top + r.height / 2);
      const top = document.elementFromPoint(cx, cy);
      return { cx: cx, cy: cy, cardTag: card.tagName, cardCls: String(card.className || '').slice(0, 60),
        topTag: top ? top.tagName : '', topId: top ? String(top.id || '') : '', topCls: top ? String(top.className || '').slice(0, 60) : '',
        topIsCard: !!(top && (top === card || card.contains(top) || top.contains(card))),
        winW: window.innerWidth, winH: window.innerHeight, view: (() => { try { return String(S.view); } catch (e) { return 'unreadable'; } })() };
    });
    out.click = spot;
    if (!spot.err) {
      await page.mouse.click(spot.cx, spot.cy);
      await page.waitForTimeout(1200);
      out.viewAfterClick = await page.evaluate(() => { try { return String(S.view); } catch (e) { return 'unreadable'; } });
      out.clickOpened = out.viewAfterClick === 'order';
      out.tableOnScreen = await page.evaluate(() => ({ lines: document.body.innerText.split('\n').filter((l) => l.trim()).slice(0, 12) }));
      if (out.clickOpened) {
        try {
          await page.evaluate(() => { chgQty('m1', 1); });
          await page.waitForTimeout(400);
          await page.evaluate(() => saveBillAndPrint());
          await page.waitForTimeout(4000);
        } catch (e) { out.printErr = String((e && e.message) || e).split('\n')[0]; }
        out.dump = readFile(DUMP);
        out.port = readFile(PORT);
        out.printBytes = Math.max(out.dump.size || 0, (out.port && out.port.size) || 0);
      }
    }
    out.verdict = out.clickOpened === true;
    try { await Promise.race([app.close(), sleep(8000)]); } catch (e) {}
    emit();
  } catch (e) { emit(e); }
})();
