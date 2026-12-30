# The Access tables

How Scope QM's data is laid out in `ScopeQM.accdb`. The design follows Scope Lite's data plan (`docs/ACCESS-MIGRATION.md` in the Scope Lite project).

## The rules

1. **The event files are the record.** `data/events/*.jsonl` is written first. Access is a copy that can always be rebuilt from it, so nothing in Scope QM reads Access.
2. **The app decides, Access stores.** Who owns a ticket, what an undone load removes and what counts at end of day are worked out once, by the app (`js/reports.js` uses `queue.js`, `strike.js`, `rota.js`, `schedule.js` and `eod.js`). PowerShell only saves the rows.
3. **One table per kind of thing.** Tables join on shared columns: `Soeid` (and `AssignedToSoeid`, `DoneBySoeid` and so on), `Incident` and `QueueId`. The joins aren't enforced, because rows arrive in batches.

## Source tables

| Table | One row per |
|---|---|
| `Events` | thing that happened: the whole log. Times in `AtUtc` are UTC |
| `People` | person on the roster |
| `Meta` | note Scope QM keeps for itself |

## Report tables (local time)

| Table | One row per | Key |
|---|---|---|
| `Tickets` | INC: queue time, assigned to and at, tag, finished, wait / analyst / end-to-end minutes | `Incident` |
| `TicketHistory` | step of an INC: loaded, assigned, moved, tagged, opened, 3-Strike | `HistoryKey` |
| `TicketNotes` | note on an INC | `NoteKey` |
| `StrikeAssignments` | INC handed out in a 3-Strike window | `StrikeKey` |
| `StrikeAttempts` | contact attempt, reached or not | `StrikeKey` |
| `ManualEntries` | INC logged by hand, and the lead's decision | `EntryId` |
| `Queues` | queue and its settings | `QueueId` |
| `Imports` | ServiceNow export loaded, including undone ones | `ImportId` |
| `QueueMembership` | person × day put in or out of the queue | `MemberKey` |
| `Settings` | team setting: current value, who changed it last | `SettingKey` |
| `ShiftSignins` | person × day signed in: role, shift, first sign-in | `SigninKey` |
| `ShiftPlans` | person × week: planned Early or Late | `PlanKey` |
| `ShiftDays` | person × day: a one-day shift change | `ShiftKey` |
| `RotaWeeks` | week: its Proci | `WeekKey` |
| `Leave` | leave, including cancelled | `LeaveId` |
| `EndOfDay` | person × day: what they handled | `DayKey` |

`SyncMark`, the last column of each, is how Scope QM notices changed rows. Leave it alone.

```mermaid
erDiagram
  People ||--o{ Events : ByUser
  People ||--o{ Tickets : AssignedToSoeid
  People ||--o{ ManualEntries : Soeid
  People ||--o{ ShiftSignins : Soeid
  People ||--o{ ShiftPlans : Soeid
  People ||--o{ ShiftDays : Soeid
  People ||--o{ RotaWeeks : ProciSoeid
  People ||--o{ Leave : Soeid
  People ||--o{ QueueMembership : Soeid
  People ||--o{ EndOfDay : Soeid
  Queues ||--o{ Tickets : QueueId
  Queues ||--o{ Imports : QueueId
  Queues ||--o{ StrikeAssignments : QueueId
  Tickets ||--o{ TicketHistory : Incident
  Tickets ||--o{ TicketNotes : Incident
  Tickets ||--o{ StrikeAssignments : Incident
  StrikeAssignments ||--o| StrikeAttempts : StrikeKey
```

## What differs from Scope Lite's plan

- **No host.** That plan has one server own the database. Here any laptop that can open the shared drive copies to it, one at a time, behind a lock file.
- **Only changed rows are written,** because the shared drive is slow. The plan replaced whole tables.
- **Plain table names** (`Tickets`, not `tbl_Tickets`), because `Events`, `People` and `Meta` were already in use.
- **Added** `EndOfDay`, the waiting and end-to-end times on `Tickets`, and `Meta`.
- **Left out** handovers, resolutions and resolution codes, suggestions, and end-of-day history from the previous tool: Scope QM doesn't have those pages. Any such events in an old `ops.jsonl` are still in `Events`.

## Changing a table

Edit `$MirrorReports` in `app/access-mirror.ps1` and the matching `add(...)` in `app/js/reports.js`, and raise `$MirrorReportVersion`. Scope QM then makes the report tables again and refills them. Run `tools/access-test` afterwards.
