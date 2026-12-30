# Scope QM: a live copy of the team's log in an Access file, for reports.
#
# The event files in data\events stay the record; the app never reads the Access file. If it
# is lost or damaged, move it away and the next pass builds a new one from the event files.
#
# server.ps1 runs this in the background of every copy of Scope QM, so no one computer has to
# stay on. Every 30 seconds it looks for events that aren't in Access yet. One computer copies
# at a time: it holds a lock file next to the Access file, which Windows lets go of if that
# computer stops. A computer that can't open the shared drive (a vendor's, for example) skips
# this, and teammates' computers copy its events.
#
# Turn it on: data\access-path.txt, one line, the shared drive folder (or .accdb file) to use.
# Never a folder that Teams or OneDrive syncs: syncing can corrupt an Access file.
#
# The shared drive is slow (about half a second per separate insert), so events go in as
# batches, one transaction each, and a new file is built on this computer's disk, then copied.
#
# Windows PowerShell 5.1, ASCII only. tools\access-test loads this file with -Library.
param(
  [hashtable]$Status,
  [string]$MirrorDataDir,
  [switch]$Library
)

$MirrorUtf8 = New-Object System.Text.UTF8Encoding $false
$MirrorProvider = 'Microsoft.ACE.OLEDB.12.0'
$MirrorBatchRows = 500
$MirrorBatchChars = 2000000   # Access runs out of locks if one transaction gets too big
$MirrorRecheckMin = 10        # look inside the file this often even with nothing to copy

# ---------- Access ----------
# Everything that touches the Access driver is in this section.
function Open-Access([string]$file) {
  Add-Type -AssemblyName System.Data
  # OLE DB Services=-4: no pooling, so closing really lets go of the file.
  $conn = New-Object System.Data.OleDb.OleDbConnection "Provider=$MirrorProvider;Data Source=$file;OLE DB Services=-4"
  $conn.Open()
  return $conn
}
function Close-Access($conn) {
  if (-not $conn) { return }
  try { $conn.Close() } catch { }
  try { $conn.Dispose() } catch { }
  # The driver holds the file until .NET cleans up the finished commands too. Do it now, so
  # the file can be moved, backed up or compacted straight away.
  [GC]::Collect(); [GC]::WaitForPendingFinalizers()
}

function New-AccessFile([string]$file) {
  $cat = New-Object -ComObject ADOX.Catalog
  try {
    [void]$cat.Create("Provider=$MirrorProvider;Data Source=$file;")
    try { $cat.ActiveConnection.Close() } catch { }
  } finally {
    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($cat)
    [GC]::Collect(); [GC]::WaitForPendingFinalizers()
  }
  $conn = Open-Access $file
  try {
    foreach ($sql in @(
        'CREATE TABLE [Events] ([Id] COUNTER CONSTRAINT pkEvents PRIMARY KEY, [Seq] TEXT(64) NOT NULL CONSTRAINT uqSeq UNIQUE, [AtMs] DOUBLE, [AtUtc] DATETIME, [ByUser] TEXT(32), [EvType] TEXT(40), [Body] MEMO, [SourceFile] TEXT(255))',
        'CREATE TABLE [People] ([Soeid] TEXT(32) CONSTRAINT pkPeople PRIMARY KEY, [FullName] TEXT(120), [AccessRole] TEXT(20), [IsActive] BIT)',
        'CREATE TABLE [Meta] ([MetaKey] TEXT(40) CONSTRAINT pkMeta PRIMARY KEY, [MetaValue] TEXT(255))')) {
      $cmd = $conn.CreateCommand(); $cmd.CommandText = $sql
      [void]$cmd.ExecuteNonQuery()
    }
    Set-Meta $conn 'FileId' ([guid]::NewGuid().ToString('N'))
  } finally { Close-Access $conn }
}

function Add-Param($cmd, [string]$type, $value) {
  $p = $cmd.Parameters.Add("p$($cmd.Parameters.Count)", [System.Data.OleDb.OleDbType]$type)
  if ($null -eq $value) { $p.Value = [DBNull]::Value } else { $p.Value = $value }
}

