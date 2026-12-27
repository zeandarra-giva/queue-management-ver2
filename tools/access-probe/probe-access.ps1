# Scope QM: can this laptop write an Access database with nothing installed?
#
# Step 1 of the Access mirror plan (Option B: the event log stays the record; Access is a
# live copy for reports). Run it on the WORK laptop, not the Mac: double-click
# probe-access.bat. It checks, in both 64-bit and 32-bit PowerShell:
#   - which Access drivers Windows can see (ACE 16/12, Jet 4.0) and the Office install type
#   - creating a test database, a table keyed like the event log, 200 inserts, a duplicate
#     insert (must be refused: that is what makes the mirror safe to retry), and a read back
# It writes only a throwaway test file in a temp folder (and, with -ShareDir, in a new
# subfolder of that folder), and deletes it afterwards. It changes no settings, installs
# nothing and needs no admin. The report hides your user and computer names.
#
#   probe-access.bat                         test the laptop's temp folder only
#   probe-access.bat -ShareDir "<team folder>\data"   also test speed and locking on the share
#
# PowerShell 5.1: no ?:, no ??, no newer cmdlets.
param(
  [string]$ShareDir = '',
  [switch]$Child
)
$ErrorActionPreference = 'Stop'
$lines = New-Object System.Collections.Generic.List[string]
$results = New-Object System.Collections.Generic.List[string]
$bits = if ([Environment]::Is64BitProcess) { '64' } else { '32' }

function Hide([string]$s) {
  if (-not $s) { return $s }
  foreach ($v in @($env:TEMP, $env:USERPROFILE, $env:USERNAME, $env:COMPUTERNAME, $env:USERDOMAIN)) {
    if ($v -and $v.Length -gt 2) { $s = $s.Replace($v, '<hidden>') }
  }
  return $s
}
function Say([string]$s) { $lines.Add((Hide $s)) | Out-Null; if (-not $Child) { Write-Host (Hide $s) } }

Say ''
Say "=== $bits-bit PowerShell $($PSVersionTable.PSVersion) (64-bit Windows: $([Environment]::Is64BitOperatingSystem)) ==="

# ---- Office: install type and whether the Access app is there (registry reads only) ----
if (-not $Child) {
  $c2r = 'HKLM:\SOFTWARE\Microsoft\Office\ClickToRun\Configuration'
  if (Test-Path $c2r) {
    $cfg = Get-ItemProperty $c2r
    Say "Office: Click-to-Run (Microsoft 365 style), $($cfg.Platform), version $($cfg.VersionToReport), products: $($cfg.ProductReleaseIds)"
  } else { Say 'Office: no Click-to-Run install found (a standard MSI Office install, or no Office)' }
  $acc = @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\MSACCESS.EXE', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\MSACCESS.EXE') | Where-Object { Test-Path $_ }
  if ($acc) { Say 'Access app: installed' } else { Say 'Access app: not installed (fine: the mirror only needs a driver, and anyone with Access can open the file)' }
}

# ---- Drivers this bitness can see ----
$seen = @()
try {
  Add-Type -AssemblyName System.Data
  $rows = (New-Object System.Data.OleDb.OleDbEnumerator).GetElements()
  $seen = @($rows | ForEach-Object { $_.SOURCES_NAME } | Where-Object { $_ -match 'ACE|Jet' } | Sort-Object -Unique)
  if ($seen.Count) { Say ("Drivers: " + ($seen -join ', ')) } else { Say 'Drivers: none of ACE or Jet' }
} catch { Say "Drivers: could not list them ($($_.Exception.Message))" }

