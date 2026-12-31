# Scope QM: your own copy of the app, on your own computer.
# Uses only what ships with Windows (PowerShell 5.1 and .NET), so nothing to install.
#
# Nobody hosts it for the team. Everyone double-clicks start.bat; it serves the app to
# this computer only (http://127.0.0.1:8080). The team meets in the shared data folder:
#
#   data\roster.json        the team (the lead keeps it up to date)
#   data\events\<you>.jsonl what THIS computer did: only this computer ever writes it
#   data\ops.jsonl          optional, read-only: the log from the single-host Scope Lite
#   data\access-path.txt    optional: where to keep the Access copy for reports
#
# Reading merges every file in data\events (plus data\ops.jsonl) in time order, so every
# computer folds the same log into the same queue. If your laptop is off or your wifi drops,
# everyone else keeps working; you catch up the moment you reconnect.
#
#   start.bat                       normal start (data folder next to start.bat)
#   app\server.ps1 -DataDir <path>  keep the app on your own disk and point it at the team's data folder
#
# This script lives in app\ with the page it serves; data\ sits one level up, next to start.bat.

param(
  [int]$Port = 8080,
  [switch]$NoBrowser,
  [string]$DataDir
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $DataDir) { $DataDir = Join-Path (Split-Path -Parent $Root) 'data' }
$DataDir = [System.IO.Path]::GetFullPath($DataDir)
$EventsDir = Join-Path $DataDir 'events'
$LegacyFile = Join-Path $DataDir 'ops.jsonl'
$RosterFile = Join-Path $DataDir 'roster.json'
$Utf8 = New-Object System.Text.UTF8Encoding $false
$MaxBody = 1MB # an import arrives in chunks of 150 rows

if (-not (Test-Path -LiteralPath $DataDir)) {
  Write-Host "Can't find the data folder: $DataDir" -ForegroundColor Red
  Write-Host 'Check that the team folder is reachable (network or VPN), then start again.' -ForegroundColor Red
  exit 1
}
if (-not (Test-Path -LiteralPath $EventsDir)) { [void][System.IO.Directory]::CreateDirectory($EventsDir) }

# This computer's own event file: user and machine, so one person on two laptops is two writers.
$user = [Environment]::UserName; $machine = [Environment]::MachineName
$WriterId = (($user + '-' + $machine) -replace '[^A-Za-z0-9_-]', '_')
$MyFile = Join-Path $EventsDir "$WriterId.jsonl"

# ---------- One copy per computer ----------
# A second double-click opens the copy that is already running instead of starting another
# writer on the same file.
$sha = [System.Security.Cryptography.SHA1]::Create()
$key = ([BitConverter]::ToString($sha.ComputeHash($Utf8.GetBytes($DataDir.ToLowerInvariant())))).Replace('-', '').Substring(0, 16)
$UrlFile = Join-Path ([System.IO.Path]::GetTempPath()) "qm-lite-$key.url"
# A lock file on this computer's own disk, held open while the window runs. Windows lets
# go of it when the process ends, even after a crash, so a stale lock can't block a restart.
$LockFile = Join-Path ([System.IO.Path]::GetTempPath()) "qm-lite-$key.lock"
$Lock = $null
try { $Lock = New-Object System.IO.FileStream($LockFile, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None) } catch { $Lock = $null }
if (-not $Lock) {
  $running = if (Test-Path -LiteralPath $UrlFile) { ([System.IO.File]::ReadAllText($UrlFile)).Trim() } else { '' }
  if ($running) {
    Write-Host "Scope QM is already running on this computer: $running" -ForegroundColor Cyan
    if (-not $NoBrowser) { Start-Process $running }
  } else {
    Write-Host 'Scope QM is already running on this computer. Use the window that is open.' -ForegroundColor Cyan
  }
  exit 0
}

