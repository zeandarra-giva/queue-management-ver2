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
# Events is the whole log. The rest ($MirrorReports) are the readable tables: the page
# works them out (js\reports.js) with the app's own rules and server.ps1 passes them on.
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

# The report tables: what js\reports.js works out, one clean table each. Every line it sends is
# table, key, mark, then these columns in this order. T<n> = text, M = long text, D = local date and time,
# N = whole number, Y = yes/no. Change them together with js\reports.js and raise the version:
# the tables are then made again from scratch, which loses nothing.
$MirrorReportVersion = '1'
$MirrorReports = @{
  # Tickets
  Tickets = @('Incident:T40', 'ShortDescription:T255', 'Priority:T40', 'QueueId:T40', 'QueueName:T120', 'CreatedAt:D', 'QueuedAt:D', 'AssignedTo:T120', 'AssignedToSoeid:T32', 'AssignedAt:D', 'CurrentTag:T20', 'TaggedAt:D', 'FinishedAt:D', 'WaitMinutes:N', 'AnalystMinutes:N', 'E2EMinutes:N', 'AnalystTime:T20', 'E2ETime:T20', 'IsOpen:Y', 'AssignmentGroup:T120', 'ServiceNowState:T40')
  TicketHistory = @('HistoryKey:T80', 'Incident:T40', 'HappenedAt:D', 'ActionType:T30', 'Details:T255', 'AssignedTo:T120', 'TagSet:T20', 'DoneBy:T120', 'DoneBySoeid:T32', 'NoteText:T255')
  TicketNotes = @('NoteKey:T80', 'Incident:T40', 'WrittenAt:D', 'WrittenBy:T120', 'WrittenBySoeid:T32', 'NoteText:M')
  StrikeAssignments = @('StrikeKey:T120', 'Incident:T40', 'WorkDay:D', 'QueueId:T40', 'QueueName:T120', 'AssignedTo:T120', 'AssignedToSoeid:T32', 'AssignedAt:D', 'ByHand:Y', 'AssignedBy:T120', 'AssignedBySoeid:T32', 'ReasonText:T255')
  StrikeAttempts = @('StrikeKey:T120', 'Incident:T40', 'WorkDay:D', 'QueueId:T40', 'StrikeNumber:N', 'WasReached:Y', 'AttemptedAt:D', 'AttemptedBy:T120', 'AttemptedBySoeid:T32')
  ManualEntries = @('EntryId:T64', 'Incident:T40', 'HandledAt:D', 'LoggedAt:D', 'Analyst:T120', 'Soeid:T32', 'AssignmentGroup:T120', 'ActionsTaken:M', 'ReasonText:M', 'EntryStatus:T20', 'DecidedBy:T120', 'DecidedAt:D', 'DecisionNote:T255')
  # Queues and loads
  Queues = @('QueueId:T40', 'QueueName:T120', 'QueueKind:T20', 'IsActive:Y', 'IsPriority:Y', 'WindowStart:T10', 'WindowEnd:T10', 'CutoffMinutes:N', 'Keywords:M', 'AssignmentGroups:M', 'DedicatedTo:T120', 'DedicatedRole:T30', 'SloHours:T10', 'SlaHours:T10', 'ServiceNowView:M')
  Imports = @('ImportId:T64', 'QueueId:T40', 'QueueName:T120', 'FileName:T255', 'RowsInFile:N', 'NewTickets:N', 'UpdatedTickets:N', 'LoadedBy:T120', 'LoadedBySoeid:T32', 'LoadedAt:D', 'WasUndone:Y')
  QueueMembership = @('MemberKey:T60', 'WorkDay:D', 'Analyst:T120', 'Soeid:T32', 'InQueue:T10', 'TicketLimit:N', 'ChangedBy:T120', 'ChangedAt:D')
  Settings = @('SettingKey:T64', 'SettingName:T255', 'SettingValue:M', 'ChangedBy:T120', 'ChangedAt:D')
  # People's time
  ShiftSignins = @('SigninKey:T60', 'WorkDay:D', 'Analyst:T120', 'Soeid:T32', 'DutyRole:T30', 'ShiftName:T30', 'FirstSignInAt:D', 'LastChangeAt:D', 'WasEdited:Y', 'EditReason:T255')
  ShiftPlans = @('PlanKey:T60', 'WeekStart:D', 'Analyst:T120', 'Soeid:T32', 'ShiftName:T30')
  ShiftDays = @('ShiftKey:T60', 'WorkDay:D', 'Analyst:T120', 'Soeid:T32', 'ShiftName:T30')
  RotaWeeks = @('WeekKey:T20', 'WeekStart:D', 'ProciName:T120', 'ProciSoeid:T32', 'IsOneOff:Y')
  Leave = @('LeaveId:T64', 'Analyst:T120', 'Soeid:T32', 'FirstDay:D', 'LastDay:D', 'NoteText:T255', 'IsCancelled:Y', 'AddedBy:T120', 'AddedAt:D')
  # Summary
  EndOfDay = @('DayKey:T60', 'WorkDay:D', 'Analyst:T120', 'Soeid:T32', 'IncGiven:N', 'IncClosed:N', 'IncOnHold:N', 'ManualVerified:N', 'StrikeGiven:N', 'StrikeFinished:N', 'StrikeNotFinished:N', 'StrikePending:N', 'TotalHandled:N')
}
# The ones people open first are filled first; the rest follow in name order.
$MirrorReportOrder = @('EndOfDay', 'Tickets') + @($MirrorReports.Keys | Where-Object { $_ -ne 'EndOfDay' -and $_ -ne 'Tickets' -and $_ -ne 'TicketHistory' } | Sort-Object) + @('TicketHistory')
$MirrorReportSeconds = 60     # then let go of the lock and carry on next time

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
  # Empty text goes in as Null: Access can refuse empty strings, and Is Null is easier to query.
  if ($null -eq $value -or ($value -is [string] -and $value -eq '')) { $p.Value = [DBNull]::Value } else { $p.Value = $value }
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

