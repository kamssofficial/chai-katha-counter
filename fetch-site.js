// Downloads the counter page from the public site into site/ at build time, so this
// repo carries only the shell. The page itself is public: it is the same file the
// shop's browser loads today.
//
// 0.1.40: app.js and app.css are fetched through the SAME versioned URLs the page
// itself uses (?v=<version from version.json>). Asking for the bare /app.js got an
// old copy out of the CDN edge cache - the receipt document it built was 1.75 MB
// of inlined CSS, which is what made every print take seconds.
const BASE = process.env.CK_SITE || 'https://chaikathaapp.kamss.in/';
const FILES = [
  "app.css",
  "app.js",
  "chai-logo-145.png",
  "chai-mark-256.png",
  "fonts.css",
  "fonts/fraunces-latin.woff2",
  "fonts/inter-latin-ext.woff2",
  "fonts/inter-latin.woff2",
  "icon.png",
  "index.html",
  "manifest.webmanifest",
  "menu-bhel-puri.webp",
  "menu-chicken-burger.webp",
  "menu-dahi-papadi-chaat.webp",
  "menu-dahi-puri.webp",
  "menu-dynamite-momos.webp",
  "menu-green-apple.webp",
  "menu-kadak-chai.webp",
  "menu-pacha-manga.webp",
  "menu-pani-puri.webp",
  "menu-papaya.webp",
  "menu-peri-peri-momos.webp",
  "menu-pineapple-mint.webp",
  "menu-watermelon.webp",
  "qr.js",
  "supabase.min.js",
  "sw.js",
  "version.json"
];
const fs = require('fs');
const path = require('path');
(async () => {
  // the page's own version, so the assets are asked for exactly as the page asks
  const vr = await fetch(BASE + 'version.json', { cache: 'no-store' });
  if (!vr.ok) throw new Error('fetch failed version.json ' + vr.status);
  const vj = await vr.json();
  const V = String(vj.version || '');
  if (!V) throw new Error('version.json carries no version');
  console.log('page version ' + V);
  for (const f of FILES) {
    const versioned = (f === 'app.js' || f === 'app.css') ? ('?v=' + V) : '';
    const url = BASE + f + versioned;
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error('fetch failed ' + url + ' ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    const out = path.join('site', f);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, buf);
    console.log('site/' + f + ' ' + buf.length + (versioned ? ' (' + versioned + ')' : ''));
  }
  // Refuse to build a shell around a page older than the one that fixed the receipt:
  // its ckReceiptDocHTML inlined every stylesheet rule and printing took seconds.
  const js = fs.readFileSync(path.join('site', 'app.js'), 'utf8');
  if (!js.includes('keepSel')) throw new Error('the fetched app.js is older than page 852 (no receipt CSS filter) - refusing to build');
  const vm = js.match(/APP_VERSION\s*=\s*['"]?(\d+)/);
  console.log('bundled page app version marker: ' + (vm ? vm[1] : 'not found'));
  // 0.1.51: the CDN edge can still hand back the previous app.js for the new ?v=, which
  // is how a build once bundled a page that printed blank slips. The page carries its
  // own version marker, so compare it and refetch past the cache until they agree.
  if (!vm || vm[1] !== V) {
    for (let i = 1; i <= 3; i++) {
      const url = BASE + 'app.js?v=' + V + '&cb=' + Date.now();
      console.log('app.js marker ' + (vm ? vm[1] : 'missing') + ' does not match version.json ' + V + ', refetching (' + i + ')');
      const r2 = await fetch(url, { cache: 'no-store' });
      if (!r2.ok) throw new Error('refetch failed ' + r2.status);
      const buf2 = Buffer.from(await r2.arrayBuffer());
      fs.writeFileSync(path.join('site', 'app.js'), buf2);
      const js2 = buf2.toString('utf8');
      const vm2 = js2.match(/APP_VERSION\s*=\s*['"]?(\d+)/);
      if (vm2 && vm2[1] === V) { console.log('refetched app.js carries ' + V); break; }
      if (i === 3) throw new Error('the CDN keeps serving app.js marked ' + (vm2 ? vm2[1] : 'unknown') + ' while version.json says ' + V + ' - refusing to build a shell around the wrong page');
    }
  }
  console.log('done ' + FILES.length + ' files');
})().catch((e) => { console.error(e); process.exit(1); });