# Event types the log accepts, and the ones only a Lead may send.
$OpsTypes = @('manualIncAdd', 'manualIncWithdraw', 'manualIncDecide', 'shiftStart', 'settingsSet', 'ticketsImported', 'ticketsAssigned', 'ticketTag', 'ticketNote', 'ticketOpened', 'importUndo', 'rotaSet', 'leaveAdd', 'leaveCancel', 'shiftPlanSet', 'shiftDaySet', 'rotaOrderSet', 'strikeAssign', 'strikeLog', 'queuesSet', 'queueSet', 'eodHistoryImported', 'eodHistoryUndo', 'handoverAdd', 'handoverAck', 'codeSave', 'codeArchive')
$LeadOnly = @('manualIncDecide', 'rotaSet', 'shiftPlanSet', 'rotaOrderSet', 'eodHistoryImported', 'eodHistoryUndo') # shiftDaySet: anyone for their own day (the fold checks)

# ---------- Reading the team's log ----------
# Each file is read from where we stopped last time, up to its last complete line (another
# computer may be halfway through writing one). A file that got shorter is read again from
# the start. Lines are kept as text; only "at" is pulled out, for the merge.
$Files = @{}          # path -> @{ Offset; Lines = List[string]; Ats = List[long] }
$Merged = '[]'        # the merged log as JSON, rebuilt only when a file changed
$MergedCount = 0
$ShareOk = $true      # false while the data folder can't be reached
$AtRe = [regex]'"at":(\d+)'
$EidRe = [regex]'"eid":"([^"\\]+)"'
$SeqRe = [regex]'^\{"seq":("[^"\\]*"|\d+)'

