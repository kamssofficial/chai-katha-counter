# Chai Katha Counter - shell changelog

One entry per released version. Each entry says what changed in the shell, which files carry the
change, and the numbers measured on a Windows runner with a file-port printer and the network
dead. A version only appears here after it passed its own gate and the feed served it.

Feed and tag naming: the tag is `v` plus the version (`v0.1.42`). The release step creates the tag
when it publishes, so a tag means the build passed and the feed points at it.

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
