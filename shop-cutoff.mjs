// The shop's database is not a test bench.
//
// Every gate that prints a bill makes the page write that bill to the shop's orders table. The
// shop code does not keep those rows off his board - it was set to TEST and eleven Rs 0 bills
// still appeared on it - so the database itself is cut off before any print, on every path.
//
// This module is the only place that knows how. A test that prints must:
//   requireShopCutoff()  at the top, so it refuses to run anywhere the cut is not on;
//   await installShopCutoff(page, counter)  the moment the window exists and before any
//   interaction with the page.
// The workflow sets CK_SHOP_CUTOFF=on for every job, so a new job inherits the cut rather than
// having to remember it.

export const SHOP_DB = /supabase\.(co|in|net)/i;

export const requireShopCutoff = () => {
  if (String(process.env.CK_SHOP_CUTOFF || '') !== 'on') {
    throw new Error('this test prints bills: it runs only with the shop database cut off (CK_SHOP_CUTOFF=on)');
  }
};

// Abort every request to the shop's database in the renderer, and refuse it in the page's fetch
// as well. The counter is the only thing left to talk to.
export const installShopCutoff = async (page, counter) => {
  const c = counter || {};
  c.blocked = c.blocked || 0;
  try {
    await page.route('**/*', (route) => {
      const u = String((route.request() && route.request().url()) || '');
      if (SHOP_DB.test(u)) { c.blocked += 1; return route.abort(); }
      return route.continue();
    });
  } catch (e) { c.routeError = String((e && e.message) || e); }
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
      try {
        const ob = navigator.sendBeacon && navigator.sendBeacon.bind(navigator);
        if (ob) navigator.sendBeacon = function (u, d) { if (blocked(u)) { window.__ckBlockedWrites += 1; return true; } return ob(u, d); };
      } catch (e) {}
    });
  } catch (e) { c.evalError = String((e && e.message) || e); }
  return c;
};