function Read-NewLines([string]$path) {
  $entry = $Files[$path]
  if (-not $entry) { $entry = @{ Offset = [int64]0; Lines = New-Object 'System.Collections.Generic.List[string]'; Ats = New-Object 'System.Collections.Generic.List[long]' }; $Files[$path] = $entry }
  $fs = New-Object System.IO.FileStream($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
  try {
    $len = $fs.Length
    if ($len -eq $entry.Offset) { return $false }
    $reset = $false
    if ($len -lt $entry.Offset) { $entry.Offset = [int64]0; $entry.Lines.Clear(); $entry.Ats.Clear(); $reset = $true }
    [void]$fs.Seek($entry.Offset, [System.IO.SeekOrigin]::Begin)
    $count = [int]($len - $entry.Offset)
    $buf = New-Object byte[] $count
    $got = 0
    while ($got -lt $count) { $n = $fs.Read($buf, $got, $count - $got); if ($n -le 0) { break }; $got += $n }
  } finally { $fs.Dispose() }
  if ($got -le 0) { return $reset }
  $last = [Array]::LastIndexOf($buf, [byte]10, $got - 1)
  if ($last -lt 0) { return $reset } # no complete line yet
  $text = $Utf8.GetString($buf, 0, $last + 1)
  $entry.Offset += $last + 1
  foreach ($line in $text.Split([char]10)) {
    $l = $line.Trim()
    if (-not $l) { continue }
    $m = $AtRe.Match($l)
    if (-not $l.StartsWith('{') -or -not $m.Success) { continue } # not one of ours: skip, never repair
    $entry.Lines.Add($l); $entry.Ats.Add([int64]$m.Groups[1].Value)
  }
  return $true
}

function Sync-Log {
  try {
    $paths = New-Object 'System.Collections.Generic.List[string]'
    if (Test-Path -LiteralPath $LegacyFile) { $paths.Add($LegacyFile) }
    $ev = [System.IO.Directory]::GetFiles($EventsDir, '*.jsonl')
    [Array]::Sort($ev, [System.StringComparer]::Ordinal)
    foreach ($p in $ev) { $paths.Add($p) }
    $changed = $false
    foreach ($p in @($Files.Keys)) { if (-not $paths.Contains($p)) { $Files.Remove($p); $changed = $true } }
    foreach ($p in $paths) {
      # One file busy for a moment (OneDrive uploading it, antivirus scanning it) isn't the
      # folder being gone: read the rest now and that one next time.
      try { if (Read-NewLines $p) { $changed = $true } } catch { }
    }
    $script:ShareOk = $true
  } catch {
    # Network or VPN gone: keep serving the last log we read, and say so.
    $script:ShareOk = $false
    return
  }
  if (-not $changed -and $script:MergedCount -gt 0) { return }
  # Time order across files; ties keep file order (name), then line order. Every computer
  # sees the same files, so every computer gets the same order.
  $keys = New-Object 'System.Collections.Generic.List[string]'
  $vals = New-Object 'System.Collections.Generic.List[string]'
  $fi = 0
  foreach ($p in $paths) {
    $e = $Files[$p]
    if (-not $e) { continue }
    for ($i = 0; $i -lt $e.Lines.Count; $i++) {
      $keys.Add($e.Ats[$i].ToString('D15') + '|' + $fi.ToString('D5') + '|' + $i.ToString('D9'))
      $vals.Add($e.Lines[$i])
    }
    $fi++
  }
  $ka = $keys.ToArray(); $va = $vals.ToArray()
  [Array]::Sort($ka, $va, [System.StringComparer]::Ordinal)
  # Each event once: a sync tool's conflict copy (e.g. name-LAPTOP-1.jsonl) repeats a file's
  # events under another name. seq is the event's id (its eid, or its old Scope Lite number).
  $seen = New-Object 'System.Collections.Generic.HashSet[string]'
  $out = New-Object 'System.Collections.Generic.List[string]'
  foreach ($l in $va) {
    $m = $SeqRe.Match($l)
    if ($m.Success -and -not $seen.Add($m.Groups[1].Value)) { continue }
    $out.Add($l)
  }
  $script:Merged = '[' + ($out -join ',') + ']'
  $script:MergedCount = $out.Count
}

# Resent events (same eid) are written once: remember the eids this computer has written.
$MyEids = New-Object 'System.Collections.Generic.HashSet[string]'
$LastAt = [int64]0
if (Test-Path -LiteralPath $MyFile) {
  foreach ($line in [System.IO.File]::ReadAllLines($MyFile, $Utf8)) {
    $m = $EidRe.Match($line); if ($m.Success) { [void]$MyEids.Add($m.Groups[1].Value) }
    $a = $AtRe.Match($line); if ($a.Success -and [int64]$a.Groups[1].Value -gt $LastAt) { $LastAt = [int64]$a.Groups[1].Value }
  }
}

function Append-Mine([string]$line) {
  # Only this computer writes this file. Retry briefly in case the share hiccups.
  $bytes = $Utf8.GetBytes($line)
  for ($try = 1; $try -le 5; $try++) {
    try {
      $fs = New-Object System.IO.FileStream($MyFile, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)
      try { $fs.Write($bytes, 0, $bytes.Length); $fs.Flush() } finally { $fs.Dispose() }
      return $true
    } catch { if ($try -eq 5) { return $false }; Start-Sleep -Milliseconds (200 * $try) }
  }
  return $false
}

$LastRoster = $null
function Read-Roster {
  # The leading comma keeps an empty list a list: PowerShell would otherwise return nothing ($null).
  # Off the network, the last roster we read stands in.
  try {
    if (-not (Test-Path -LiteralPath $RosterFile)) { if ($script:LastRoster) { return ,$script:LastRoster }; return ,@() }
    $r = [System.IO.File]::ReadAllText($RosterFile, $Utf8) | ConvertFrom-Json
  } catch {
    if ($_.Exception -is [System.IO.IOException] -and $script:LastRoster) { return ,$script:LastRoster }
    return $null
  }
  $script:LastRoster = @($r | Where-Object { $null -ne $_ })
  return ,$script:LastRoster
}

Sync-Log

$Types = @{
  '.html' = 'text/html; charset=utf-8'; '.css' = 'text/css; charset=utf-8'; '.js' = 'text/javascript; charset=utf-8'
  '.json' = 'application/json; charset=utf-8'; '.svg' = 'image/svg+xml'; '.png' = 'image/png'; '.jpg' = 'image/jpeg'
  '.ico' = 'image/x-icon'; '.woff2' = 'font/woff2'; '.woff' = 'font/woff'; '.txt' = 'text/plain; charset=utf-8'; '.md' = 'text/plain; charset=utf-8'
}

# ---------- Start listening on this computer only (try the next port if taken) ----------
$listener = $null
for ($p = $Port; $p -lt $Port + 10; $p++) {
  try {
    $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $p)
    $listener.Start()
    $Port = $p
    break
  } catch { $listener = $null }
}
if (-not $listener) { Write-Host "Couldn't open a port between $Port and $($Port + 9). Close other servers and try again." -ForegroundColor Red; exit 1 }

