# Real input for the recording: the pointer moves and clicks like a hand, keys are typed at
# the OS level. One JSON command per line on stdin; one "ok" per line on stdout.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class CKInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  public struct POINT { public int X; public int Y; }
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint f);
  public const uint LEFTDOWN = 0x0002, LEFTUP = 0x0004, WHEEL = 0x0800;
}
"@
function Move-Hand([int]$x, [int]$y, [int]$ms) {
  $p = New-Object CKInput+POINT
  [void][CKInput]::GetCursorPos([ref]$p)
  $steps = [Math]::Max(8, [int]($ms / 12))
  for ($i = 1; $i -le $steps; $i++) {
    $t = $i / $steps
    # ease in-out so it does not look like a machine sliding
    $e = $t * $t * (3 - 2 * $t)
    $nx = [int]($p.X + ($x - $p.X) * $e)
    $ny = [int]($p.Y + ($y - $p.Y) * $e)
    [void][CKInput]::SetCursorPos($nx, $ny)
    Start-Sleep -Milliseconds 12
  }
  [void][CKInput]::SetCursorPos($x, $y)
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim() -eq '') { continue }
  try {
    $c = $line | ConvertFrom-Json
    $id = if ($null -ne $c.id) { [string]$c.id } else { '' }
    switch ($c.op) {
      'move'  { Move-Hand ([int]$c.x) ([int]$c.y) ([int]($c.ms)) }
      'click' {
        if ($null -ne $c.x) { Move-Hand ([int]$c.x) ([int]$c.y) ([int]($c.ms)) }
        [CKInput]::mouse_event([CKInput]::LEFTDOWN, 0, 0, 0, [IntPtr]::Zero)
        Start-Sleep -Milliseconds 60
        [CKInput]::mouse_event([CKInput]::LEFTUP, 0, 0, 0, [IntPtr]::Zero)
      }
      'type'  { [System.Windows.Forms.SendKeys]::SendWait($c.text) }
      'key'   { [System.Windows.Forms.SendKeys]::SendWait($c.keys) }
      'pos' {
        $p = New-Object CKInput+POINT
        [void][CKInput]::GetCursorPos([ref]$p)
        Write-Output ('ok ' + $id + ' ' + $p.X + ' ' + $p.Y)
        continue
      }
      'focus' {
        $h = [IntPtr][long]$c.hwnd
        [void][CKInput]::ShowWindow($h, 9)
        [void][CKInput]::BringWindowToTop($h)
        [void][CKInput]::SetForegroundWindow($h)
        Start-Sleep -Milliseconds 250
        $fg = [CKInput]::GetForegroundWindow()
        Write-Output ('ok ' + $id + ' fg=' + $fg.ToInt64())
        continue
      }
      'wrect' {
        $h = [IntPtr][long]$c.hwnd
        $r = New-Object CKInput+RECT
        [void][CKInput]::GetWindowRect($h, [ref]$r)
        $fg = [CKInput]::GetForegroundWindow()
        Write-Output ('ok ' + $id + ' ' + $r.Left + ' ' + $r.Top + ' ' + $r.Right + ' ' + $r.Bottom + ' fg=' + $fg.ToInt64())
        continue
      }
      'wins' {
        $res = New-Object System.Collections.ArrayList
        $cb = [CKInput+EnumProc]{
          param($h, $l)
          try {
            if ([CKInput]::IsWindowVisible($h)) {
              $sb = New-Object System.Text.StringBuilder 256
              [void][CKInput]::GetWindowText($h, $sb, 256)
              $t = $sb.ToString()
              if ($t) {
                $cn = New-Object System.Text.StringBuilder 128
                [void][CKInput]::GetClassName($h, $cn, 128)
                $r = New-Object CKInput+RECT
                [void][CKInput]::GetWindowRect($h, [ref]$r)
                [void]$res.Add(($h.ToInt64()).ToString() + '|' + $t.Substring(0, [Math]::Min(36, $t.Length)) + '|' + $cn.ToString() + '|' + $r.Left + ',' + $r.Top + ',' + $r.Right + ',' + $r.Bottom)
              }
            }
          } catch {}
          return $true
        }
        [void][CKInput]::EnumWindows($cb, [IntPtr]::Zero)
        Write-Output ('ok ' + $id + ' ' + (($res | Select-Object -First 12) -join ' ;; '))
        continue
      }
      'client' {
        $h = [IntPtr][long]$c.hwnd
        $p = New-Object CKInput+POINT
        $p.X = 0; $p.Y = 0
        [void][CKInput]::ClientToScreen($h, [ref]$p)
        $r = New-Object CKInput+RECT
        [void][CKInput]::GetClientRect($h, [ref]$r)
        Write-Output ('ok ' + $id + ' ' + $p.X + ' ' + $p.Y + ' ' + $r.Right + ' ' + $r.Bottom)
        continue
      }
      'maximize' {
        $h = [IntPtr][long]$c.hwnd
        [void][CKInput]::ShowWindow($h, 3)
        [void][CKInput]::SetForegroundWindow($h)
        Start-Sleep -Milliseconds 400
        Write-Output ('ok ' + $id)
        continue
      }
      'hit' {
        $p = New-Object CKInput+POINT
        $p.X = [int]$c.x; $p.Y = [int]$c.y
        $h = [CKInput]::WindowFromPoint($p)
        $root = [CKInput]::GetAncestor($h, 2)
        $fg = [CKInput]::GetForegroundWindow()
        Write-Output ('ok ' + $id + ' ' + $h.ToInt64() + ' root=' + $root.ToInt64() + ' fg=' + $fg.ToInt64())
        continue
      }
      'block' {
        $exe = [string]$c.exe
        $name = 'ck-block-out'
        & netsh advfirewall firewall delete rule name="$name" 2>&1 | Out-Null
        & netsh advfirewall firewall add rule name="$name" dir=out program="$exe" action=block enable=yes profile=any 2>&1 | Out-Null
        $o = (& netsh advfirewall firewall show rule name="$name" 2>&1 | Out-String) -replace "`r?`n", ' '
        Write-Output ('ok ' + $id + ' ' + $o.Substring(0, [Math]::Min(160, $o.Length)))
        continue
      }
      'printers' {
        $names = @()
        try { $names = (Get-Printer -ErrorAction Stop | ForEach-Object { $_.Name + '/' + $_.DriverName + '/' + $_.PortName }) } catch { $names = @('none: ' + $_.Exception.Message) }
        $s2 = ($names -join ' ; ')
        Write-Output ('ok ' + $id + ' ' + $s2.Substring(0, [Math]::Min(300, $s2.Length)))
        continue
      }
      'sleep' { Start-Sleep -Milliseconds ([int]$c.ms) }
      'quit'  { Write-Output ('ok ' + $id); exit 0 }
      default { Write-Output ('unknown ' + $id + ' ' + $c.op); continue }
    }
    Write-Output ('ok ' + $id)
  } catch {
    Write-Output ('err ' + $id + ' ' + $_.Exception.Message)
  }
}