function Get-Meta($conn, [string]$key) {
  $cmd = $conn.CreateCommand(); $cmd.CommandText = 'SELECT [MetaValue] FROM [Meta] WHERE [MetaKey] = ?'
  Add-Param $cmd 'VarWChar' $key
  return [string]$cmd.ExecuteScalar()
}
function Set-Meta($conn, [string]$key, [string]$value, $tx = $null) {
  $cmd = $conn.CreateCommand(); $cmd.Transaction = $tx
  $cmd.CommandText = 'UPDATE [Meta] SET [MetaValue] = ? WHERE [MetaKey] = ?'
  Add-Param $cmd 'VarWChar' $value; Add-Param $cmd 'VarWChar' $key
  if ($cmd.ExecuteNonQuery() -gt 0) { return }
  $cmd = $conn.CreateCommand(); $cmd.Transaction = $tx
  $cmd.CommandText = 'INSERT INTO [Meta] ([MetaKey], [MetaValue]) VALUES (?, ?)'
  Add-Param $cmd 'VarWChar' $key; Add-Param $cmd 'VarWChar' $value
  [void]$cmd.ExecuteNonQuery()
}

function Get-MaxId($conn) {
  $cmd = $conn.CreateCommand(); $cmd.CommandText = 'SELECT MAX([Id]) FROM [Events]'
  $v = $cmd.ExecuteScalar()
  if ($null -eq $v -or $v -is [DBNull]) { return [int64]0 }
  return [int64]$v
}
function Get-RowCount($conn) {
  $cmd = $conn.CreateCommand(); $cmd.CommandText = 'SELECT COUNT(*) FROM [Events]'
  return [int64]$cmd.ExecuteScalar()
}
function Get-SeqsAfter($conn, [int64]$id) {
  $list = New-Object 'System.Collections.Generic.List[string]'
  $cmd = $conn.CreateCommand(); $cmd.CommandText = "SELECT [Seq] FROM [Events] WHERE [Id] > $id"
  $r = $cmd.ExecuteReader()
  try { while ($r.Read()) { $list.Add($r.GetString(0)) } } finally { $r.Close() }
  return ,$list.ToArray()
}

# All of these rows or none of them.
function Add-Rows($conn, $rows) {
  $tx = $conn.BeginTransaction()
  try {
    foreach ($x in $rows) {
      $cmd = $conn.CreateCommand(); $cmd.Transaction = $tx
      $cmd.CommandText = 'INSERT INTO [Events] ([Seq], [AtMs], [AtUtc], [ByUser], [EvType], [Body], [SourceFile]) VALUES (?, ?, ?, ?, ?, ?, ?)'
      Add-Param $cmd 'VarWChar' $x.Seq
      Add-Param $cmd 'Double' ([double]$x.At)
      Add-Param $cmd 'Date' $x.AtUtc
      Add-Param $cmd 'VarWChar' $x.By
      Add-Param $cmd 'VarWChar' $x.Type
      Add-Param $cmd 'LongVarWChar' $x.Line
      Add-Param $cmd 'VarWChar' $x.Source
      [void]$cmd.ExecuteNonQuery()
      $cmd.Dispose()
    }
    $tx.Commit()
  } catch {
    $err = $_
    try { $tx.Rollback() } catch { }
    throw $err
  }
}

function Set-People($conn, $people, [string]$rosterAt) {
  $tx = $conn.BeginTransaction()
  try {
    $cmd = $conn.CreateCommand(); $cmd.Transaction = $tx; $cmd.CommandText = 'DELETE FROM [People]'
    [void]$cmd.ExecuteNonQuery()
    foreach ($p in $people) {
      $cmd = $conn.CreateCommand(); $cmd.Transaction = $tx
      $cmd.CommandText = 'INSERT INTO [People] ([Soeid], [FullName], [AccessRole], [IsActive]) VALUES (?, ?, ?, ?)'
      Add-Param $cmd 'VarWChar' $p.Soeid; Add-Param $cmd 'VarWChar' $p.Name
      Add-Param $cmd 'VarWChar' $p.Role; Add-Param $cmd 'Boolean' ([bool]$p.Active)
      [void]$cmd.ExecuteNonQuery()
    }
    Set-Meta $conn 'RosterAt' $rosterAt $tx
    $tx.Commit()
  } catch {
    $err = $_
    try { $tx.Rollback() } catch { }
    throw $err
  }
}