# ---- Try each driver: create, insert, refuse a duplicate, read back ----
function Try-Driver([string]$provider, [string]$ext, [string]$engine, [string]$dir, [string]$where) {
  $f = Join-Path $dir ("scope-probe-" + [guid]::NewGuid().ToString('N').Substring(0, 8) + $ext)
  $cs = "Provider=$provider;Data Source=$f;$engine"
  $conn = $null; $cat = $null
  try {
    $cat = New-Object -ComObject ADOX.Catalog
    [void]$cat.Create($cs)
    try { $cat.ActiveConnection.Close() } catch {}
    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($cat); $cat = $null

    $conn = New-Object System.Data.OleDb.OleDbConnection ("Provider=$provider;Data Source=$f")
    $conn.Open()
    $lock = [IO.File]::Exists([IO.Path]::ChangeExtension($f, $(if ($ext -eq '.mdb') { '.ldb' } else { '.laccdb' })))
    $cmd = $conn.CreateCommand()
    $cmd.CommandText = 'CREATE TABLE ProbeEvents (Seq TEXT(64) CONSTRAINT pkSeq PRIMARY KEY, AtMs DOUBLE, ByUser TEXT(32), EvType TEXT(40), Body MEMO)'
    [void]$cmd.ExecuteNonQuery()

    $ins = $conn.CreateCommand()
    $ins.CommandText = 'INSERT INTO ProbeEvents (Seq, AtMs, ByUser, EvType, Body) VALUES (?, ?, ?, ?, ?)'
    foreach ($n in 'p1', 'p2', 'p3', 'p4', 'p5') { [void]$ins.Parameters.Add($n, [System.Data.OleDb.OleDbType]::VarWChar) }
    $ins.Parameters[1].OleDbType = [System.Data.OleDb.OleDbType]::Double
    $ins.Parameters[4].OleDbType = [System.Data.OleDb.OleDbType]::LongVarWChar
    $sw = [Diagnostics.Stopwatch]::StartNew()
    for ($i = 1; $i -le 200; $i++) {
      $ins.Parameters[0].Value = "probe-$i"
      $ins.Parameters[1].Value = [double]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
      $ins.Parameters[2].Value = 'XX00000'
      $ins.Parameters[3].Value = 'ticketTag'
      $ins.Parameters[4].Value = '{"type":"ticketTag","n":"INC0000000","tag":"Working on it","note":"' + ('x' * 300) + '"}'
      [void]$ins.ExecuteNonQuery()
    }
    $sw.Stop()

    $dupRefused = $false
    $ins.Parameters[0].Value = 'probe-1'
    try { [void]$ins.ExecuteNonQuery() } catch { $dupRefused = $true }

    $q = $conn.CreateCommand(); $q.CommandText = 'SELECT COUNT(*) FROM ProbeEvents'
    $count = [int]$q.ExecuteScalar()
    $ms = [math]::Round($sw.Elapsed.TotalMilliseconds / 200, 1)
    $ok = ($count -eq 200) -and $dupRefused
    Say ("  {0,-26} {1,-6} {2}: {3}. 200 inserts, {4} ms each; duplicate refused: {5}; rows read back: {6}; lock file: {7}" -f $provider, $ext, $where, $(if ($ok) { 'WORKS' } else { 'PARTLY' }), $ms, $dupRefused, $count, $lock)
    $results.Add("RESULT|$bits|$provider|$ext|$where|$ok|$ms") | Out-Null
  } catch {
    $msg = $_.Exception.Message -replace '\s+', ' '
    Say ("  {0,-26} {1,-6} {2}: no. {3}" -f $provider, $ext, $where, $msg)
    $results.Add("RESULT|$bits|$provider|$ext|$where|False|") | Out-Null
  } finally {
    if ($conn) { try { $conn.Close(); $conn.Dispose() } catch {} }
    if ($cat) { try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($cat) } catch {} }
    [GC]::Collect(); [GC]::WaitForPendingFinalizers()
    foreach ($x in @($f, [IO.Path]::ChangeExtension($f, '.ldb'), [IO.Path]::ChangeExtension($f, '.laccdb'))) { if (Test-Path $x) { Remove-Item $x -Force -ErrorAction SilentlyContinue } }
  }
}

