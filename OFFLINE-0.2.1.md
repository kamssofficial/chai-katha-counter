# Offline counter 0.2.1 — what changed, and what to check when it is installed

This is the main counter app. It installs with the live counter's own appId, product name and
install path, so it upgrades over the installed counter in one entry and keeps its profile
folder. It carries no update feed and writes nothing to the live release feed.

## What it does that 0.1.22 does not

1. **A LAN endpoint on 0.0.0.0:41740.** `lan13.js` answers the phone app's own protocol:
   `/ck/ping`, `/ck/pair`, `/ck/data/orders`, `/ck/data/order` (GET and POST), `/ck/data/menu`,
   `/ck/print` and `/ck/printed`. Only private addresses are served; the internet cannot reach it.
2. **`POST /ck/kot` (new in 0.2.1).** The 1001 page sends each KOT group as its own job. The
   route hands that exact job to the page's own `doPrintHTML`, so the ticket is composed from the
   job and not from the order. Without it an add-then-KOT reprinted the whole order.
3. **`ver` on `/ck/ping` (new in 0.2.1).** The phone's gate `ckLanVerAtLeast("1.0.52")` reads it.
   Empty meant every phone fell back to the old whole-order KOT path. It now reports `1.0.55`,
   with the bundled page build in `page` as well.
4. **`POST /ck/pair` (new in 0.2.1).** Hands the phone a token so the pair button answers instead
   of 404ing.
5. **mDNS for the names the phones probe (new in 0.2.1).** The responder now publishes host
   records for `chaikatha.local` and `chai-katha.local`, not just the PC's own host name.
6. **CORS preflight (new in 0.2.1).** Allows `x-ck-token` and sets
   `Access-Control-Allow-Private-Network: true`. Without both, a page served from the https site
   is dropped by Chrome before the request is sent.
7. **A fixed origin.** The site server binds `127.0.0.1:41739` on every launch, so the device
   identity, the local store and the device approval survive restarts. The 0.1.23–0.1.54 line
   binds port 0, which makes a new origin and a new unapproved device every launch.
8. **The page is carried inside the app** (`site/`, fetched at build time), so the counter opens
   with no internet.

## Pairing (0.2.1)

The shop Wi-Fi also carries customer phones for the QR menu, so a private address is not proof of
anything. The counter shows a six-digit code on its own screen (bottom left) and only issues a
token to a phone that types it. Every data and print route refuses a caller without a token:
`/ck/data/orders`, `/ck/data/order`, `/ck/data/menu`, `/ck/print`, `/ck/kot`. `/ck/ping` stays
open so phones can find the counter, and it carries no shop data. Tokens are kept in
`ck-lan-tokens.json` in the profile folder, so a paired phone stays paired across restarts.

## Proof run (this machine, network cut)

`lanproof.mjs`: the real 1001 page served locally, every external host refused, `lan13.js` driven
through its HTTP routes.

- `/ck/ping` → `ok`, shop `chai-katha`, `ver 1.0.55`, `page 1001`.
- An order POSTed the way a phone posts it → stored on the counter, visible in `/ck/data/orders`.
- `POST /ck/kot` with two of the four items → 66 ms, a ticket carrying those two items and not the
  other two; the same group again answered `already:true` with no second document.
- `POST /ck/pair` → token.
- Preflight with `x-ck-token` → allowed, private-network allowed.
- Bill document built and staged (10,054 bytes); the paper step needs Electron, so it was not
  printed here.

11 of 12 checks pass; the one failure is that paper step. mDNS cannot be tested in this sandbox
(no multicast) and must be checked on the shop Wi-Fi.

## When it is installed, check these in order

1. Windows asks whether to allow the app on the network the first time it runs. Tick **Private
   networks** and Allow. If that prompt is dismissed, phones cannot reach the counter.
2. From a phone on the shop Wi-Fi, open `http://<pc-ip>:41740/ck/ping`. It must answer
   `{"ok":true,...,"ver":"1.0.55","page":"1001"}`.
3. On the counter, Settings → Device access: approve this PC once. With the fixed origin the
   approval then survives restarts.
4. With the internet off: save an order on a phone, press KOT, and watch the counter print it.

## Handover to whoever builds this

Build it on a branch. Do not push to main, do not touch the live release feed, and do not
publish a `release`-type GitHub release: the shop's counter polls
`kamssofficial/chai-katha-counter` `releases/latest`, so a normal release from this work would
push a 0.1.5x build at his counter again and repeat 16 December. This build carries **no update
feed at all** (`ckUpdater = null` in main.js, and the workflow fails if `latest.yml` appears).

Commands, from a clone of `kamssofficial/chai-katha-counter`:

    git checkout main && git pull
    git checkout -b offline-0.2.1
    git am /path/to/offline-0.2.1.patch        # or: git apply
    git push -u origin offline-0.2.1
    gh workflow run offline-build.yml --ref offline-0.2.1 -f version=0.2.1 -R kamssofficial/chai-katha-counter
    gh run watch -R kamssofficial/chai-katha-counter

The workflow's `prove` job installs the installer on a Windows runner, checks the LAN routes
(`lan-route-check.ps1`), sets up a printer on a file port, and runs the offline proof with the
network cut. The workflow writes to no release and no tag: the installer and the evidence come out
of the run's artifacts (`counter-installer`).

## Identity (this is the main app, not a second install)

- appId `com.chaikatha.counter`, product name `Chai Katha Counter`, one-click per-user NSIS, same
  install path as the live counter, so it upgrades over it and Add/Remove shows one entry.
- Same profile folder (`%APPDATA%\Chai Katha Counter`), so settings, printer choice and the
  local store stay where they are.
- `nsis.runAfterFinish: false`: the installer does not start the app when it finishes, so the
  first launch is always one a proof step starts with the firewall block already in place.
- Installer artefact: `Chai-Katha-Counter-Setup-<version>.exe`.

## What a build run touches

Nothing of his. The workflow fetches the counter page and then refuses to continue unless it is
exactly the pinned build (page 1001, app.js sha256 8829bd4e...), so a build can never silently
bundle a different page. Before anything launches the installed app, the run adds a Windows
firewall rule that blocks that app's outbound traffic, so no proof step can reach his Supabase
project even by accident. The run writes no release, no tag and no manifest; the installer and
the evidence are the run's artifacts (`counter-installer`).
