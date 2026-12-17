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

## Set up (lead, once)

1. Put the app on the team share, where everyone on the team can **read and write**. On the Mac, `node tools/pack.mjs` builds `dist/Scope QM/` with only what the team needs: `start.bat`, `app\` and `data\`. Copy that folder to the share. To update later, replace `start.bat` and `app\` only, never `data\`.
2. Copy `data\roster.example.json` to `data\roster.json` and fill in the team (SOEID, name, `Lead` or `Analyst`, active).
3. **Coming from Scope Lite?** Copy its `data\ops.jsonl` into this `data\` folder. It is read as-is and never changed, so all history, settings, rota and queues carry over. New events go into `data\events\`.
4. Tell the team: double-click `start.bat` in the team folder. Optional: a desktop shortcut to `start.bat`.

`data\` is gitignored; real team data never goes into this repo.

### Keeping the app on your own disk (optional)

If starting from the share is slow, copy `start.bat` and `app\` to your own disk and point it at the team's data folder:

```
start.bat -DataDir "<team folder>\data"
```

## Check on the work laptop before the team switches

Scope Lite only needed PowerShell on the host. Scope QM needs it on **every** laptop that uses it, so check these on two or three laptops first:

- [ ] `start.bat` runs and the app opens. On a locked-down laptop, check that `$ExecutionContext.SessionState.LanguageMode` prints `FullLanguage`.
- [ ] Everyone can **create files** in `data\events\` on the share, not only read.
- [ ] Two laptops at once: a ticket tagged on one shows on the other within about 15 seconds.
- [ ] Laptop clocks agree (domain-joined laptops sync themselves). The merge orders events by each laptop's clock.
- [ ] If the team folder is a OneDrive or SharePoint-synced folder rather than a network share, expect sync delays of up to a minute. It still works, because nobody writes anyone else's file.

## What's in it, and what isn't

**In:** Home (team queue, EERS, 3-Strike, verifying manual entries, queue health, tickets per person, today's schedule, ServiceNow export import, rebalance), My queue (my tickets, 3-Strike, my manual entries, end of day), Team Management (roster and "In queue", schedule and coverage, attendance, queues, team settings), and the Account profile.

**Left out** (they stay in Scope Lite): Handover, Ticket Explorer, Reports, Knowledge Base, Copilot and Suggestions. Without the Knowledge Base, "Resolved" is a plain tag here rather than "Resolve with code". Events those pages wrote in an imported `ops.jsonl` are kept and ignored.

## For developers

Plain HTML, CSS and JS with no build step, and a PowerShell 5.1 server that uses only what ships with Windows. Everything the team runs is in `app/` (`index.html`, `css/`, `js/`, `fonts/`, `server.ps1`); `docs/`, `tools/` and these notes stay in the repo. See `docs/CONVENTIONS.md` and `CLAUDE.md`.

- Run on a Mac: `pwsh app/server.ps1 -DataDir <a scratch data folder>`. Without `-DataDir` it uses `data/` next to `start.bat`.
- Package for the team: `node tools/pack.mjs` writes `dist/Scope QM/` (`start.bat`, `app/`, and a `data/` holding only `roster.example.json`). `dist/` is gitignored.
- Test data for a made-up roster: `node tools/make-test-data.mjs --into <scratch>/data`. This writes an old-style `ops.jsonl`, which the server merges like any other file.
- Headless check: start Chrome with `--remote-debugging-port=9333`, then run `node tools/check.mjs <url> <script.js> [shot.png] [width]`.