function Initialize-ReportTables($conn) {
  if ((Get-Meta $conn 'ReportVersion') -eq $MirrorReportVersion) { return }
  foreach ($t in $MirrorReports.Keys) {
    $cmd = $conn.CreateCommand(); $cmd.CommandText = "DROP TABLE [$t]"
    try { [void]$cmd.ExecuteNonQuery() } catch { }   # not there yet
    $cols = @($MirrorReports[$t] | ForEach-Object {
        $n, $k = $_.Split(':')
        $type = switch ($k[0]) { 'T' { "TEXT($($k.Substring(1)))" } 'M' { 'MEMO' } 'D' { 'DATETIME' } 'N' { 'LONG' } 'Y' { 'BIT' } }
        "[$n] $type"
      })
    $cols[0] += " CONSTRAINT pk$t PRIMARY KEY"
    $cmd = $conn.CreateCommand(); $cmd.CommandText = "CREATE TABLE [$t] ($($cols -join ', '), [SyncMark] TEXT(20))"
    [void]$cmd.ExecuteNonQuery()
  }
  Set-Meta $conn 'ReportEvents' '0'
  Set-Meta $conn 'ReportVersion' $MirrorReportVersion
}

# key -> mark for every row of a report table.
function Get-RowMarks($conn, [string]$table) {
  $marks = @{}
  $key = $MirrorReports[$table][0].Split(':')[0]
  $cmd = $conn.CreateCommand(); $cmd.CommandText = "SELECT [$key], [SyncMark] FROM [$table]"
  $r = $cmd.ExecuteReader()
  try { while ($r.Read()) { $marks[$r.GetString(0)] = [string]$r.GetValue(1) } } finally { $r.Close() }
  return $marks
}

