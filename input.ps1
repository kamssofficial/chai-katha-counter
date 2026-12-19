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
      'sleep' { Start-Sleep -Milliseconds ([int]$c.ms) }
      'quit'  { Write-Output ('ok ' + $id); exit 0 }
      default { Write-Output ('unknown ' + $id + ' ' + $c.op); continue }
    }
    Write-Output ('ok ' + $id)
  } catch {
    Write-Output ('err ' + $id + ' ' + $_.Exception.Message)
  }
}
