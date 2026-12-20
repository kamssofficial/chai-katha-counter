// Verdict on the feed build: install the published 0.1.54 installer and ask the questions that
// matter about that build - which page snapshot it ships, whether the first-run naming gate is
// up and answerable, and whether a real click on a table card opens the table and prints from it.
//
// It runs the same install twice, because the answer differs: once with no network at all, which
// is the state a shop counter is in when the connection drops, and once with the network left on,
// which is the state it is in on a normal morning.
import { _electron as electron } from 'playwright';
import fs from 'fs';
import path from 'path';

const EXE = process.env.CK_EXE;
const ROOT = process.env.CK_PROFILE || process.env.RUNNER_TEMP || '.';
const PORT = process.env.CK_PRINT_FILE || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { exe: EXE, printPort: PORT };
const emit = (fatal) => {
  if (fatal) out.fatal = String((fatal && fatal.stack) || fatal).split('\n').slice(0, 4).join(' | ');
  out.finishedAt = new Date().toISOString();
  try { fs.writeFileSync('feed-click-report.json', JSON.stringify(out)); } catch (e) {}
  console.log('::error title=FEEDCLICK::' + JSON.stringify(out).slice(0, 14000).replace(/\n/g, ' '));
};

const readFile = (p) => {
  try { const b = fs.readFileSync(p); return { size: b.length, head: b.slice(0, 300).toString('latin1').replace(/[^\x20-\x7e\n]/g, '.') }; }
  catch (e) { return { size: 0, head: '' }; }
};

