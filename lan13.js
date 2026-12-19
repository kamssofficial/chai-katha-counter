// Chai Katha counter: the shop's local network endpoint.
//
// The counter already serves its own page on 127.0.0.1:41739, which is loopback
// only - no phone can reach that. This module is the LAN side: a small HTTP
// listener on 0.0.0.0:41740 that a waiter's phone can reach over the shop Wi-Fi
// with no internet, plus an mDNS advertisement so the phone finds it without
// anyone typing an IP.
//
// It never trusts the phone for content: the phone sends a bill id, and the
// receipt is built from the counter's own store by the counter's own page code.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const LAN_PORT = 41740;
const SERVICE = '_chaikatha._tcp';

const privateIPv4 = (ip) => {
  if (!ip) return false;
  const a = String(ip).replace(/^::ffff:/, '');
  if (a === '127.0.0.1' || a === '::1') return true;
  const p = a.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => Number.isNaN(n))) return false;
  if (p[0] === 10) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 169 && p[1] === 254) return true;
  return false;
};

function start(opts) {
  const { app, getWindow, log } = opts;
  const logf = (m) => { try { log && log('[lan] ' + m); } catch (e) {} };
  let currentPrintId = '';
  const markerFile = path.join(app.getPath('userData'), 'ck-printed-ids.json');
  let printed = {};
  try { printed = JSON.parse(fs.readFileSync(markerFile, 'utf8')) || {}; } catch (e) { printed = {}; }
  let saveTimer = null;
  const markPrinted = (id) => {
    printed[id] = Date.now();
    const keys = Object.keys(printed);
    if (keys.length > 4000) {
      keys.sort((a, b) => printed[a] - printed[b]).slice(0, keys.length - 4000).forEach((k) => delete printed[k]);
    }
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { try { fs.writeFileSync(markerFile, JSON.stringify(printed)); } catch (e) {} }, 400);
  };

  // CORS for the counter's own origins only. This listener is LAN-only and
  // private-address-only; nothing here is reachable from the internet.
  const APP_ORIGINS = ['https://chaikathaapp.kamss.in', 'http://127.0.0.1:41739', 'http://localhost:41739', 'null'];
  const corsFor = (req) => {
    const o = req.headers.origin || '';
    const allowed = APP_ORIGINS.includes(o) ? o : (APP_ORIGINS.includes('null') && !o ? 'null' : '');
    const h = {
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '600',
      'vary': 'origin',
    };
    if (allowed) h['access-control-allow-origin'] = allowed;
    return h;
  };
  const json = (req, res, code, body) => {
    const s = JSON.stringify(body);
    res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(s), 'cache-control': 'no-store' }, corsFor(req)));
    res.end(s);
  };

  const receiptFor = async (id, kind) => {
    const win = getWindow && getWindow();
    if (!win || win.isDestroyed()) return { error: 'counter window is not open' };
    const js = `(async function(){try{
      var id=${JSON.stringify(String(id))}, kind=${JSON.stringify(kind === 'kot' ? 'kot' : 'bill')};
      var o=(S.orders||[]).find(function(x){return x.id===id});
      if(!o) return {error:'bill not found on the counter'};
      if(typeof ckReceiptDocHTML!=='function') return {error:'receipt builder missing'};
      var p=billPayload(o, kind==='kot'?'kot':'bill');
      p.when=fmtD(orderSavedAt(o));
      /* The receipt markup lives in #printArea, which prepareThermalPrint fills in. Without
         this the document is the stylesheet plus an empty body and the printer gets a blank
         slip - which is what every LAN print has produced until now. */
      if(typeof prepareThermalPrint==='function') await prepareThermalPrint(p);
      var html=ckReceiptDocHTML(p);
      if(!html||typeof html!=='string') return {error:'receipt is empty'};
      return {html:html, shop:(S.settings&&S.settings.shopCode)||'', job:p};
    }catch(e){return {error:String(e&&e.message||e)}}})()`;
    let r;
    try { r = await win.webContents.executeJavaScript(js, true); } catch (e) { return { error: String((e && e.message) || e) }; }
    try {
      if (r && typeof r.html === 'string') {
        logf('receipt document ' + r.html.length + ' bytes');
        if (r.html.length > 200000) {
          const st = await win.webContents.executeJavaScript('(window.__ckDocStats?window.__ckDocStats():{missing:true})', true).catch(() => ({ err: 'stats failed' }));
          logf('receipt document is large: ' + JSON.stringify(st));
        }
      }
    } catch (e) {}
    return r;
  };

  // One warm receipt window per counter, reloaded for each job. Creating a window
  // per print cost 7-11 seconds before the printer even saw the job.
  let receiptWin = null;
  const ensureReceiptWin = () => {
    if (receiptWin && !receiptWin.isDestroyed()) return receiptWin;
    const { BrowserWindow } = require('electron');
    receiptWin = new BrowserWindow({ show: false, webPreferences: { javascript: true, sandbox: false, backgroundThrottling: false } });
    receiptWin.on('closed', () => { receiptWin = null; });
    return receiptWin;
  };
  // Two ways to put a receipt into the warm window:
  //   inner - replace the loaded document's head and body in place, no navigation
  //   file  - write a temp file and navigate to it (0.1.38's path)
  // Each print reports where its time went: createWindowMs, renderMs, printCallMs.
  const PRINT_TIMEOUT = 9000;

  // Network requests made by the receipt window itself. Any request means the print
  // engine can wait before it snapshots, so this must stay at zero.
  let receiptNetCount = 0;
  let netHooked = false;
  const hookNet = (w) => {
    if (netHooked) return;
    try {
      const wcId = w.webContents.id;
      w.webContents.session.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, cb) => {
        try { if (details.webContentsId === wcId) receiptNetCount++; } catch (e) {}
        cb({});
      });
      netHooked = true;
    } catch (e) { logf('could not watch receipt network: ' + ((e && e.message) || e)); }
  };

  // Main-process stalls during a print show up here: if the event loop is blocked,
  // the printer call waits behind it.
  let loop = null;
  try { const { monitorEventLoopDelay } = require('perf_hooks'); loop = monitorEventLoopDelay({ resolution: 20 }); loop.enable(); } catch (e) { loop = null; }

  const fileMode = (html) => new Promise((resolve) => {
    const t0 = Date.now();
    let file = '';
    try {
      const fsp = require('fs');
      const p = require('path');
      file = p.join(app.getPath('temp'), 'ck-print-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.html');
      fsp.writeFileSync(file, html, 'utf8');
    } catch (e) { return resolve({ ok: false, reason: 'could not stage the receipt: ' + ((e && e.message) || e), ms: Date.now() - t0 }); }
    const clean = () => { try { if (file) require('fs').unlinkSync(file); } catch (e) {} };
    let done = false;
    const finish = (v) => { if (done) return; done = true; clean(); resolve(Object.assign({ ms: Date.now() - t0, mode: 'file' }, v)); };
    setTimeout(() => finish({ ok: false, reason: 'print timed out' }), PRINT_TIMEOUT);
    const c0 = Date.now();
    let w;
    try { w = ensureReceiptWin(); } catch (e) { return resolve({ ok: false, reason: 'could not open the receipt window: ' + ((e && e.message) || e), ms: Date.now() - t0 }); }
    const createWindowMs = Date.now() - c0;
    hookNet(w);
    const l0 = Date.now();
    w.loadFile(file).then(() => {
      const renderMs = Date.now() - l0;
      setTimeout(() => {
        const p0 = Date.now();
        try {
          w.webContents.print({ silent: true, printBackground: true, preferCSSPageSize: true, deviceName: '' }, (ok, reason) => finish({ ok: !!ok, reason: reason || '', createWindowMs: createWindowMs, renderMs: renderMs, printCallMs: Date.now() - p0 }));
        } catch (e) { finish({ ok: false, reason: String((e && e.message) || e), createWindowMs: createWindowMs, renderMs: renderMs }); }
      }, 30);
    }).catch((e) => finish({ ok: false, reason: String((e && e.message) || e), createWindowMs: createWindowMs }));
  });

  const innerMode = (html) => new Promise((resolve) => {
    const t0 = Date.now();
    let done = false;
    const finish = (v) => { if (done) return; done = true; resolve(Object.assign({ ms: Date.now() - t0, mode: 'inner' }, v)); };
    setTimeout(() => finish({ ok: false, reason: 'print timed out (inner)' }), PRINT_TIMEOUT);
    const c0 = Date.now();
    let w;
    try { w = ensureReceiptWin(); } catch (e) { return finish({ ok: false, reason: 'could not open the receipt window: ' + ((e && e.message) || e) }); }
    const createWindowMs = Date.now() - c0;
    hookNet(w);
    const js = `(async function(){try{
      var html=${JSON.stringify(html)};
      var doc=new DOMParser().parseFromString(html,'text/html');
      document.head.innerHTML=doc.head.innerHTML;
      document.body.innerHTML=doc.body.innerHTML;
      var pending=[].slice.call(document.images).map(function(i){return i.complete?null:new Promise(function(r){i.onload=r;i.onerror=r;})}).filter(Boolean);
      if(pending.length) await Promise.all(pending);
      try{ if(document.fonts&&document.fonts.ready) await document.fonts.ready; }catch(e){}
      await new Promise(function(r){requestAnimationFrame(function(){requestAnimationFrame(r)})});
      return {ok:true};
    }catch(e){return {ok:false,error:String(e&&e.message||e)}}})()`;
    const l0 = Date.now();
    w.webContents.executeJavaScript(js, true).then((r) => {
      const renderMs = Date.now() - l0;
      if (!r || !r.ok) return finish({ ok: false, reason: 'could not render the receipt: ' + ((r && r.error) || 'unknown'), createWindowMs: createWindowMs, renderMs: renderMs });
      const p0 = Date.now();
      try {
        w.webContents.print({ silent: true, printBackground: true, preferCSSPageSize: true, deviceName: '' }, (ok, reason) => finish({ ok: !!ok, reason: reason || '', createWindowMs: createWindowMs, renderMs: renderMs, printCallMs: Date.now() - p0 }));
      } catch (e) { finish({ ok: false, reason: String((e && e.message) || e), createWindowMs: createWindowMs, renderMs: renderMs }); }
    }).catch((e) => finish({ ok: false, reason: 'render failed: ' + ((e && e.message) || e), createWindowMs: createWindowMs }));
  });

  // ---- raw ESC/POS printing -------------------------------------------------
  // A thermal printer takes text and control bytes; no page has to be rendered for it.
  // Building the slip as ESC/POS and handing those bytes to the Windows spooler as a
  // RAW job skips Chromium's layout, its rasterising and the driver's rendering, which
  // is where the seconds went. The HTML document stays as the fallback for any printer
  // or driver that will not take raw bytes, and every raw failure falls back to it.
  const ESC = 0x1b;
  const GS = 0x1d;
  const ASCII_MAP = { '₹': 'Rs.', '–': '-', '—': '-', '·': '-', '’': "'", '‘': "'", '“': '"', '”': '"', '…': '...', '≈': '~', '×': 'x', '•': '-' };
  const enc = (s) => Buffer.from(String(s == null ? '' : s).replace(/[^\t\n\r\x20-\x7e]/g, (c) => (ASCII_MAP[c] !== undefined ? ASCII_MAP[c] : '?')), 'ascii');
  const clip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, Math.max(0, n)) : s; };
  const money = (n) => (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);
  const pair = (l, r, w) => {
    l = String(l == null ? '' : l); r = String(r == null ? '' : r);
    const room = Math.max(1, w - r.length - 1);
    if (l.length > room) l = l.slice(0, room);
    return l + ' '.repeat(Math.max(1, w - l.length - r.length)) + r;
  };
  const itemRow = (name, qty, price, amount, w) => {
    const q = String(qty).padStart(3);
    const pr = String(price).padStart(8);
    const am = String(amount).padStart(9);
    const nameW = Math.max(6, w - q.length - pr.length - am.length);
    return clip(name, nameW).padEnd(nameW) + q + pr + am;
  };
  const itemHead = (w) => {
    const q = 'Qty'.padStart(3);
    const pr = 'Price'.padStart(8);
    const am = 'Amount'.padStart(9);
    const nameW = Math.max(6, w - q.length - pr.length - am.length);
    return 'Item'.padEnd(nameW) + q + pr + am;
  };

  const buildBill = (job, w) => {
    const b = [];
    const cmd = (...bytes) => b.push(Buffer.from(bytes));
    const text = (s) => b.push(enc(s));
    const line = (s) => { text(s == null ? '' : s); cmd(0x0a); };
    cmd(ESC, 0x40);
    cmd(ESC, 0x61, 1);
    cmd(GS, 0x21, 0x11);
    line(clip(job.shopName || 'Chai Katha', Math.floor(w / 2)));
    cmd(GS, 0x21, 0x00);
    if (job.dup) line('DUPLICATE');
    cmd(ESC, 0x45, 1);
    cmd(GS, 0x21, 0x01);
    line(clip((job.label || 'Bill') + ': ' + (job.ref || ''), Math.floor(w / 1)));
    cmd(GS, 0x21, 0x00);
    cmd(ESC, 0x45, 0);
    cmd(ESC, 0x61, 0);
    line('='.repeat(w));
    line(pair('Date: ' + (job.when || ''), 'Bill No.: ' + (job.num || ''), w));
    if (job.waiter) line('Waiter: ' + job.waiter);
    line('-'.repeat(w));
    line(itemHead(w));
    line('-'.repeat(w));
    /* The payload the page hands the shell does not always carry a per-line amount, and a
       slip that says 0.00 for a line it just charged 30.00 for is a wrong document. */
    (job.items || []).forEach((it) => {
      const amt = (it.amount != null && Number(it.amount) !== 0) ? it.amount : (Number(it.price) || 0) * (Number(it.qty) || 0);
      line(itemRow(it.name, it.qty, money(it.price), money(amt), w));
    });
    line('-'.repeat(w));
    const qty = (job.items || []).reduce((a, i) => a + (Number(i.qty) || 0), 0);
    line(pair('Total Qty: ' + qty, 'Sub Total ' + money(job.sub), w));
    if (Number(job.discount)) line(pair('Discount', '-' + money(job.discount), w));
    if (Number(job.gst)) line(pair('GST', money(job.gst), w));
    if (Number(job.charge)) line(pair('Delivery Charge', money(job.charge), w));
    line('='.repeat(w));
    cmd(ESC, 0x45, 1);
    cmd(GS, 0x21, 0x01);
    line(pair('GRAND TOTAL', 'Rs.' + money(job.total), w));
    cmd(GS, 0x21, 0x00);
    cmd(ESC, 0x45, 0);
    if (job.note) line('Note: ' + job.note);
    cmd(ESC, 0x61, 1);
    line('Thank You Visit Again');
    if (job.shopAddress) line(clip(job.shopAddress, w));
    cmd(ESC, 0x61, 0);
    cmd(ESC, 0x64, 3);
    cmd(GS, 0x56, 0x42, 0x03);
    return Buffer.concat(b);
  };

  const buildKot = (job, w) => {
    const b = [];
    const cmd = (...bytes) => b.push(Buffer.from(bytes));
    const text = (s) => b.push(enc(s));
    const line = (s) => { text(s == null ? '' : s); cmd(0x0a); };
    cmd(ESC, 0x40);
    cmd(ESC, 0x61, 1);
    cmd(GS, 0x21, 0x11);
    line('KOT');
    cmd(GS, 0x21, 0x00);
    if (job.dup) line('DUPLICATE');
    if (job.modified) line('*** MODIFIED ***');
    cmd(ESC, 0x45, 1);
    line(clip(job.shopName || 'Chai Katha', w));
    cmd(ESC, 0x45, 0);
    cmd(GS, 0x21, 0x11);
    line(clip(String(job.ref || ''), Math.floor(w / 2)));
    cmd(GS, 0x21, 0x00);
    line('KOT No.: ' + (job.num || '') + (job.kotNo ? '/' + job.kotNo : '') + ' - ' + (job.when || '') + (job.waiter ? ' - ' + job.waiter : ''));
    line('-'.repeat(w));
    cmd(ESC, 0x45, 1);
    (job.items || []).forEach((it) => { line(clip((it.qty || 0) + ' x ' + (it.name || ''), w)); if (it.note) line('  (' + it.note + ')'); });
    cmd(ESC, 0x45, 0);
    line('-'.repeat(w));
    if (job.note) line('Note: ' + job.note);
    if (job.charge) line('Delivery Charge: Rs.' + money(job.charge));
    cmd(ESC, 0x61, 0);
    cmd(ESC, 0x64, 3);
    cmd(GS, 0x56, 0x42, 0x03);
    return Buffer.concat(b);
  };

  // The bytes have to reach the spooler as a RAW job: that is what tells Windows not to
  // render the data through a driver. Node cannot call winspool directly, so one
  // PowerShell process is kept alive with the call compiled once and fed jobs on stdin.
  const rawPs1 = () => {
    const cs = [
      'using System;',
      'using System.Runtime.InteropServices;',
      'public class CkRawPrint {',
      '  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]',
      '  public class DOCINFOA {',
      '    [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;',
      '    [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;',
      '    [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;',
      '  }',
      '  [DllImport("winspool.Drv", EntryPoint="OpenPrinterW", SetLastError=true, CharSet=CharSet.Unicode)]',
      '  public static extern bool OpenPrinter(string src, out IntPtr hPrinter, IntPtr pd);',
      '  [DllImport("winspool.Drv", EntryPoint="ClosePrinter", SetLastError=true)]',
      '  public static extern bool ClosePrinter(IntPtr hPrinter);',
      '  [DllImport("winspool.Drv", EntryPoint="StartDocPrinterW", SetLastError=true, CharSet=CharSet.Unicode)]',
      '  public static extern bool StartDocPrinter(IntPtr hPrinter, int level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFOA di);',
      '  [DllImport("winspool.Drv", EntryPoint="EndDocPrinter", SetLastError=true)]',
      '  public static extern bool EndDocPrinter(IntPtr hPrinter);',
      '  [DllImport("winspool.Drv", EntryPoint="StartPagePrinter", SetLastError=true)]',
      '  public static extern bool StartPagePrinter(IntPtr hPrinter);',
      '  [DllImport("winspool.Drv", EntryPoint="EndPagePrinter", SetLastError=true)]',
      '  public static extern bool EndPagePrinter(IntPtr hPrinter);',
      '  [DllImport("winspool.Drv", EntryPoint="WritePrinter", SetLastError=true)]',
      '  public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, int dwCount, out int dwWritten);',
      '  [StructLayout(LayoutKind.Sequential)]',
      '  public class JOB_INFO_1 {',
      '    public IntPtr pPrinterName;',
      '    public IntPtr pMachineName;',
      '    public IntPtr pUserName;',
      '    public IntPtr pDocument;',
      '    public IntPtr pDatatype;',
      '    public IntPtr pStatus;',
      '    public uint JobId;',
      '    public uint Status;',
      '    public uint Priority;',
      '    public uint Position;',
      '    public uint TotalPages;',
      '    public uint PagesPrinted;',
      '  }',
      '  [DllImport("winspool.Drv", EntryPoint="EnumJobsW", SetLastError=true, CharSet=CharSet.Unicode)]',
      '  public static extern bool EnumJobs(IntPtr hPrinter, uint FirstJob, uint NoJobs, uint Level, IntPtr pJob, uint cbBuf, out uint pcbNeeded, out uint pcReturned);',
      '  public static int JobState(IntPtr h, uint id) {',
      '    uint need = 0, got = 0;',
      '    EnumJobs(h, 0, 255, 1, IntPtr.Zero, 0, out need, out got);',
      '    if (need == 0) return -1;',
      '    IntPtr buf = Marshal.AllocHGlobal((int)need);',
      '    try {',
      '      if (!EnumJobs(h, 0, 255, 1, buf, need, out need, out got)) return -3;',
      '      int size = Marshal.SizeOf(typeof(JOB_INFO_1));',
      '      for (int i = 0; i < got; i++) {',
      '        IntPtr at = new IntPtr(buf.ToInt64() + i * size);',
      '        JOB_INFO_1 ji = (JOB_INFO_1)Marshal.PtrToStructure(at, typeof(JOB_INFO_1));',
      '        if (ji.JobId == id) return (int)ji.Status;',
      '      }',
      '      return -1;',
      '    } finally { Marshal.FreeHGlobal(buf); }',
      '  }',
      '  public static string Send(string printer, byte[] bytes, int waitMs) {',
      '    IntPtr h;',
      '    if (!OpenPrinter(printer, out h, IntPtr.Zero)) return "err open " + Marshal.GetLastWin32Error();',
      '    DOCINFOA di = new DOCINFOA();',
      '    di.pDocName = "Chai Katha receipt";',
      '    di.pDataType = "RAW";',
      '    int written = 0;',
      '    uint jobId = 0;',
      '    try {',
      '      jobId = (uint)StartDocPrinter(h, 1, di);',
      '      if (jobId == 0) { ClosePrinter(h); return "err startdoc " + Marshal.GetLastWin32Error(); }',
      '      if (!StartPagePrinter(h)) { ClosePrinter(h); return "err startpage " + Marshal.GetLastWin32Error(); }',
      '      IntPtr p = Marshal.AllocCoTaskMem(bytes.Length);',
      '      Marshal.Copy(bytes, 0, p, bytes.Length);',
      '      bool wrote = WritePrinter(h, p, bytes.Length, out written);',
      '      Marshal.FreeCoTaskMem(p);',
      '      EndPagePrinter(h);',
      '      EndDocPrinter(h);',
      '      if (!wrote) { ClosePrinter(h); return "err write " + Marshal.GetLastWin32Error(); }',
      '    } catch (Exception e) { try { ClosePrinter(h); } catch (Exception) {} return "err " + e.Message; }',
      '    System.Diagnostics.Stopwatch sw = System.Diagnostics.Stopwatch.StartNew();',
      '    int last = -2;',
      '    while (sw.ElapsedMilliseconds < waitMs) {',
      '      last = JobState(h, jobId);',
      '      if (last == -1) { ClosePrinter(h); return "ok " + written + " printed"; }',
      '      if (last < -1) break;',
      '      if ((last & 0x663) != 0) { ClosePrinter(h); return "err held " + last; }',
      '      if ((last & 0x80) != 0) { ClosePrinter(h); return "ok " + written + " printed"; }',
      '      System.Threading.Thread.Sleep(40);',
      '    }',
      '    ClosePrinter(h);',
      '    return "ok " + written + " queued " + last;',
      '  }',
      '}',
    ];
    return [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -TypeDefinition (@(' + cs.map((l) => "'" + l.replace(/'/g, "''") + "'").join(',') + ') -join "`n")',
      '[Console]::Out.WriteLine("ready")',
      '[Console]::Out.Flush()',
      'while ($true) {',
      '  $line = [Console]::In.ReadLine()',
      '  if ($null -eq $line) { break }',
      '  if ($line.Trim() -eq "quit") { break }',
      '  if ($line.StartsWith("state`t")) {',
      '    $sp = $line.Substring(6)',
      '    try { $ss = (Get-Printer -Name $sp -ErrorAction Stop).PrinterStatus.ToString(); [Console]::Out.WriteLine("state " + $ss) } catch { [Console]::Out.WriteLine("state missing") }',
      '    [Console]::Out.Flush()',
      '    continue',
      '  }',
      '  $i = $line.IndexOf("`t")',
      '  if ($i -lt 1) { [Console]::Out.WriteLine("err badline"); [Console]::Out.Flush(); continue }',
      '  $printer = $line.Substring(0, $i)',
      '  $b64 = $line.Substring($i + 1)',
      '  try {',
      '    $bytes = [Convert]::FromBase64String($b64)',
      '    $r = [CkRawPrint]::Send($printer, $bytes, 700)',
      '    [Console]::Out.WriteLine($r)',
      '  } catch {',
      '    [Console]::Out.WriteLine("err " + (($_.Exception.Message -replace "[\\r\\n]+", " ")))',
      '  }',
      '  [Console]::Out.Flush()',
      '}',
    ].join('\n');
  };

  let rawProc = null;
  let rawStarting = null;
  let rawPending = null;
  let rawWarm = false;

  const rawStop = (why) => {
    rawWarm = false;
    const p = rawProc;
    rawProc = null;
    try { if (p) p.kill(); } catch (e) {}
    if (rawPending) { const f = rawPending; rawPending = null; try { f('err ' + (why || 'helper stopped')); } catch (e) {} }
  };

  const rawStart = () => {
    if (rawProc && rawWarm) return Promise.resolve(true);
    if (rawStarting) return rawStarting;
    rawStarting = new Promise((resolve) => {
      try {
        const ps1 = path.join(app.getPath('userData'), 'ck-rawprint.ps1');
        fs.writeFileSync(ps1, rawPs1(), 'utf8');
        const cp = require('child_process');
        const proc = cp.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        rawProc = proc;
        let buf = '';
        let settled = false;
        const to = setTimeout(() => { if (!settled) { settled = true; logf('raw helper did not report ready within 25 s'); rawStarting = null; rawStop('helper start timeout'); resolve(false); } }, 25000);
        proc.stdout.on('data', (d) => {
          buf += d.toString('utf8');
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line) continue;
            if (line === 'ready') { rawWarm = true; if (!settled) { settled = true; clearTimeout(to); resolve(true); } continue; }
            if (rawPending) { const f = rawPending; rawPending = null; try { f(line); } catch (e) {} }
          }
        });
        proc.stderr.on('data', (d) => { const s = d.toString('utf8').trim(); if (s) logf('raw helper said: ' + s.slice(0, 200)); });
        proc.on('exit', (code) => { rawStarting = null; rawStop('helper exited ' + code); if (!settled) { settled = true; clearTimeout(to); resolve(false); } });
        proc.on('error', (e) => { rawStarting = null; logf('raw helper could not start: ' + ((e && e.message) || e)); rawStop('helper error'); if (!settled) { settled = true; clearTimeout(to); resolve(false); } });
      } catch (e) { rawStarting = null; logf('raw helper setup failed: ' + ((e && e.message) || e)); resolve(false); }
    });
    return rawStarting;
  };

  const rawSend = async (printer, bytes) => {
    const started = await rawStart();
    if (!started || !rawProc || !rawWarm) return { ok: false, reason: 'raw print helper is not running' };
    return new Promise((resolve) => {
      const timer = setTimeout(() => { rawPending = null; resolve({ ok: false, reason: 'raw write timed out' }); try { rawStop('timeout'); } catch (e) {} }, 8000);
      rawPending = (line) => {
        clearTimeout(timer);
        rawPending = null;
        if (/^ok\s/.test(line)) {
          const m = line.split(/\s+/);
          const written = Number(m[1]);
          const verdict = String(m[2] || 'printed');
          if (written !== bytes.length) {
            resolve({ ok: false, device: true, written: written, reason: 'printer took ' + written + ' of ' + bytes.length + ' bytes' });
            return;
          }
          if (verdict === 'printed') { resolve({ ok: true, device: true, written: written }); return; }
          /* The spooler accepted the bytes but the job is still in the queue. That is only
             paper if the device says it is ready; a paused queue, an offline printer or a
             paper-out sensor all leave the job sitting there and must never read as printed. */
          rawState(printer).then((state) => {
            if (/offline|error|paused|paper|not\s*available|missing|door|jam|toner|intervention/i.test(state)) {
              resolve({ ok: false, device: true, written: written, reason: 'printer is ' + state });
            } else {
              resolve({ ok: true, device: true, written: written, queued: true, state: state });
            }
          });
          return;
        }
        resolve({ ok: false, device: true, reason: (line.replace(/^err\s*/, '') || 'raw write failed').slice(0, 160) });
      };
      try {
        rawProc.stdin.write(printer.replace(/[\t\r\n]/g, ' ') + '\t' + bytes.toString('base64') + '\n');
      } catch (e) {
        clearTimeout(timer); rawPending = null;
        resolve({ ok: false, reason: 'could not hand the bytes to the raw helper' });
      }
    });
  };

  // Ask the device how it is, through the same warm helper. Used only when a job did not
  // reach paper straight away, so the fast path pays nothing for it.
  const rawState = (printer) => new Promise((resolve) => {
    if (!rawProc || !rawWarm) return resolve('unknown');
    const timer = setTimeout(() => { rawPending = null; resolve('unknown'); }, 4000);
    rawPending = (line) => { clearTimeout(timer); rawPending = null; resolve(String(line || '').replace(/^state\s*/, '') || 'unknown'); };
    try { rawProc.stdin.write('state\t' + String(printer).replace(/[\t\r\n]/g, ' ') + '\n'); }
    catch (e) { clearTimeout(timer); rawPending = null; resolve('unknown'); }
  });

  // Two slips can arrive together (a bill and its KOT); the helper answers one job at a
  // time, so the jobs are queued rather than allowed to cross.
  let rawChain = Promise.resolve();
  const rawSendQueued = (printer, bytes) => {
    const run = rawChain.then(() => rawSend(printer, bytes), () => rawSend(printer, bytes));
    rawChain = run.then(() => {}, () => {});
    return run;
  };

  let rawPrinterCache = { name: '', at: 0 };
  const rawPrinter = async () => {
    const forced = process.env.CK_RAW_PRINTER;
    if (forced) return forced;
    if (rawPrinterCache.name && Date.now() - rawPrinterCache.at < 60000) return rawPrinterCache.name;
    try {
      const win = getWindow && getWindow();
      const list = await win.webContents.getPrintersAsync();
      const d = list.find((p) => p.isDefault) || list[0];
      rawPrinterCache = { name: d ? d.name : '', at: Date.now() };
      return rawPrinterCache.name;
    } catch (e) { return ''; }
  };

  let paperWidth = 0;
  const slipWidth = async () => {
    if (paperWidth) return paperWidth;
    try {
      const win = getWindow && getWindow();
      const dots = await win.webContents.executeJavaScript('(typeof thermalPaper==="function"?thermalPaper().dots:576)', true);
      paperWidth = Number(dots) === 384 ? 32 : 48;
    } catch (e) { paperWidth = 48; }
    return paperWidth;
  };

  // The receipt data, not the document: a raw slip is built from the job the page builds
  // its own document from, so the two cannot say different things.
  const jobFor = async (id, kind) => {
    const win = getWindow && getWindow();
    if (!win || win.isDestroyed() || !id) return null;
    const js = `(function(){try{
      var id=${JSON.stringify(String(id))}, kind=${JSON.stringify(kind === 'kot' ? 'kot' : 'bill')};
      var o=(S.orders||[]).find(function(x){return x.id===id});
      if(!o) return null;
      if(typeof billPayload!=='function') return null;
      var p=billPayload(o, kind);
      p.when=fmtD(orderSavedAt(o));
      return p;
    }catch(e){return null}})()`;
    try { return await win.webContents.executeJavaScript(js, true); } catch (e) { return null; }
  };

  const printRaw = async (job) => {
    if (!job || typeof job !== 'object') return { ok: false, reason: 'no receipt data for a raw slip' };
    const printer = await rawPrinter();
    if (!printer) return { ok: false, reason: 'no printer to write to' };
    const w = await slipWidth();
    let bytes;
    try { bytes = job.kind === 'kot' ? buildKot(job, w) : buildBill(job, w); } catch (e) { return { ok: false, reason: 'could not build the slip: ' + ((e && e.message) || e) }; }
    /* CK_RAW_DUMP is a test hook: the exact buffer handed to the spooler is kept on disk
       so the paper can be read back where the printer is a file-port test printer whose
       driver does not pass raw bytes through. It changes nothing about the print. */
    if (process.env.CK_RAW_DUMP) {
      try { fs.writeFileSync(process.env.CK_RAW_DUMP, bytes); } catch (e) { logf('raw dump failed: ' + ((e && e.message) || e)); }
    }
    const t0 = Date.now();
    const r = await rawSendQueued(printer, bytes);
    const ms = Date.now() - t0;
    logf('raw slip ' + (r.ok ? 'written' : 'failed') + ' ' + (job.kind || 'bill') + ' ' + bytes.length + ' bytes to ' + printer + ' in ' + ms + ' ms' + (r.ok ? '' : ' (' + r.reason + ')'));
    return { ok: r.ok, device: !!r.device, reason: r.reason, bytes: bytes.length, ms: ms, printer: printer, written: r.written, queued: !!r.queued, state: r.state || '', helperMs: r.helperMs };
  };

  // Warmed at startup like the receipt window, so the first bill of the day does not pay
  // for compiling the call. CK_RAW_PRINT=0 turns the raw path off entirely.
  if (process.env.CK_RAW_PRINT !== '0') setTimeout(() => { rawStart().catch(() => {}); }, 6000);

  // The receipt document arrives as markup plus the page's own print rules. Those rules
  // - the page's @media print block and the thermal block prepareThermalPrint injects -
  // hide every body child that is not #printArea, because on the page the receipt lives
  // inside #printArea. A document built from the job alone has no such wrapper, so
  // printing it hid the whole receipt and the printer got a blank page (927 bytes from
  // a 9,369-byte receipt on the runner). Wrap it the way the page itself prints it, and
  // make sure the wrapper is shown even when that thermal block is not there.
  const wrapReceipt = (html) => {
    try {
      if (!html || typeof html !== 'string') return html;
      const m = html.match(/<body([^>]*)>([\s\S]*)<\/body>/i);
      if (!m) return html;
      if (/^\s*<div[^>]+id=["']printArea["']/i.test(m[2])) return html;
      if (!m[2] || m[2].replace(/\s+/g, '').length < 20) return html;
      return html.slice(0, m.index) + '<body' + m[1] + '><div id="printArea">' + m[2] +
        '</div><style>#printArea{display:block!important}</style></body></html>';
    } catch (e) { return html; }
  };

  const printHTML = async (html) => {
    const doc = wrapReceipt(html);
    /* A document print to a device that is not there is the same lie as a raw write to one:
       Chromium hands the job to the spooler and calls it printed. Ask the device first. */
    try {
      const dev = await rawPrinter();
      if (dev) {
        const st = await rawState(dev);
        if (/offline|error|paused|paper|not\s*available|missing|door|jam|toner|intervention/i.test(st)) {
          logf('receipt document not printed: printer is ' + st);
          return { ok: false, device: true, reason: 'printer is ' + st };
        }
      }
    } catch (e) {}
    const mode = String(process.env.CK_RECEIPT_MODE || 'inner').toLowerCase();
    const net0 = receiptNetCount;
    if (loop) { try { loop.reset(); } catch (e) {} }
    let r = mode === 'file' ? await fileMode(doc) : await innerMode(doc);
    if (mode !== 'file' && !r.ok) {
      logf('inner receipt print failed (' + (r.reason || 'no reason') + '), falling back to a file load');
      const f = await fileMode(doc);
      r = Object.assign({}, f, { fallback: 'file' });
    }
    r.docLen = String(doc || '').length;
    r.net = receiptNetCount - net0;
    try { if (loop) r.loopMaxMs = Math.round(loop.max / 1e6); } catch (e) {}
    logf('print ' + (r.ok ? 'ok' : 'failed') + ' doc=' + r.docLen + ' mode=' + (r.mode || '?') + ' create=' + (r.createWindowMs || 0) + ' render=' + (r.renderMs || 0) + ' printCall=' + (r.printCallMs || 0) + ' net=' + r.net + ' loopMax=' + (r.loopMaxMs || 0));
    return r;
  };

  // The counter page prints its receipt document by POSTing it here: same origin as the
  // page it was built in (127.0.0.1:41739), so it works with no internet and needs no
  // preload bridge. main.js routes POST /ck/printdoc to this handler.
  globalThis.__ckPrintDocHandler = async (html) => {
    const t0 = Date.now();
    if (typeof html !== 'string' || !html) return { ok: false, reason: 'no receipt document' };
    if (html.length > 4000000) return { ok: false, reason: 'receipt document too large: ' + html.length };
    let id = '', kind = '';
    try {
      const win = getWindow && getWindow();
      if (win && !win.isDestroyed()) {
        const got = await win.webContents.executeJavaScript('({id:(window.__ckPrintBillId||""),kind:(window.__ckPrintKind||"")})', true);
        if (got) { id = String(got.id || ''); kind = String(got.kind || '').toLowerCase(); }
      }
    } catch (e) {}
    const key = id ? id + ':' + (kind || 'bill') : '';
    if (key && printed[key]) { logf('print doc: skipped, already printed ' + key); return { ok: true, already: true, id: id }; }
    /* A raw slip is built from the receipt data, not from the document, so the page is
       asked for the payload its own document came from. If it cannot say which bill this
       is, the document is printed instead - a bill is never lost to a missing id. */
    try {
      const job = await jobFor(id, kind || 'bill');
      if (job) {
        const raw = await printRaw(job);
        if (raw.ok) {
          if (key) markPrinted(key);
          logf('print doc raw ' + (key || '(no id)') + ' ' + raw.bytes + ' bytes in ' + raw.ms + ' ms');
          return { ok: true, printed: true, id: id, kind: kind, ms: Date.now() - t0, t: { mode: 'raw', print: raw.ms, rawBytes: raw.bytes, printer: raw.printer, helperMs: raw.helperMs } };
        }
        if (raw.device) {
          /* The raw slip was attempted and the device did not take it. Printing the same
             receipt as a document would only hide that behind the spooler's "accepted",
             so this is the answer: nothing reached the paper. */
          logf('print doc not printed for ' + (key || '(no id)') + ': ' + (raw.reason || 'the device did not take it'));
          return { ok: false, device: true, reason: raw.reason || 'the printer did not take the slip', id: id, kind: kind, ms: Date.now() - t0, t: { mode: 'raw', print: raw.ms, rawBytes: raw.bytes, printer: raw.printer } };
        }
        logf('raw slip not used for ' + (key || '(no id)') + ': ' + (raw.reason || 'unknown'));
      } else {
        logf('no receipt data for a raw slip (' + (key || 'no id') + '), printing the document');
      }
    } catch (e) { logf('raw slip attempt failed: ' + ((e && e.message) || e)); }
    const p = await printHTML(html);
    if (!p.ok) { logf('print doc failed: ' + (p.reason || 'printer failed')); return { ok: false, reason: p.reason || 'printer refused', t: p }; }
    if (key) markPrinted(key);
    logf('print doc printed ' + (key || '(no id)') + ' in ' + (Date.now() - t0) + ' ms');
    return { ok: true, printed: true, id: id, kind: kind, ms: Date.now() - t0, t: p };
  };

  // Warm the receipt window as soon as the counter is up, so the first bill after a
  // launch does not pay for creating a window and its renderer (1.9 s on the runner).
  let warmed = false;
  const warmReceiptWin = () => {
    if (warmed) return;
    warmed = true;
    try {
      const w = ensureReceiptWin();
      const blank = '<!doctype html><html><head><meta charset="utf-8"><style>@page{size:80mm auto;margin:0}html,body{margin:0;padding:0}</style></head><body></body></html>';
      w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(blank)).then(() => logf('receipt window warm at startup')).catch((e) => logf('receipt warm load failed ' + ((e && e.message) || e)));
    } catch (e) { logf('receipt warm failed ' + ((e && e.message) || e)); }
  };
  if (process.env.CK_RECEIPT_WARM !== '0') setTimeout(warmReceiptWin, 4000);
  else logf('receipt window warm-up disabled by CK_RECEIPT_WARM=0');

  // ---- shop data over the LAN -------------------------------------------------
  // The counter is authoritative for the shop while a phone is on its Wi-Fi. Every
  // read and write goes through the counter page's own state and its own save path,
  // so the LAN copy and the synced copy are the same records with the same fields.
  const pageEval = async (expr) => {
    const win = getWindow && getWindow();
    if (!win || win.isDestroyed()) throw new Error('counter page is not open');
    return win.webContents.executeJavaScript(expr, true);
  };
  const bodyOf = (req) => new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 2000000) { reject(new Error('body too large')); try { req.destroy(); } catch (e) {} } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(new Error('body is not JSON')); } });
    req.on('error', reject);
  });

  const dataRoutes = async (req, res, u) => {
    if (u.pathname === '/ck/data/orders' && req.method === 'GET') {
      const since = Number(u.searchParams.get('since') || 0) || 0;
      const limit = Math.min(Number(u.searchParams.get('limit') || 500) || 500, 2000);
      const out = await pageEval("(() => { const a = (((typeof S !== 'undefined') && S && S.orders) || []).filter(x => Number(x.updatedAt || 0) > " + since + "); a.sort((p, q) => Number(p.updatedAt || 0) - Number(q.updatedAt || 0)); return { serverNow: Date.now(), total: a.length, orders: a.slice(0, " + limit + ") }; })()");
      json(req, res, 200, Object.assign({ ok: true, shop: (opts.shop && opts.shop()) || '', since: since }, out));
      return true;
    }
    if (u.pathname === '/ck/data/order' && req.method === 'GET') {
      const id = String(u.searchParams.get('id') || '');
      if (!id) { json(req, res, 400, { ok: false, error: 'id is required' }); return true; }
      const out = await pageEval("(() => { const a = (((typeof S !== 'undefined') && S && S.orders) || []).find(x => String(x.id) === " + JSON.stringify(id) + "); return { serverNow: Date.now(), order: a || null }; })()");
      json(req, res, out.order ? 200 : 404, Object.assign({ ok: !!out.order }, out));
      return true;
    }
    if (u.pathname === '/ck/data/menu' && req.method === 'GET') {
      const out = await pageEval("(() => { const s = ((typeof S !== 'undefined') && S) || {}; const st = s.settings || {}; return { serverNow: Date.now(), shop: st.shopCode || '', menu: s.menu || [], kotConfig: st.kotConfig || st.kot || null, waiters: st.waiters || [], taxRate: (st.taxRate === undefined ? null : st.taxRate), currency: st.currency || null, charges: st.charges || null }; })()");
      json(req, res, 200, Object.assign({ ok: true, shop: (opts.shop && opts.shop()) || '' }, out));
      return true;
    }
    if (u.pathname === '/ck/data/order' && req.method === 'POST') {
      const body = await bodyOf(req);
      if (!body || !body.order || !body.order.id) { json(req, res, 400, { ok: false, error: 'order with an id is required' }); return true; }
      const payload = JSON.stringify({ order: body.order, base: body.base || null });
      const out = await pageEval("(async () => { const p = " + payload + "; const s = ((typeof S !== 'undefined') && S) || null; if (!s) return { ok: false, error: 'counter state not loaded' }; const cur = (s.orders || []).find(x => String(x.id) === String(p.order.id)) || null; if (cur && cur.deletedAt) return { ok: false, error: 'this bill was deleted on the counter' }; const next = Object.assign({}, p.order); const stamp = Math.max(Date.now(), Number(next.updatedAt || 0), Number((cur && cur.updatedAt) || 0) + 1); next.updatedAt = stamp; next.lastSavedAt = stamp; s.orders = s.orders || []; const at = s.orders.findIndex(x => String(x.id) === String(next.id)); if (at >= 0) s.orders[at] = next; else s.orders.push(next); let r; try { r = await queueOrder(next, p.base || cur || null, 'save'); } catch (e) { r = { error: (e && e.message) || String(e) }; } const stored = (s.orders || []).find(x => String(x.id) === String(next.id)) || next; return { ok: !(r && r.error), error: (r && r.error) || '', stamp: stamp, queued: !!(r && r.queued), order: stored }; })()");
      json(req, res, out && out.ok ? 200 : 409, out || { ok: false, error: 'no answer from the counter page' });
      return true;
    }
    return false;
  };

  const server = http.createServer(async (req, res) => {
    const ip = req.socket.remoteAddress;
    if (!privateIPv4(ip)) { json(req, res, 403, { ok: false, error: 'only the shop network may use this' }); return; }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsFor(req));
      res.end();
      return;
    }
    const u = new URL(req.url, 'http://' + (req.headers.host || 'counter'));
    if (u.pathname.indexOf('/ck/data/') === 0) {
      try {
        const done = await dataRoutes(req, res, u);
        if (!done) json(req, res, 404, { ok: false, error: 'no such endpoint' });
      } catch (e) {
        json(req, res, 500, { ok: false, error: (e && e.message) || String(e) });
      }
      return;
    }
    if (req.method === 'GET' && u.pathname === '/ck/ping') {
      json(req, res, 200, { ok: true, service: 'chai-katha-counter', version: app.getVersion(), shop: (opts.shop && opts.shop()) || '', port: LAN_PORT });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/ck/printed') {
      const id = u.searchParams.get('id') || '';
      json(req, res, 200, { ok: true, id: id, printed: !!printed[id] });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/ck/print') {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 200000) { try { req.destroy(); } catch (e) {} } });
      req.on('end', async () => {
        let msg = {};
        try { msg = JSON.parse(body || '{}'); } catch (e) { json(req, res, 400, { ok: false, error: 'bad json' }); return; }
        const id = String(msg.id || '').trim();
        const kind = msg.kind === 'kot' ? 'kot' : 'bill';
        if (!id) { json(req, res, 400, { ok: false, error: 'id is required' }); return; }
        if (printed[id + ':' + kind]) { json(req, res, 200, { ok: true, printed: false, already: true, id: id, kind: kind }); return; }
        const t0 = Date.now();
        const r = await receiptFor(id, kind);
        if (r.error) { json(req, res, 200, { ok: false, error: r.error, id: id }); return; }
        const tReceipt = Date.now() - t0;
        const raw = await printRaw(r.job);
        if (raw.ok) {
          markPrinted(id + ':' + kind);
          const tr = { receipt: tReceipt, print: raw.ms, mode: 'raw', rawBytes: raw.bytes, printer: raw.printer, helperMs: raw.helperMs };
          json(req, res, 200, { ok: true, printed: true, already: false, id: id, kind: kind, ms: Date.now() - t0, t: tr });
          return;
        }
        if (raw.device) {
          logf('lan print not printed for ' + id + ':' + kind + ': ' + (raw.reason || 'the device did not take it'));
          json(req, res, 200, { ok: false, printed: false, device: true, error: raw.reason || 'the printer did not take the slip', id: id, kind: kind, ms: Date.now() - t0, t: { receipt: tReceipt, print: raw.ms, mode: 'raw', rawBytes: raw.bytes, printer: raw.printer } });
          return;
        }
        logf('raw slip not used for ' + id + ':' + kind + ': ' + (raw.reason || 'unknown') + ' - printing the document instead');
        const p = await printHTML(r.html);
        const t = { receipt: tReceipt, print: p.ms, mode: p.mode || '', fallback: p.fallback || '', rawTried: raw.reason || '', docLen: p.docLen, createWindowMs: p.createWindowMs, renderMs: p.renderMs, printCallMs: p.printCallMs, net: p.net, loopMaxMs: p.loopMaxMs };
        if (!p.ok) { json(req, res, 200, { ok: false, error: p.reason || 'printer refused', id: id, ms: Date.now() - t0, t: t }); return; }
        markPrinted(id + ':' + kind);
        json(req, res, 200, { ok: true, printed: true, already: false, id: id, kind: kind, ms: Date.now() - t0, t: t });
      });
      return;
    }
    json(req, res, 404, { ok: false, error: 'no such endpoint' });
  });

  // The same marker has to guard the internet path, not only LAN requests: a bill
  // printed from a phone over Wi-Fi must not print again when it arrives by sync.
  // The page tells us which bill it is printing by setting window.__ckPrintBillId
  // (and optionally window.__ckPrintKind) before it calls window.print().
  try {
    const electron = require('electron');
    // The WebContents class is not exported at the top level; the prototype of a real
    // instance is the class prototype, so patch there and every window is covered.
    let WC = null;
    try { const w = getWindow && getWindow(); if (w && w.webContents) WC = Object.getPrototypeOf(w.webContents); } catch (e) {}
    if (WC && !WC.__ckPrintGated) {
      WC.__ckPrintGated = true;
      const origPrint = WC.print;
      WC.print = function (options, callback) {
        const wc = this;
        const cb = typeof callback === 'function' ? callback : () => {};
        const proceed = () => { try { return origPrint.call(wc, options, cb); } catch (e) { logf('print gate: printer call failed ' + ((e && e.message) || e)); try { cb(false, 'print failed'); } catch (e2) {} } };
        const isMain = (() => { try { return wc === (getWindow() && getWindow().webContents); } catch (e) { return false; } })();
        if (!isMain) return proceed();
        // Read the id and kind from the page itself, then decide. The print waits for this.
        Promise.resolve().then(async () => {
          let id = '', kind = '';
          try {
            const got = await wc.executeJavaScript('({id:(window.__ckPrintBillId||""),kind:(window.__ckPrintKind||"")})', true);
            if (got) { id = String(got.id || ''); kind = String(got.kind || '').toLowerCase(); }
          } catch (e) {}
          const key = id ? id + ':' + (kind || 'bill') : '';
          const guard = process.env.CK_REQUIRE_PRINT_ID !== '0';
          const go = (why, targetId, targetKind) => {
            const pid = String(targetId || '');
            const pkind = String(targetKind || kind || '').toLowerCase();
            const pkey = pid ? pid + ':' + (pkind || 'bill') : key;
            logf('print gate: allowing ' + (pkey || '(no id)') + (why ? ' - ' + why : ''));
            const fallback = () => {
              const wrapped = (ok, reason) => { if (ok && pkey && pkind !== 'qr' && pkind !== 'test') markPrinted(pkey); try { cb(ok, reason); } catch (e) {} };
              try { return origPrint.call(wc, options, wrapped); }
              catch (e) { logf('print gate: printer call failed ' + ((e && e.message) || e)); try { cb(false, 'print failed'); } catch (e2) {} }
            };
            // window.print() is the only page-facing print API. Turn its bill/KOT
            // request into ESC/POS here; Chromium's document print is only a fallback
            // when raw printing cannot be completed.
            if ((pkind === 'bill' || pkind === 'kot') && pid) {
              Promise.resolve().then(async () => {
                try {
                  const job = await jobFor(pid, pkind);
                  if (job) {
                    job.kind = pkind;
                    const raw = await printRaw(job);
                    if (raw.ok) { markPrinted(pkey); logf('window.print raw ' + pkey + ' ' + raw.bytes + ' bytes in ' + raw.ms + ' ms'); try { cb(true); } catch (e) {} return; }
                    if (raw.device) { logf('window.print not printed for ' + pkey + ': ' + (raw.reason || 'the device did not take it')); try { cb(false, raw.reason || 'the printer did not take the slip'); } catch (e) {} return; }
                    logf('window.print raw unavailable for ' + pkey + ': ' + (raw.reason || 'unknown') + '; using document fallback');
                  } else { logf('window.print has no receipt data for ' + pkey + '; using document fallback'); }
                } catch (e) { logf('window.print raw attempt failed for ' + pkey + ': ' + ((e && e.message) || e)); }
                fallback();
              });
              return;
            }
            return fallback();
          };
          const refuse = (why) => { logf('print gate: refused ' + (key || '(no id)') + ' - ' + why); try { cb(false, why); } catch (e) {} };
          if (!guard) return go('guard off');
          // QR sheets and test prints never touch the bill marker.
          if (kind === 'qr' || kind === 'test') return go('kind ' + kind);
          if (kind === 'bill' || kind === 'kot') {
            if (key && printed[key]) { logf('print gate: skipped, already printed ' + key); try { cb(true); } catch (e) {} return; }
            if (id) return go('', id, kind || 'bill');
            // The counter's own Print bill (table bill, cart bar) builds its payload without
            // order ids, so the page sets no id there. Ask the page which bill is on screen
            // before deciding: refusing it means the counter prints nothing at all.
            let derived = '';
            try {
              const ids = await wc.executeJavaScript("(function(){try{var S=window.S||{};if(S.view==='bill'&&S.editOrderId)return [String(S.editOrderId)];if(S.view==='tablebill'&&S.billTable)return (S.orders||[]).filter(function(o){return o.type==='table'&&String(o.ref)===String(S.billTable)&&o.status!=='billed'}).map(function(o){return String(o.id)});if(S.lastSavedId)return [String(S.lastSavedId)];return []}catch(e){return []}})()", true);
              if (Array.isArray(ids) && ids.length) derived = String(ids[ids.length - 1]);
            } catch (e) {}
            if (derived) {
              const dkey = derived + ':' + (kind || 'bill');
              if (printed[dkey]) { logf('print gate: skipped, already printed ' + dkey + ' (id read from the counter screen)'); try { cb(true); } catch (e) {} return; }
              return go('id read from the counter screen: ' + dkey, derived, kind || 'bill');
            }
            if (kind === 'kot') return go('an unidentified KOT is better printed than stopped');
            return go('no id on the counter screen - printing rather than losing the bill');
          }
          if (kind === 'report') return go('kind report');
          if (!kind) {
            let derived = '';
            try {
              const ids = await wc.executeJavaScript("(function(){try{var S=window.S||{};if(S.view==='bill'&&S.editOrderId)return [String(S.editOrderId)];if(S.view==='tablebill'&&S.billTable)return (S.orders||[]).filter(function(o){return o.type==='table'&&String(o.ref)===String(S.billTable)&&o.status!=='billed'}).map(function(o){return String(o.id)});if(S.lastSavedId)return [String(S.lastSavedId)];return []}catch(e){return []}})()", true);
              if (Array.isArray(ids) && ids.length) derived = String(ids[ids.length - 1]);
            } catch (e) {}
            if (derived) {
              const dkey = derived + ':bill';
              if (printed[dkey]) { logf('print gate: skipped, already printed ' + dkey + ' (id read from the counter screen)'); try { cb(true); } catch (e) {} return; }
              return go('no kind, id read from the counter screen: ' + dkey, derived, 'bill');
            }
            return refuse('no kind and no id');
          }
          return refuse('unknown kind ' + kind);
        });
      };
      logf('print gate installed on the WebContents prototype');
    } else {
      logf('print gate NOT installed (no WebContents prototype)');
    }
    const { ipcMain } = require('electron');
    ipcMain.removeHandler('pos:print');
    ipcMain.handle('pos:print', async (event) => {
      const win = getWindow && getWindow();
      if (!win || win.isDestroyed() || event.sender !== win.webContents) return { ok: false, reason: 'not allowed' };
      let id = '', kind = 'bill';
      try {
        const got = await win.webContents.executeJavaScript('({id:(window.__ckPrintBillId||""),kind:(window.__ckPrintKind||"bill")})', true);
        if (got && got.id) { id = String(got.id); kind = got.kind === 'kot' ? 'kot' : 'bill'; }
      } catch (e) {}
      currentPrintId = id ? (id + ':' + kind) : '';
      if (id && printed[id + ':' + kind]) { logf('skip print, already printed: ' + id + ' ' + kind); currentPrintId = ''; return { ok: true, already: true, id: id }; }
      const base = { printBackground: true, preferCSSPageSize: true };
      const result = await new Promise((resolve) => {
        event.sender.print(Object.assign({}, base, { silent: true, deviceName: '' }), (ok, reason) => {
          resolve(ok ? { ok: true } : { ok: false, reason: reason || 'printer refused the job' });
        });
      });
      currentPrintId = '';
      if (result.ok && id) markPrinted(id + ':' + kind);
      return result;
    });
    logf('print path deduped against the printed marker');
  } catch (e) { logf('could not hook the print path: ' + ((e && e.message) || e)); }

  server.on('error', (e) => logf('listener error ' + ((e && e.message) || e)));
  server.listen(LAN_PORT, '0.0.0.0', () => {
    const addrs = [];
    const nets = os.networkInterfaces();
    for (const k of Object.keys(nets)) for (const n of nets[k] || []) if (n.family === 'IPv4' && !n.internal) addrs.push(n.address);
    logf('listening on 0.0.0.0:' + LAN_PORT + ' (lan addresses: ' + (addrs.join(', ') || 'none yet') + ')');
    try {
      const { Bonjour } = require('bonjour-service');
      const bonjour = new Bonjour();
      const name = 'Chai Katha Counter ' + (opts.shop && opts.shop() ? opts.shop() : app.getVersion());
      bonjour.publish({ name: name, type: 'chaikatha', port: LAN_PORT, txt: { shop: (opts.shop && opts.shop()) || '', version: app.getVersion(), path: '/ck/print' } });
      logf('advertising ' + SERVICE + ' as "' + name + '" on port ' + LAN_PORT);
    } catch (e) { logf('mDNS not advertised: ' + ((e && e.message) || e)); }
  });
  return { port: LAN_PORT, printed, markPrinted };
}

module.exports = { start, LAN_PORT, SERVICE };
