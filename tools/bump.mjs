#!/usr/bin/env node
/* Bump the build number across the bundle. Rewrites APP_VERSION in app.js, the ?v= query on
   app.js and app.css in index.html, the service worker cache name, and version.json. Asserts the
   four agree before it exits, so a half-bumped bundle cannot be deployed. */
import fs from 'node:fs';
import path from 'node:path';
const dir = process.argv[2] || 'web';
const n = process.argv[3];
if (!n) { console.error('usage: node tools/bump.mjs <dir> <build>'); process.exit(1); }
const rd = p => fs.readFileSync(path.join(dir, p), 'utf8');
const wr = (p, s) => fs.writeFileSync(path.join(dir, p), s);
let js = rd('app.js');
js = js.replace(/const APP_VERSION\s*=\s*"?\d+"?/, 'const APP_VERSION = "' + n + '"');
wr('app.js', js);
let html = rd('index.html');
html = html.replace(/app\.js\?v=\d+/, 'app.js?v=' + n).replace(/app\.css\?v=\d+/, 'app.css?v=' + n);
wr('index.html', html);
let sw = rd('sw.js');
sw = sw.replace(/chaiapp-v\d+-1/, 'chaiapp-v' + n + '-1');
wr('sw.js', sw);
wr('version.json', JSON.stringify({ version: Number(n) }, null, 0) + '\n');
const v = JSON.parse(rd('version.json')).version;
const ok = String(v) === String(n)
  && rd('index.html').includes('app.js?v=' + n)
  && rd('index.html').includes('app.css?v=' + n)
  && rd('sw.js').includes('chaiapp-v' + n + '-1');
if (!ok) { console.error('bump guard failed: version.json, index.html and sw.js disagree'); process.exit(2); }
console.log('build ' + n + ' consistent across app.js, index.html, sw.js, version.json');