$targets = @(@{ dir = $env:TEMP; where = 'temp folder' })
$shareSub = $null
if ($ShareDir) {
  if (Test-Path $ShareDir) {
    $shareSub = Join-Path $ShareDir ('scope-probe-' + [guid]::NewGuid().ToString('N').Substring(0, 6))
    New-Item -ItemType Directory -Path $shareSub | Out-Null
    $targets += @{ dir = $shareSub; where = 'share' }
  } else { Say "Share: can't reach the folder given with -ShareDir" }
}
Say 'Tests:'
foreach ($t in $targets) {
  Try-Driver 'Microsoft.ACE.OLEDB.16.0' '.accdb' '' $t.dir $t.where
  Try-Driver 'Microsoft.ACE.OLEDB.12.0' '.accdb' '' $t.dir $t.where
  Try-Driver 'Microsoft.Jet.OLEDB.4.0' '.mdb' 'Jet OLEDB:Engine Type=5' $t.dir $t.where
}
if ($shareSub -and (Test-Path $shareSub)) { Remove-Item $shareSub -Recurse -Force -ErrorAction SilentlyContinue }

if ($Child) { $lines | Write-Output; $results | Write-Output; return }

# ---- The other bitness: run this same script there and fold its report in ----
$other = $null
if ([Environment]::Is64BitOperatingSystem) {
  if ([Environment]::Is64BitProcess) { $other = Join-Path $env:WINDIR 'SysWOW64\WindowsPowerShell\v1.0\powershell.exe' }
  else { $other = Join-Path $env:WINDIR 'Sysnative\WindowsPowerShell\v1.0\powershell.exe' }
}
if ($other -and (Test-Path $other)) {
  $args2 = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath, '-Child')
  if ($ShareDir) { $args2 += @('-ShareDir', $ShareDir) }
  $out = & $other @args2 2>&1 | ForEach-Object { "$_" }
  foreach ($l in $out) {
    if ($l -like 'RESULT|*') { $results.Add($l) | Out-Null } else { $lines.Add((Hide $l)) | Out-Null; Write-Host (Hide $l) }
  }
}

# ---- Verdict ----
$works = @($results | Where-Object { ($_ -split '\|')[5] -eq 'True' } | ForEach-Object { $p = $_ -split '\|'; [pscustomobject]@{ bits = $p[1]; provider = $p[2]; ext = $p[3]; where = $p[4]; ms = $p[6] } })
$pick = $works | Where-Object { $_.where -eq 'temp folder' } | Sort-Object @{ e = { if ($_.bits -eq '64') { 0 } else { 1 } } }, @{ e = { if ($_.provider -like '*ACE*') { 0 } else { 1 } } } | Select-Object -First 1
Say ''
Say '=== Verdict ==='
if ($pick) {
  $how = if ($pick.bits -eq '64') { 'the normal PowerShell start.bat already uses' } else { 'the 32-bit PowerShell (start.bat would switch to C:\Windows\SysWOW64\WindowsPowerShell\v1.0\powershell.exe)' }
  Say "Use $($pick.provider) with a $($pick.ext) file, through $how."
  $sh = $works | Where-Object { $_.where -eq 'share' -and $_.provider -eq $pick.provider -and $_.bits -eq $pick.bits } | Select-Object -First 1
  if ($ShareDir) { if ($sh) { Say "On the share it also works: $($sh.ms) ms per insert." } else { Say 'On the share it did NOT work: check that you can create files there.' } }
} else {
  Say 'No driver worked with nothing installed. Send this report back: the next option is asking IT for the Access Database Engine.'
}

$report = Join-Path $env:TEMP 'scope-access-probe.txt'
$lines | Set-Content -Path $report -Encoding UTF8
$copied = $false
try { ($lines -join "`r`n") | Set-Clipboard; $copied = $true } catch {}
Write-Host ''
if ($copied) { Write-Host 'The report is copied: paste it back into the chat.' } else { Write-Host 'Copy the report above and paste it back into the chat.' }
Write-Host "Also saved to: $report"
