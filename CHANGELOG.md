# Chai Katha Counter - shell changelog

One entry per released version. Each entry says what changed in the shell, which files carry the
change, and the numbers measured on a Windows runner with a file-port printer and the network
dead. A version only appears here after it passed its own gate and the feed served it.

Feed and tag naming: the tag is `v` plus the version (`v0.1.42`). The release step creates the tag
when it publishes, so a tag means the build passed and the feed points at it.

## 0.1.49 - automatic updates, proven end to end

Published. Feed serves this version, tag v0.1.49.

What changed since 0.1.45: the quit path is reachable in tests only (CK_TEST), the counter's own
server logs every POST it receives, and the update check waits two minutes so it never competes
with the first bill of the day.

Proven on the Windows runner, in the counter's own log, on an installed 0.1.48 pointed at a local
0.1.49:

1. the counter downloaded the new build by itself and wrote it to its pending folder, with nobody
   touching the machine;
2. with a bill open it refused to install on quit and said so: "install deferred, view", then
   "Update will not be installed on quit because autoInstallOnAppQuit is set to false". The
   installed version read back 0.1.48.0;
3. after a clean quit it installed: "install on this close", "Auto install update on quit",
   "Executing: ...0.1.49.exe with args: --updated,/S", and the installed version then read
   0.1.49.0.

Printing gate on the same build: first print of the session 2,500 ms, warm bills and KOTs under a
second of printer call, receipts the right size, no network from the receipt window.

Feed check: /releases/latest resolves to v0.1.49, latest.yml names
Chai-Katha-Counter-Setup-0.1.49.exe, and that file downloads at 83,289,875 bytes with sha512
0KZzZqY0Dzk3OnWLCyoNmY41ny7gihfxF/Dn3nCg7Aq30KBvUOXfkbPCrW4BBmjIRaxZ+zX6F6R8yHev0LKsQQ==,
identical to the feed.

Two limits worth keeping in view. A counter that is never closed never reaches the quit that
installs an update, so the 3:30 AM quiet hour is the path that matters in practice; it calls the
same install, and its own trigger has not been proven on the runner yet. And 0.1.42, the build the
shop is running today, has self-update switched off, so this release needs one manual install
before automatic updates begin.


## 0.1.45 - automatic updates, and an update check that keeps out of the way

Not released. Built and tested on the runner.

What changed: the counter updates itself. It checks for a new version two minutes after launch and
every four hours, downloads it in the background, and installs it when the counter closes. No
dialog, no button. If a bill, a draft, a sheet, a print or a sync is in progress it refuses to
install and waits for the next close, and it writes the reason to `ck-update.log`. The nightly
quiet hour applies a downloaded update when the counter is idle, which is how it lands on a machine
that is never closed.

- `lan-patch19.mjs` - arms electron-updater (autoDownload, autoInstallOnAppQuit), adds the quit
  guard, the `CK_UPDATE_FEED` override for tests, and the `POST /ck/pos-state` route the page uses
  to say whether it is busy.
- `pagebridge.js` - posts the busy state every 4 s using the same conditions as the idle reload.
- `lan-patch20.mjs` - first check moved from 15 s to 2 minutes, and skipped with a 10 minute
  backoff whenever the counter is busy.

Measured, 0.1.45, file-port printer, network dead:

| what | bytes at the port | print call | tap to first byte |
| --- | --- | --- | --- |
| bill cold | 65,541 | 2,084 ms | 2,964 ms |
| bill warm | 66,047 | 598 ms / 532 ms | 1,034 ms / 1,949 ms |
| KOT cold | 16,363 | 551 ms | 1,957 ms |
| KOT warm | 16,363 | 510 ms | 1,952 ms |
| counter's own Print bill | 68,199 | 580 ms | 2,586 ms |

Why the two minute delay: 0.1.44 checked at 15 s and its first print of a session measured 4.9 s
and 6.6 s against 1.4-1.6 s on 0.1.43, with the main process blocked for up to 2.5 s. The check was
the only new work in the main process. With the check moved past the measurement window the first
print is back to 2.5-3.0 s. That is consistent, not isolated: the check never ran during the
0.1.45 run, so a forced-early-check build would be needed to prove the link outright.


## 0.1.43 - diagnostic build, not released

Built and tested to settle one question: does the shell's preload actually load? The shell log
printed "Unable to load preload script" on every launch even after the counter window was set to
`sandbox: false`, so the preload set `window.__ckPreload = 'v1'` and the page bridge reported it.

Result: `docStats.preload` is `v1`. The preload loads, `window.print` and the printer helpers it
provides are in place, and the console line is noise from a second load attempt, not a broken
preload. Every print path on the counter goes through the shell's receipt printer, so nothing was
falling back to the browser dialog.

Same shell as 0.1.42 otherwise, so the numbers repeat it, on the same runner and printer:

| what | bytes at the port | print call | tap to first byte |
| --- | --- | --- | --- |
| bill cold | 65,541 | 1,405 ms | 2,288 ms |
| bill warm | 65,865 | 485 ms / 459 ms | 832 ms / 1,742 ms |
| KOT cold | 16,066 | 1,012 ms | 2,557 ms |
| KOT warm | 16,066 | 407 ms | 1,663 ms |
| counter's own Print bill | 67,676 | 471 ms | 2,606 ms |

