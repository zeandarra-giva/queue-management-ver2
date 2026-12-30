# Scope QM: does the live Access copy (app\access-mirror.ps1) work on this laptop?
# Run it on the WORK laptop: test-access.bat -ShareDir "<team drive folder for the Access file>"
# Made-up data only. It works in its own new scope-test-... folders and deletes them afterwards.
# The report has no names or paths in it. PowerShell 5.1, ASCII only.
#
# On the Mac there is no Access driver: -Fake fake-access.ps1 swaps in a stand-in, which checks
# everything except the Access section of access-mirror.ps1.
param([string]$ShareDir = '', [int]$Events = 3000, [string]$Fake = '')
$ErrorActionPreference = 'Stop'
$MirrorFile = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../app/access-mirror.ps1'))
if (-not [System.IO.File]::Exists($MirrorFile)) { Write-Host 'Keep this in tools\access-test of the cloned repo: it tests app\access-mirror.ps1.'; exit 1 }
. $MirrorFile -Library
function Read-Cell($conn, [string]$table, [string]$key, [string]$col) {
  $cmd = $conn.CreateCommand(); $cmd.CommandText = "SELECT [$col] FROM [$table] WHERE [$($MirrorReports[$table][0].Split(':')[0])] = ?"
  Add-Param $cmd 'VarWChar' $key
  return $cmd.ExecuteScalar()
}
if ($Fake) { $Fake = [System.IO.Path]::GetFullPath($Fake); . $Fake }

$id = [guid]::NewGuid().ToString('N').Substring(0, 8)
$local = Join-Path ([System.IO.Path]::GetTempPath()) "scope-test-$id"
$data = Join-Path $local 'data'
[void][System.IO.Directory]::CreateDirectory((Join-Path $data 'events'))
$share = $local
if ($ShareDir) {
  if (-not [System.IO.Directory]::Exists($ShareDir)) { Write-Host "Can't open the folder given with -ShareDir."; exit 1 }
  $share = Join-Path $ShareDir "scope-test-$id"
  [void][System.IO.Directory]::CreateDirectory($share)
}
$file = Join-Path $share 'ScopeQM.accdb'

$script:passed = 0; $script:failed = 0; $script:held = 'more than 20'
function Check([string]$what, [scriptblock]$test) {
  try { $ok = [bool](& $test); $why = '' } catch { $ok = $false; $why = ' ' + $_.Exception.Message.Replace($share, '<folder>').Replace($local, '<temp>') }
  if ($ok) { $script:passed++; Write-Host "  PASS  $what" -ForegroundColor Green } else { $script:failed++; Write-Host "  FAIL  $what$why" -ForegroundColor Red }
}
function Timed([scriptblock]$do) { $sw = [Diagnostics.Stopwatch]::StartNew(); $r = & $do; return @{ R = $r; Sec = [math]::Round($sw.Elapsed.TotalSeconds, 1) } }
$script:n = 0
function Write-Events([string]$who, [int]$count) {
  $sb = New-Object System.Text.StringBuilder
  for ($i = 0; $i -lt $count; $i++) {
    $script:n++
    $e = "etest$id$($script:n)"
    [void]$sb.Append('{"seq":"' + $e + '","at":' + (1790000000000 + $script:n * 1000) + ',"by":"XX00001","e":{"v":1,"eid":"' + $e + '","by":"XX00001","type":"ticketTag","n":"INC0000000","tag":"Working on it","note":"' + ('x' * 300) + '"}}' + "`n")
  }
  [System.IO.File]::AppendAllText((Join-Path $data "events/$who.jsonl"), $sb.ToString(), $MirrorUtf8)
}
function Rows { $c = Open-Access $file; try { return Get-RowCount $c } finally { Close-Access $c } }

# Report rows the way js\reports.js sends them: $count tickets, one history row each, one day.
function New-Report([int]$count, [string]$tag, [int64]$events) {
  $t = [char]9
  $rows = New-Object System.Collections.Generic.List[string]
  for ($i = 1; $i -le $count; $i++) {
    $inc = 'INC' + (1000000 + $i); $mk = if ($i -eq 1) { $tag } else { 'Assigned' }
    $rows.Add((@('Tickets', $inc, "m$mk", 'Printer is offline', '3 - Moderate', 'inc', 'Standard INC', '2026-12-30 08:00:00', '2026-12-30 08:05:00', 'Sample Lead', 'XX00001', '2026-12-30 08:05:10', $mk, '2026-12-30 10:05:10', '', '0', '120', '', '2h 00m', '', '1', 'Sample Group', 'In Progress') -join $t))
    $rows.Add((@('TicketHistory', "$inc-0001", 'm1', $inc, '2026-12-30 08:05:00', 'Loaded', 'first seen in an export', '', '', 'Sample Lead', 'XX00001', '') -join $t))
  }
  # One row in every other table, so each one's columns are tried against real Access.
  foreach ($n in $MirrorReports.Keys) {
    if ($n -eq 'Tickets' -or $n -eq 'TicketHistory' -or $n -eq 'EndOfDay') { continue }
    $cells = @($MirrorReports[$n] | Select-Object -Skip 1 | ForEach-Object { switch ($_.Split(':')[1][0]) { 'D' { '2026-12-30 08:00:00' } 'N' { '7' } 'Y' { '1' } 'M' { 'y' * 400 } default { 'text' } } })
    $rows.Add((@($n, 'sample-1', 'm1') + $cells) -join $t)
  }
  $rows.Add((@('EndOfDay', '2026-12-30|XX00001', "m$count", '2026-12-30 00:00:00', 'Sample Lead', 'XX00001', $count, 0, 0, 0, 0, 0, 0, 0, $count) -join $t))
  return @{ Id = [guid]::NewGuid().ToString('N'); Events = $events; Parts = @(($rows -join "`n")) }
}
function Cell([string]$table, [string]$key, [string]$col) { $c = Open-Access $file; try { return Read-Cell $c $table $key $col } finally { Close-Access $c } }