# Each change is @{ Key; Mark; Fields; Old }: Fields $null = delete, Old = the row is there now.
# All of them or none.
function Write-ReportRows($conn, [string]$table, $changes) {
  $cols = $MirrorReports[$table]
  $names = @($cols | ForEach-Object { $_.Split(':')[0] })
  $kinds = @($cols | ForEach-Object { $_.Split(':')[1] })
  $insert = "INSERT INTO [$table] ([$($names -join '], [')], [SyncMark]) VALUES ($((@('?') * ($names.Count + 1)) -join ', '))"
  $inv = [System.Globalization.CultureInfo]::InvariantCulture
  $tx = $conn.BeginTransaction()
  try {
    foreach ($c in $changes) {
      if ($c.Old) {
        $cmd = $conn.CreateCommand(); $cmd.Transaction = $tx
        $cmd.CommandText = "DELETE FROM [$table] WHERE [$($names[0])] = ?"
        Add-Param $cmd 'VarWChar' $c.Key
        [void]$cmd.ExecuteNonQuery(); $cmd.Dispose()
      }
      if ($null -eq $c.Fields) { continue }
      $cmd = $conn.CreateCommand(); $cmd.Transaction = $tx; $cmd.CommandText = $insert
      Add-Param $cmd 'VarWChar' $c.Key
      for ($i = 1; $i -lt $names.Count; $i++) {
        $v = [string]$c.Fields[$i - 1]
        switch ($kinds[$i][0]) {
          'T' { Add-Param $cmd 'VarWChar' (Limit $v ([int]$kinds[$i].Substring(1))) }
          'M' { Add-Param $cmd 'LongVarWChar' $v }
          'N' { if ($v) { Add-Param $cmd 'Integer' ([int]$v) } else { Add-Param $cmd 'Integer' $null } }
          'Y' { Add-Param $cmd 'Boolean' ($v -eq '1') }
          'D' { if ($v) { Add-Param $cmd 'Date' ([DateTime]::ParseExact($v, 'yyyy-MM-dd HH:mm:ss', $inv)) } else { Add-Param $cmd 'Date' $null } }
        }
      }
      Add-Param $cmd 'VarWChar' $c.Mark
      [void]$cmd.ExecuteNonQuery(); $cmd.Dispose()
    }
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
    Report = $null        # the page's latest report rows, and the last ones we finished saving
    ReportId = ''
    ReportStamp = ''      # changes with every write, so another computer's is noticed
    Marks = $null         # table -> key -> mark: what the report tables hold
  }
}
function Reset-Mirror($st) {
  $st.Offsets = @{}; $st.Pending = @{}; $st.Known = $null; $st.LastId = [int64]0; $st.FileId = ''; $st.RosterAt = ''
  $st.ReportId = ''; $st.ReportStamp = ''; $st.Marks = $null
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

# Bring the report tables in line with the page's latest rows, writing only what changed.
# Returns $true when it's all there, $false when there is more to do next time.
function Copy-Report($st, $conn) {
  $rep = $st.Report
  if (-not $rep -or $st.ReportId -eq $rep.Id) { return $true }
  Initialize-ReportTables $conn
  # A computer that hasn't synced everyone's latest events mustn't put older rows back.
  if ([int64](Get-Meta $conn 'ReportEvents') -gt $rep.Events) { $st.ReportId = $rep.Id; return $true }
  # Somebody else wrote since we last looked (or we never have): ask Access what's there.
  $stamp = Get-Meta $conn 'ReportStamp'
  if (-not $st.Marks -or $st.ReportStamp -ne $stamp) {
    $st.Marks = @{}
    foreach ($t in $MirrorReports.Keys) { $st.Marks[$t] = Get-RowMarks $conn $t }
  }
  $want = @{}; $todo = @{}
  foreach ($t in $MirrorReports.Keys) { $want[$t] = @{}; $todo[$t] = New-Object System.Collections.ArrayList }
  foreach ($part in $rep.Parts) {
    foreach ($l in $part.Split([char]10)) {
      $f = $l.Split([char[]]@([char]9), 4)
      if ($f.Length -lt 4 -or -not $want.ContainsKey($f[0]) -or $want[$f[0]].ContainsKey($f[1])) { continue }
      $t = $f[0]; $want[$t][$f[1]] = $true
      $old = $st.Marks[$t][$f[1]]
      if ($old -eq $f[2]) { continue }
      $cells = $f[3].Split([char]9)
      if ($cells.Length -ne $MirrorReports[$t].Count - 1) { throw "report rows for $t don't match this version. Reload the Scope QM page." }
      [void]$todo[$t].Add(@{ Key = $f[1]; Mark = $f[2]; Fields = $cells; Old = ($null -ne $old) })
    }
  }
  foreach ($t in $MirrorReports.Keys) {
    foreach ($k in $st.Marks[$t].Keys) { if (-not $want[$t].ContainsKey($k)) { [void]$todo[$t].Add(@{ Key = $k; Mark = ''; Fields = $null; Old = $true }) } }
  }
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $wrote = $false; $done = $true
  foreach ($t in $MirrorReportOrder) {
    for ($i = 0; $i -lt $todo[$t].Count; $i += $MirrorBatchRows) {
      if ($sw.Elapsed.TotalSeconds -gt $MirrorReportSeconds -or ($Status -and $Status.Stop)) { $done = $false; break }
      if (-not $wrote) { $st.ReportStamp = [guid]::NewGuid().ToString('N'); Set-Meta $conn 'ReportStamp' $st.ReportStamp; $wrote = $true }
      $batch = $todo[$t].GetRange($i, [Math]::Min($MirrorBatchRows, $todo[$t].Count - $i))
      Write-ReportRows $conn $t $batch
      foreach ($c in $batch) { if ($null -eq $c.Fields) { $st.Marks[$t].Remove($c.Key) } else { $st.Marks[$t][$c.Key] = $c.Mark } }
    }
    if (-not $done) { break }
  }
  if (-not $wrote) { $st.ReportStamp = $stamp }
  if ($done) { Set-Meta $conn 'ReportEvents' ([string]$rep.Events); $st.ReportId = $rep.Id }
  return $done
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
    try { $n = Copy-Pending $st $conn; Copy-People $st $conn; Initialize-ReportTables $conn; [void](Copy-Report $st $conn); $st.FileId = Get-Meta $conn 'FileId' } finally { Close-Access $conn }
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
  $reportDue = $st.Report -and $st.ReportId -ne $st.Report.Id
  if ($st.Known -and -not $reportDue -and $st.Pending.Count -eq 0 -and $rosterAt -eq $st.RosterAt -and -not $recheck -and [System.IO.File]::Exists($file)) { return @{ State = 'ok'; Copied = 0 } }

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
      Initialize-ReportTables $conn
      [void](Copy-Report $st $conn)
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
      $state.Report = $Status.Report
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