# ---------- Settings ----------
# '' when the copy is off. Throws, in plain words, when the setting can't be used.
function Get-AccessPath([string]$dataDir) {
  $f = Join-Path $dataDir 'access-path.txt'
  if (-not [System.IO.File]::Exists($f)) { return '' }
  $line = [System.IO.File]::ReadAllLines($f) | ForEach-Object { $_.Trim().Trim('"').Trim() } | Where-Object { $_ -and -not $_.StartsWith('#') } | Select-Object -First 1
  if (-not $line) { return '' }
  if ($line -notmatch '^([A-Za-z]:\\|\\\\)') { throw 'access-path.txt needs a full path, such as T:\Scope Reports.' }
  if ($line.Contains(';')) { throw 'access-path.txt: the path can''t contain a semicolon.' }
  # Teams and OneDrive sync into the user's own profile, and nobody else can open a file there.
  foreach ($bad in @($env:USERPROFILE, $env:OneDrive, $env:OneDriveCommercial)) {
    if ($bad -and ($line.TrimEnd('\') + '\').StartsWith($bad.TrimEnd('\') + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
      throw 'access-path.txt points to a folder on this computer or in OneDrive. Use a shared drive folder: syncing can corrupt an Access file.'
    }
  }
  if ($line -match '\.accdb$') { return $line }
  return $line.TrimEnd('\') + '\ScopeQM.accdb'
}

# ---------- Reading the event files ----------
function New-MirrorState([string]$dataDir) {
  return @{
    DataDir = $dataDir
    Offsets = @{}         # event file -> how far we have read
    Pending = @{}         # seq -> event, read here but not known to be in Access
    Known = $null         # seqs in Access; $null until we have looked
    LastId = [int64]0     # the last Access row we know of
    FileId = ''           # which Access file that is, so a new or restored one is noticed
    Skipped = @{}         # seq -> events Access refused
    RosterAt = ''         # the roster.json we last checked against Access
    LastCheck = [DateTime]::MinValue
  }
}
function Reset-Mirror($st) {
  $st.Offsets = @{}; $st.Pending = @{}; $st.Known = $null; $st.LastId = [int64]0; $st.FileId = ''; $st.RosterAt = ''
  $st.LastCheck = [DateTime]::MinValue
}
function Limit([string]$s, [int]$n) { if ($s.Length -gt $n) { return $s.Substring(0, $n) }; return $s }

$MirrorLineRe = [regex]'^\{"seq":(?:"([^"\\]+)"|(\d+)),"at":(\d+),"by":"([^"\\]*)"'
$MirrorTypeRe = [regex]'"type":"([^"\\]+)"'
$MirrorEpoch = New-Object DateTime 1970, 1, 1, 0, 0, 0, ([DateTimeKind]::Utc)

function Add-Pending($st, [string]$line, [string]$source) {
  $m = $MirrorLineRe.Match($line)
  if (-not $m.Success) { return }   # not one of ours: skip, never repair
  $seq = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value }
  if ($seq.Length -gt 64) { return }
  if ($st.Pending.ContainsKey($seq) -or $st.Skipped.ContainsKey($seq) -or ($st.Known -and $st.Known.Contains($seq))) { return }
  $type = ''
  if ($line.Length -lt 20000) { try { $type = [string]($line | ConvertFrom-Json).e.type } catch { } }
  if (-not $type) { $t = $MirrorTypeRe.Match($line); if ($t.Success) { $type = $t.Groups[1].Value } }
  $at = [int64]$m.Groups[3].Value
  $st.Pending[$seq] = @{
    Seq = $seq; At = $at; AtUtc = $MirrorEpoch.AddSeconds([Math]::Floor($at / 1000))
    By = (Limit $m.Groups[4].Value 32); Type = (Limit $type 40); Line = $line; Source = (Limit $source 255)
  }
}

function Read-Events($st) {
  $paths = New-Object 'System.Collections.Generic.List[string]'
  $legacy = Join-Path $st.DataDir 'ops.jsonl'
  if ([System.IO.File]::Exists($legacy)) { $paths.Add($legacy) }
  foreach ($p in [System.IO.Directory]::GetFiles((Join-Path $st.DataDir 'events'), '*.jsonl')) { $paths.Add($p) }
  foreach ($p in $paths) {
    try {
      $from = if ($st.Offsets.ContainsKey($p)) { [int64]$st.Offsets[$p] } else { [int64]0 }
      $fs = New-Object System.IO.FileStream($p, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
      try {
        if ($fs.Length -eq $from) { continue }
        if ($fs.Length -lt $from) { $from = [int64]0 }
        [void]$fs.Seek($from, [System.IO.SeekOrigin]::Begin)
        $buf = New-Object byte[] ([int]($fs.Length - $from))
        $got = 0
        while ($got -lt $buf.Length) { $n = $fs.Read($buf, $got, $buf.Length - $got); if ($n -le 0) { break }; $got += $n }
      } finally { $fs.Dispose() }
      if ($got -le 0) { continue }
      $last = [Array]::LastIndexOf($buf, [byte]10, $got - 1)   # up to the last complete line
      if ($last -lt 0) { continue }
      $name = [System.IO.Path]::GetFileName($p)
      foreach ($l in $MirrorUtf8.GetString($buf, 0, $last + 1).Split([char]10)) {
        $l = $l.Trim()
        if ($l) { Add-Pending $st $l $name }
      }
      $st.Offsets[$p] = $from + $last + 1
    } catch { }   # busy for a moment (OneDrive, antivirus): next time
  }
}

# The roster with the time it was saved, or $null when there is none we can read.
function Read-People([string]$dataDir) {
  $f = Join-Path $dataDir 'roster.json'
  try {
    if (-not [System.IO.File]::Exists($f)) { return $null }
    $at = [System.IO.File]::GetLastWriteTimeUtc($f).ToString('yyyy-MM-dd HH:mm:ss')
    $r = [System.IO.File]::ReadAllText($f, $MirrorUtf8) | ConvertFrom-Json
  } catch { return $null }
  $seen = @{}
  $people = New-Object System.Collections.ArrayList
  foreach ($p in $r) {
    $id = Limit ([string]$p.soeid) 32
    if (-not $id -or $seen.ContainsKey($id)) { continue }
    $seen[$id] = $true
    [void]$people.Add(@{ Soeid = $id; Name = (Limit ([string]$p.name) 120); Role = (Limit ([string]$p.accessRole) 20); Active = ($p.active -ne $false) })
  }
  return @{ At = $at; People = $people }
}

# ---------- Copying ----------
# Held only while copying. $null when another computer has it.
function Open-MirrorLock([string]$file) {
  try { return New-Object System.IO.FileStream("$file.scope-lock", [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None) }
  catch {
    # PowerShell wraps what .NET throws, so look inside.
    for ($e = $_.Exception; $e; $e = $e.InnerException) {
      if ($e -is [System.UnauthorizedAccessException]) { throw 'this computer can open the Access folder but can''t create files in it.' }
      if ($e -is [System.IO.IOException]) { return $null }
    }
    throw
  }
}

function Copy-Pending($st, $conn) {
  $rows = @($st.Pending.Values | Sort-Object { $_.At }, { $_.Seq })
  $done = 0
  $i = 0
  while ($i -lt $rows.Count) {
    if ($Status -and $Status.Stop) { break }
    $batch = New-Object System.Collections.ArrayList
    $chars = 0
    while ($i -lt $rows.Count -and $batch.Count -lt $MirrorBatchRows -and ($batch.Count -eq 0 -or $chars + $rows[$i].Line.Length -le $MirrorBatchChars)) {
      [void]$batch.Add($rows[$i]); $chars += $rows[$i].Line.Length; $i++
    }
    $refused = @{}
    try { Add-Rows $conn $batch }
    catch {
      # One bad event must not hold up the rest: find it. If Access itself is gone, the
      # check below throws and the whole pass is tried again later.
      foreach ($x in $batch) {
        try { Add-Rows $conn @($x) }
        catch { $why = $_.Exception.Message; [void](Get-MaxId $conn); $refused[$x.Seq] = $why }
      }
    }
    foreach ($x in $batch) {
      $st.Pending.Remove($x.Seq)
      if ($refused.ContainsKey($x.Seq)) { $st.Skipped[$x.Seq] = $refused[$x.Seq] }
      else { [void]$st.Known.Add($x.Seq); $done++ }
    }
  }
  $st.LastId = Get-MaxId $conn
  return $done
}

function Copy-People($st, $conn) {
  $r = Read-People $st.DataDir
  if (-not $r) { return }
  # Only a newer roster replaces the one in Access, so a computer that hasn't synced the
  # lead's latest edit can't put the old one back.
  if ([string]::CompareOrdinal($r.At, (Get-Meta $conn 'RosterAt')) -gt 0) { Set-People $conn $r.People $r.At }
  $st.RosterAt = $r.At
}

# No file yet: build it here, where it's fast, then put it on the shared drive in one go.
function Build-AccessFile($st, [string]$file) {
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('scope-access-' + [guid]::NewGuid().ToString('N') + '.accdb')
  try {
    Reset-Mirror $st
    New-AccessFile $tmp
    $st.Known = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    Read-Events $st
    $conn = Open-Access $tmp
    try { $n = Copy-Pending $st $conn; Copy-People $st $conn; $st.FileId = Get-Meta $conn 'FileId' } finally { Close-Access $conn }
    if ($Status -and $Status.Stop) { return 0 }
    [System.IO.File]::Copy($tmp, "$file.new", $true)
    [System.IO.File]::Move("$file.new", $file)
    return $n
  } finally { try { [System.IO.File]::Delete($tmp) } catch { } }
}

# One look: returns @{ State = ok | busy | away; Copied = <events> }.
function Invoke-MirrorPass($st, [string]$file) {
  if (-not [System.IO.Directory]::Exists([System.IO.Path]::GetDirectoryName($file))) { return @{ State = 'away'; Copied = 0 } }
  Read-Events $st
  $rosterFile = Join-Path $st.DataDir 'roster.json'
  $rosterAt = if ([System.IO.File]::Exists($rosterFile)) { [System.IO.File]::GetLastWriteTimeUtc($rosterFile).ToString('yyyy-MM-dd HH:mm:ss') } else { $st.RosterAt }
  $recheck = ([DateTime]::UtcNow - $st.LastCheck).TotalMinutes -ge $MirrorRecheckMin
  if ($st.Known -and $st.Pending.Count -eq 0 -and $rosterAt -eq $st.RosterAt -and -not $recheck -and [System.IO.File]::Exists($file)) { return @{ State = 'ok'; Copied = 0 } }

  $lock = Open-MirrorLock $file
  if (-not $lock) { return @{ State = 'busy'; Copied = 0 } }
  $conn = $null
  try {
    if (-not [System.IO.File]::Exists($file)) {
      $n = Build-AccessFile $st $file
    } else {
      $conn = Open-Access $file
      $id = Get-Meta $conn 'FileId'
      if (-not $id) { throw 'that Access file wasn''t made by Scope QM. Use another folder or file name.' }
      # Another file than last time, or an older backup of it: start over from what it has.
      if (-not $st.Known -or $st.FileId -ne $id -or (Get-MaxId $conn) -lt $st.LastId) {
        Reset-Mirror $st
        $st.Known = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
        $st.FileId = $id
      }
      foreach ($s in (Get-SeqsAfter $conn $st.LastId)) { [void]$st.Known.Add($s); $st.Pending.Remove($s) }
      Read-Events $st
      $n = Copy-Pending $st $conn
      Copy-People $st $conn
    }
    $st.LastCheck = [DateTime]::UtcNow
    return @{ State = 'ok'; Copied = $n }
  } finally { Close-Access $conn; $lock.Dispose() }
}

if ($Library) { return }

# ---------- Background loop (server.ps1 starts it) ----------
$ErrorActionPreference = 'Stop'
$state = New-MirrorState $MirrorDataDir
$total = 0
while (-not $Status.Stop) {
  $wait = 30
  try {
    $file = Get-AccessPath $MirrorDataDir
    if (-not $file) { $Status.State = 'off'; $Status.Message = '' }
    else {
      $r = Invoke-MirrorPass $state $file
      $total += $r.Copied
      if ($r.State -eq 'away') {
        $Status.State = 'away'; $wait = 120
        $Status.Message = 'Access copy: this computer can''t open the shared drive folder. Teammates'' computers copy your work.'
      } elseif ($r.State -eq 'ok') {
        $Status.State = 'ok'; $Status.Copied = $total
        $Status.Message = if ($state.Skipped.Count) { "Access copy: on, but Access refused $($state.Skipped.Count) event(s): $(@($state.Skipped.Values)[0])" } else { 'Access copy: on and up to date.' }
      }
      # busy: another computer is copying, so nothing to say
    }
  } catch {
    $wait = 120
    $why = $_.Exception.Message
    if ($_.Exception.InnerException) { $why = $_.Exception.InnerException.Message }
    $Status.State = 'error'
    $Status.Message = if ($why -match 'not registered|80040154') { 'Access copy: this computer has no Access driver. Teammates'' computers copy your work.' } else { "Access copy: not working, will try again. The queue isn't affected. $why" }
    Reset-Mirror $state   # we can't be sure what was saved: ask Access again next time
  }
  for ($i = 0; $i -lt $wait * 2 -and -not $Status.Stop; $i++) { Start-Sleep -Milliseconds 500 }
}