async function runMode(mode) {
  const offline = mode === 'offline';
  const profile = path.join(ROOT, 'ck-feed-' + mode);
  const dump = path.join(ROOT, 'ck-feed-' + mode + '-raw.bin');
  const r = { mode: mode, network: offline ? 'black-holed proxy, no network' : 'left on' };
  fs.mkdirSync(profile, { recursive: true });
  try { fs.writeFileSync(dump, ''); } catch (e) {}
  try { if (PORT) fs.writeFileSync(PORT, ''); } catch (e) {}
  const args = [`--user-data-dir=${profile}`, '--no-sandbox'];
  if (offline) args.push('--proxy-server=127.0.0.1:9');
  const app = await electron.launch({
    executablePath: EXE,
    args: args,
    env: Object.assign({}, process.env, { CK_RAW_DUMP: dump }),
    timeout: 120000,
  });
  try {
    const page = await app.firstWindow({ timeout: 120000 });
    page.setDefaultTimeout(20000);
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(11000);
    // The page writes every bill it prints to the shop's orders table, and the shop code does not
    // keep it off his board. This gate prints, so the shop's database is cut off first: nothing
    // this run does can reach his books.
    r.blocked = 0;
    try {
      await page.route('**/*', (route) => {
        const u = String((route.request() && route.request().url()) || '');
        if (/supabase\.(co|in|net)/i.test(u)) { r.blocked += 1; return route.abort(); }
        return route.continue();
      });
    } catch (e) { r.guardError = String((e && e.message) || e); }
    try {
      await page.evaluate(() => {
        window.__ckBlockedWrites = 0;
        const blocked = (u) => /supabase\.(co|in|net)/i.test(String(u || ''));
        const of = window.fetch;
        window.fetch = function (u, o) {
          const url = String((u && u.url) || u);
          if (blocked(url)) { window.__ckBlockedWrites += 1; return Promise.reject(new Error('the test does not write to the shop')); }
          return of.apply(this, arguments);
        };
      });
    } catch (e) { r.guardEvalError = String((e && e.message) || e); }

    const gateState = () => page.evaluate(() => {
      // The naming dialog is a sheet (#sheetRoot .sheet.ckdlg) and the page marks the state with a
      // class on <html>. Both are recorded: a class with no sheet means the page believes it is
      // waiting for a name and has not drawn anything to answer it with.
      const sheet = document.querySelector('#sheetRoot .sheet.ckdlg, .ckdlg, [role=dialog]');
      const gateOn = document.documentElement.classList.contains('ck-name-gate');
      const text = (sheet ? String(sheet.innerText || sheet.textContent || '') : '').replace(/\s+/g, ' ').trim();
      const btns = sheet ? Array.from(sheet.querySelectorAll('button')).map((b) => String(b.textContent || '').trim()) : [];
      const inputs = sheet ? Array.from(sheet.querySelectorAll('input')).map((i) => String(i.id || i.name || i.type)) : [];
      return { present: !!sheet || gateOn, sheetPresent: !!sheet, gateClassOn: gateOn,
        cls: sheet ? String(sheet.className || '').slice(0, 80) : '', text: text.slice(0, 200), buttons: btns, inputs: inputs };
    });

    r.pageUrl = page.url();
    r.pageVersion = await page.evaluate(() => { try { return String(APP_VERSION); } catch (e) { return 'no APP_VERSION'; } });
    r.gateBefore = await gateState();
    r.bodyHeadBefore = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').trim().slice(0, 160));

    if (r.gateBefore.sheetPresent) {
      // Dismiss it the way a shop would: type a name and press Save name.
      try {
        await page.locator('#sheetRoot .sheet.ckdlg input, .ckdlg input, [role=dialog] input').first().fill('Test Counter', { timeout: 10000 });
        await page.locator('#sheetRoot .sheet.ckdlg button, .ckdlg button, [role=dialog] button').filter({ hasText: /save name/i }).first().click({ timeout: 10000 });
        r.gateDismissed = true;
      } catch (e) { r.gateDismissErr = String((e && e.message) || e).split('\n')[0]; }
      await page.waitForTimeout(2500);
    } else {
      r.gateDismissed = false;
      r.gateNote = 'no naming sheet in the DOM, so there was nothing to answer';
    }
    r.gateAfter = await gateState();
    r.waiter = await page.evaluate(() => { try { return String(localStorage.getItem('ck_waiter') || ''); } catch (e) { return 'unreadable'; } });

    // The click proof, the same one the candidate run uses: a real click at the middle of the D1
    // card, after asking the page what is actually at that point.
    const spot = await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('div,button,a,td,li,span'));
      const cands = nodes.filter((n) => /^D1(\b|$)/.test(String(n.textContent || '').replace(/\s+/g, ' ').trim()) && String(n.textContent || '').replace(/\s+/g, ' ').trim().length <= 24);
      let card = null, bestArea = Infinity;
      for (const n of cands) { const b = n.getBoundingClientRect(); const a = b.width * b.height; if (b.width > 4 && b.height > 4 && a < bestArea) { card = n; bestArea = a; } }
      if (!card) return { err: 'no D1 card' };
      const b = card.getBoundingClientRect();
      const cx = Math.round(b.left + b.width / 2), cy = Math.round(b.top + b.height / 2);
      const top = document.elementFromPoint(cx, cy);
      const chain = [];
      for (let n = top; n && chain.length < 5; n = n.parentElement) { chain.push(n.tagName + (n.id ? '#' + n.id : '') + (n.className ? '.' + String(n.className).split(/\s+/).slice(0, 2).join('.') : '')); }
      const btn = card.closest('[onclick]') || card.parentElement;
      return { cx: cx, cy: cy, cardTag: card.tagName, cardCls: String(card.className || '').slice(0, 40),
        topTag: top ? top.tagName : '', topCls: top ? String(top.className || '').slice(0, 40) : '', topChain: chain.join(' < '),
        cardOnclick: btn ? String(btn.getAttribute('onclick') || '') : '', cardOnclickTag: btn ? btn.tagName : '' };
    });
    r.click = spot;

    if (!spot.err) {
      const view = async () => page.evaluate(() => { try { return String(S.view); } catch (e) { return 'unreadable'; } });
      const home = async () => { await page.evaluate(() => { try { if (typeof goHome === 'function') goHome(); } catch (e) {} }); await page.waitForTimeout(600); };
      let client = null;
      const gestures = {
        mouseClick: async () => { await page.mouse.click(spot.cx, spot.cy); },
        touchTap: async () => {
          if (!client) client = await app.context().newCDPSession(page);
          await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: spot.cx, y: spot.cy }] });
          await page.waitForTimeout(80);
          await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        },
        pressAndHold: async () => { await page.mouse.move(spot.cx, spot.cy); await page.mouse.down(); await page.waitForTimeout(900); await page.mouse.up(); },
      };
      r.gestures = {};
      for (const name of ['mouseClick', 'touchTap', 'pressAndHold']) {
        try { await home(); await gestures[name](); await page.waitForTimeout(1300); r.gestures[name] = await view(); }
        catch (e) { r.gestures[name] = 'threw: ' + String((e && e.message) || e).split('\n')[0]; }
      }
      const worked = Object.keys(r.gestures).find((k) => r.gestures[k] === 'order');
      r.openingGesture = worked || '';
      r.clickOpened = r.gestures.mouseClick === 'order';
      r.anyGestureOpens = !!worked;
      if (worked) {
        await home();
        try { await gestures[worked](); } catch (e) {}
        await page.waitForTimeout(1300);
        r.viewBeforePrint = await view();
        try {
          await page.evaluate(() => { chgQty('m1', 1); });
          await page.waitForTimeout(400);
          await page.evaluate(() => saveBillAndPrint());
          await page.waitForTimeout(4000);
        } catch (e) { r.printErr = String((e && e.message) || e).split('\n')[0]; }
        r.dump = readFile(dump);
        r.port = readFile(PORT);
        r.printBytes = Math.max(r.dump.size || 0, (r.port && r.port.size) || 0);
        r.tableOnScreen = await page.evaluate(() => document.body.innerText.split('\n').filter((l) => l.trim()).slice(0, 10));
      }
    }
  } catch (e) {
    r.error = String((e && e.stack) || e).split('\n').slice(0, 3).join(' | ');
  } finally {
    try { await Promise.race([app.close(), sleep(8000)]); } catch (e) {}
  }
  return r;
}

(async () => {
  try {
    out.modes = {};
    for (const mode of ['offline', 'online']) {
      out.modes[mode] = await runMode(mode);
      console.log('MODE ' + mode + ' ' + JSON.stringify(out.modes[mode]).slice(0, 1200));
    }
    const off = out.modes.offline || {}, on = out.modes.online || {};
    out.summary = {
      build: '0.1.54 (published)',
      pageVersion: on.pageVersion || off.pageVersion,
      offlineGate: (off.gateBefore && off.gateBefore.gateClassOn) ? 'gate class on, sheet ' + (off.gateBefore.sheetPresent ? 'present' : 'absent') : 'no gate',
      onlineGate: (on.gateBefore && on.gateBefore.gateClassOn) ? 'gate class on, sheet ' + (on.gateBefore.sheetPresent ? 'present' : 'absent') : 'no gate',
      onlineDismissed: !!on.gateDismissed,
      offlineOpens: !!off.anyGestureOpens,
      onlineOpens: !!on.anyGestureOpens,
      onlinePrintBytes: on.printBytes || 0,
      shopWritesBlocked: (on.blocked || 0) + (off.blocked || 0),
    };
    emit();
  } catch (e) { emit(e); }
})();