$url = "http://127.0.0.1:$Port/"
[System.IO.File]::WriteAllText($UrlFile, $url, $Utf8)
Write-Host ''
Write-Host '  Scope QM is running on this computer' -ForegroundColor Cyan
Write-Host "  Open:          $url"
Write-Host "  Team data:     $DataDir"
Write-Host "  Team log:      $MergedCount events from $($Files.Count) file(s)"
Write-Host "  This computer: events\$WriterId.jsonl"
if (-not (Test-Path -LiteralPath $RosterFile)) { Write-Host '  No roster.json in the data folder yet: copy roster.example.json, fill in the team, then reload.' -ForegroundColor Yellow }
Write-Host '  Nobody else depends on this window. Close it (or press Ctrl+C) when you are done.' -ForegroundColor DarkGray
Write-Host ''
if (-not $NoBrowser) { Start-Process $url }

# ---------- Access copy, for reports ----------
# Off unless the data folder has access-path.txt. It runs in the background of this window,
# so a slow shared drive never holds up the app. See access-mirror.ps1.
$Mirror = [hashtable]::Synchronized(@{ Stop = $false; State = 'off'; Message = ''; Copied = 0; Report = $null })
$ReportIn = @{ Id = ''; Parts = $null } # the page's report rows, while their parts arrive
$MirrorPs = $null; $MirrorRun = $null; $MirrorSaid = ''
if ($env:OS -eq 'Windows_NT') {
  try {
    $rs = [System.Management.Automation.Runspaces.RunspaceFactory]::CreateRunspace()
    $rs.ApartmentState = [System.Threading.ApartmentState]::STA
    $rs.Open()
    $MirrorPs = [System.Management.Automation.PowerShell]::Create()
    $MirrorPs.Runspace = $rs
    [void]$MirrorPs.AddScript([System.IO.File]::ReadAllText((Join-Path $Root 'access-mirror.ps1'), $Utf8)).AddParameter('Status', $Mirror).AddParameter('MirrorDataDir', $DataDir)
    $MirrorRun = $MirrorPs.BeginInvoke()
  } catch { Write-Host "  Access copy couldn't start: $($_.Exception.Message)" -ForegroundColor Yellow }
}

# ---------- HTTP helpers ----------
function Send-Response($stream, [int]$code, [string]$status, [string]$type, [byte[]]$body, [string]$extra = '') {
  if ($null -eq $body) { $body = [byte[]]@() }
  $head = "HTTP/1.1 $code $status`r`nContent-Type: $type`r`nContent-Length: $($body.Length)`r`nCache-Control: no-store`r`nX-Content-Type-Options: nosniff`r`n$($extra)Connection: close`r`n`r`n"
  $hb = [System.Text.Encoding]::ASCII.GetBytes($head)
  $stream.Write($hb, 0, $hb.Length)
  if ($body.Length) { $stream.Write($body, 0, $body.Length) }
  $stream.Flush()
}
function Send-Text($stream, [int]$code, [string]$status, [string]$text, [string]$type = 'text/plain; charset=utf-8', [string]$extra = '') {
  Send-Response $stream $code $status $type ($Utf8.GetBytes($text)) $extra
}

