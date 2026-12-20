# The shop's database is not a test bench

Every gate that prints a bill makes the page write that bill to the shop's orders table. That is
his live board. On 20 Dec 2026, thirteen test bills reached it: eleven Rs 0 bills on D1 and two
Rs 30 bills (two Kadak Chai, waiter COUNTER), written by the print gates of this matrix.

## What went wrong, twice

1. The harness set the page's shop code to `TEST` and assumed that kept the rows away from his
   board. It does not. The rows arrived on the board with the test waiter name on them.
2. The block was then put inside the page: `page.route` aborting the request, plus a `fetch`
   wrapper. Two more bills got through. The page runs a service worker, and a service worker's
   requests never pass through the page's own network layer, so nothing in the page could see
   them.

A guard that reports "blocked 0" can mean nothing tried, or it can mean the request went
somewhere the guard was not looking. Only the row count tells them apart.

## What the cut is now

`shop-cutoff.mjs` is the only place that knows how, and the cut is **outside the app**:

- `startShopCutoffProxy()` starts a local HTTP/CONNECT proxy on a free loopback port. It lets the
  page host (`chaikathaapp.kamss.in`) and GitHub through, and refuses the shop's database
  (`*.supabase.co`) outright, before a socket is opened.
- Every printing gate launches Electron with `--proxy-server=127.0.0.1:<that port>`. The app's
  whole network stack is behind it, including its service worker.
- If the proxy does not start, the script does not launch the app. Fail closed: there is no path
  that prints without the cut.

Inside the page, `installShopCutoff(page, counter)` is a second wall (route abort plus a `fetch`
refusal) and it counts what it refused, so a run can say whether anything tried.

## How a future job inherits it

- The workflow sets `CK_SHOP_CUTOFF: 'on'` for every job, at the top of the file.
- Every printing script calls `requireShopCutoff()` at import time and refuses to start when that
  is not set. A new job inherits the env; a new printing script inherits the requirement the
  moment it imports the module.
- The gates check the facts, not the intention: liveproof carries `shop_db_cut_off` (both passes
  had a proxy) and `live_shop_writes_blocked`; pageproof carries `proxyPort` and
  `shopDbRefusedByProxy`.

## What counts as proof

The orders row count, read through the shop's own signed-in page before and after a run, equal.
Not a counter of blocked requests, not a cell that says the block was requested. If the count
moves, the run failed whatever else it measured.

Reading the count: open `https://chaikathaapp.kamss.in/` in the signed-in browser and run

    await supa.from('orders').select('id', { count: 'exact', head: true })

for the total, and the same with `select('id,updated_at').order('updated_at',{ascending:false}).limit(3)`
for the newest rows. The anon key in the page cannot read the table directly over REST (RLS), so
the count has to come through the page's own session.

## Where the staged change waits

The proof harness is staged on `hold/shop-cutoff-proof`, a branch the workflow does not trigger on
(`branches-ignore: ['hold/**']` under the push trigger). Nothing runs from it. Two commits are on
that branch, and only these two:

- `71d65b0` - `.github/workflows/candidate-056.yml`: pageproof gates on `proxyPort`, the upgrade
 version is compared by prefix (`0.1.55*`) instead of an exact string, and the hold branch is kept
 out of the push trigger.
- `4fbd073` - `lan-test16.mjs`: the print test launches the app through the shop-cutoff proxy.

To arm the matrix, merge those two commits into `chatgpt/shell-ipc-busy-gate` after the shop
closes, then run count, run, count, and compare the two counts.
