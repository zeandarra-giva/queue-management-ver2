# Scope QM: start here

Scope QM is the queue-management part of Scope Lite (Home, My queue, Team Management) with no host laptop. `README.md` explains how it works and how the team sets it up.

1. **No host.** Each person runs `start.bat`, which starts a `127.0.0.1`-only `app/server.ps1`. It appends to its own `data/events/<user>-<machine>.jsonl` and merges every file (plus a read-only legacy `data/ops.jsonl`) in `at` order for `GET /api/ops`. Never write to another computer's file. Never add a feature that needs one machine to stay on.
2. **`seq` is an id, not a position.** New events carry their `eid` as `seq`, and legacy events keep their numbers. Code may use `seq` as a key but must not sort or compare it as a number.
3. **The work laptop:** Windows PowerShell 5.1, nothing to install, no admin, no build step, no npm. Node and `tools/*.mjs` are for development on the Mac only. The team gets `start.bat`, `app/` and `data/` only (`node tools/pack.mjs`), so anything the app needs at run time goes in `app/`.
4. **This repo is public.** No real names, SOEIDs, hosts, share paths or partner-site names in tracked files. Real data lives in gitignored `data/` and test data in a scratch folder.
5. **The event log stays backwards-compatible** with Scope Lite's, so an old `ops.jsonl` keeps folding. Follow `docs/CONVENTIONS.md` for front-end code.
6. Test with two copies against one scratch data folder before shipping. Stop only the servers you started, by PID.
