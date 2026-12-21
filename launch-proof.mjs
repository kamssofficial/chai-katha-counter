// The app has to open on a clean Windows machine, from the shortcut the installer made, not
// just when a test launches the exe by its path. This starts it the way the shop does.
import { execFile } from 'child_process';
import fs from 'fs';

const EXE = process.env.CK_EXE;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ps = (cmd, timeout = 120000) => new Promise((res) => {
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
    { timeout, windowsHide: true }, (e, out, err) => res(String(out || err || (e && e.message) || '').trim()));
});

const report = { at: new Date().toISOString() };
process.on('uncaughtException', (e) => {
  console.log('::error title=LAUNCHPROOF::' + JSON.stringify({ verdict: 'CRASH', error: String((e && e.stack) || e).slice(0, 1500) }));
  setTimeout(() => process.exit(1), 200);
});
process.on('unhandledRejection', (e) => {
  console.log('::error title=LAUNCHPROOF::' + JSON.stringify({ verdict: 'CRASH', error: String((e && e.stack) || e).slice(0, 1500) }));
  setTimeout(() => process.exit(1), 200);
});
const name = 'Chai Katha Counter Offline';

try {
  report.shortcut = await ps("$s = @(Get-ChildItem \"$env:USERPROFILE\\Desktop\", \"$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\" -Recurse -Filter '*Chai*Offline*.lnk' -ErrorAction SilentlyContinue); if ($s) { $s[0].FullName } else { 'NONE' }");
  report.shortcutTarget = await ps("$s = Get-ChildItem \"$env:USERPROFILE\\Desktop\", \"$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\" -Recurse -Filter '*Chai*Offline*.lnk' -ErrorAction SilentlyContinue | Select-Object -First 1; if ($s) { (New-Object -ComObject WScript.Shell).CreateShortcut($s.FullName).TargetPath } else { 'NONE' }");
  report.signatureInstalled = await ps("(Get-AuthenticodeSignature -FilePath '" + EXE + "').Status");
  const setup = await ps("(Get-ChildItem dist -Filter '*Setup*.exe' | Select-Object -First 1).FullName");
  report.signatureInstaller = setup && !/error/i.test(setup) ? await ps("(Get-AuthenticodeSignature -FilePath '" + setup + "').Status") : 'no installer';

  // Start it the way the shop does: the shortcut, nothing else.
  if (report.shortcut && report.shortcut !== 'NONE') {
    await ps("Start-Process -FilePath '" + report.shortcut + "'");
  } else {
    await ps("Start-Process -FilePath '" + EXE + "'");
  }
  const deadline = Date.now() + 60000;
  let seen = null;
  while (Date.now() < deadline) {
    const out = await ps("$p = Get-Process -Name '" + name + "' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }; if ($p) { ($p | Measure-Object).Count.ToString() + '|' + (($p | Select-Object -First 1).MainWindowTitle) } else { '0|' }", 30000);
    const [count, title] = String(out).split('|');
    if (Number(count) > 0 && String(title || '').trim().length > 0) { seen = { count: Number(count), title: String(title).trim(), ms: Date.now() - (deadline - 60000) }; break; }
    await sleep(2000);
  }
  report.window = seen || { count: 0, title: '' };
  report.diag = await ps("$f = Join-Path $env:APPDATA '" + name + "\\ck-diagnostic.log'; if (Test-Path $f) { (Get-Content $f | Select-String -Pattern 'app start|window shown|showing it anyway' | Select-Object -Last 6) -join ' ;; ' } else { 'no log' }");
  await ps("Get-Process -Name '" + name + "' -ErrorAction SilentlyContinue | Stop-Process -Force");
} catch (e) {
  report.fatal = String((e && e.stack) || e).split('\n').slice(0, 5).join(' | ');
}

report.pass = {
  shortcut_exists: !!report.shortcut && report.shortcut !== 'NONE',
  shortcut_points_at_app: !!report.shortcutTarget && String(report.shortcutTarget).toLowerCase().includes('offline'),
  window_opens: !!(report.window && report.window.count > 0 && report.window.title),
  window_opens_quickly: !!(report.window && report.window.ms < 45000),
  startup_logged: !!report.diag && /app start/.test(report.diag),
};
report.verdict = Object.values(report.pass).every(Boolean) ? 'PASS' : 'FAIL';
try { const j = JSON.stringify(report, null, 1); fs.writeFileSync('launch-report.json', j); fs.mkdirSync('shots', { recursive: true }); fs.writeFileSync('shots/launch-report.json', j); } catch (e) {}
console.log('LAUNCHPROOF ' + JSON.stringify(report).slice(0, 4000));
console.log('::error title=LAUNCHPROOF::' + JSON.stringify(report).slice(0, 3200));
setTimeout(() => process.exit(report.verdict === 'PASS' ? 0 : 1), 300);