# Read one request: headers up to the blank line, then Content-Length bytes of body.
function Read-Request($client) {
  $stream = $client.GetStream()
  $client.ReceiveTimeout = 5000
  $buf = New-Object byte[] 8192
  $ms = New-Object System.IO.MemoryStream
  $headerEnd = -1
  while ($headerEnd -lt 0) {
    $n = $stream.Read($buf, 0, $buf.Length)
    if ($n -le 0) { return $null }
    $ms.Write($buf, 0, $n)
    $all = $ms.ToArray()
    for ($i = [Math]::Max(0, $all.Length - $n - 3); $i -le $all.Length - 4; $i++) {
      if ($all[$i] -eq 13 -and $all[$i + 1] -eq 10 -and $all[$i + 2] -eq 13 -and $all[$i + 3] -eq 10) { $headerEnd = $i; break }
    }
    if ($ms.Length -gt 32KB -and $headerEnd -lt 0) { return $null }
  }
  $all = $ms.ToArray()
  $headText = [System.Text.Encoding]::ASCII.GetString($all, 0, $headerEnd)
  $lines = $headText -split "`r`n"
  $parts = $lines[0] -split ' '
  $len = 0
  $hostHdr = ''
  $origin = ''
  foreach ($l in $lines) {
    if ($l -match '^(?i)content-length:\s*(\d+)') { $len = [int]$Matches[1] }
    if ($l -match '^(?i)host:\s*(\S+)') { $hostHdr = $Matches[1] }
    if ($l -match '^(?i)origin:\s*(\S+)') { $origin = $Matches[1] }
  }
  if ($len -gt $MaxBody) { return @{ Method = $parts[0]; Path = $parts[1]; Host = $hostHdr; TooBig = $true } }
  $bodyStart = $headerEnd + 4
  $body = New-Object System.IO.MemoryStream
  if ($all.Length -gt $bodyStart) { $body.Write($all, $bodyStart, $all.Length - $bodyStart) }
  while ($body.Length -lt $len) {
    $n = $stream.Read($buf, 0, $buf.Length)
    if ($n -le 0) { break }
    $body.Write($buf, 0, $n)
  }
  return @{ Method = $parts[0]; Path = $parts[1]; Host = $hostHdr; Origin = $origin; Body = $Utf8.GetString($body.ToArray()); TooBig = $false }
}