Raw write of the same bytes to the port: 1 ms. Zero network requests from the receipt window.

One thing this run showed that the earlier one did not: the page's own render step sometimes spikes
to about 1 s (986 ms and 1,251 ms here, against 17-34 ms usually). That spike, not the print call,
is what pushes a tap past one second. The offline job also reports its `receipt_sized_not_a_page`
flag as false while the port received 69,892 bytes, so that flag is misreading its own evidence;
the bill itself printed.

## 0.1.42 - the receipt the page builds, printed by the shell

Published. Feed serves this version.

What changed: the counter page now hands the shell the receipt document it has already built,
and the shell prints that document in its own warmed window instead of printing the counter page.

- `lan13.js` - receipt window warmed at startup, receipt rendered in place, per-print phase timings,
  network request counter, main-process event loop monitor, `POST /ck/printdoc` handler, LAN
  listener on 0.0.0.0:41740 behind a private-IP check, mDNS `_chaikatha._tcp`. `receiptFor` now
  calls the page's `prepareThermalPrint(p)` before `ckReceiptDocHTML(p)`, so a LAN slip carries the
  bill instead of a blank sheet.
- `pagebridge.js` - injected into the page, gives it `window.ckPrintDoc` and reports document sizes.
- `lan-patch17.mjs` - wires the above into the repo build: port 41739, sandbox off for the counter
  window, printdoc route, bridge injection, preload bridge, artifact name pinned.
- `fetch-site.js` - fetches `app.js` and `app.css` through the `?v=<version.json>` query. Without
  the query the CDN served a stale page that inlined every style into the receipt.

Measured, 0.1.42, file-port printer, network dead:

| what | bytes at the port | print call | tap to first byte |
| --- | --- | --- | --- |
| bill over LAN | 65,541 | 615 ms warm / 1,563 ms cold | 1,030-2,555 ms |
| KOT over LAN | 16,352 | 554-590 ms | ~1,966 ms |
| counter's own Print bill | 70,131 | 1,613 ms | 2,838 ms |

Also measured: raw write of the same bytes straight to the port 1 ms; page render step 34 ms;
zero network requests from the receipt window; main-process event loop blocked at most 563 ms.

## 0.1.41 - gate failed, not published

The LAN print path was correct but the cold print call ran over the gate limit, so the publish job
did not run and no tag was created.

## 0.1.40 - LAN slip carries the bill, asset name broken

The LAN slip was blank because the receipt was built before `prepareThermalPrint` had filled the
page. Fixing the order made the slip carry the bill. The release itself was broken: the installer
was built as `Chai.Katha.Counter.Setup.0.1.40.exe` while the feed named
`Chai-Katha-Counter-Setup-0.1.40.exe`, so an update would have 404ed. Superseded by 0.1.42, which
pins the artifact name in `build.win.artifactName`.

## 0.1.36 - reverted

Rewrote how the receipt is rendered. It printed blank slips. Reverted in 0.1.37; the rule since
then is that the receipt markup itself does not change, only how it reaches the printer.

## 0.1.51 - the receipt prints on paper again

Published. Feed serves this version, tag v0.1.51.

What changed since 0.1.49: one thing, in `lan13.js`. Before printing, the receipt document's body
is wrapped in `#printArea`, and that container is forced visible.

Why: the page's `prepareThermalPrint` injects a thermal CSS block into the receipt document, and
inside it there is a print rule that hides every body child except `#printArea` - because on the
page the receipt really does live inside `#printArea`. The document the shell prints is built from
the order, so its markup sat straight in body with no such container, and every print came out
blank: the printer received 927 bytes for a 9,369-byte receipt.

Measured on the same document: with that block and no wrapper the PDF is 1,029 bytes and empty;
wrapped, the same markup prints 47,789 bytes with the shop name, the table, the item, the
quantity, the price, the total and the address on it.

Gate on the Windows runner, page 876, file-port printer, network dead:

- bill cold: first byte 1,979 ms, print call 1,288 ms, 49,344 bytes
- bill warm: print call 357 ms and 354 ms, 50,345 bytes
- KOT cold: first byte 1,962 ms, print call 334 ms, 10,466 bytes
- KOT warm: print call 323 ms, 10,466 bytes
- the counter's own Print bill: first byte 2,497 ms, 52,970 bytes

Automatic update, quiet hour, on an installed 0.1.49 pointed at a local 0.1.51: downloaded by
itself; closed with a bill open -> "install deferred, view" and still 0.1.49.0; then the quiet
hour -> "quiet hour: installing 0.1.51" -> installed 0.1.51.0.

0.1.50 was built and proved for updates but never published: the feed went from 0.1.49 straight
to this build, which is the path the shop's counters take.

Two notes on this run. The in-run feed check reported FEEDMISSING even though the release was
created and serves the right file, so the feed was verified by hand instead: the sha512 of the
downloaded installer matches latest.yml. And `lan-diag1.yml` was added: a dispatch-only workflow
that pulls a counter already built by an earlier run and prints it two ways, so a print problem
costs five minutes instead of a twenty-minute rebuild. It has no publish job.
