// Downloads the counter page from the public site into site/ at build time, so this
// repo carries only the shell. The page itself is public: it is the same file the
// shop's browser loads today.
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
  for (const f of FILES) {
    const url = BASE + f;
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error('fetch failed ' + url + ' ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    const out = path.join('site', f);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, buf);
    console.log('site/' + f + ' ' + buf.length);
  }
  console.log('done ' + FILES.length + ' files');
})().catch((e) => { console.error(e); process.exit(1); });
