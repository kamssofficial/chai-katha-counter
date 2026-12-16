import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
const dir = process.argv[2];
const version = process.argv[3];
const exe = fs.readdirSync(dir).find((f) => /Setup.*\.exe$/i.test(f));
if (!exe) { console.error('no installer in ' + dir); process.exit(1); }
const buf = fs.readFileSync(path.join(dir, exe));
const sha512 = crypto.createHash('sha512').update(buf).digest('base64');
const yml = ['version: ' + version, 'files:', '  - url: ' + exe, '    sha512: ' + sha512, '    size: ' + buf.length, 'path: ' + exe, 'sha512: ' + sha512, "releaseDate: '" + new Date().toISOString() + "'", ''].join('\n');
fs.writeFileSync(path.join(dir, 'latest.yml'), yml);
console.log('wrote latest.yml for ' + exe + ' (' + buf.length + ' bytes)');
