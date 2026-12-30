# Scope QM

The queue-management part of Scope Lite (**Home**, **My queue** and the **Team Management** settings that drive the hand-out) with **no host laptop**.

Scope Lite and the old QueueManager both need one person's laptop to run the server for everyone. If that laptop sleeps, shuts down or loses its wifi, the whole team loses the queue. Scope QM removes that dependency: **everyone runs their own copy**, and the team meets in a shared data folder.

## How it works

```
 Analyst A's laptop                Team folder (share)                Analyst B's laptop
 browser ─▶ start.bat (127.0.0.1)   data\roster.json                   browser ─▶ start.bat (127.0.0.1)
              │ writes only ───────▶ data\events\A-LAPTOP1.jsonl ◀──── reads │
              │ reads ─────────────▶ data\events\B-LAPTOP2.jsonl ◀──── writes only
                                    data\ops.jsonl (old Scope Lite log, read-only)
```

- `start.bat` starts a small PowerShell server (`app\server.ps1`) that **only this computer can open** (`http://127.0.0.1:8080`). No firewall prompt, no IP address to share, nothing to install.
- What you do (sign in, load an export, tag a ticket, log a manual entry) is appended to **your own file** in `data\events\`. **No two computers ever write the same file**, so there is no locking and nothing to corrupt over the network.
- Every 5 seconds your copy reads everyone's files, merges them in time order and hands the log to the browser, which works out the queue exactly as Scope Lite does. Every computer sees the same files, so every computer reaches the same queue. When two people's browsers hand out the same new ticket at once, the earliest assignment wins everywhere.

### What happens when…

| | |
|---|---|
| **Your laptop is off, asleep or offline** | Nobody else notices. Their copies keep reading and writing the team folder. |
| **Your wifi or VPN drops** | The header shows *Offline: team folder unreachable*. You still see the queue as it was, but changes won't save, and automatic hand-out pauses on your computer until the folder is back. Then you catch up within seconds. |
| **You double-click start.bat twice** | The second one opens the copy that's already running. |
| **The lead updates the roster** | Everyone picks it up on the next refresh. |
| **Someone else's change** | Shows on your screen within about 5–15 seconds. The share itself can lag a few seconds. |
| **The ServiceNow export is due** | Today's QM owner gets a reminder (see [Loading tickets](#loading-tickets-and-the-qm-reminder)). Anyone can load it, and after one load everyone's reminder clears. |
| **The person who loaded the export logs off** | Nothing changes. The tickets and who got them are already on the share. |

## Set up (lead, once)

1. Put the app on the team share, where everyone on the team can **read and write**. On the Mac, `node tools/pack.mjs` builds `dist/Scope QM/` with only what the team needs: `start.bat`, `app\` and `data\`. Copy that folder to the share.
2. Copy `data\roster.example.json` to `data\roster.json` and fill in the team (SOEID, name, `Lead` or `Analyst`, active).
3. **Coming from Scope Lite?** Copy its `data\ops.jsonl` into this `data\` folder. It is read as-is and never changed, so all history, settings, rota and queues carry over. New events go into `data\events\`.
4. Tell the team: double-click `start.bat` in the team folder. Optional: a desktop shortcut to `start.bat`.
5. In **Team Management**, set the Proci rota (Schedule & coverage), the queues (Queues) and the shift times and targets (Team settings).

`docs/deployment.html` shows all of this as one diagram.

**Updating later:** run `node tools/pack.mjs` again and copy only `start.bat` and `app\` over the team folder. **Never replace `data\`**: it holds the roster and everyone's history. Then ask everyone to reload the page (or close the window and run `start.bat` again if `server.ps1` changed). A copy still running old code can undo newer settings when it saves them, so don't leave anyone on the old version.

`data\` is gitignored; real team data never goes into this repo.

### When someone can't open the team share: use the Teams channel's Files

If anyone on the team, such as a vendor colleague on a remote desktop, can't open the network share but is in the team's Teams channel, keep Scope QM in the channel's **Files** instead and sync it with OneDrive. Nobody writes anyone else's file, so OneDrive never has two versions of one file to merge. If it ever makes a conflict copy anyway, Scope QM counts each event once.

1. **Lead, once:** in the Teams channel, open **Files** and create a folder **Scope QM**. Upload the whole app folder into it: code, `start.bat` and `data\`, including `roster.json` and, if you're coming from Scope Lite, `ops.jsonl`.
2. **Everyone, once:** in Teams → Files → Scope QM, click **Sync**, or **Add shortcut to OneDrive**. The folder appears in File Explorer under the company's name.
3. **Everyone, once:** in File Explorer, right-click the **Scope QM** folder and choose **Always keep on this device**, so the files are on the computer and not only in the cloud.
4. **Every day:** double-click `start.bat` in your synced Scope QM folder.

- **Everyone uses the same place.** If some people run it from the share and others from Teams, the two groups can't see each other's work. Switch the whole team at once.
- Someone else's change takes up to about a minute to reach you, depending on OneDrive.
- **Updates reach everyone automatically:** when the lead replaces the code files in the Teams folder, OneDrive delivers them. Never replace `data\`.
- **Check first on the remote desktop:** the OneDrive sync client is there, the synced folder shows up in File Explorer, and `start.bat` runs from it. Some companies block `.bat` or `.ps1` files in SharePoint libraries.

### Keeping the app on your own disk (optional)

If starting from the share is slow, copy `start.bat` and `app\` to your own disk and point it at the team's data folder:

```
start.bat -DataDir "<team folder>\data"
```

## Access copy, for reports (optional)

Scope QM can keep a live copy of the log in an Access file, so reports can be built in Access. The event files stay the record, and the app never reads the Access file.

- **Test first:** on a work laptop, run `tools\access-test\test-access.bat -ShareDir "<shared drive folder>"`. It uses made-up data and deletes it afterwards.
- **Turn it on:** in `data\`, create `access-path.txt` with one line: a shared drive folder where teammates can create files. A `\\server\...` path is safest, because drive letters can differ between laptops. **Never a folder that Teams or OneDrive syncs**, which can corrupt an Access file. Delete `access-path.txt` to turn it off.
- Every running copy looks for new events about every 30 seconds, and one computer copies at a time. Someone who can't open the shared drive can still use Scope QM: teammates' computers copy their events.
- **Tables to report from** (local time, same numbers as the app):
  - `Tickets`: one row per INC, with `QueuedAt`, `AssignedTo`, `AssignedAt`, `CurrentTag`, `TaggedAt` and `FinishedAt`. `WaitMinutes` is queue to assigned, `AnalystMinutes` assigned to finished, `E2EMinutes` queue to finished. Finished means tagged Resolved or Transferred; until then the last two are blank.
  - `TicketHistory`, `EndOfDay` and 13 more: notes, 3-Strike, manual entries, queues, imports, shifts, rota, leave and settings. `docs/ACCESS-TABLES.md` lists them all and how they join.
- **Behind them:** `Events` (the whole log; `Body` is the full event, `AtUtc` is UTC), `People` (the roster) and `Meta` (Scope QM's own notes: leave it alone). Add your own queries, but don't edit any of these tables: Scope QM overwrites changes.
- The report tables fill while someone who can open the shared drive has the Scope QM page open and in view, usually within a couple of minutes.
- **If the file is lost or damaged,** rename it. The next copy builds a new one from the event files. Your own queries stay in the renamed file, so keep a backup.
- The small window says whether the copy is on. If it has a problem, the queue isn't affected.

## Loading tickets and the QM reminder

- **Anyone can load the ServiceNow export**, from **Import data** in the header. The header also shows everyone how fresh the data is (Healthy, Due or Stale) and who loaded it last.
- **Load into** is a multi-select dropdown: tick **Standard INC** and/or any active **3-Strike** queue, then drop each export in its own box. Don't load EERS or the other INC queues separately: their tickets come out of the Standard INC export (see Queues below).
- The new tickets are handed out as soon as they load. The import writes to the loader's own file, so they can close their laptop straight after.
- **QM owner:** today's **Proci Backup** (Weekend Support at the weekend), from the Proci rota. When the export is older than *Remind to load a new export after* (Team settings, default 45 min), the QM owner gets a **Time to upload tickets** window with a chime, on any page: *Upload CSV now*, *Later*, or *Snooze 5 / 10 / 15 min*. A banner stays on their Home and My queue until someone loads.
- The first reminder of the day waits for the QM owner's shift to start. If the export is still not loaded one reminder period later, **everyone** is told. Nothing reminds outside shift hours.

## Queues

Team Management → **Queues**. Anyone on the team can add or edit a queue (**Edit** opens a window), and every change is listed under **Activity** and sent to everyone's bell.

| Kind | Where its tickets come from |
|---|---|
| **Standard INC** | The team's incident export. Takes every INC ticket no other queue claims. Always on. |
| **EERS** | Tickets in the Standard INC export with one of its keywords. Dedicated to the Proci Backup. |
| **INC queue** | More queues out of the same Standard INC export: tickets with one of its **keywords** first, then tickets in its **assignment groups** (the export's `assignment_group` column). |
| **3-Strike** | Its own regional ServiceNow view and export, worked in a time window with a cutoff. |

Each queue can also have:

- **Dedicated analyst and/or role** (Main Proci, Proci Backup, Weekend Support): a soft preference. They get the queue's tickets while on shift and under their limit; otherwise everyone does. Tickets handed out while they were away move to them when they're back, unless someone moved a ticket by hand. Rebalance leaves dedicated tickets alone.
- **SLO / SLA hours**: the queue's own targets. Empty uses Team settings. P1 always uses the Critical targets.
- **★ Priority**: its tickets are handed out first and listed first on Home.
- **Colour tag**: the colour of its pill on Home, where the Team queue can also be filtered by queue.
- **ServiceNow filter string** (or view): for reference. If it names an assignment group, the edit window offers to copy it into *Assignment groups*.

Changing a queue's groups, priority or active state re-routes open tickets straight away. New keywords apply from the next load, because descriptions aren't stored.

## Check on the work laptop before the team switches

Scope Lite only needed PowerShell on the host. Scope QM needs it on **every** laptop that uses it, so check these on two or three laptops first:

- [ ] `start.bat` runs and the app opens. On a locked-down laptop, check that `$ExecutionContext.SessionState.LanguageMode` prints `FullLanguage`.
- [ ] Everyone can **create files** in `data\events\` on the share, not only read.
- [ ] Two laptops at once: a ticket tagged on one shows on the other within about 15 seconds.
- [ ] Laptop clocks agree (domain-joined laptops sync themselves). The merge orders events by each laptop's clock.
- [ ] If you use the Teams channel's Files (see above), run the same checks on the vendor's remote desktop.

## What's in it, and what isn't

**In:** Home (team queue with queue filter, EERS, 3-Strike, verifying manual entries, queue health, tickets per person, today's schedule, ServiceNow export import, rebalance), My queue (my tickets, 3-Strike, my manual entries, end of day), the QM upload reminder, Team Management (**Team**: Today's BAU and the roster with "In queue"; schedule and coverage; attendance; queues; team settings), and the Account profile.

**Left out** (they stay in Scope Lite): Handover, Ticket Explorer, Reports, Knowledge Base, Copilot and Suggestions. Without the Knowledge Base, "Resolved" is a plain tag here rather than "Resolve with code". Events those pages wrote in an imported `ops.jsonl` are kept and ignored.

## For developers

Plain HTML, CSS and JS with no build step, and a PowerShell 5.1 server that uses only what ships with Windows. Everything the team runs is in `app/` (`index.html`, `css/`, `js/`, `fonts/`, `server.ps1`); `docs/`, `tools/` and these notes stay in the repo. See `docs/CONVENTIONS.md` and `CLAUDE.md`.

- Run on a Mac: `pwsh app/server.ps1 -DataDir <a scratch data folder>`. Without `-DataDir` it uses `data/` next to `start.bat`.
- Access copy on a Mac (no driver there, so a stand-in database): `pwsh tools/access-test/test-access.ps1 -Fake tools/access-test/fake-access.ps1`.
- Package for the team: `node tools/pack.mjs` writes `dist/Scope QM/` (`start.bat`, `app/`, and a `data/` holding only `roster.example.json`). `dist/` is gitignored.
- Test data: copy a roster into the scratch folder first (`cp data/roster.example.json <scratch>/data/roster.json`, or your own), then run `node tools/make-test-data.mjs --into <scratch>/data`. It writes 13 weeks of made-up history as an old-style `ops.jsonl`, which the server merges like any other file, plus two exports to load in `<scratch>/data/demo-exports/`.
- Two copies on one data folder on one Mac: start the second against a symlink to the same folder (the one-copy lock is keyed by the folder's path), on another port.
- Headless check: start Chrome with `--remote-debugging-port=9333`, then run `node tools/check.mjs <url> <script.js> [shot.png] [width]`.