function Handle($client) {
  $stream = $client.GetStream()
  $req = Read-Request $client
  if (-not $req) { return }
  $path = [System.Uri]::UnescapeDataString(($req.Path -split '\?')[0])

  if ($req.TooBig) { Send-Text $stream 413 'Payload Too Large' 'That is too long to save.'; return }

  # --- API ---
  # Only pages opened from this computer's own address may call the API, so a web page
  # elsewhere can't post into the team's log through the browser.
  if ($path.StartsWith('/api/') -and $req.Host -notmatch '^(127\.0\.0\.1|localhost)(:\d+)?$') { Send-Text $stream 403 'Forbidden' 'Open the app at http://127.0.0.1.'; return }
  if ($path.StartsWith('/api/') -and $req.Origin -and $req.Origin -notmatch '^http://(127\.0\.0\.1|localhost)(:\d+)?$') { Send-Text $stream 403 'Forbidden' 'Only the Scope QM page can do that.'; return }
  if ($path -eq '/api/health') {
    Sync-Log
    $h = @{ ok = $true; share = $ShareOk; files = $Files.Count; events = $MergedCount; writer = $WriterId; access = $Mirror.State }
    Send-Text $stream 200 'OK' (ConvertTo-Json -InputObject $h -Compress) 'application/json; charset=utf-8'
    return
  }
  # The page's report rows (js\reports.js), kept here until access-mirror.ps1 saves them.
  if ($path -eq '/api/reports') {
    if ($req.Method -eq 'GET') { Send-Text $stream 200 'OK' (ConvertTo-Json -InputObject @{ on = ($Mirror.State -eq 'ok') } -Compress) 'application/json; charset=utf-8'; return }
    if ($req.Method -ne 'POST') { Send-Text $stream 405 'Method Not Allowed' 'Use GET or POST.'; return }
    $nl = $req.Body.IndexOf("`n")
    $head = if ($nl -ge 0) { $req.Body.Substring(0, $nl) } else { $req.Body }
    if ($head -notmatch '^([a-z0-9]{6,40})\t(\d{1,4})\t(\d{1,4})\t(\d{1,9})$') { Send-Text $stream 400 'Bad Request' 'Not report rows.'; return }
    $id = $Matches[1]; $part = [int]$Matches[2]; $parts = [int]$Matches[3]; $count = [int64]$Matches[4]
    if ($part -lt 1 -or $part -gt $parts) { Send-Text $stream 400 'Bad Request' 'Not report rows.'; return }
    if ($ReportIn.Id -ne $id) { $ReportIn.Id = $id; $ReportIn.Parts = New-Object string[] $parts }
    if ($ReportIn.Parts.Length -ne $parts) { Send-Text $stream 400 'Bad Request' 'Not report rows.'; return }
    $ReportIn.Parts[$part - 1] = if ($nl -ge 0) { $req.Body.Substring($nl + 1) } else { '' }
    if (@($ReportIn.Parts | Where-Object { $null -eq $_ }).Count -eq 0) {
      $Mirror.Report = @{ Id = $id; Events = $count; Parts = $ReportIn.Parts }
      $ReportIn.Id = ''; $ReportIn.Parts = $null
    }
    Send-Text $stream 200 'OK' '{"ok":true}' 'application/json; charset=utf-8'
    return
  }
  if ($path -eq '/api/roster') {
    if ($req.Method -ne 'GET') { Send-Text $stream 405 'Method Not Allowed' 'Use GET.'; return }
    $roster = Read-Roster
    if ($null -eq $roster) { Send-Text $stream 500 'Server Error' "roster.json in the data folder isn't valid JSON. Compare it with roster.example.json."; return }
    Send-Text $stream 200 'OK' (ConvertTo-Json -InputObject @($roster) -Depth 4 -Compress) 'application/json; charset=utf-8'
    return
  }
  if ($path -eq '/api/ops') {
    if ($req.Method -eq 'GET') {
      Sync-Log
      # X-QM-Offline: the data folder can't be reached; this is the last log we read.
      $extra = if ($ShareOk) { '' } else { "X-QM-Offline: 1`r`n" }
      Send-Text $stream 200 'OK' $Merged 'application/json; charset=utf-8' $extra
      return
    }
    if ($req.Method -eq 'POST') {
      $raw = $req.Body.Trim()
      try { $obj = $raw | ConvertFrom-Json } catch { $obj = $null }
      if (-not $obj -or -not $raw.StartsWith('{') -or $OpsTypes -notcontains $obj.type -or -not $obj.by -or "$($obj.eid)" -notmatch '^[A-Za-z0-9_-]{4,64}$') {
        Send-Text $stream 400 'Bad Request' "That isn't an event Scope QM knows."
        return
      }
      if ($MyEids.Contains([string]$obj.eid)) { Send-Text $stream 200 'OK' '{"ok":true,"duplicate":true}' 'application/json; charset=utf-8'; return }
      # Who: must be an active person on the roster. Honour system until there is SSO.
      $roster = Read-Roster
      $me = @($roster) | Where-Object { $_.soeid -eq $obj.by -and $_.active -ne $false } | Select-Object -First 1
      if (-not $me) { Send-Text $stream 403 'Forbidden' "$($obj.by) isn't on the active roster (roster.json in the data folder)."; return }
      if ($LeadOnly -contains $obj.type -and $me.accessRole -ne 'Lead') { Send-Text $stream 403 'Forbidden' 'Only a lead can do that.'; return }
      # Light shape check; the browser's fold applies the full rules.
      if ($obj.type -eq 'manualIncAdd') {
        $bad = if ($obj.inc -notmatch '^INC\d{7,}$') { 'The INC number should look like INC0012345.' }
          elseif (-not ($obj.handledAt -is [int64] -or $obj.handledAt -is [int] -or $obj.handledAt -is [double])) { 'Add when you handled it.' }
          elseif ([int64]$obj.handledAt -gt [DateTimeOffset]::UtcNow.AddMinutes(5).ToUnixTimeMilliseconds()) { 'The handled time is in the future.' }
          elseif (-not "$($obj.actions)".Trim()) { 'Describe the actions you took.' }
          elseif (-not "$($obj.reason)".Trim()) { 'Give the reason for the manual entry.' }
        if ($bad) { Send-Text $stream 400 'Bad Request' $bad; return }
      }
      $raw = $raw -replace "[`r`n]+", ' '
      # Time from this computer's clock, never going backwards within this computer's file.
      $at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      if ($at -le $script:LastAt) { $at = $script:LastAt + 1 }
      # seq is the event's own id: it never changes, whatever order the merge puts it in.
      $eidJson = ConvertTo-Json -InputObject ([string]$obj.eid) -Compress
      $byJson = ConvertTo-Json -InputObject ([string]$obj.by) -Compress
      $line = '{"seq":' + $eidJson + ',"at":' + $at + ',"by":' + $byJson + ',"e":' + $raw + '}' + "`n"
      if (-not (Append-Mine $line)) {
        Send-Text $stream 503 'Service Unavailable' "Can't reach the team's data folder, so nothing was saved. Check your network or VPN, then try again."
        return
      }
      $script:LastAt = $at
      [void]$MyEids.Add([string]$obj.eid)
      Send-Text $stream 200 'OK' ('{"ok":true,"seq":' + $eidJson + '}') 'application/json; charset=utf-8'
      return
    }
    Send-Text $stream 405 'Method Not Allowed' 'Use GET or POST.'
    return
  }
  if ($path.StartsWith('/api/')) { Send-Text $stream 404 'Not Found' 'Not found.'; return }

  # --- Static files ---
  if ($req.Method -ne 'GET' -and $req.Method -ne 'HEAD') { Send-Text $stream 405 'Method Not Allowed' 'Read only.'; return }
  if ($path -eq '/') { $path = '/index.html' }
  $rel = $path.TrimStart('/').Replace('/', [System.IO.Path]::DirectorySeparatorChar)
  $full = [System.IO.Path]::GetFullPath((Join-Path $Root $rel))
  $rootFull = [System.IO.Path]::GetFullPath($Root).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  # Stay inside this folder, and never serve the data folder or the scripts directly.
  $blocked = ($rel -match '^(data|\.git|tools|docs)([\\/]|$)') -or $rel.EndsWith('.ps1') -or $rel.EndsWith('.bat')
  if (-not $full.StartsWith($rootFull, [System.StringComparison]::OrdinalIgnoreCase) -or $blocked -or -not (Test-Path -LiteralPath $full -PathType Leaf)) {
    Send-Text $stream 404 'Not Found' 'Not found.'
    return
  }
  $ext = [System.IO.Path]::GetExtension($full).ToLower()
  $type = $Types[$ext]
  if (-not $type) { $type = 'application/octet-stream' }
  Send-Response $stream 200 'OK' $type ([System.IO.File]::ReadAllBytes($full))
}

