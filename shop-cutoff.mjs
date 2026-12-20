// The shop's database is not a test bench.
//
// Every gate that prints a bill makes the page write that bill to the shop's orders table, and
// the shop code does not keep those rows off his board. Two attempts at stopping it inside the
// page failed: the page runs a service worker, and a service worker's requests never pass through
// the page's own network layer. So the cut is outside the app: the app is launched behind a local
// proxy that lets the page host and GitHub through and refuses the shop's database outright.
// Nothing inside the page can route around a proxy the process itself is launched behind.
//
// A test that prints must:
//   requireShopCutoff()                     at the top, so it refuses to run anywhere the cut is off;
//   const cut = await startShopCutoffProxy() before launching, and fail if it does not start;
//   '--proxy-server=127.0.0.1:' + cut.port   in the launch arguments, every launch;
//   await installShopCutoff(page, counter)   as a second wall, and to count what was refused.
import http from 'http';
import net from 'net';

export const SHOP_DB = /supabase\.(co|in|net)/i;

export const requireShopCutoff = () => {
  if (String(process.env.CK_SHOP_CUTOFF || '') !== 'on') {
    throw new Error('this test prints bills: it runs only with the shop database cut off (CK_SHOP_CUTOFF=on)');
  }
};

export const startShopCutoffProxy = () => new Promise((resolve, reject) => {
  const state = { blocked: 0, hosts: [] };
  const server = http.createServer((req, res) => {
    const u = String(req.url || '');
    if (SHOP_DB.test(u)) { state.blocked += 1; res.writeHead(403); return res.end('blocked by the test'); }
    let target = null;
    try { target = new URL(u); } catch (e) { res.writeHead(400); return res.end('bad request'); }
    const up = http.request({ host: target.hostname, port: target.port || 80, path: target.pathname + target.search, method: req.method, headers: req.headers }, (r2) => {
      res.writeHead(r2.statusCode || 502, r2.headers);
      r2.pipe(res);
    });
    up.on('error', () => { try { res.writeHead(502); res.end('upstream error'); } catch (e) {} });
    req.pipe(up);
  });
  server.on('connect', (req, socket, head) => {
    const parts = String(req.url || '').split(':');
    const host = parts[0];
    const port = Number(parts[1] || 443);
    state.hosts.push(host);
    if (state.hosts.length > 200) state.hosts.shift();
    if (SHOP_DB.test(host)) {
      state.blocked += 1;
      try { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); } catch (e) {}
      return;
    }
    const up = net.connect(port, host, () => {
      try { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); } catch (e) {}
      if (head && head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => { try { socket.end(); } catch (e) {} });
    socket.on('error', () => { try { up.end(); } catch (e) {} });
  });
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => {
    resolve({
      port: server.address().port,
      state: state,
      close: () => { try { server.close(); } catch (e) {} },
    });
  });
});

// Second wall, inside the page: refuse the shop's database in the page's fetch as well, and count
// what was refused so a run can say whether anything tried. The proxy is what actually holds; this
// is the belt beside it.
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
