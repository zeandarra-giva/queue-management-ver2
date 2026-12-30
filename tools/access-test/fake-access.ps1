# Stand-in for the Access section of app/access-mirror.ps1, so the rest can be tested on a Mac:
#   pwsh tools/access-test/test-access.ps1 -Fake tools/access-test/fake-access.ps1
# The "database" is a JSON file. It keeps what matters: unique seqs and all-or-nothing batches.
function Save-Fake($c) { [System.IO.File]::WriteAllText($c.Path, (ConvertTo-Json -InputObject $c.Db -Depth 6 -Compress)) }
function Open-Access([string]$file) { return @{ Path = $file; Db = ([System.IO.File]::ReadAllText($file) | ConvertFrom-Json -AsHashtable) } }
function Close-Access($conn) { }
function New-AccessFile([string]$file) { Save-Fake @{ Path = $file; Db = @{ Seqs = @(); Meta = @{ FileId = [guid]::NewGuid().ToString('N') }; People = @() } } }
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
