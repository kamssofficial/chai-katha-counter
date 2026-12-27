# Checks the LAN routes the phones use, on a real Windows install.
#
# Nothing here writes shop data: ping, the refusal an unpaired caller must get, pairing with the
# counter's own code (read from the profile folder the app just wrote), and a KOT for a bill id
# that does not exist, which must be refused by the route rather than by a 404. The paper is
# exercised by offline-verify.mjs, not here.
$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:41740'

function Wait-Ping {
  for ($i = 0; $i -lt 45; $i++) {
    try { $r = Invoke-RestMethod -Uri "$base/ck/ping" -TimeoutSec 3; if ($r.ok) { return $r } } catch { }
    Start-Sleep -Seconds 2
  }
  return $null
}

# PowerShell 7 only: -SkipHttpErrorCheck returns the 401 instead of throwing, so the expected
# refusals can be asserted rather than caught.
function Status-Of([string]$uri, [string]$method, [string]$body, [hashtable]$headers) {
  $p = @{ Uri = $uri; Method = $method; TimeoutSec = 15; SkipHttpErrorCheck = $true }
  if ($body) { $p.Body = $body; $p.ContentType = 'application/json' }
  if ($headers) { $p.Headers = $headers }
  $r = Invoke-WebRequest @p
  return @{ code = [int]$r.StatusCode; body = [string]$r.Content }
}

# Nothing in this check may reach the shop's backend. The workflow creates this rule before any
# step launches the app; if it is missing, the check refuses to run rather than start the counter
# online.
$block = Get-NetFirewallRule -DisplayName 'ck-proof-block' -ErrorAction SilentlyContinue
if (-not $block) { throw 'the outbound block ck-proof-block is not in place; refusing to launch the app' }
Write-Host ('outbound block in place: ' + $block.DisplayName + ' ' + $block.Enabled)

$ping = Wait-Ping
$started = $false
if (-not $ping) {
  if (-not $env:CK_EXE) { throw 'nothing answered on 41740 and CK_EXE is not set' }
  Write-Host ("starting " + $env:CK_EXE)
  Start-Process -FilePath $env:CK_EXE | Out-Null
  $started = $true
  $ping = Wait-Ping
}
if (-not $ping) { throw 'the LAN endpoint on 41740 never answered' }
Write-Host ('ping: ' + ($ping | ConvertTo-Json -Compress))

$fail = @()
if (-not $ping.ok) { $fail += 'ping.ok' }
if ($ping.shop -ne 'chai-katha') { $fail += ('shop=' + $ping.shop) }
if ($ping.ver -ne '1.0.55') { $fail += ('ver=' + $ping.ver) }
if (-not $ping.page) { $fail += 'page build missing' }
if ($ping.pairCode -or $ping.code) { $fail += 'the pairing code is being served over the LAN' }

# an unpaired caller must get nothing
$unpaired = Status-Of "$base/ck/data/orders?since=0" 'GET' '' $null
Write-Host ('unpaired orders: ' + $unpaired.code + ' ' + $unpaired.body)
if ($unpaired.code -ne 401) { $fail += ('unpaired orders answered ' + $unpaired.code) }
if ($unpaired.body -match '"orders"') { $fail += 'unpaired caller was given orders' }

# pairing with a wrong code must issue nothing
$wrong = Status-Of "$base/ck/pair" 'POST' '{"code":"000000"}' $null
Write-Host ('wrong code: ' + $wrong.code)
if ($wrong.code -ne 401) { $fail += ('wrong pairing code answered ' + $wrong.code) }
if ($wrong.body -match 'token') { $fail += 'a wrong code was given a token' }

# pairing with the counter's own code
$codeFile = Join-Path $env:APPDATA 'Chai Katha Counter\ck-lan-paircode.txt'
if (-not (Test-Path $codeFile)) { $fail += ('no pairing code file at ' + $codeFile) }
else {
  $code = (Get-Content $codeFile -Raw).Trim()
  $pair = Status-Of "$base/ck/pair" 'POST' ("{""code"":""" + $code + """}") $null
  Write-Host ('pair with the counter code: ' + $pair.code)
  if ($pair.code -ne 200) { $fail += ('pairing with the counter code answered ' + $pair.code) }
  $tok = ''
  try { $tok = ($pair.body | ConvertFrom-Json).token } catch { }
  if (-not $tok) { $fail += 'pairing returned no token' }
  if ($tok) {
    $h = @{ 'x-ck-token' = $tok }
    $paired = Status-Of "$base/ck/data/orders?since=0" 'GET' '' $h
    Write-Host ('paired orders: ' + $paired.code)
    if ($paired.code -ne 200) { $fail += ('paired orders answered ' + $paired.code) }
    $kot = Status-Of "$base/ck/kot" 'POST' '{"id":"route-check-no-such-bill","job":{"kind":"kot","items":[{"id":"x","name":"x","qty":1}]}}' $h
    Write-Host ('kot for a bill that is not there: ' + $kot.code + ' ' + $kot.body)
    if ($kot.code -ne 200) { $fail += ('kot answered ' + $kot.code) }
    if ($kot.body -notmatch 'not found') { $fail += ('kot did not refuse the bill: ' + $kot.body) }
  }
}

# five wrong codes lock pairing, and the counter rotates to a new code
$lockFile = Join-Path $env:APPDATA 'Chai Katha Counter\ck-lan-paircode.txt'
$before = ''
if (Test-Path $lockFile) { $before = (Get-Content $lockFile -Raw).Trim() }
for ($i = 0; $i -lt 5; $i++) {
  $r = Status-Of "$base/ck/pair" 'POST' '{"code":"000000"}' $null
  if ($r.code -ne 401 -and $r.code -ne 429) { $fail += ('wrong code attempt ' + ($i + 1) + ' answered ' + $r.code) }
}
$locked = Status-Of "$base/ck/pair" 'POST' '{"code":"000000"}' $null
Write-Host ('after five wrong codes: ' + $locked.code + ' ' + $locked.body)
if ($locked.code -ne 429) { $fail += ('five wrong codes did not lock pairing (got ' + $locked.code + ')') }
$after = ''
if (Test-Path $lockFile) { $after = (Get-Content $lockFile -Raw).Trim() }
if ($before -and $after -and $before -eq $after) { $fail += 'the pairing code did not rotate after the lockout' }
Write-Host ('code before ' + $before + ' after ' + $after)

# the preflight a page on the public site sends when it carries a token
try {
  $req = [System.Net.HttpWebRequest]::Create("$base/ck/data/order")
  $req.Method = 'OPTIONS'
  $req.Headers.Add('Origin', 'https://chaikathaapp.kamss.in')
  $req.Headers.Add('Access-Control-Request-Method', 'POST')
  $req.Headers.Add('Access-Control-Request-Headers', 'content-type, x-ck-token')
  $res = $req.GetResponse()
  $allow = $res.Headers['Access-Control-Allow-Headers']
  $pna = $res.Headers['Access-Control-Allow-Private-Network']
  Write-Host ("preflight allow-headers: " + $allow + " · private-network: " + $pna)
  if (-not ($allow -match 'x-ck-token')) { $fail += 'preflight does not allow x-ck-token' }
  if ($pna -ne 'true') { $fail += 'preflight does not allow the private network call' }
  $res.Close()
} catch { $fail += ('preflight threw ' + $_.Exception.Message) }

if ($started) {
  Get-Process -Name 'Chai Katha Counter' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
}

if ($fail.Count -gt 0) { throw ('LAN route checks failed: ' + ($fail -join '; ')) }
Write-Host 'LAN route checks passed'
