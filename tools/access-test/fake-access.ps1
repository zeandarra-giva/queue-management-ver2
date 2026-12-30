# Stand-in for the Access section of app/access-mirror.ps1, so the rest can be tested on a Mac:
#   pwsh tools/access-test/test-access.ps1 -Fake tools/access-test/fake-access.ps1
# The "database" is a JSON file. It keeps what matters: unique seqs and all-or-nothing batches.
function Save-Fake($c) { [System.IO.File]::WriteAllText($c.Path, (ConvertTo-Json -InputObject $c.Db -Depth 6 -Compress)) }
function Open-Access([string]$file) { return @{ Path = $file; Db = ([System.IO.File]::ReadAllText($file) | ConvertFrom-Json -AsHashtable) } }
function Close-Access($conn) { }
function New-AccessFile([string]$file) { Save-Fake @{ Path = $file; Db = @{ Seqs = @(); Meta = @{ FileId = [guid]::NewGuid().ToString('N') }; People = @(); Tables = @{} } } }
function Get-Meta($conn, [string]$key) { return [string]$conn.Db.Meta[$key] }
function Get-MaxId($conn) { return [int64]@($conn.Db.Seqs).Count }
function Get-RowCount($conn) { return [int64]@($conn.Db.Seqs).Count }
function Get-SeqsAfter($conn, [int64]$id) { return ,@(@($conn.Db.Seqs) | Select-Object -Skip $id) }
function Add-Rows($conn, $rows) {
  $have = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($s in @($conn.Db.Seqs)) { [void]$have.Add($s) }
  foreach ($x in $rows) { if (-not $have.Add($x.Seq)) { throw "duplicate $($x.Seq)" } }
  $conn.Db.Seqs = @($conn.Db.Seqs) + @($rows | ForEach-Object { $_.Seq })
  Save-Fake $conn
}
function Set-People($conn, $people, [string]$rosterAt) { $conn.Db.People = @($people); $conn.Db.Meta['RosterAt'] = $rosterAt; Save-Fake $conn }
function Set-Meta($conn, [string]$key, [string]$value, $tx = $null) { $conn.Db.Meta[$key] = $value; Save-Fake $conn }
function Initialize-ReportTables($conn) {
  if ((Get-Meta $conn 'ReportVersion') -eq $MirrorReportVersion) { return }
  foreach ($t in $MirrorReports.Keys) { $conn.Db.Tables[$t] = @{} }
  $conn.Db.Meta['ReportEvents'] = '0'; Set-Meta $conn 'ReportVersion' $MirrorReportVersion
}
function Get-RowMarks($conn, [string]$table) { $m = @{}; foreach ($k in $conn.Db.Tables[$table].Keys) { $m[$k] = $conn.Db.Tables[$table][$k][0] }; return $m }
function Write-ReportRows($conn, [string]$table, $changes) {
  foreach ($c in $changes) {
    $has = $conn.Db.Tables[$table].ContainsKey($c.Key)
    if ($has -ne [bool]$c.Old) { throw "row $($c.Key): expected there = $($c.Old), is $has" }
    if ($null -eq $c.Fields) { $conn.Db.Tables[$table].Remove($c.Key) } else { $conn.Db.Tables[$table][$c.Key] = @($c.Mark) + @($c.Fields) }
  }
  Save-Fake $conn
}
function Read-Cell($conn, [string]$table, [string]$key, [string]$col) {
  $row = $conn.Db.Tables[$table][$key]
  if ($null -eq $row) { return $null }
  for ($i = 1; $i -lt $MirrorReports[$table].Count; $i++) { if ($MirrorReports[$table][$i].Split(':')[0] -eq $col) { return $row[$i] } }
}