# ---------- Main loop ----------
# Browsers open spare connections they may never use, so keep a list of open
# connections and only read from the ones that have sent something.
$pending = New-Object System.Collections.ArrayList
try {
  while ($true) {
    while ($listener.Pending()) { [void]$pending.Add(@{ Client = $listener.AcceptTcpClient(); Since = [DateTime]::UtcNow }) }
    $busy = $false
    foreach ($c in @($pending)) {
      $client = $c.Client
      $drop = $false
      try {
        if ($client.Available -gt 0) {
          $busy = $true
          try { Handle $client }
          catch { try { Send-Text $client.GetStream() 500 'Internal Server Error' "Server error: $($_.Exception.Message)" } catch { } }
          $drop = $true
        } elseif (([DateTime]::UtcNow - $c.Since).TotalSeconds -gt 15 -or ($client.Client.Poll(0, [System.Net.Sockets.SelectMode]::SelectRead) -and $client.Available -eq 0)) {
          $drop = $true
        }
      } catch { $drop = $true }
      if ($drop) { try { $client.Close() } catch { }; $pending.Remove($c) }
    }
    if ($Mirror.Message -ne $MirrorSaid) { $MirrorSaid = $Mirror.Message; if ($MirrorSaid) { Write-Host "  $MirrorSaid" -ForegroundColor DarkGray } }
    if (-not $busy) { Start-Sleep -Milliseconds 15 }
  }
} finally {
  $listener.Stop()
  # Let a copy to Access finish its batch rather than cutting it off.
  $Mirror.Stop = $true
  if ($MirrorRun) { [void]$MirrorRun.AsyncWaitHandle.WaitOne(10000) }
  try { [System.IO.File]::Delete($UrlFile) } catch { }
  try { $Lock.Dispose() } catch { }
  Write-Host 'Scope QM stopped.'
}