try {
  Write-Host "Scope QM: Access copy test, $(if ($ShareDir) { 'shared drive' } else { 'temp folder only' }). It can take a few minutes."
  [System.IO.File]::WriteAllText((Join-Path $data 'roster.json'), '[{"soeid":"XX00001","name":"Sample Lead","accessRole":"Lead","active":true},{"soeid":"XX00002","name":"Former Analyst","accessRole":"Analyst","active":false}]', $MirrorUtf8)
  Write-Events 'alice-LAPTOP1' ($Events - 100); Write-Events 'vendor-REMOTE1' 100
  $a = New-MirrorState $data; $b = New-MirrorState $data

  Write-Host "  ...building a new file with $Events events"
  $t1 = @{ Sec = '?' }; $t2 = @{ Sec = '?' }; $t3 = @{ Sec = '?' }
  Check 'builds the file with all past events' { $script:t1 = Timed { Invoke-MirrorPass $a $file }; $script:t1.R.Copied -eq $Events -and (Rows) -eq $Events }
  Check 'a second computer sees nothing to copy' { $r = Invoke-MirrorPass $b $file; $r.State -eq 'ok' -and $r.Copied -eq 0 }
  Check 'copies 50 new events in one batch' { Write-Events 'alice-LAPTOP1' 50; $script:t2 = Timed { Invoke-MirrorPass $a $file }; $script:t2.R.Copied -eq 50 }
  Check 'copies one new event' { Write-Events 'vendor-REMOTE1' 1; $script:t3 = Timed { Invoke-MirrorPass $a $file }; $script:t3.R.Copied -eq 1 }
  Check 'the second computer adds no duplicates' { $r = Invoke-MirrorPass $b $file; $r.Copied -eq 0 -and (Rows) -eq $script:n }
  Check 'a OneDrive conflict copy adds nothing' {
    [System.IO.File]::Copy((Join-Path $data 'events/vendor-REMOTE1.jsonl'), (Join-Path $data 'events/vendor-REMOTE1-LAPTOP1.jsonl'))
    (Invoke-MirrorPass $a $file).Copied -eq 0 -and (Rows) -eq $script:n
  }
  Check 'waits while another computer is copying' {
    Write-Events 'alice-LAPTOP1' 5
    $l = Open-MirrorLock $file
    try { $busy = (Invoke-MirrorPass $b $file).State } finally { $l.Dispose() }
    $busy -eq 'busy' -and (Invoke-MirrorPass $b $file).Copied -eq 5
  }
  Check 'a batch that breaks halfway saves nothing' {
    $x = @{ Seq = "half$id"; At = 1790000000000; AtUtc = $MirrorEpoch; By = 'XX00001'; Type = 'ticketTag'; Line = '{}'; Source = 'test' }
    $c = Open-Access $file; $threw = $false
    try { try { Add-Rows $c @($x, $x) } catch { $threw = $true } } finally { Close-Access $c }
    $threw -and (Rows) -eq $script:n
  }
  Check 'the roster is in the People table and an older one is ignored' {
    $c = Open-Access $file
    try { $at = Get-Meta $c 'RosterAt' } finally { Close-Access $c }
    [System.IO.File]::SetLastWriteTimeUtc((Join-Path $data 'roster.json'), [DateTime]::UtcNow.AddDays(-2))
    [void](Invoke-MirrorPass (New-MirrorState $data) $file)
    $c = Open-Access $file
    try { $at -and (Get-Meta $c 'RosterAt') -eq $at } finally { Close-Access $c }
  }
  Check 'a lost file is rebuilt from the event files' {
    # Antivirus or the server can hold a file for a moment after it's closed: wait up to 20 s.
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
      try { [System.IO.File]::Delete($file); break }
      catch { if ($sw.Elapsed.TotalSeconds -gt 20) { throw }; Start-Sleep -Milliseconds 250 }
    }
    $script:held = [math]::Round($sw.Elapsed.TotalSeconds, 1)
    (Invoke-MirrorPass $a $file).Copied -eq $script:n -and (Rows) -eq $script:n
  }
  Check 'a computer that can''t open the folder skips it' { (Invoke-MirrorPass (New-MirrorState $data) (Join-Path $local 'nowhere/ScopeQM.accdb')).State -eq 'away' }

  Write-Host '  ...report tables'
  Check 'fills the report tables' {
    $a.Report = New-Report 300 'Assigned' 1000
    $script:t4 = Timed { Invoke-MirrorPass $a $file }
    (Cell 'EndOfDay' '2026-12-30|XX00001' 'TotalHandled') -eq 300 -and (Cell 'Tickets' 'INC1000300' 'AssignedTo') -eq 'Sample Lead' -and (Cell 'Tickets' 'INC1000300' 'AnalystMinutes') -eq 120 -and (Cell 'TicketHistory' 'INC1000001-0001' 'ActionType') -eq 'Loaded'
  }
  Check "every one of the $($MirrorReports.Count) report tables took a row" {
    $c = Open-Access $file
    try { $empty = @($MirrorReports.Keys | Where-Object { (Get-RowMarks $c $_).Count -eq 0 }) } finally { Close-Access $c }
    if ($empty.Count) { throw "empty: $($empty -join ', ')" }
    $true
  }
  Check 'updates one ticket and removes one that is gone' {
    $a.Report = New-Report 299 'Resolved' 1001
    $script:t5 = Timed { Invoke-MirrorPass $a $file }
    (Cell 'Tickets' 'INC1000001' 'CurrentTag') -eq 'Resolved' -and -not (Cell 'Tickets' 'INC1000300' 'AssignedTo') -and (Cell 'EndOfDay' '2026-12-30|XX00001' 'TotalHandled') -eq 299
  }
  Check 'a computer that is behind can''t put old rows back' {
    $b.Report = New-Report 300 'Assigned' 1000; [void](Invoke-MirrorPass $b $file)
    (Cell 'Tickets' 'INC1000001' 'CurrentTag') -eq 'Resolved'
  }
  Check 'a second computer carries on from there' {
    $b.Report = New-Report 299 'On Hold' 1002; [void](Invoke-MirrorPass $b $file)
    $a.Report = New-Report 299 'Transferred' 1003; [void](Invoke-MirrorPass $a $file)
    (Cell 'Tickets' 'INC1000001' 'CurrentTag') -eq 'Transferred'
  }
  Check 'a file from before the report tables gets them' {
    $c = Open-Access $file; try { Set-Meta $c 'ReportVersion' 'old' } finally { Close-Access $c }
    $st = New-MirrorState $data; $st.Report = New-Report 5 'Assigned' 10; [void](Invoke-MirrorPass $st $file)
    (Cell 'EndOfDay' '2026-12-30|XX00001' 'TotalHandled') -eq 5 -and (Rows) -eq $script:n
  }

  Write-Host '  ...two copies running at the same time'
  Check 'two at once: every event arrives exactly once' {
    $work = {
      param($mirror, $fake, $data, $file)
      $ErrorActionPreference = 'Stop'
      . $mirror -Library
      if ($fake) { . $fake }
      $st = New-MirrorState $data
      $end = [DateTime]::UtcNow.AddSeconds(20)
      while ([DateTime]::UtcNow -lt $end) { [void](Invoke-MirrorPass $st $file); Start-Sleep -Milliseconds 200 }
    }
    $jobs = 1..2 | ForEach-Object { Start-Job -ScriptBlock $work -ArgumentList $MirrorFile, $Fake, $data, $file }
    for ($i = 0; $i -lt 10; $i++) { Write-Events 'alice-LAPTOP1' 10; Write-Events 'vendor-REMOTE1' 10; Start-Sleep -Seconds 1 }
    [void]($jobs | Wait-Job -Timeout 300)
    $errs = @($jobs | Where-Object { $_.State -ne 'Completed' })
    $jobs | Receive-Job -ErrorAction SilentlyContinue | Out-Null
    $jobs | Remove-Job -Force
    [void](Invoke-MirrorPass $a $file)
    $errs.Count -eq 0 -and (Rows) -eq $script:n
  }

  Write-Host ''
  Write-Host '=== Send these lines back (you can type them) ==='
  Write-Host "Passed $($script:passed), failed $($script:failed)"
  Write-Host "New file with $Events events: $($script:t1.Sec) s"
  Write-Host "50 events: $($script:t2.Sec) s"
  Write-Host "1 event: $($script:t3.Sec) s"
  Write-Host "300 tickets into the report tables: $($script:t4.Sec) s"
  Write-Host "One ticket changed: $($script:t5.Sec) s"
  Write-Host "File let go after: $($script:held) s"
} finally {
  [GC]::Collect(); [GC]::WaitForPendingFinalizers()
  foreach ($d in @($share, $local)) { if ($d -match 'scope-test-[0-9a-f]{8}$' -and [System.IO.Directory]::Exists($d)) { Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue } }
}
if ($script:failed) { exit 1 }
