// Queue: real INC tickets from the ServiceNow export, handed out automatically.
//
// Replaces the team's QueueManager tool (vault: QueueManager Mechanics, D13–D18):
//  - Team settings: SLA/SLO targets, shift times, EERS keywords. Lead edits, everyone follows.
//  - Sign-in records today's role and shift (shiftStart) for attendance; it doesn't decide
//    who gets tickets.
//  - Import: drop the ServiceNow CSV. Rows are deduped by INC number; a row only
//    replaces what we have when its sys_updated_on is newer. The description is
//    read once for the EERS keywords and never stored (it's full of personal data).
//  - Assignment: the moment tickets load, EERS tickets go to today's Proci Backup and
//    the rest to whoever holds the fewest open tickets, among everyone scheduled
//    to work today (lead, 2026-11-19; signed in or not). Every assignment carries its
//    reason. ServiceNow's "assigned to" doesn't decide it: every ticket is shared out.
//    With "Hand out automatically" on (Team settings), any open browser hands out new
//    unassigned tickets as soon as they load, so nobody has to press a button.
//  - Rebalance (anyone; also automatic for untouched tickets): moves tickets so today's handled counts are even,
//    and moves tickets off people who aren't working today (leave, rest day).
//  - My tickets: a working view. The owner tags each ticket (Assigned / On Hold /
//    Transferred / Resolved) and adds notes. Transferred counts as handled (D17).
//
// Everything is an event in the shared ops log (see qm.js), folded the same way in
// every browser. ServiceNow stays the system of record: nothing is written back.
;(function () {
  const { html, cls, attrs, icon, uid } = S
  const qm = S.qm
  const HOUR = 3600e3
  const INC_RE = /^INC\d{7,}$/
  const CODE_RE = /^[A-Z]{2,5}-[A-Z]{2,5}-\d{2,3}$/
  const clipS = (x, n) => String(x == null ? '' : x).trim().slice(0, n)
  const TAGS = ['Assigned', 'On Hold', 'Transferred', 'Resolved']
  const TAG_TONE = { Assigned: 'sky', 'On Hold': 'warn', Transferred: 'navy', Resolved: 'good' }
  const OPEN_TAGS = ['Assigned', 'On Hold']
  const CHUNK = 150 // rows per import event, to stay well under the server's body limit

  // ---------- Team settings (D14) ----------
  // Seeded from QueueManager's tbl_GlobalSettings / tbl_Queues / tbl_Shifts (2026-11-12).
  const SETTINGS = [
    // SLA targets (team, 2026-11-24): regular INC 4 h, EERS 1 h, critical 30 min.
    // Critical = priority 1 in the export; it beats EERS when a ticket is both.
    { key: 'inc.sloHours', group: 'Targets', label: 'Regular INC: SLO', unit: 'hours', type: 'num', def: 4 },
    { key: 'inc.slaHours', group: 'Targets', label: 'Regular INC: SLA', unit: 'hours', type: 'num', def: 4 },
    { key: 'eers.sloHours', group: 'Targets', label: 'EERS: SLO', unit: 'hours', type: 'num', def: 1 },
    { key: 'eers.slaHours', group: 'Targets', label: 'EERS: SLA', unit: 'hours', type: 'num', def: 1 },
    { key: 'crit.sloHours', group: 'Targets', label: 'Critical (P1): SLO', unit: 'hours (0.5 = 30 minutes)', type: 'num', def: 0.5 },
    { key: 'crit.slaHours', group: 'Targets', label: 'Critical (P1): SLA', unit: 'hours (0.5 = 30 minutes)', type: 'num', def: 0.5 },
    { key: 'early.start', group: 'Shifts', label: 'Early shift starts', type: 'time', def: '05:00' },
    { key: 'early.end', group: 'Shifts', label: 'Early shift ends', type: 'time', def: '14:00' },
    { key: 'late.start', group: 'Shifts', label: 'Late shift starts', type: 'time', def: '06:00' },
    { key: 'late.end', group: 'Shifts', label: 'Late shift ends', type: 'time', def: '15:00' },
    { key: 'minEarly', group: 'Shifts', label: 'At least on Early', unit: 'people, each weekday', type: 'num', def: 2 },
    { key: 'minLate', group: 'Shifts', label: 'At least on Late', unit: 'people, each weekday', type: 'num', def: 1 },
    { key: 'cutoffMinutes', group: 'Shifts', label: 'Stop handing out tickets', unit: 'minutes before the shift ends', type: 'num', def: 30 },
    { key: 'eersKeywords', group: 'Assignment', label: 'EERS keywords', unit: 'whole words, comma-separated, in the short description or description', type: 'text', def: 'EERS, #EERS', hidden: true }, // now on the EERS queue (Queues tab); kept to seed it from older logs // QueueManager's keywords (lead, 2026-11-19; 'entitlement' matched too much)
    { key: 'autoHandout', group: 'Assignment', label: 'Hand out new tickets automatically', unit: 'as soon as they load, to everyone scheduled today', type: 'bool', def: true },
    { key: 'pool.mainProci', group: 'Assignment', label: 'Main Proci gets regular tickets', type: 'bool', def: true },
    { key: 'pool.backup', group: 'Assignment', label: 'Proci Backup gets regular tickets too', type: 'bool', def: true },
    { key: 'uploadReminder', group: 'Data', label: 'Remind to load a new export after', unit: 'minutes', type: 'num', def: 45 },
    { key: 'snowUrl', group: 'Data', label: 'ServiceNow address', unit: 'e.g. https://yourcompany.service-now.com: every INC number opens that ticket in ServiceNow', type: 'url', def: '' },
    { key: 'exportTz', group: 'Data', label: 'Time zone of the export\'s dates', type: 'tz', def: 'local' },
  ]
  const TZ_OPTIONS = [['local', "Same as this computer's clock"], ...Array.from({ length: 27 }, (_, i) => i - 12).flatMap((h) => (h === 5 ? [[String(h), 'UTC+5'], ['5.5', 'UTC+5:30']] : [[String(h), h === 0 ? 'UTC' : `UTC${h > 0 ? '+' : ''}${h}`]]))]
  const def = Object.fromEntries(SETTINGS.map((s) => [s.key, s.def]))

  // ---------- Queues (Team settings) ----------
  // Each ServiceNow export Scope loads belongs to a queue. The standard INC queue runs all
  // day. 3-Strike queues are separate ServiceNow views, one per region, each worked in its
  // own window (PHT) from the team's 3-Strike Monitoring Schedule (lead, 2026-11-24). Their
  // tickets are handed out automatically when the window opens, until the cutoff; after the
  // cutoff only the Proci or a lead hands out. A ticket handed out but not attempted by
  // the end of the window is "Not finished in window". Times are edited here when daylight
  // saving moves the regions' working hours.
  const DEFAULT_QUEUES = [
    { id: 'inc', kind: 'inc', name: 'Standard INC', view: '', start: '', end: '', cutoff: 0, active: true },
    // EERS (lead, 2026-12-02): not a separate export but the INC tickets whose short
    // description or description has one of its keywords. They go to the Proci Backup.
    // Inactive = no ticket is tagged EERS on the next loads.
    { id: 'eers', kind: 'eers', name: 'EERS', view: '', start: '', end: '', cutoff: 0, active: true, keywords: 'EERS, #EERS', dedicatedRole: 'PROCI_BACKUP' },
    { id: 'strike-nam', kind: 'strike', name: 'NAM & LATAM', view: 'NAM - 3 Strike (2 Hours)', start: '06:00', end: '08:00', cutoff: 30, active: true },
    { id: 'strike-apac-xin', kind: 'strike', name: 'APAC (excl. India)', view: 'APAC (Excluding India) - 3 Strike (2 Hours)', start: '08:00', end: '11:30', cutoff: 30, active: true },
    { id: 'strike-apac', kind: 'strike', name: 'APAC (incl. India)', view: 'APAC - 3 Strike (2 Hours)', start: '11:30', end: '16:00', cutoff: 30, active: true },
  ]
  const TIME_RE = /^\d{2}:\d{2}$/
  // Queue settings like QueueManager's (lead, 2026-12-17). Kinds, from the id:
  //  inc     the Standard INC queue: one, always on, takes every INC ticket no other queue claims
  //  eers    the INC tickets matching its keywords (normalise tags them EERS)
  //  group   (ids grp-…) more INC queues, from the same Standard INC export: a ticket goes to
  //          the first one whose keywords match, else whose assignment group it is in
  //  strike  a regional 3-Strike view: its own export, worked in a window
  // Every queue can have a dedicated analyst and/or role (a soft preference: falls back to
  // everyone else when they're not on shift or are at their limit) and a colour tag. INC
  // queues (inc, eers, group) also have SLO/SLA hours ('' = Team settings' targets) and a
  // priority flag (their tickets are handed out first). view is the ServiceNow filter string
  // or view the export is made from, for reference.
  const QUEUE_COLORS = { blue: '#2f6fde', teal: '#0f8a86', green: '#2e8540', amber: '#c27c0e', red: '#c2362f', pink: '#c2408a', purple: '#7a4fd0', slate: '#5f6b7a' }
  const QUEUE_ROLES = [['MAIN_PROCI', 'Main Proci'], ['PROCI_BACKUP', 'Proci Backup (QM)'], ['WEEKEND_SUPPORT', 'Weekend Support']]
  const kindOf = (id) => (id === 'inc' ? 'inc' : id === 'eers' ? 'eers' : /^grp-/.test(id) ? 'group' : 'strike')
  const isIncKind = (k) => k === 'inc' || k === 'eers' || k === 'group'
  const hoursOrBlank = (x) => (x === '' || x == null || isNaN(Number(x)) || Number(x) <= 0 ? '' : Math.round(Number(x) * 100) / 100)
  const splitList = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean)
  function cleanQueue(q) {
    if (!q || typeof q !== 'object' || !/^[a-z0-9-]{2,40}$/.test(q.id || '')) return null
    const kind = kindOf(q.id)
    const out = { id: q.id, kind, name: String(q.name || '').trim().slice(0, 60), view: String(q.view || '').trim().slice(0, 400), start: String(q.start || ''), end: String(q.end || ''), cutoff: Math.max(0, Number(q.cutoff) || 0), active: kind === 'inc' || q.active !== false }
    out.dedicatedTo = /^[A-Za-z0-9_.-]{1,40}$/.test(q.dedicatedTo || '') ? q.dedicatedTo : ''
    // EERS saved before roles existed went to the Proci Backup: keep that.
    const role = q.dedicatedRole === undefined && kind === 'eers' ? 'PROCI_BACKUP' : q.dedicatedRole
    out.dedicatedRole = QUEUE_ROLES.some(([k]) => k === role) ? role : ''
    out.color = QUEUE_COLORS[q.color] ? q.color : ''
    if (isIncKind(kind)) { out.slo = hoursOrBlank(q.slo); out.sla = hoursOrBlank(q.sla); out.priority = q.priority === true }
    if (kind === 'eers' || kind === 'group') out.keywords = String(q.keywords || '').trim().slice(0, 300)
    if (kind === 'group') out.groups = String(q.groups || '').trim().slice(0, 400)
    if (kind !== 'strike') { out.start = ''; out.end = ''; out.cutoff = 0 }
    if (!out.name) return null
    if (kind === 'strike' && !(TIME_RE.test(out.start) && TIME_RE.test(out.end) && out.start < out.end)) return null
    return out
  }
  // Which INC queue a ticket is in (lead, 2026-12-17): EERS when it matched EERS's keywords;
  // else the group queue whose keywords it matched when it was loaded (kq); else the first
  // group queue (priority ones first) with its assignment group; else Standard INC.
  // Inactive queues claim nothing.
  function routeOf(t, queues) {
    const act = queues.filter((q) => q.active)
    if (t.eers && act.some((q) => q.kind === 'eers')) return 'eers'
    if (t.kq && act.some((q) => q.id === t.kq && q.kind === 'group')) return t.kq
    const g = String(t.group || '').trim().toLowerCase()
    if (g) {
      const grp = act.filter((q) => q.kind === 'group').sort((a, b) => (b.priority ? 1 : 0) - (a.priority ? 1 : 0))
        .find((q) => splitList(q.groups).some((x) => x.toLowerCase() === g))
      if (grp) return grp.id
    }
    return 'inc'
  }
  // The group queues whose keywords a load checks, in the order they win.
  const keywordQueues = (queues) => queues.filter((q) => q.active && q.kind === 'group' && splitList(q.keywords).length).sort((a, b) => (b.priority ? 1 : 0) - (a.priority ? 1 : 0))
  // The assignment group a ServiceNow filter names, to fill in "Assignment groups".
  const groupFromFilter = (f) => { const m = String(f || '').match(/assignment_group\.name(?:=|LIKE|STARTSWITH)([^^]+)/i); return m ? m[1].trim() : '' }

  // ---------- Fold ----------
  // Memoised on the loaded log: every render reads the same folded view.
  let memo = { events: null }
  const isLead = (soeid) => ((qm.roster.find((p) => p.soeid === soeid) || {}).accessRole === 'Lead')
  const dayOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim()

  // ---------- 3-Strike ----------
  // Strikes done: the higher of what Scope logged since the ticket went On Hold and
  // "Contact attempt N" in the ServiceNow short description (the team writes it there).
  const ATTEMPT_RE = /contact\s*attempt\s*#?\s*([123])/i
  // Strikes done: the higher of the attempts Scope logged since the user was last reached
  // and "Contact attempt N" in the ServiceNow short description.
  function strikeCount(t) {
    const m = ATTEMPT_RE.exec(t.short || '')
    const logs = (t.sk || []).map((w) => w.log).filter(Boolean).sort((a, b) => a.at - b.at)
    let logged = 0
    for (const l of logs) logged = l.reached ? 0 : logged + 1
    return Math.max(m ? Number(m[1]) : 0, logged)
  }
  // Who can hand out or move 3-Strike tickets by hand, at any time (also after the cutoff):
  // the day's Main Proci, Proci Backup or Weekend Support, or a lead (lead, 2026-11-24).
  function canOverrideStrikes(soeid, day) {
    if (isLead(soeid)) return true
    const r = S.rota && S.rota.dayRoles(day)
    return !!r && (r.main === soeid || r.backup === soeid || r.weekend === soeid)
  }
  const TIME_DAY_RE = /^\d{4}-\d{2}-\d{2}$/
  const queueName = (queues, id) => ((queues.find((q) => q.id === id) || {}).name || id)

  function fold(events) {
    const undone = new Set(events.filter((ev) => ev.e && ev.e.type === 'importUndo').filter((ev) => {
      const imp = events.find((x) => x.e && x.e.type === 'ticketsImported' && x.e.importId === ev.e.importId)
      return imp && (ev.by === imp.by || isLead(ev.by))
    }).map((ev) => ev.e.importId))
    const settings = { ...def }
    const settingsLog = []
    const withEers = (list) => (list.some((q) => q.kind === 'eers') ? list : [list[0], { ...DEFAULT_QUEUES[1], keywords: String(settings.eersKeywords || DEFAULT_QUEUES[1].keywords) }, ...list.slice(1)])
    let queues = DEFAULT_QUEUES.map((q) => ({ ...q }))
    const inQueue = new Map() // `${day}|${soeid}` -> { on, limit, by, at }
    let queuesBy = null
    const queuesLog = [] // { by, at, from, to }: every saved change to the queues, for the Queues tab
    const presence = new Map() // `${day}|${soeid}` -> { soeid, duty, shift, at }
    const tickets = new Map()
    const imports = new Map()
    // Resolution codes logged or edited on the Knowledge Base page (codeSave) and archived or
    // restored there (codeArchive). Anyone on the roster can do either; every change is kept.
    const codeDefs = new Map() // code -> { cause, sub, title, steps, runbook, by, at, editBy, editAt }
    const codeArch = new Map() // code -> { archived, by, at }
    const codeLog = new Map() // code -> [{ what, by, at, note }]
    const logCode = (code, x) => { const l = codeLog.get(code) || []; l.push(x); codeLog.set(code, l) }
    const codeUsed = (code) => { for (const t of tickets.values()) if (t.res && t.res.code === code) return true; return false }
    for (const ev of events) {
      const e = ev.e || {}
      // Team settings and queues: anyone on the roster can change them (lead, 2026-12-02; was
      // leads only). Every save is recorded with who and when, and goes to everyone's bell.
      if (e.type === 'settingsSet' && qm.roster.some((p) => p.soeid === ev.by) && e.values && typeof e.values === 'object') {
        for (const [k, v] of Object.entries(e.values)) if (k in def) { settingsLog.push({ key: k, from: settings[k], to: v, by: ev.by, at: ev.at }); settings[k] = v }
      } else if (e.type === 'queueSet' && TIME_DAY_RE.test(e.day || '') && e.soeid && qm.roster.some((p) => p.soeid === ev.by)) {
        // Team roster → In queue: put someone in or out of today's hand-out whether or not
        // they've signed in, with an optional ticket limit for the day. Anyone on the roster
        // can switch anyone (lead, 2026-12-02; was leads and the day's Proci only).
        const lim = Number(e.limit)
        inQueue.set(`${e.day}|${e.soeid}`, { on: e.on === null || e.on === undefined ? null : !!e.on, limit: lim > 0 ? Math.floor(lim) : null, by: ev.by, at: ev.at })
      } else if (e.type === 'queuesSet' && qm.roster.some((p) => p.soeid === ev.by) && Array.isArray(e.queues)) {
        const list = withEers(e.queues.map(cleanQueue).filter(Boolean))
        if (list.some((q) => q.id === 'inc') && new Set(list.map((q) => q.id)).size === list.length) { queuesLog.push({ by: ev.by, at: ev.at, seq: ev.seq, from: queues, to: list }); queues = list; queuesBy = { by: ev.by, at: ev.at } }
      } else if (e.type === 'shiftStart' && e.day) {
        // firstAt: their first sign-in today (edits to role or shift don't count as signing in).
        const prev = presence.get(`${e.day}|${ev.by}`)
        presence.set(`${e.day}|${ev.by}`, { soeid: ev.by, duty: e.duty, shift: e.shift, at: ev.at, day: e.day, edited: !!e.edited, firstAt: prev ? prev.firstAt : ev.at })
      } else if (e.type === 'ticketsImported' && !undone.has(e.importId) && Array.isArray(e.rows)) {
        // queue: which export this is (older loads have none: the standard INC queue).
        const qid = /^[a-z0-9-]{2,40}$/.test(e.queue || '') ? e.queue : 'inc'
        // Standard INC and EERS exports are both INC tickets worked all day; anything else is
        // a 3-Strike queue. An EERS export's tickets are all EERS (set when it's read).
        const strikeQ = qid !== 'inc' && qid !== 'eers'
        const imp = imports.get(e.importId) || { id: e.importId, queue: qid, by: ev.by, at: ev.at, day: dayOf(ev.at), file: e.file || '', total: e.total || 0, rows: 0, added: 0, updated: 0, ns: [] }
        imports.set(e.importId, imp)
        for (const r of e.rows) {
          if (!r || !INC_RE.test(r.n)) continue
          imp.rows++; imp.ns.push(r.n)
          let t = tickets.get(r.n)
          if (!t) {
            t = { ...r, eers: strikeQ ? '' : r.eers, kq: strikeQ ? '' : (r.kq || ''), firstSeen: ev.at, incSeen: strikeQ ? null : ev.at, importId: e.importId, lastImport: strikeQ ? null : e.importId, lastQueue: strikeQ ? null : qid, to: null, assignedAt: null, reason: '', assignedBy: null, tag: 'Assigned', tagAt: null, tagBy: null, notes: [], history: [], opens: [], sk: [] }
            tickets.set(r.n, t)
            imp.added++
          } else {
            if ((r.updated || 0) > (t.updated || 0)) { const keep = t.eers; const keepK = t.kq; Object.assign(t, r); if (strikeQ) { t.eers = keep; t.kq = keepK } else t.kq = r.kq || ''; imp.updated++ } else if (!strikeQ) { t.eers = r.eers; t.kq = r.kq || ''; t.sn = r.sn } // keywords may have changed
            if (!strikeQ) { t.lastImport = e.importId; t.lastQueue = qid; if (!t.incSeen) t.incSeen = ev.at }
          }
        }
      } else if (e.type === 'ticketsAssigned' && !undone.has(e.importId) && Array.isArray(e.list)) {
        for (const a of e.list) {
          const t = a && tickets.get(a.n)
          const target = a && qm.roster.find((p) => p.soeid === a.to)
          if (!t || !target) continue
          if (t.to && !(e.override && qm.roster.some((p) => p.soeid === ev.by))) continue // first assignment wins; anyone on the roster can move a ticket (lead, 2026-11-19)
          t.history.push({ kind: 'assign', to: a.to, what: t.to ? `moved from ${nameOf(t.to)} to ${target.name}` : `assigned to ${target.name}`, by: ev.by, at: ev.at, note: a.reason || '' })
          Object.assign(t, { to: a.to, assignedAt: ev.at, reason: a.reason || '', assignedBy: ev.by })
        }
      } else if (e.type === 'ticketTag' && TAGS.includes(e.tag)) {
        const t = tickets.get(e.n)
        if (t && (ev.by === owner(t) || isLead(ev.by))) {
          const res = e.tag === 'Resolved' && e.res && typeof e.res === 'object' && /^[A-Z]{2,5}-[A-Z]{2,5}-\d{2,3}$/.test(e.res.code || '') ? { ...e.res, by: ev.by, at: ev.at } : null
          t.history.push({ kind: 'tag', tag: e.tag, what: `tagged ${e.tag}${res ? ` with ${res.code}` : ''}`, by: ev.by, at: ev.at, note: '' })
          Object.assign(t, { tag: e.tag, tagAt: ev.at, tagBy: ev.by, res: e.tag === 'Resolved' ? res : null })
          // On Hold: the ticket leaves this queue in ServiceNow for the user's regional
          // 3-Strike queue, and comes back to Scope through that queue's export.
        }
      } else if (e.type === 'strikeAssign' && TIME_DAY_RE.test(e.day || '') && /^[a-z0-9-]{2,40}$/.test(e.queue || '') && Array.isArray(e.list)) {
        // A 3-Strike window's tickets handed out: automatically by any browser while the
        // window is open (first hand-out wins), or by the day's Proci or a lead at any time
        // (override: moves a ticket, or hands out after the cutoff).
        const over = !!e.override
        if (over && !canOverrideStrikes(ev.by, e.day)) continue
        if (!qm.roster.some((p) => p.soeid === ev.by)) continue
        const key = `${e.day}|${e.queue}`
        for (const a of e.list) {
          const t = a && tickets.get(a.n)
          if (!t || !qm.roster.some((p) => p.soeid === a.to)) continue
          const w = t.sk.find((x) => x.key === key)
          if (w && (!over || w.log)) continue // first hand-out wins; an attempted one stays put
          if (w) Object.assign(w, { to: a.to, at: ev.at, by: ev.by, reason: String(a.reason || ''), override: true })
          else t.sk.push({ key, day: e.day, queue: e.queue, to: a.to, at: ev.at, by: ev.by, reason: String(a.reason || ''), override: over, log: null })
          t.history.push({ what: `3-Strike ${e.day} (${queueName(queues, e.queue)}) ${w ? 'moved' : 'given'} to ${nameOf(a.to)}`, by: ev.by, at: ev.at, note: String(a.reason || '') })
        }
      } else if (e.type === 'strikeLog') {
        // A contact attempt on a handed-out 3-Strike ticket. Reached: logged, and the ticket
        // carries on in ServiceNow. Not reached: the next strike. Not reached on Strike 3:
        // Resolved (set it Resolved in ServiceNow too).
        const t = tickets.get(e.n)
        const w = t && t.sk.find((x) => x.key === e.key)
        if (!w || w.log || !(ev.by === w.to || canOverrideStrikes(ev.by, w.day))) continue
        const n = strikeCount(t) + 1
        w.log = { strike: n, reached: !!e.reached, by: ev.by, at: ev.at }
        if (e.reached) t.history.push({ what: `reached the user on Strike ${n}`, by: ev.by, at: ev.at, note: '' })
        else if (n >= 3) {
          t.history.push({ what: 'Strike 3: user not reached, Resolved', by: ev.by, at: ev.at, note: '' })
          Object.assign(t, { tag: 'Resolved', tagAt: ev.at, tagBy: ev.by, res: null, strikeClosed: true })
        } else t.history.push({ what: `Strike ${n}: user not reached`, by: ev.by, at: ev.at, note: '' })
      } else if (e.type === 'ticketOpened') {
        // Someone clicked the INC link to open the ticket in ServiceNow. Every click is kept;
        // the history shows the first one per person after each assignment.
        const t = tickets.get(e.n)
        if (!t || !qm.roster.some((p) => p.soeid === ev.by)) continue
        if (!t.opens.some((o) => o.by === ev.by && o.at >= (t.assignedAt || 0))) t.history.push({ kind: 'open', what: 'opened it in ServiceNow', by: ev.by, at: ev.at, note: '' })
        t.opens.push({ by: ev.by, at: ev.at })
      } else if (e.type === 'codeSave' && CODE_RE.test(e.code || '') && qm.roster.some((p) => p.soeid === ev.by) && String(e.title || '').trim()) {
        const rc = S.ROOT_CAUSES[e.cause]
        if (!rc || !rc.subs[e.sub] || !e.code.startsWith(`${e.cause}-${e.sub}-`)) continue
        const d = codeDefs.get(e.code)
        const exists = !!d || codeUsed(e.code)
        if (e.mode === 'new' && exists) continue // two people took the same number: the first one keeps it
        const vals = { cause: e.cause, sub: e.sub, title: clipS(e.title, 200), steps: clipS(e.steps, 4000), runbook: clipS(e.runbook, 300) }
        if (d) Object.assign(d, vals, { editBy: ev.by, editAt: ev.at })
        else codeDefs.set(e.code, { ...vals, by: ev.by, at: ev.at, editBy: exists ? ev.by : null, editAt: exists ? ev.at : null })
        logCode(e.code, { what: exists ? 'edited' : 'logged', by: ev.by, at: ev.at, note: clipS(e.note, 300) })
      } else if (e.type === 'codeArchive' && CODE_RE.test(e.code || '') && qm.roster.some((p) => p.soeid === ev.by)) {
        if (!codeDefs.has(e.code) && !codeUsed(e.code)) continue
        const on = !!e.archived
        if (!!(codeArch.get(e.code) || {}).archived === on) continue
        codeArch.set(e.code, { archived: on, by: ev.by, at: ev.at })
        logCode(e.code, { what: on ? 'archived' : 'restored', by: ev.by, at: ev.at, note: clipS(e.note, 300) })
      } else if (e.type === 'ticketNote' && String(e.text || '').trim()) {
        const t = tickets.get(e.n)
        if (t) t.notes.push({ by: ev.by, at: ev.at, text: String(e.text).trim() })
      }
    }
    // The INC queue is whatever the latest export of each all-day queue holds: a ticket is in
    // the queue while the last export it came in (Standard INC or EERS) is that queue's latest.
    const latest = [...imports.values()].filter((x) => x.queue === 'inc').pop() || null
    const latestOf = { inc: latest, eers: [...imports.values()].filter((x) => x.queue === 'eers').pop() || null }
    for (const t of tickets.values()) { const l = latestOf[t.lastQueue || 'inc']; t.inLatest = !!l && t.lastImport === l.id }
    // Resolution code library: codes logged on the Knowledge Base page plus codes first made in
    // a resolution journey (the first use names those). A later edit on the page wins.
    const codes = new Map()
    const blank = (code, x) => ({ code, cause: x.cause, sub: x.sub, title: x.title, steps: '', runbook: x.runbook || '', uses: 0, first: null, lastUsed: null, tickets: [], by: x.by, at: x.at })
    for (const t of tickets.values()) {
      if (!t.res) continue
      const c = codes.get(t.res.code) || blank(t.res.code, t.res)
      if (c.first == null || t.res.at < c.first) Object.assign(c, { title: t.res.title, runbook: t.res.runbook || '', first: t.res.at, by: t.res.by, at: t.res.at })
      if (c.lastUsed == null || t.res.at > c.lastUsed) c.lastUsed = t.res.at
      c.uses++; c.tickets.push({ n: t.n, by: t.res.by, at: t.res.at, short: t.short || '' })
      codes.set(c.code, c)
    }
    for (const [code, d] of codeDefs) {
      const c = codes.get(code) || blank(code, d)
      Object.assign(c, { cause: d.cause, sub: d.sub, title: d.title, steps: d.steps, runbook: d.runbook, editBy: d.editBy, editAt: d.editAt })
      if (d.at < c.at) Object.assign(c, { by: d.by, at: d.at })
      codes.set(code, c)
    }
    for (const c of codes.values()) {
      const a = codeArch.get(c.code)
      Object.assign(c, { archived: !!(a && a.archived), archivedBy: a && a.archived ? a.by : null, archivedAt: a && a.archived ? a.at : null, log: codeLog.get(c.code) || [] })
      c.tickets.sort((x, y) => y.at - x.at)
    }
    // Never saved from the Queues tab: the EERS queue takes the keywords from the old Team setting.
    if (!queuesBy) queues = queues.map((q) => (q.kind === 'eers' ? { ...q, keywords: String(settings.eersKeywords || q.keywords) } : q))
    // Each INC ticket's queue under today's queue settings (a change re-routes open tickets).
    for (const t of tickets.values()) t.qid = t.incSeen ? routeOf(t, queues) : null
    return { settings, settingsLog, queues, queuesBy, queuesLog, inQueue, presence, tickets: [...tickets.values()], ticketMap: tickets, imports: [...imports.values()], latest, undone, codes: [...codes.values()].sort((a, b) => a.code.localeCompare(b.code)) }
  }
  function view() {
    if (memo.events !== qm.events || memo.roster !== qm.roster) memo = { events: qm.events, roster: qm.roster, v: fold(qm.events || []) }
    return memo.v
  }

  // ---------- People, shifts, load ----------
  const nameOf = (soeid) => ((qm.roster.find((p) => p.soeid === soeid) || {}).name || soeid)
  // The ticket's owner: whoever Scope assigned it to, else the roster person ServiceNow names.
  // The ticket's owner is whoever Scope gave it to. ServiceNow's "assigned to" doesn't decide
  // it (lead, 2026-11-19, replaces D20): every ticket in the export is shared evenly across
  // everyone scheduled today, and the analyst reassigns it in ServiceNow to match.
  function owner(t) {
    return t.to || null
  }
  // The active team member ServiceNow names in "assigned to", if any (shown, never used to assign).
  const snMember = (t) => (t.sn ? qm.roster.find((x) => x.active !== false && norm(x.name) === norm(t.sn)) || null : null)
  const minutes = (hhmm) => { const [h, m] = String(hhmm || '').split(':').map(Number); return (h || 0) * 60 + (m || 0) }
  const at = (now, hhmm) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime() + minutes(hhmm) * 60e3 }
  function shiftWindow(shiftId, s, now) {
    const k = shiftId === 'LATE' ? 'late' : 'early' // the weekend runs on Early hours
    const start = at(now, s[`${k}.start`])
    const end = at(now, s[`${k}.end`])
    return { start, end, cutoff: end - (Number(s.cutoffMinutes) || 0) * 60e3 }
  }
  // People signed in today with a shift, from the shared log. When the week's Proci
  // is set in the rota, the rota decides who is Main, Backup and Weekend Support
  // (rota.js); otherwise the role picked at sign-in counts. People on leave drop out.
  function onShift(now = Date.now()) {
    const v = view()
    const day = dayOf(now)
    return [...v.presence.values()].filter((p) => p.day === day)
      .map((p) => {
        // A change made after signing in (with a reason) beats the rota.
        const r = !p.edited && S.rota ? S.rota.roleOf(p.soeid, day) : null
        return { ...p, duty: r && r !== 'REST' ? r : p.duty, fromRota: !!r, person: qm.roster.find((x) => x.soeid === p.soeid), w: shiftWindow(p.shift, v.settings, now) }
      })
      .filter((p) => p.person && p.person.active !== false && p.duty !== 'LEAVE')
      .sort((a, b) => a.person.name.localeCompare(b.person.name))
  }
  // Who shares today's tickets (lead, 2026-11-19): everyone SCHEDULED to work today in Team
  // Management (a shift, not on leave, not a rest day), whether or not they have signed in yet.
  // Signing in doesn't decide it, so the first person in doesn't get the whole backlog.
  // Role: a change made after signing in (with a reason) wins; otherwise the rota's.
  function scheduledToday(now = Date.now()) {
    if (!S.schedule) return []
    const day = dayOf(now)
    const signed = new Map([...view().presence.values()].filter((p) => p.day === day).map((p) => [p.soeid, p]))
    return qm.roster.filter((p) => p.active !== false).map((person) => inQueueToday(person, day, signed))
      .filter((p) => p.ok).sort((a, b) => a.person.name.localeCompare(b.person.name))
  }
  // Is this person in today's hand-out? (Team roster → In queue, lead 2026-11-27.)
  //  - On leave: never.
  //  - Signing in puts them in automatically.
  //  - Anyone on the roster can switch anyone in or out in Team Management → Team → In
  //    queue, signed in or not (lead, 2026-12-02; before, leads and the day's Proci only,
  //    and signed-in people were locked in). Whichever came last wins: a switch made after
  //    their first sign-in today holds (reloading or editing today's shift doesn't undo it);
  //    a first sign-in after the switch puts them back in. Switched on while not signed in,
  //    they get their equal share as if they were online (lead, 2026-11-27).
  // limit: the most tickets they get today (INC + 3-Strike handed out), or null.
  function inQueueToday(person, day = dayOf(Date.now()), signed = null) {
    const pl = S.schedule.planFor(person.soeid, day)
    const pres = signed || new Map([...view().presence.values()].filter((p) => p.day === day).map((p) => [p.soeid, p]))
    const pr = pres.get(person.soeid)
    const duty = pr && pr.edited ? pr.duty : pl.role || 'ANALYST'
    const leave = pl.role === 'LEAVE' || duty === 'LEAVE'
    const scheduled = !!pl.shift && pl.shift !== 'OFF' && pl.role !== 'REST'
    const set = view().inQueue.get(`${day}|${person.soeid}`) || null
    const switched = !!set && set.on != null && (!pr || set.at >= (pr.firstAt || pr.at))
    const why = leave ? 'leave' : switched ? 'toggle' : pr ? 'signed' : 'offline'
    const ok = !leave && (switched ? set.on : !!pr)
    return { soeid: person.soeid, person, duty, shift: pl.shift, w: { cutoff: Infinity }, ok, why, scheduled, signedIn: !!pr, limit: set ? set.limit : null, set }
  }
  // Tickets given to someone today, for the limit: INC that became theirs + 3-Strike handed out.
  function givenToday(soeid, now = Date.now(), tickets = view().tickets) {
    const day = dayOf(now)
    return loadToday(soeid, now, tickets).tickets + tickets.reduce((a, t) => a + (t.sk || []).filter((w) => w.day === day && w.to === soeid).length, 0)
  }
  const underLimit = (p, extra = 0, now = Date.now()) => !p.limit || givenToday(p.soeid, now) + extra < p.limit
  const startOfDay = (now) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime() }
  // What each person holds now: open tickets on them (Assigned or On Hold), whatever day
  // they got them. Distribution and rebalancing even THIS out (lead, 2026-11-19: "all
  // tickets must be evenly distributed"), so tickets carried over from earlier days count.
  const openLoad = (soeid, tickets = view().tickets) => tickets.filter((x) => isOpen(x) && owner(x) === soeid).length
  // Handled today = tickets that became theirs today (any tag, Transferred included)
  // plus verified manual entries handled today (D12). Shown as "+N new today"; no longer
  // what distribution balances on.
  function loadToday(soeid, now = Date.now(), tickets = view().tickets) { return handledSince(soeid, startOfDay(now), tickets) }
  // Tickets handed to someone since `from` (counted on whoever has them now), plus their
  // verified manual entries handled since then. The roster and the leaderboard both use it.
  function handledSince(soeid, from, tickets = view().tickets) {
    const t = tickets.filter((x) => owner(x) === soeid && (x.to ? x.assignedAt : x.firstSeen) >= from).length
    const m = (qm.entries || []).filter((x) => x.by === soeid && x.status === 'Verified' && x.handledAt >= from).length
    return { total: t + m, tickets: t, manual: m }
  }

  // ---------- Health ----------
  // Which SLO/SLA a ticket is held to: critical (P1), else EERS, else regular INC.
  // SLO/SLA: Critical (P1) first, then the ticket's queue's own hours when it has them, else
  // Team settings (EERS or regular INC).
  function targets(t, s) {
    const k = t.p === 1 ? 'crit' : t.eers ? 'eers' : 'inc'
    const q = k !== 'crit' && t.qid && memo.v ? memo.v.queues.find((x) => x.id === t.qid) : null
    const slo = q && q.slo !== '' && q.slo != null ? Number(q.slo) : Number(s[`${k}.sloHours`])
    const sla = q && q.sla !== '' && q.sla != null ? Number(q.sla) : Number(s[`${k}.slaHours`])
    return { kind: q && (q.slo !== '' || q.sla !== '') ? q.name : { crit: 'Critical', eers: 'EERS', inc: 'Regular INC' }[k], slo: slo * HOUR, sla: sla * HOUR }
  }
  // A queue's dedicated people among those who can take tickets: the analyst, else whoever
  // holds the role today. Empty = no preference, or nobody of theirs on shift.
  function dedicated(q, pool) {
    if (!q) return []
    if (q.dedicatedTo) { const p = pool.filter((x) => x.soeid === q.dedicatedTo); if (p.length) return p }
    return q.dedicatedRole ? pool.filter((x) => x.duty === q.dedicatedRole) : []
  }
  const dedicatedLabel = (q) => (q.dedicatedTo ? nameOf(q.dedicatedTo) : '') + (q.dedicatedTo && q.dedicatedRole ? ', then ' : '') + (q.dedicatedRole ? (QUEUE_ROLES.find(([k]) => k === q.dedicatedRole) || [, q.dedicatedRole])[1] : '')
  const queueMap = (queues) => { const m = new Map(queues.map((q) => [q.id, q])); return (t) => m.get(t.qid) || m.get('inc') }
  function health(t, s, now = Date.now()) {
    const { slo, sla } = targets(t, s)
    const untouched = now - (t.updated || t.opened || now)
    // Backlog (lead, 2026-11-24): created in ServiceNow before today's Early shift start, or
    // on an earlier day. Follows the Early shift time in Team settings.
    const created = t.created || t.opened || now
    return { untouched, sloBreached: untouched > slo, slaBreached: untouched > sla, backlog: created < at(now, s['early.start']) }
  }
  const isOpen = (t) => t.inLatest && OPEN_TAGS.includes(t.tag)
  // Total age counts from when the ticket was created in ServiceNow (sys_created_on, else
  // opened_at). Queue age counts from when it came into our INC queue: the export has no
  // "entered the group" date, so it's the first standard INC export Scope saw it in.
  const createdAt = (t) => t.created || t.opened || null
  const queuedAt = (t) => t.incSeen || t.firstSeen || null
  // SLA status: queue age against the team's SLO/SLA targets (EERS has its own).
  function queueHealth(t, s, now = Date.now()) {
    const { slo, sla } = targets(t, s)
    const q = queuedAt(t)
    const end = isOpen(t) ? now : (t.tagAt || now)
    const age = q ? Math.max(0, end - q) : 0
    return { age, slo, sla, kind: targets(t, s).kind, sloBreached: age > slo, slaBreached: age > sla }
  }

  // ---------- Automatic assignment (D15) ----------
  // Pure: given the folded tickets, who's scheduled today and the settings, decide who gets what.
  function plan({ tickets, people, settings, now, load, queues = view().queues }) {
    const pool = people.filter((p) => now < p.w.cutoff)
    const qOf = queueMap(queues)
    const counts = new Map(pool.map((p) => [p.soeid, load(p.soeid)]))
    const last = new Map() // tie-break: whoever got a ticket least recently in this batch
    // Shared out: every ticket Scope hasn't given to anyone yet, whatever ServiceNow's
    // "assigned to" says (lead, 2026-11-19).
    // Priority queues' tickets first (lead, 2026-12-17), then by priority and age.
    const todo = tickets.filter((t) => t.inLatest && !t.to && !owner(t) && t.tag === 'Assigned')
      .sort((a, b) => (qOf(b).priority ? 1 : 0) - (qOf(a).priority ? 1 : 0) || (a.p || 9) - (b.p || 9) || (a.opened || 0) - (b.opened || 0))
    const regular = pool.filter((p) => (p.duty !== 'MAIN_PROCI' || settings['pool.mainProci'] !== false) && (p.duty !== 'PROCI_BACKUP' || settings['pool.backup'] !== false))
    const extra = new Map() // given in this batch, for the daily limit
    const pick = (list) => list.filter((p) => underLimit(p, extra.get(p.soeid) || 0, now)).sort((a, b) => counts.get(a.soeid) - counts.get(b.soeid) || (last.get(a.soeid) || 0) - (last.get(b.soeid) || 0) || a.person.name.localeCompare(b.person.name))[0]
    const out = []
    const left = []
    let i = 0
    for (const t of todo) {
      // The ticket's queue first: its dedicated analyst or role (soft: under their limit and
      // on shift), else everyone. EERS is dedicated to the Proci Backup unless changed.
      let who; let why
      const q = qOf(t)
      const pref = dedicated(q, pool)
      const via = t.eers ? `EERS (${t.eers})` : q.id !== 'inc' ? `${q.name}${t.kw && t.kq === q.id ? ` (${t.kw})` : ''}` : ''
      if (pref.length) who = pick(pref)
      if (who) why = `${via || q.name} → ${dedicatedLabel(q)}, who had ${counts.get(who.soeid)} open`
      else {
        const list = regular.length ? regular : pool
        who = pick(list)
        if (who) why = `${via ? `${via}. ` : ''}${(q.dedicatedTo || q.dedicatedRole) ? `${dedicatedLabel(q)} not available. ` : ''}Fewest open tickets (${counts.get(who.soeid)}) of ${list.length} on shift`
      }
      if (!who) { left.push(t); continue }
      if (t.sn) { const m = snMember(t); if (!m || m.soeid !== who.soeid) why += m ? `. In ServiceNow it's with ${m.name}: reassign it there` : '. In ServiceNow it\'s assigned to someone not on the active team: reassign it there' }
      out.push({ n: t.n, to: who.soeid, reason: why })
      counts.set(who.soeid, counts.get(who.soeid) + 1)
      extra.set(who.soeid, (extra.get(who.soeid) || 0) + 1)
      last.set(who.soeid, ++i)
    }
    return { list: out, left, pool }
  }
  async function handOut(importId) {
    const now = Date.now()
    const v = view()
    const p = plan({ tickets: v.tickets, people: scheduledToday(now), settings: v.settings, now, load: (s) => openLoad(s, v.tickets) })
    if (!p.list.length) return p
    for (let k = 0; k < p.list.length; k += 300) {
      if (!(await qm.send({ type: 'ticketsAssigned', importId: importId || null, list: p.list.slice(k, k + 300) }))) break
    }
    return p
  }

  // ---------- Rebalance (manual button for anyone, and automatic) ----------
  // Pure. Two kinds of move, both only for tickets Scope assigned that are still tagged
  // Assigned (On Hold means someone is working it; ServiceNow-assigned ones stay put):
  //  1. Off people who no longer get tickets (past cutoff, signed out, on leave).
  //  2. From whoever holds the most open tickets to whoever holds the fewest, until the
  //     gap is 1 or less. Any day's tickets can move (still Assigned, not EERS).
  // EERS tickets only move to a Proci Backup.
  // untouchedOnly (the automatic even-out): also skip any ticket updated in ServiceNow since
  // Scope gave it out, so a ticket someone has started on stays with them.
  function rebalancePlan({ tickets, people, now, load, untouchedOnly = false, queues = view().queues }) {
    const pool = people.filter((p) => now < p.w.cutoff)
    const inPool = new Set(pool.map((p) => p.soeid))
    const counts = new Map(pool.map((p) => [p.soeid, load(p.soeid)]))
    const qOf = queueMap(queues)
    const prefOf = (t) => dedicated(qOf(t), pool) // a queue's dedicated people on shift (EERS: the Proci Backup)
    const isDedicated = (t) => { const q = qOf(t); return !!(q.dedicatedTo || q.dedicatedRole) }
    const movable = tickets.filter((t) => t.inLatest && t.to && t.tag === 'Assigned' && (!untouchedOnly || (t.updated || 0) <= (t.assignedAt || 0)))
    const got = new Map()
    const open = (p) => underLimit(p, got.get(p.soeid) || 0, now)
    const least = (list) => list.filter(open).sort((a, b) => counts.get(a.soeid) - counts.get(b.soeid) || a.person.name.localeCompare(b.person.name))[0]
    const moves = []
    for (const t of movable.filter((x) => !inPool.has(x.to))) {
      const pref = prefOf(t)
      const who = least(pref.length ? pref : pool)
      if (!who) break
      moves.push({ n: t.n, from: t.to, to: who.soeid, reason: `Rebalanced: ${nameOf(t.to)} no longer gets tickets; ${who.person.name} had the fewest open (${counts.get(who.soeid)})` })
      counts.set(who.soeid, counts.get(who.soeid) + 1); got.set(who.soeid, (got.get(who.soeid) || 0) + 1)
    }
    // A dedicated queue's tickets belong with its people (EERS with the Proci Backup, lead
    // 2026-12-02; any queue's dedicated analyst or role, 2026-12-17). One handed out while none
    // of them was in the queue goes to them as soon as one is in, unless someone moved it by
    // hand ("Moved by …"), which stays.
    const handMoved = (t) => { const a = [...t.history].reverse().find((h) => h.kind === 'assign'); return !!a && /^Moved by /.test(a.note || '') }
    for (const t of movable.filter((x) => isDedicated(x) && !moves.some((m) => m.n === x.n) && !handMoved(x))) {
      const pref = prefOf(t)
      if (!pref.length || pref.some((p) => p.soeid === t.to)) continue
      const who = least(pref)
      if (!who) continue
      const from = t.to
      const q = qOf(t)
      moves.push({ n: t.n, from, to: who.soeid, reason: `${t.eers ? 'EERS' : q.name} goes to ${dedicatedLabel(q)}: moved from ${nameOf(from)} to ${who.person.name}` })
      if (counts.has(from)) counts.set(from, counts.get(from) - 1)
      counts.set(who.soeid, counts.get(who.soeid) + 1); got.set(who.soeid, (got.get(who.soeid) || 0) + 1)
    }
    const moved = new Set(moves.map((m) => m.n))
    const stuck = new Set() // people with nothing left that can move
    for (let guard = 0; guard < 500 && pool.length > 1; guard++) {
      const sorted = pool.slice().sort((a, b) => counts.get(b.soeid) - counts.get(a.soeid) || a.person.name.localeCompare(b.person.name))
      const hi = sorted.find((p) => !stuck.has(p.soeid))
      const lo = sorted.filter(open).pop()
      if (!hi || !lo || hi === lo || counts.get(hi.soeid) - counts.get(lo.soeid) <= 1) break
      const t = movable.filter((x) => x.to === hi.soeid && !moved.has(x.n) && !isDedicated(x)).sort((a, b) => (b.p || 9) - (a.p || 9) || b.assignedAt - a.assignedAt)[0]
      if (!t) { stuck.add(hi.soeid); continue } // nothing of theirs can move; look at the next person
      moves.push({ n: t.n, from: hi.soeid, to: lo.soeid, reason: `Rebalanced: ${hi.person.name} had ${counts.get(hi.soeid)} open, ${lo.person.name} ${counts.get(lo.soeid)}` })
      moved.add(t.n)
      counts.set(hi.soeid, counts.get(hi.soeid) - 1)
      counts.set(lo.soeid, counts.get(lo.soeid) + 1); got.set(lo.soeid, (got.get(lo.soeid) || 0) + 1)
    }
    return { moves, pool }
  }
  function rebalancePreview(now = Date.now(), untouchedOnly = false) {
    const v = view()
    return rebalancePlan({ tickets: v.tickets, people: scheduledToday(now), now, load: (s) => openLoad(s, v.tickets), untouchedOnly })
  }
  async function rebalance() {
    const handed = await handOut(null)
    const p = rebalancePreview()
    if (p.moves.length) await qm.send({ type: 'ticketsAssigned', override: true, list: p.moves.map(({ n, to, reason }) => ({ n, to, reason })) })
    // Still uneven after moving: say why the rest can't move.
    const now = Date.now(); const v = view()
    const people = scheduledToday(now)
    const counts = people.map((x) => openLoad(x.soeid, v.tickets))
    const spread = counts.length ? Math.max(...counts) - Math.min(...counts) : 0
    const why = !people.length ? 'Nobody is scheduled to work today.'
      : spread > 1 ? "The rest can't move: they're On Hold, in a dedicated queue (like EERS with the Proci Backup), or verified manual entries, which stay with their person." : ''
    return { handed: handed.list.length, moved: p.moves.length, why }
  }

  // Why open tickets are still waiting for an owner, in words (Home's "Waiting" card).
  function waitingReason(v = view(), now = Date.now()) {
    const waiting = v.tickets.filter((t) => isOpen(t) && !owner(t))
    if (!waiting.length) return null
    if (v.settings.autoHandout === false || v.settings.autoHandout === 'false') return 'Automatic hand-out is off in Team settings. Use Hand out in Team queue.'
    const on = scheduledToday(now)
    if (!on.length) return 'Nobody is in today\'s queue yet: people join when they sign in, or anyone can switch them on in Team Management → Team → In queue.'
    if (!plan({ tickets: v.tickets, people: on, settings: v.settings, now, load: (s) => openLoad(s, v.tickets) }).list.length) return 'Nobody scheduled today takes these tickets: check "Main Proci gets regular tickets" and "Proci Backup gets regular tickets too" in Team settings.'
    return 'Handing them out now…'
  }

  // ---------- Automatic hand-out ----------
  // After every render (new data arrives every 5 s), if there are unassigned tickets and
  // someone on shift can take them, hand them out. One attempt at a time per browser,
  // at most every 10 s; the log's first-assignment-wins rule absorbs two browsers racing
  // (every computer merges the team's files in the same order, so all agree on who won).
  // Then even things out (lead, 2026-11-19): when someone scheduled today has 2+ more tickets
  // than someone else, untouched tickets (still Assigned and not updated in ServiceNow since
  // Scope gave them out) move to whoever has the fewest. Tickets of people not working today
  // (leave, rest day) move too. Every move records its reason; Rebalance stays as a button.
  let autoBusy = false; let autoLast = 0
  S.after(() => {
    if (autoBusy || !qm.online || qm.offline || !qm.me() || Date.now() - autoLast < 10e3) return
    const v = view()
    if (v.settings.autoHandout === false || v.settings.autoHandout === 'false') return
    const now = Date.now()
    const people = scheduledToday(now)
    const waiting = v.tickets.some((t) => t.inLatest && !t.to && !owner(t) && t.tag === 'Assigned') &&
      plan({ tickets: v.tickets, people, settings: v.settings, now, load: (s) => openLoad(s, v.tickets) }).list.length > 0
    const even = !waiting && rebalancePreview(now, true).moves
    if (!waiting && !(even && even.length)) return
    autoBusy = true; autoLast = now
    const run = waiting
      ? handOut(null).then((p) => { if (p.list.length) S.dispatch({ type: 'toast', text: `Handed out ${p.list.length} new ticket${p.list.length > 1 ? 's' : ''} automatically` }) })
      : qm.send({ type: 'ticketsAssigned', override: true, list: even.map(({ n, to, reason }) => ({ n, to, reason: `${reason} (automatic)` })) })
        .then((ok) => { if (ok) S.dispatch({ type: 'toast', text: `Evened out: moved ${even.length} untouched ticket${even.length > 1 ? 's' : ''}` }) })
    run.finally(() => { autoBusy = false })
  })


  // ---------- A new export loaded: tell everyone (lead, 2026-11-27) ----------
  // Every open browser except the one that loaded it shows who loaded it, how many tickets
  // were shared out and how many are theirs. (Each ticket of theirs also rings below.)
  let lastLoadSeen = null
  S.after(() => {
    const me = qm.me()
    if (!me || !qm.loadedAt) return
    const L = view().latest
    if (!L) return
    if (lastLoadSeen === null) { lastLoadSeen = L.id; return }
    if (L.id === lastLoadSeen) return
    lastLoadSeen = L.id
    if (L.by === me.soeid) return
    setTimeout(() => {
      const mine = view().tickets.filter((t) => t.to === me.soeid && t.assignedAt >= L.at && t.assignedAt < L.at + 5 * 60e3).length
      S.dispatch({ type: 'toast', text: `${nameOf(L.by).split(' ')[0]} loaded the ServiceNow export: ${L.added} new ticket${L.added === 1 ? '' : 's'}${mine ? ` · ${mine} for you` : ''}` })
    }, 2500)
  })

  // ---------- "Assigned to you": toast + sound ----------
  // When a ticket becomes mine (automatic hand-out, a rebalance or someone moving it to me),
  // this browser shows a toast and plays a short chime; the bell lists it under Needs action.
  // What was already mine when the page opened doesn't ring. The chime is a Web Audio tone
  // (no sound file); browsers only allow it after the first click on the page. Each person
  // can turn it off in the profile menu (kept in this browser).
  const SOUND_KEY = 'scope-lite-sound'
  const soundOn = () => S.storage ? S.storage.get(SOUND_KEY) !== 'off' : true
  let actx = null
  function chime() {
    if (!soundOn()) return
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)()
      if (actx.state === 'suspended') actx.resume()
      const t0 = actx.currentTime
      ;[[880, 0], [1320, 0.14]].forEach(([f, d]) => {
        const o = actx.createOscillator(); const g = actx.createGain()
        o.type = 'sine'; o.frequency.value = f
        g.gain.setValueAtTime(0.0001, t0 + d); g.gain.exponentialRampToValueAtTime(0.25, t0 + d + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t0 + d + 0.35)
        o.connect(g).connect(actx.destination); o.start(t0 + d); o.stop(t0 + d + 0.4)
      })
    } catch { /* audio blocked or unavailable: the toast and bell still show it */ }
  }
  // Unlock audio on the first click, so a later assignment can ring.
  window.addEventListener('pointerdown', () => { try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); if (actx.state === 'suspended') actx.resume() } catch {} }, { once: true })
  let mineSeen = null; let mineFor = null
  S.after(() => {
    const me = qm.me()
    if (!me || !qm.loadedAt) return
    const keys = view().tickets.filter((t) => t.to === me.soeid && isOpen(t)).map((t) => `${t.n}|${t.assignedAt}`)
    if (mineFor !== me.soeid || !mineSeen) { mineSeen = new Set(keys); mineFor = me.soeid; return }
    const fresh = keys.filter((k) => !mineSeen.has(k))
    if (!fresh.length) return
    fresh.forEach((k) => mineSeen.add(k))
    const ns = fresh.map((k) => k.split('|')[0])
    chime()
    S.dispatch({ type: 'toast', text: ns.length === 1 ? `${ns[0]} was assigned to you` : `${ns.length} tickets were assigned to you` })
  })

  // ---------- "Time to upload tickets": the QM owner's reminder window (lead, 2026-12-17) ----------
  // When the export turns due (qmDuty), today's QM owner gets a window with the same chime as
  // an assignment, on whatever page they're on: Upload CSV now, Later, or snooze 5/10/15 min.
  // Later hides it until the next step (overdue, or the next time it's due after a load);
  // a snooze brings it back when it ends. Both are kept in this browser, so a reload doesn't
  // undo them. A load by anyone closes it everywhere. Opening the app when the export is
  // already due shows it too: that is the start-of-shift reminder. Everyone else keeps the
  // header's import status and can load at any time.
  const SNOOZE_KEY = 'scope-qm-remind'
  const remind = () => S.ui('qm:remind', () => ({ open: false, step: null, cols: false }))
  const snoozed = () => { try { return JSON.parse(S.storage.get(SNOOZE_KEY) || 'null') } catch { return null } }
  let remindCheck = 0
  S.after(() => {
    const me = qm.me()
    if (!me || !qm.loadedAt || Date.now() - remindCheck < 5e3) return
    remindCheck = Date.now()
    const r = remind()
    const d = qmDuty()
    if (!d.due || d.owner !== me.soeid) { if (r.open) S.set(r, { open: false }); return }
    const step = `${me.soeid}|${d.key}|${d.everyone ? 2 : 1}`
    const sn = snoozed()
    if (sn && sn.step === step && (sn.until === 0 || Date.now() < sn.until)) { if (r.open) S.set(r, { open: false }); return }
    if (r.open && r.step === step) return
    if (imp().open) return // already loading
    S.set(r, { open: true, step })
    chime()
  })
  function remindModal() {
    const r = remind()
    const me = qm.me()
    if (!r.open || !me) return ''
    const v = view()
    const d = qmDuty(v)
    if (!d.due || d.owner !== me.soeid) return ''
    const cols = (keys) => keys.map((k) => COLS[k][0]).join(', ')
    S.overlay(html`<div class="scrim" data-mousedown="ui.scrim" data-close="queue.remLater" data-esc="queue.remLater">
      <div class="modal qm-remind" role="alertdialog" aria-modal="true" aria-labelledby="qm-remind-t">
        <div class="qm-remind-h">
          <span class="qm-remind-ic">${icon('bell', 22)}</span>
          <div class="stack" style="gap:2px;flex:1"><h2 id="qm-remind-t">Time to upload tickets</h2><span>Your ticket list may be out of date</span></div>
          <button class="icon-btn" data-click="queue.remLater" aria-label="Later">${icon('x', 16)}</button>
        </div>
        <div class="qm-remind-b">
          <div class="qm-remind-last"><span>${v.latest ? html`Last upload was <b>${fmtAgo(d.age)} ago</b>, by ${nameOf(v.latest.by)}.` : html`<b>No export has been loaded yet.</b>`}</span>
            <span class="muted small">You own QM today as the ${d.role}.${d.everyone ? ' It is overdue, so the whole team has been reminded too.' : ''} Anyone can load it.</span></div>
          <div class="qm-remind-cols">
            <button class="qm-remind-colsh" data-click="queue.remCols" aria-expanded="${r.cols}"><span>CSV column format</span><span class="spacer"></span>${icon(r.cols ? 'chevUp' : 'chevDown', 14)}${r.cols ? 'Hide' : 'Show'}</button>
            ${r.cols && html`<div class="stack small" style="gap:6px">
              <div><b>Standard INC export, required:</b> <span class="mono">${cols(REQUIRED)}</span></div>
              <div><b>3-Strike export, required:</b> <span class="mono">${cols(REQUIRED_STRIKE)}</span></div>
              <div><b>Optional:</b> <span class="mono">${cols(Object.keys(COLS).filter((k) => !REQUIRED.includes(k)))}</span></div>
              <div class="muted">Export the list from ServiceNow as CSV. Descriptions are only checked for EERS keywords, never stored.</div>
            </div>`}
          </div>
          <div class="row qm-remind-go">
            <button class="btn primary" data-click="queue.remUpload" data-autofocus>${icon('upload', 16)}Upload CSV now</button>
            <button class="btn" data-click="queue.remLater">Later</button>
          </div>
          <div class="qm-remind-snooze">
            <span class="eyebrow">Or snooze the reminder</span>
            <div class="row">${[5, 10, 15].map((m) => html`<button class="btn sm qm-snooze" data-click="queue.remSnooze" data-v="${m}">Snooze ${m} min</button>`)}</div>
          </div>
        </div>
      </div>
    </div>`)
    return ''
  }

  // ---------- CSV import ----------
  // RFC 4180: quoted fields, doubled quotes, line breaks inside quotes.
  function parseCsv(text) {
    const rows = []; let row = []; let f = ''; let q = false
    text = text.replace(/^﻿/, '')
    for (let i = 0; i < text.length; i++) {
      const c = text[i]
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++ } else q = false } else f += c
      } else if (c === '"') q = true
      else if (c === ',') { row.push(f); f = '' }
      else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = '' }
      else f += c
    }
    if (f !== '' || row.length) { row.push(f); rows.push(row) }
    return rows.filter((r) => r.some((x) => x.trim() !== ''))
  }
  // Try UTF-8 first; a file Excel saved in the Windows code page falls back to it.
  async function readText(file) {
    const buf = await file.arrayBuffer()
    try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), enc: 'UTF-8' } } catch { return { text: new TextDecoder('windows-1252').decode(buf), enc: 'Windows-1252' } }
  }
  // ServiceNow column names, plus the display labels in case a list is exported with those.
  const COLS = {
    n: ['number'], opened: ['opened_at', 'opened'], priority: ['priority'], updated: ['sys_updated_on', 'updated'],
    short: ['short_description', 'short description'], desc: ['description'], state: ['state'],
    group: ['assignment_group', 'assignment group'], sn: ['assigned_to', 'assigned to'],
    createdBy: ['sys_created_by', 'created by'], location: ['location'],
    created: ['sys_created_on', 'created'], // optional: when the ticket was created (else opened_at)
    sysId: ['sys_id'], // optional: when the export includes it, the link opens the exact record
  }
  const REQUIRED = ['n', 'opened', 'updated', 'short', 'state', 'group', 'sn']
  const REQUIRED_STRIKE = ['n', 'opened', 'updated', 'short'] // the 3-Strike views' columns aren't confirmed yet
  const clean = (s) => String(s || '').replace(/<br\s*\/?>/gi, ' ').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\\\|/g, '|').replace(/\s+/g, ' ').trim()
  // "2026-11-11 09:26" or "2026-11-11 09:26:05", read in the export's time zone.
  function parseWhen(s, tz) {
    const m = String(s || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/)
    if (!m) return null
    const [y, mo, d, h, mi, se] = m.slice(1).map((x) => Number(x || 0))
    return tz === 'local' || tz == null ? new Date(y, mo - 1, d, h, mi, se).getTime() : Date.UTC(y, mo - 1, d, h, mi, se) - Number(tz) * HOUR
  }
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  function eersMatch(short, desc, keywords) {
    for (const kw of String(keywords || '').split(',').map((k) => k.trim().replace(/^#/, '')).filter(Boolean)) {
      const re = new RegExp(`(^|[^A-Za-z0-9])#?${escRe(kw)}($|[^A-Za-z0-9])`, 'i')
      if (re.test(short)) return `"${kw}" in the short description`
      if (re.test(desc)) return `"${kw}" in the description`
    }
    return ''
  }
  function normalise(table, settings, strike = false) {
    const head = table[0].map((h) => h.trim().toLowerCase())
    const idx = {}
    for (const [k, names] of Object.entries(COLS)) idx[k] = head.findIndex((h) => names.includes(h))
    const missing = (strike ? REQUIRED_STRIKE : REQUIRED).filter((k) => idx[k] < 0).map((k) => COLS[k][0])
    if (missing.length) return { error: `This doesn't look like a ServiceNow incident export: no ${missing.join(', ')} column.` }
    const byN = new Map(); const skipped = []
    table.slice(1).forEach((r, i) => {
      const get = (k) => (idx[k] >= 0 ? r[idx[k]] || '' : '')
      const n = get('n').trim().toUpperCase()
      if (!INC_RE.test(n)) { skipped.push({ line: i + 2, why: n ? `"${n.slice(0, 20)}" isn't an INC number` : 'no INC number' }); return }
      const opened = parseWhen(get('opened'), settings.exportTz)
      const updated = parseWhen(get('updated'), settings.exportTz)
      if (opened == null || updated == null) { skipped.push({ line: i + 2, why: `${n}: unreadable opened or updated date` }); return }
      const short = clean(get('short')).slice(0, 300)
      const created = parseWhen(get('created'), settings.exportTz)
      const priority = clean(get('priority')).slice(0, 40)
      const row = {
        n, opened, ...(created != null && { created }), updated, short, priority, p: Number((priority.match(/^\d/) || [9])[0]),
        state: clean(get('state')).slice(0, 40), group: clean(get('group')).slice(0, 120), sn: clean(get('sn')).slice(0, 120),
        createdBy: clean(get('createdBy')).slice(0, 40), location: clean(get('location')).slice(0, 120),
        ...(/^[0-9a-f]{32}$/i.test(get('sysId').trim()) && { sysId: get('sysId').trim().toLowerCase() }),
        eers: eersMatch(short, clean(get('desc')), settings.eersKeywords), // the description itself is dropped here
      }
      // The first group queue whose keywords match (routeOf uses it after EERS).
      for (const q of settings.kwQueues || []) { const why = eersMatch(short, clean(get('desc')), q.keywords); if (why) { row.kq = q.id; row.kw = why; break } }
      const prev = byN.get(n)
      if (!prev || row.updated > prev.updated) byN.set(n, row)
    })
    return { rows: [...byN.values()], skipped, dupes: table.length - 1 - skipped.length - byN.size }
  }
  // ---------- Loading exports (lead, 2026-12-02) ----------
  // The import holds one or more slots: each is a queue picked up front ("Load into") and the
  // file for it. "+ Add another export" adds a slot, so the Standard INC, EERS and a 3-Strike
  // export can go in together. Each slot reads and previews on its own; "Load" sends them in
  // order and hands out what's due.
  const queueKind = (qid) => (qid === 'inc' ? 'inc' : qid === 'eers' ? 'eers' : 'strike')
  const loadable = (v = view()) => v.queues.filter((q) => q.active)
  // What the import offers (lead, 2026-12-17): the Standard INC queue and the active 3-Strike
  // queues. EERS tickets are never loaded on their own: the EERS queue's keywords pick them
  // out of the Standard INC export (normalise), and they go to the Proci Backup.
  const pickable = (v = view()) => loadable(v).filter((q) => q.kind === 'inc' || q.kind === 'strike')
  const newSlot = (queue) => ({ key: uid('sl'), queue, file: null, preview: null, error: null, busy: false, hint: '' })
  const slotOf = (key) => imp().slots.find((x) => x.key === key)
  // Looks like a 3-Strike export (nearly every row On Hold)? Then say so if it's going elsewhere.
  function looksStrike(table) {
    const head = (table && table[0] || []).map((h) => h.trim().toLowerCase())
    const si = head.findIndex((h) => COLS.state.includes(h))
    const rows = table ? table.slice(1).filter((r) => r.some((c) => c && c.trim())) : []
    return si >= 0 && rows.length > 0 && rows.filter((r) => /on hold/i.test(r[si] || '')).length / rows.length >= 0.8
  }
  async function readFile(file, key) {
    const u = imp()
    const sl = (key && slotOf(key)) || u.slots[0]
    if (!file || !sl) return
    if (!/\.csv$/i.test(file.name)) { Object.assign(sl, { error: `${file.name} isn't a .csv file. Export the list from ServiceNow as CSV.`, preview: null }); S.render(); return }
    Object.assign(sl, { busy: true, error: null, preview: null, file }); S.render()
    const { text, enc } = await readText(file)
    const table = parseCsv(text)
    const kind = queueKind(sl.queue)
    const strike = kind === 'strike'
    const out = normalise(table, { ...view().settings, eersKeywords: eersKeywords(), kwQueues: keywordQueues(view().queues) }, strike)
    if (out.error) { Object.assign(sl, { busy: false, error: out.error }); S.render(); return }
    // Everything in the EERS export is EERS, keywords or not.
    if (kind === 'eers') for (const r of out.rows) if (!r.eers) r.eers = 'in the EERS export'
    const v = view()
    const known = new Map(v.tickets.map((t) => [t.n, t]))
    const fresh = out.rows.filter((r) => !known.has(r.n))
    const newer = out.rows.filter((r) => known.has(r.n) && r.updated > (known.get(r.n).updated || 0))
    const inFile = new Set(out.rows.map((r) => r.n))
    const gone = strike ? [] : v.tickets.filter((t) => t.inLatest && (t.lastQueue || 'inc') === sl.queue && !inFile.has(t.n))
    const hint = !strike && looksStrike(table) && pickable(v).some((q) => q.kind === 'strike') ? 'Nearly every ticket in this file is On Hold: is it a 3-Strike export? Tick its 3-Strike queue in Load into if so.' : ''
    Object.assign(sl, { busy: false, hint, preview: { queue: sl.queue, file: file.name, enc, rows: out.rows, skipped: out.skipped, dupes: out.dupes, fresh: fresh.length, newer: newer.length, same: out.rows.length - fresh.length - newer.length, gone: gone.length, eers: out.rows.filter((r) => r.eers).length, snAssigned: out.rows.filter((r) => r.sn).length } })
    S.render()
  }
  async function confirmImport() {
    const u = imp()
    const ready = u.slots.filter((x) => x.preview && x.preview.rows.length)
    if (!ready.length || u.busy) return
    S.set(u, { busy: true })
    const done = []
    for (const sl of ready) {
      const pv = sl.preview
      const importId = uid('imp')
      const parts = Math.max(1, Math.ceil(pv.rows.length / CHUNK))
      let ok = true
      for (let k = 0; k < parts && ok; k++) ok = await qm.send({ type: 'ticketsImported', importId, queue: pv.queue, file: pv.file, total: pv.rows.length, part: k + 1, parts, rows: pv.rows.slice(k * CHUNK, (k + 1) * CHUNK) })
      if (!ok) break
      const q = view().queues.find((x) => x.id === pv.queue)
      const name = q ? q.name : pv.queue
      if (queueKind(pv.queue) === 'strike') done.push({ importId, rows: pv.rows.length, name, strike: true })
      else { const p = await handOut(importId); done.push({ importId, rows: pv.rows.length, name, assigned: p.list.length, left: p.left.length, pool: p.pool.length }) }
    }
    S.set(u, { busy: false, last: done.length ? done : u.last, slots: done.length === ready.length ? u.slots.map((x) => newSlot(x.queue)) : u.slots.filter((x) => !ready.slice(0, done.length).includes(x)) })
    if (done.length) S.dispatch({ type: 'toast', text: done.map((d) => `${d.name}: ${d.rows} loaded${d.strike ? '' : ` · ${d.assigned} handed out`}`).join(' · ') })
      }

  const strikeCutoff = (q) => { const m = minutes(q.end) - (Number(q.cutoff) || 0); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}` }

  // ---------- UI helpers ----------
  const imp = () => S.ui('p:qm:import', () => ({ open: false, busy: false, last: null, drag: null, slots: [newSlot('inc')] }))
  // The EERS queue's keywords while it's active; none (no EERS tagging) while it isn't.
  function eersKeywords(v = view()) { const q = v.queues.find((x) => x.kind === 'eers'); return q ? (q.active ? q.keywords || '' : '') : v.settings.eersKeywords }
  const fmtWhen = (ms) => (ms ? new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—')
  const fmtAgo = (ms) => { const m = Math.round(ms / 60e3); return m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.floor(m / 1440)} days` }
  const ageShort = (ms) => { const m = Math.max(0, Math.round(ms / 60e3)); return m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} d` }
  const fmtShort = (ms) => (startOfDay(ms) === startOfDay(Date.now()) ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : new Date(ms).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))
  const tagPill = (tag) => html`<span class="${cls('pill', TAG_TONE[tag])}">${tag}</span>`
  const fmtHm = (ms) => { const m = Math.max(0, Math.round(ms / 60e3)); const p2 = (x) => String(x).padStart(2, '0'); return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h ${p2(m % 60)}m` : `${Math.floor(m / 1440)}d ${p2(Math.floor(m / 60) % 24)}h ${p2(m % 60)}m` }
  // The time in our queue, colored against the goal (lead, 2026-11-24): red once it's past the
  // SLA target (4 h for regular INC, EERS its own), green while it's still within it.
  function slaPill(t, s) {
    const h = queueHealth(t, s)
    const tip = `In our queue since ${fmtWhen(queuedAt(t))}. ${h.kind} goal: within ${fmtHm(h.sla)}. ${h.slaBreached ? 'Past the goal.' : 'Within the goal.'}`
    return html`<span class="${cls('sla-time nowrap', h.slaBreached ? 'over' : 'within')}" title="${tip}">${fmtHm(h.age)}</span>`
  }
  function healthPills(t, s) {
    const h = health(t, s)
    return html`<span class="row tight nowrap">
      ${h.slaBreached ? html`<span class="pill crit" title="Untouched longer than the SLA">SLA</span>` : h.sloBreached ? html`<span class="pill warn" title="Untouched longer than the SLO">SLO</span>` : html`<span class="pill good">OK</span>`}
      ${h.backlog && html`<span class="pill" title="${backlogTip(s)}">Backlog</span>`}
      <span class="muted small">${fmtAgo(h.untouched)}</span></span>`
  }
  // Untouched time (since ServiceNow's last update) and the backlog flag; the SLA pill lives
  // in the SLA status column on My tickets.
  const backlogTip = (s) => `Backlog: created in ServiceNow before ${s['early.start']} today (the Early shift start) or on an earlier day`
  function untouchedCell(t, s) {
    const h = health(t, s)
    return html`<span class="row tight nowrap">${h.backlog && html`<span class="pill" title="${backlogTip(s)}">Backlog</span>`}<span class="muted small" title="Since ServiceNow last updated it: ${fmtWhen(t.updated)}">${fmtAgo(h.untouched)}</span></span>`
  }
  // The INC number links to the ticket in ServiceNow once a lead sets the ServiceNow address
  // in Team settings (the export has no link of its own). With sys_id in the export the
  // link opens that exact record; otherwise ServiceNow looks the number up.
  function snowHref(n, sysId) {
    const base = String(view().settings.snowUrl || '').trim().replace(/\/+$/, '')
    if (!/^https:\/\//i.test(base) || !INC_RE.test(n)) return null
    return sysId ? `${base}/incident.do?sys_id=${encodeURIComponent(sysId)}` : `${base}/incident.do?sysparm_query=${encodeURIComponent(`number=${n}`)}`
  }
  // INC number for tables: a link to ServiceNow, or (no address set) the button that opens the drawer.
  const incLink = (n, sysId, { open = 'queue.open', v = n } = {}) => {
    const href = snowHref(n, sysId)
    return href ? html`<a class="inc-link mono" href="${href}" target="_blank" rel="noopener noreferrer" title="Open ${n} in ServiceNow" data-click="queue.snOpen" data-v="${n}">${n}${icon('external', 12)}</a>`
      : html`<button class="btn ghost sm mono" data-click="${open}" data-v="${v}">${n}</button>`
  }
  // With the link on the number, the description (or a small button) opens Scope's drawer.
  const detailsBtn = (n, sysId, { open = 'queue.open', v = n } = {}) => snowHref(n, sysId) && html`<button class="btn ghost sm inc-details" data-click="${open}" data-v="${v}" aria-label="Details of ${n} in Scope" title="Details in Scope">${icon('eye', 14)}</button>`
  const eersPill = (t) => t.eers && html`<span class="pill sky" title="${t.eers}">EERS</span>`
  // A queue's name as a pill in its colour tag (★ = priority queue).
  const qPill = (q, title = '') => html`<span class="${cls('pill qpill', !q.color && (q.kind === 'eers' ? 'sky' : q.kind === 'strike' ? 'warn' : ''))}" style="${q.color ? `--qc:${QUEUE_COLORS[q.color]}` : ''}" title="${title || q.name}">${q.priority ? '★ ' : ''}${q.name}</span>`
  // Home's Queue column: the ticket's queue when it isn't Standard INC, else its assignment group.
  function queueCell(t) {
    const q = t.qid && t.qid !== 'inc' && memo.v ? memo.v.queues.find((x) => x.id === t.qid) : null
    if (!q) return html`<span class="small ink2" title="${t.group}">${t.group || '—'}</span>`
    return html`<span class="stack" style="gap:2px">${qPill(q, `${q.name}${t.eers ? `: ${t.eers}` : t.kw && t.kq === q.id ? `: ${t.kw}` : t.group ? ` · ${t.group}` : ''}`)}</span>`
  }
  const ownerCell = (t) => {
    const o = owner(t)
    if (o) return html`${nameOf(o)}`
    if (t.sn) return html`<span class="pill warn" title="Not shared out yet. ServiceNow's 'assigned to' doesn't decide who gets it in Scope.">Unassigned</span>`
    return html`<span class="pill warn">Unassigned</span>`
  }

  // Team queue: anyone can move an open ticket to someone else (lead, 2026-11-19).
  // Every move is logged on the ticket with who did it.
  const ownerPick = (t) => {
    const o = owner(t)
    const people = qm.roster.filter((p) => p.active !== false || p.soeid === o)
    return html`<select class="in sm owner-sel" aria-label="Owner of ${t.n}" title="Move ${t.n} to someone else" data-change="queue.reassign" data-v="${t.n}">
        ${!o && html`<option value="" selected>Unassigned</option>`}
        ${people.map((p) => html`<option value="${p.soeid}" ${attrs({ selected: p.soeid === o })}>${p.name}</option>`)}
      </select>${o && !t.to && html`<div class="muted small" title="Assigned in ServiceNow">(ServiceNow)</div>`}`
  }

  // ---------- My tickets (D13) ----------
  // My tickets: a plain table of what I still have to work, longest untouched first.
  // Setting a status moves it out: On Hold → the 3-Strike queue (Home), Transferred out,
  // Resolved → the resolution journey first.
  const workingOn = (t, soeid) => owner(t) === soeid && t.inLatest && t.tag === 'Assigned'
  function myTickets(me) {
    const v = view()
    const list = v.tickets.filter((t) => workingOn(t, me.soeid))
      .sort((a, b) => health(b, v.settings).untouched - health(a, v.settings).untouched)
    return list.length ? ticketTable(list, v.settings, { mine: true })
      : html`<div class="empty">${!v.latest ? 'No tickets yet. They appear here once someone loads the ServiceNow export on Home.' : 'Nothing open on you.'}</div>`
  }

  function ticketTable(list, s, { mine = false, compact = false, byAnalyst = false } = {}) {
    const sel = S.ui('p:qm').tsel
    // Home → Team queue: QueueManager's columns (Ticket # with its description, Priority,
    // Queue, Total age, Queue age, Assigned at, Tag), plus the owner, which anyone can change.
    // Notes are left out of the table for now (they're in the drawer, and resolution notes
    // come from the resolution journey). byAnalyst groups the rows under each owner.
    if (compact) {
      const now = Date.now()
      const row = (t) => html`<tr data-key="${t.n}" class="${cls(sel === t.n && 'sel', !t.inLatest && 'muted')}">
        <td class="qm-tcell"><div class="row tight nowrap">${incLink(t.n, t.sysId)}</div>
          <button class="small ink2 qm-tdesc link-plain" data-click="queue.open" data-v="${t.n}" title="${t.short} (details in Scope)">${t.short || html`<span class="muted">(no short description)</span>`}</button></td>
        <td class="nowrap">${t.p ? html`<span class="${cls('prio', `P${t.p}`)}" title="${t.priority}">P${t.p}</span>` : t.priority}</td>
        <td class="tq-queue">${queueCell(t)}</td>
        <td>${t.inLatest && OPEN_TAGS.includes(t.tag) && qm.me() ? ownerPick(t) : html`<div>${ownerCell(t)}</div>`}</td>
        <td class="nowrap small" title="Since the ticket was created: ${fmtWhen(createdAt(t))}">${createdAt(t) ? ageShort(now - createdAt(t)) : '—'}</td>
        <td class="nowrap small" title="Since it came into our INC queue (Scope's first export with it): ${fmtWhen(queuedAt(t))}">${queuedAt(t) ? ageShort(now - queuedAt(t)) : '—'}</td>
        <td class="nowrap small">${t.to ? html`<span title="${fmtWhen(t.assignedAt)}">${fmtShort(t.assignedAt)}</span>` : '—'}</td>
        <td class="tq-tag"><span class="row tight" style="flex-wrap:nowrap">${t.inLatest ? tagPill(t.tag) : html`<span class="pill" title="Not in the latest export: closed or moved to another group in ServiceNow">Left the queue</span>`}
          ${t.inLatest && OPEN_TAGS.includes(t.tag) && healthPills(t, s)}</span></td>
      </tr>`
      let body
      if (byAnalyst) {
        const groups = new Map()
        for (const t of list) { const o = owner(t) || ''; if (!groups.has(o)) groups.set(o, []); groups.get(o).push(t) }
        const label = (k) => (!k ? 'Unassigned' : nameOf(k))
        const keys = [...groups.keys()].sort((a, b) => (!a) - (!b) || label(a).localeCompare(label(b)))
        body = keys.map((k) => html`<tr class="tq-grp" data-key="grp-${k || 'none'}"><td colspan="8"><span class="row tight">${k ? html`<span class="avatar xs">${S.initials(label(k))}</span>` : ''}<b>${label(k)}</b><span class="muted small">${groups.get(k).length} ticket${groups.get(k).length > 1 ? 's' : ''}</span></span></td></tr>
          ${groups.get(k).map(row)}`)
      } else body = list.map(row)
      return html`<div class="tbl-wrap tbl-scroll"><table class="tbl qm-tbl qm-compact">
      <thead><tr><th>Ticket #</th><th>Priority</th><th>Queue</th><th>Owner</th><th>Total age</th><th>Queue age</th><th>Assigned at</th><th>Tag</th></tr></thead>
      <tbody>${body}</tbody></table></div>`
    }
    // My tickets: the ticket number and its description in one column, when it was given to
    // me, the SLA status (age in our queue), total age (since created) and untouched time.
    const now = Date.now()
    return html`<div class="tbl-wrap tbl-scroll"><table class="tbl qm-tbl">
      <thead><tr><th>Ticket</th><th>Priority</th>${!mine && html`<th>Owner</th>`}<th>${mine ? 'Status' : 'Tag'}</th><th>Assigned at</th><th>SLA status</th><th>Total age</th><th>Untouched</th><th>ServiceNow state</th></tr></thead>
      <tbody>${list.map((t) => html`<tr data-key="${t.n}" class="${cls(sel === t.n && 'sel', !t.inLatest && 'muted')}">
        <td class="qm-tcell"><span class="row tight" style="flex-wrap:nowrap">${incLink(t.n, t.sysId)}${eersPill(t)}</span>
          <button class="small ink2 qm-tdesc link-plain" data-click="queue.open" data-v="${t.n}" title="${t.short} (details in Scope)">${t.short || html`<span class="muted">(no short description)</span>`}</button></td>
        <td class="nowrap">${t.priority}</td>
        ${!mine && html`<td class="nowrap">${ownerCell(t)}</td>`}
        <td class="nowrap">${mine && t.inLatest ? html`<select class="${cls('in sm tag-sel', TAG_TONE[t.tag])}" aria-label="Status of ${t.n}" data-change="queue.tagSel" data-v="${t.n}">${TAGS.map((g) => html`<option value="${g}" ${attrs({ selected: t.tag === g })}>${g === 'Resolved' ? 'Resolved…' : g}</option>`)}</select>`
          : !t.inLatest ? html`<span class="pill" title="Not in the latest export: closed or moved to another group in ServiceNow">Left the queue</span>` : tagPill(t.tag)}${t.res && html` <span class="code-chip" title="${t.res.title}">${t.res.code}</span>`}</td>
        <td class="nowrap small">${t.assignedAt ? html`<span title="${fmtWhen(t.assignedAt)}">${fmtShort(t.assignedAt)}</span>` : '—'}</td>
        <td>${queuedAt(t) ? slaPill(t, s) : html`<span class="muted small">—</span>`}</td>
        <td class="nowrap small" title="Since the ticket was created: ${fmtWhen(createdAt(t))}">${createdAt(t) ? fmtHm(now - createdAt(t)) : '—'}</td>
        <td>${t.inLatest && OPEN_TAGS.includes(t.tag) ? untouchedCell(t, s) : html`<span class="muted small">—</span>`}</td>
        <td class="nowrap small">${t.state}</td>
      </tr>`)}</tbody></table></div>`
  }

  function ticketDrawer(t, me) {
    const v = view()
    const o = owner(t)
    const canTag = me && (me.soeid === o || me.accessRole === 'Lead')
    const u = S.ui('p:qm')
    S.drawer({
      className: 'qm-drawer',
      onClose: 'queue.close',
      title: html`<span class="row tight">${tagPill(t.tag)}${eersPill(t)}</span><h2 class="drawer-title mono">${snowHref(t.n, t.sysId) ? html`<a class="inc-link" href="${snowHref(t.n, t.sysId)}" target="_blank" rel="noopener noreferrer" title="Open ${t.n} in ServiceNow" data-click="queue.snOpen" data-v="${t.n}">${t.n}${icon('external', 16)}</a>` : t.n}</h2>`,
      sub: html`<span class="muted small">${t.short}</span>`,
      body: html`<div class="stack" style="gap:16px">
        <dl class="qm-dl">
          <dt>Owner</dt><dd>${ownerCell(t)}</dd>
          ${t.reason && html`<dt>Why them</dt><dd>${t.reason}<div class="muted small">${fmtWhen(t.assignedAt)}</div></dd>`}
          <dt>Priority</dt><dd>${t.priority}</dd>
          <dt>ServiceNow</dt><dd>${t.state} · ${t.group}${t.sn && (snMember(t) ? html` · assigned to ${snMember(t).name}${snMember(t).soeid !== t.to ? ' (reassign it there)' : ''}` : html` · assigned to someone not on the active team`)}</dd>
          <dt>Opened</dt><dd>${fmtWhen(t.opened)}</dd>
          <dt>Last updated</dt><dd>${fmtWhen(t.updated)} ${t.inLatest && healthPills(t, v.settings)}</dd>
          ${t.eers && html`<dt>EERS because</dt><dd>${t.eers}</dd>`}
          ${t.res && html`<dt>Resolution</dt><dd><span class="code-chip">${t.res.code}</span> ${t.res.title}<div class="muted small">${t.res.category || ''}${t.res.fcr ? ' · first contact' : ''} · by ${nameOf(t.res.by)}, ${fmtWhen(t.res.at)}</div>
            ${S.liveResolve && html`<button class="btn ghost sm" data-click="lres.copy" data-v="${t.n}">${icon('copy', 13)}Copy for ServiceNow</button>`}</dd>`}
          ${t.location && html`<dt>Location</dt><dd>${t.location}</dd>`}
          ${!t.inLatest && html`<dt>Queue</dt><dd>Not in the latest export: closed, or moved to another group in ServiceNow.</dd>`}
        </dl>
        ${canTag && html`<div class="stack" style="gap:8px">
          <span class="eyebrow">Tag</span>
          <div class="row tight">${TAGS.map((g) => html`<button class="${cls('btn sm', t.tag === g && 'primary')}" data-click="${g === 'Resolved' && S.liveResolve ? 'lres.open' : 'queue.tag'}" data-v="${t.n}" data-t="${g}" ${attrs({ 'aria-pressed': String(t.tag === g) })}>${g === 'Resolved' && S.liveResolve ? html`${icon('check', 13)}Resolve with code` : g}</button>`)}</div>
          ${!t.res && S.copilotRules && html`<div><button class="btn ghost sm" data-click="cp.askTicket" data-v="${t.n}">${icon('spark', 13)}Ask Copilot which code fits</button></div>`}
          <span class="muted small">Resolving walks you through the resolution journey and gives the ticket a resolution code to copy into ServiceNow. Transferred still counts as handled.</span>
        </div>`}
        ${me && t.inLatest && html`<div class="stack" style="gap:8px">
          <span class="eyebrow">Move to someone else</span>
          <div class="row tight">
            <select class="in" aria-label="New owner" data-change="queue.moveTo">
              <option value="">Pick a person</option>
              ${qm.roster.filter((p) => p.active !== false && p.soeid !== o).map((p) => html`<option value="${p.soeid}" ${attrs({ selected: u.moveTo === p.soeid })}>${p.name}</option>`)}
            </select>
            <button class="btn sm" data-click="queue.move" data-v="${t.n}" ${attrs({ disabled: !u.moveTo })}>Move</button>
          </div>
        </div>`}
        <div class="stack" style="gap:8px">
          <span class="eyebrow">Notes</span>
          ${t.notes.length ? t.notes.map((n) => html`<div class="small"><b>${nameOf(n.by)}</b> · <span class="muted">${fmtWhen(n.at)}</span><div class="qm-pre ink2">${n.text}</div></div>`) : html`<span class="muted small">No notes yet.</span>`}
          <textarea class="in" rows="2" maxlength="2000" placeholder="Add a note for the team (no passwords or personal details)" data-input="queue.noteText">${u.tnote || ''}</textarea>
          <div class="row"><span class="spacer"></span><button class="btn sm" data-click="queue.note" data-v="${t.n}" ${attrs({ disabled: !(u.tnote || '').trim() })}>Add note</button></div>
        </div>
        ${t.history.length > 0 && html`<div class="stack" style="gap:6px"><span class="eyebrow">History</span>
          ${t.history.map((h) => html`<div class="small"><b>${nameOf(h.by)}</b> ${h.what} · <span class="muted">${fmtWhen(h.at)}</span>${h.note && html`<div class="muted">${h.note}</div>`}</div>`)}</div>`}
      </div>`,
    })
    if (S.liveResolve) S.liveResolve.modal()
  }

  // ---------- Team queue: load the export, see the spread ----------
  function freshness(v) {
    if (!v.latest) return html`<div class="callout warn">${icon('upload', 16)}<span><b>No export loaded yet.</b> Export the incident list from ServiceNow as CSV and drop it here.</span></div>`
    const age = Date.now() - v.latest.at
    const stale = age > Number(v.settings.uploadReminder) * 60e3
    return html`<div class="${cls('callout', stale ? 'warn' : 'accent')}">${icon(stale ? 'alert' : 'refresh', 16)}<span>
      <b>Data ${fmtAgo(age)} old</b>, loaded by ${nameOf(v.latest.by)} at ${S.fmtTime(v.latest.at)} (${v.latest.file || 'export'}, ${v.latest.rows} tickets).
      ${stale && html` Time for a fresh export: the team loads one every ${v.settings.uploadReminder} minutes. Anyone can do it.`}</span></div>`
  }

  function importCard(me) {
    const u = imp()
    const v = view()
    const qs = pickable(v)
    const chosen = new Set(u.slots.map((x) => x.queue))
    const canUndo = (id) => { const x = v.imports.find((i) => i.id === id); return x && !v.undone.has(x.id) && (x.by === me.soeid || me.accessRole === 'Lead') }
    const label = (q) => (q.kind === 'strike' ? `3-Strike · ${q.name} (${q.start}–${q.end})` : q.name)
    const ready = u.slots.filter((x) => x.preview && x.preview.rows.length)
    const short = (q) => (q.kind === 'strike' ? `3-Strike · ${q.name}` : q.name)
    return html`<div class="stack" style="gap:12px">
      ${freshness(v)}
      <div class="imp-pick-row">
        <b>Load into</b>
        <div class="imp-pick">
          <button class="in sm imp-pick-btn" data-click="queue.pickOpen" aria-haspopup="true" aria-expanded="${!!u.pickOpen}">
            <span class="imp-pick-val">${qs.filter((q) => chosen.has(q.id)).map(short).join(', ') || 'Pick a queue'}</span>${icon('chevDown', 14)}</button>
          ${u.pickOpen && html`<div class="imp-pick-menu" role="group" aria-label="Queues to load">
            ${qs.map((q) => html`<label class="imp-pick-opt" data-key="pick-${q.id}">
              <input type="checkbox" data-change="queue.pickQueue" data-v="${q.id}" ${attrs({ checked: chosen.has(q.id) })}>
              <span class="stack" style="gap:1px"><b>${label(q)}</b><span class="muted small">${q.kind === 'strike' ? 'Handed out while its window is open' : 'Handed out as soon as it loads'}</span></span>
            </label>`)}
            <div class="row"><span class="muted small">Tick one or more.</span><span class="spacer"></span><button class="btn sm" data-click="queue.pickOpen">Done</button></div>
          </div>`}
        </div>
        <span class="muted small">${(() => { const subs = v.queues.filter((q) => q.active && (q.kind === 'eers' || q.kind === 'group')); return subs.length ? html`${subs.map((q) => q.name).join(', ')}: their tickets come out of the Standard INC export automatically, by keywords and assignment group (Team Management → Queues).` : 'Every Standard INC ticket goes to the Standard INC queue.' })()}</span>
      </div>
      ${u.slots.map((sl) => { const pv = sl.preview; const kind = queueKind(sl.queue); const q = qs.find((x) => x.id === sl.queue); return html`<div class="imp-slot stack" style="gap:10px" data-key="${sl.key}">
        ${u.slots.length > 1 && html`<div class="row tight"><b>${q ? label(q) : sl.queue}</b><span class="muted small">${kind === 'strike' ? 'Handed out while its window is open.' : 'Handed out as soon as it loads.'}</span></div>`}
        ${!pv ? html`<label class="${cls('qm-drop', u.drag === sl.key && 'on')}" data-dragover="queue.dragover" data-dragleave="queue.dragleave" data-drop="queue.drop" data-v="${sl.key}">
            ${icon('upload', 20)}
            <span><b>Drop the ${q ? q.name : ''} export here</b> or <u>choose the file</u></span>
            <span class="muted small">CSV with the usual columns (number, opened_at, sys_updated_on, short_description, state, assignment_group, assigned_to…). Descriptions are only checked for EERS keywords, never stored.</span>
            <input type="file" accept=".csv,text/csv" class="sr-only" data-change="queue.file" data-v="${sl.key}">
          </label>`
          : html`<div class="stack" style="gap:10px">
            <div class="row"><span class="mono small">${pv.file}</span><span class="muted small">${pv.rows.length} tickets · read as ${pv.enc}</span><span class="spacer"></span><button class="btn ghost sm" data-click="queue.slotClear" data-v="${sl.key}">Choose another file</button></div>
            ${kind === 'strike' ? html`<div class="callout accent small">${icon('clock', 16)}<span><b>${pv.rows.length} tickets for 3-Strike · ${q ? q.name : pv.queue}.</b> ${pv.fresh} not seen before in Scope.</span></div>` : html`<div class="grid g-kpi">
              ${S.kpi({ label: 'New', icon: 'plus', tone: 'good', value: pv.fresh, foot: 'Not seen before' })}
              ${S.kpi({ label: 'Updated', icon: 'refresh', tone: 'sky', value: pv.newer, foot: 'Newer in ServiceNow' })}
              ${S.kpi({ label: 'EERS', icon: 'key', tone: 'navy', value: pv.eers, foot: 'Go to the Proci Backup' })}
              ${S.kpi({ label: 'Left the queue', icon: 'swap', tone: 'warn', value: pv.gone, foot: `Open before in ${q ? q.name : 'this queue'}, not in this file` })}
            </div>
            <div class="muted small">${pv.same} unchanged · ${pv.snAssigned} with an 'assigned to' in ServiceNow (shared out like the rest)${pv.dupes > 0 && ` · ${pv.dupes} repeated rows merged`}</div>`}
            ${pv.skipped.length > 0 && html`<details class="small"><summary>${pv.skipped.length} rows skipped</summary><ul>${pv.skipped.slice(0, 20).map((x) => html`<li>Line ${x.line}: ${x.why}</li>`)}</ul></details>`}
          </div>`}
        ${sl.busy && html`<div class="muted small">Reading…</div>`}
        ${sl.hint && html`<div class="callout warn small">${icon('alert', 15)}<span>${sl.hint}</span></div>`}
        ${sl.error && html`<div class="callout crit small">${icon('alert', 16)}<span>${sl.error}</span></div>`}
      </div>` })}
      <div class="row">
        <span class="spacer"></span>
        ${ready.length > 0 && html`<button class="btn ghost" data-click="queue.cancel">Cancel</button>`}
        <button class="btn primary" data-click="queue.confirm" ${attrs({ disabled: u.busy || !ready.length || u.slots.some((x) => x.busy) })}>${icon('check', 15)}${u.busy ? 'Loading…' : ready.length > 1 ? `Load ${ready.length} exports and hand out` : 'Load and hand out'}</button>
      </div>
      ${u.last && !ready.length && html`<div class="stack" style="gap:8px">${u.last.map((d) => html`<div class="callout good small" data-key="${d.importId}">${icon('check', 16)}<span>${d.strike ? `Loaded ${d.rows} tickets into 3-Strike · ${d.name}. They're handed out while the window is open; see Home → 3-Strike.` : html`Loaded ${d.rows} tickets into ${d.name}. Handed out ${d.assigned} to ${d.pool} in today's queue.${d.left > 0 && html` <b>${d.left} left unassigned</b>: nobody in the queue before their cutoff.`}`}</span>
        ${canUndo(d.importId) && html`<span class="spacer"></span><button class="btn sm" data-click="queue.undo" data-v="${d.importId}">Undo this load</button>`}</div>`)}</div>`}
    </div>`
  }

  // Home's top-right action: how old the data is, and the button that opens the import.
  function importAction() {
    const v = view()
    const h = importHealth(v)
    return html`<div class="row home-actions">
      <span class="spacer"></span>
      <span class="row tight small muted" title="${v.latest ? `Loaded by ${nameOf(v.latest.by)} at ${S.fmtTime(v.latest.at)} (${v.latest.file || 'export'})` : ''}"><span class="${cls('dot', { good: 'live', warn: 'warn', crit: 'crit' }[h.tone])}"></span>${h.age == null ? 'No export loaded yet' : `Data ${fmtAgo(h.age)} old`}</span>
      <button class="${cls('btn', h.tone === 'good' ? '' : 'primary')}" data-click="queue.impOpen">${icon('upload', 15)}Load ServiceNow export</button>
    </div>`
  }
  function importModal(me) {
    if (!imp().open) return
    S.modal({ title: 'Load ServiceNow exports', sub: 'Pick the queues you are loading (one or more), then drop each export. Anyone can load them. The team loads a fresh one about every ' + view().settings.uploadReminder + ' minutes.', wide: true, onClose: 'queue.impClose', body: importCard(me) })
  }

  // Who is on shift right now, as a row of circles (Queue Management header). The
  // per-person counts and balancing live on Home ("Tickets per person today").
  function onShiftStack() {
    if (!qm.loadedAt || !qm.roster.length || !qm.me()) return ''
    const now = Date.now()
    const people = onShift(now).filter((p) => now < p.w.end)
    const shown = people.slice(0, 6)
    const tip = (p) => `${p.person.name} · ${S.dutyLabel(p.duty)} · ${S.shiftLabel(p.shift)}${now < p.w.cutoff ? ` · gets tickets until ${S.fmtTime(p.w.cutoff)}` : ' · past cutoff'}`
    return html`<div class="shift-stack" aria-label="${people.length} on shift now">
      <div class="shift-avatars">${shown.map((p) => html`<span class="${cls('avatar', now >= p.w.cutoff && 'past')}" data-key="${p.soeid}" title="${tip(p)}">${S.initials(p.person.name)}<i class="dot ${now < p.w.cutoff ? 'live' : ''}"></i></span>`)}
        ${people.length > shown.length && html`<span class="avatar more" title="${people.slice(6).map((p) => p.person.name).join(', ')}">+${people.length - shown.length}</span>`}</div>
      <span class="small muted">${people.length ? html`<b class="num">${people.length}</b> on shift` : 'Nobody on shift yet'}</span>
    </div>`
  }

  // ---------- Shift handover ----------
  // Lives on its own page now (handover.js, sidebar → Handover; lead 2026-12-02).
  function handover() { return S.handover ? S.handover.page() : '' }


  // The whole team's tickets. Queue health, loading the export and the per-person
  // spread are on Home; this is the list you work from.
  function teamQueue(me, opts = {}) {
    const v = view()
    const key = opts.eers ? 'p:qm:queue:eers' : 'p:qm:queue'
    const u = S.ui(key, { show: 'all', q: '' })
    const q = u.q.trim().toLowerCase()
    const unassigned = v.tickets.filter((t) => t.inLatest && !owner(t) && t.tag === 'Assigned')
    const incQs = v.queues.filter((x) => isIncKind(x.kind) && (x.active || x.id === u.qf))
    const qOf = queueMap(v.queues)
    const list = v.tickets
      // Everything open in the queue, narrowed by the filters.
      .filter((t) => isOpen(t) && (!opts.eers || t.eers) && (!u.qf || t.qid === u.qf) && (u.show === 'assigned' ? t.tag === 'Assigned' : u.show === 'backlog' ? health(t, v.settings).backlog
        : u.show === 'priority' ? t.p && t.p <= 2 : u.show === 'slo' ? health(t, v.settings).sloBreached : true))
      .filter((t) => !q || [t.n, t.short, t.group, t.sn, nameOf(owner(t))].join(' ').toLowerCase().includes(q))
      .sort((a, b) => (qOf(b).priority ? 1 : 0) - (qOf(a).priority ? 1 : 0) || (a.p || 9) - (b.p || 9) || (a.opened || 0) - (b.opened || 0))
    return html`<div>
        <div class="card-h qm-toolbar">
          <div class="kb-search tq-search">${icon('search', 16)}<input type="search" placeholder="Search INC, description, group, owner" value="${u.q}" data-input="queue.q" data-u="${key}" aria-label="Search tickets"></div>
          <select class="in" aria-label="Show" data-change="queue.qshow" data-u="${key}" title="All: every open ticket · Assigned: being worked (not On Hold) · Backlog: created before ${v.settings['early.start']} today (Early shift start) or earlier · Priority: P1 and P2 · SLO breach: untouched longer than the SLO">
            ${[['all', 'All'], ['assigned', 'Assigned'], ['backlog', 'Backlog'], ['priority', 'Priority'], ['slo', 'SLO Breach']].map(([k, l]) => html`<option value="${k}" ${attrs({ selected: u.show === k })}>${l}</option>`)}
          </select>
          ${!opts.eers && incQs.length > 1 && html`<select class="in" aria-label="Queue" data-change="queue.qf" data-u="${key}"><option value="" ${attrs({ selected: !u.qf })}>All queues</option>${incQs.map((x) => html`<option value="${x.id}" ${attrs({ selected: u.qf === x.id })}>${x.priority ? '★ ' : ''}${x.name}</option>`)}</select>`}
          <label class="row tight small nowrap tq-by"><input type="checkbox" data-change="queue.byAnalyst" data-u="${key}" ${attrs({ checked: !!u.byAnalyst })}>View by analyst</label>
          ${unassigned.length > 0 && html`<button class="btn sm primary" data-click="queue.handout">${icon('send', 14)}Hand out ${unassigned.length} now</button>`}
        </div>
        ${list.length ? ticketTable(list, v.settings, { compact: true, byAnalyst: !!u.byAnalyst }) : html`<div class="empty">${!v.latest ? 'No export loaded yet. Use Import data in the header.' : opts.eers && !u.q && u.show === 'all' ? `No open EERS tickets. A ticket is EERS when its short description or description has one of the EERS queue's keywords (${eersKeywords(v) || 'none: the queue is inactive'}).` : 'Nothing matches.'}</div>`}
      </div>`
  }

  // ---------- Team settings tab (Team Management) ----------
  function settingsPanel() {
    if (location.protocol === 'file:' || !qm.loadedAt) return html`<div class="card"><div class="card-b empty">Team settings need the Scope QM window. Double-click start.bat in the team folder.</div></div>`
    const v = view()
    const me = qm.me()
    const lead = !!me // anyone on the roster can change Team settings (lead, 2026-12-02)
    const u = S.ui('p:team:settings', () => ({ draft: {}, tried: false }))
    const val = (s) => (s.key in u.draft ? u.draft[s.key] : v.settings[s.key])
    const errs = Object.fromEntries(SETTINGS.map((s) => [s.key, checkSetting(s, val(s))]))
    const dirty = Object.keys(u.draft).filter((k) => String(u.draft[k]) !== String(v.settings[k]))
    const groups = [...new Set(SETTINGS.filter((s) => !s.hidden).map((s) => s.group))]
    return html`<div class="stack" style="gap:16px">
      <div class="callout accent">${icon('gear', 16)}<span><b>Settings the whole team follows.</b> ${lead ? 'Anyone on the team can change them. Nothing changes until you press Save; then everyone gets a notification, and the change is recorded with your name.' : 'Sign in to change them.'} Seeded from QueueManager's settings. When the shift mode changes, update the shift times here.</span></div>
      ${groups.map((g) => html`<div class="card"><div class="card-h"><b>${g}</b></div><div class="card-b form-grid qm-settings">
        ${SETTINGS.filter((s) => s.group === g && !s.hidden).map((s) => html`<label class="field"><span>${s.label}${s.unit && html` <span class="hint">${s.unit}</span>`}</span>
          ${s.type === 'bool' ? html`<select class="in" data-change="queue.set" data-k="${s.key}" ${attrs({ disabled: !lead })}><option value="true" ${attrs({ selected: val(s) === true || val(s) === 'true' })}>Yes</option><option value="false" ${attrs({ selected: val(s) === false || val(s) === 'false' })}>No</option></select>`
            : s.type === 'tz' ? html`<select class="in" data-change="queue.set" data-k="${s.key}" ${attrs({ disabled: !lead })}>${TZ_OPTIONS.map(([k, l]) => html`<option value="${k}" ${attrs({ selected: String(val(s)) === k })}>${l}</option>`)}</select>`
            : html`<input class="in" ${attrs({ type: s.type === 'num' ? 'number' : s.type === 'time' ? 'time' : s.type === 'url' ? 'url' : 'text', placeholder: s.type === 'url' ? 'https://yourcompany.service-now.com' : null, min: s.type === 'num' ? '0' : null, step: s.type === 'num' ? 'any' : null, disabled: !lead })} value="${val(s)}" data-input="queue.set" data-k="${s.key}">`}
          ${u.tried && errs[s.key] && html`<span class="qm-err" role="alert">${errs[s.key]}</span>`}</label>`)}
      </div></div>`)}
      ${lead && html`<div class="row"><span class="muted small">${dirty.length ? `${dirty.length} unsaved change${dirty.length > 1 ? 's' : ''}` : 'No changes'}</span><span class="spacer"></span>
        <button class="btn ghost" data-click="queue.setReset" ${attrs({ disabled: !dirty.length })}>Discard</button>
        <button class="btn primary" data-click="queue.setSave" ${attrs({ disabled: !dirty.length })}>${icon('check', 15)}Save for the team</button></div>`}
      <div class="callout small">${icon('list', 15)}<span>Queues (3-Strike windows and cutoffs) moved to their own tab: <button class="btn ghost sm" data-click="team.tab" data-v="queues">Team Management → Queues ${icon('arrowR', 13)}</button></span></div>
      <div class="card"><div class="card-h"><b>Change history</b></div>
        ${v.settingsLog.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>When</th><th>Who</th><th>Setting</th><th>From</th><th>To</th></tr></thead>
          <tbody>${v.settingsLog.slice().reverse().slice(0, 50).map((x, i) => html`<tr data-key="${i}"><td class="nowrap">${fmtWhen(x.at)}</td><td>${nameOf(x.by)}</td><td>${(SETTINGS.find((s) => s.key === x.key) || {}).label}</td><td>${String(x.from)}</td><td><b>${String(x.to)}</b></td></tr>`)}</tbody></table></div>`
          : html`<div class="card-b empty">No changes yet: the values above are QueueManager's.</div>`}
      </div>
    </div>`
  }
  // ---------- Queues card ----------
  function queueErr(q, list, i) {
    if (!String(q.name || '').trim()) return 'Give it a name.'
    if (list.some((x, j) => j !== i && x.name.trim().toLowerCase() === q.name.trim().toLowerCase())) return 'Two queues have this name.'
    const hrs = (x) => x === '' || x == null || (!isNaN(Number(x)) && Number(x) > 0)
    if (isIncKind(q.kind) && (!hrs(q.slo) || !hrs(q.sla))) return 'SLO and SLA: hours, more than 0. Leave them empty to use Team settings.'
    if (isIncKind(q.kind) && q.slo !== '' && q.sla !== '' && Number(q.sla) < Number(q.slo)) return 'The SLA can\'t be shorter than the SLO.'
    if (q.kind === 'inc') return null
    if (q.kind === 'eers') return String(q.keywords || '').split(',').some((k) => k.trim()) ? null : 'Add at least one keyword, comma-separated.'
    if (q.kind === 'group') return splitList(q.groups).length || splitList(q.keywords).length ? null : 'Add an assignment group or a keyword, so tickets can reach this queue.'
    if (!TIME_RE.test(q.start || '') || !TIME_RE.test(q.end || '')) return 'Set the window, HH:MM to HH:MM.'
    if (q.start >= q.end) return 'The window must end after it starts (same day).'
    if (q.cutoff === '' || isNaN(Number(q.cutoff)) || Number(q.cutoff) < 0) return 'Cutoff: minutes, 0 or more.'
    if (minutes(q.end) - Number(q.cutoff) < minutes(q.start)) return 'The cutoff falls before the window opens.'
    return null
  }
  function checkSetting(s, v) {
    if (s.type === 'num') return v === '' || isNaN(Number(v)) || Number(v) < 0 ? 'Enter a number (0 or more).' : null
    if (s.type === 'time') return /^\d{2}:\d{2}$/.test(String(v)) ? null : 'Use HH:MM.'
    if (s.type === 'text') return String(v).trim() ? null : 'Add at least one keyword.'
    if (s.type === 'url') return !String(v).trim() || /^https:\/\/[^\s/]+\.[^\s/]+\/?$/i.test(String(v).trim()) ? null : 'Use the address only, starting with https:// (e.g. https://yourcompany.service-now.com).'
    return null
  }
  async function saveSettings() {
    const u = S.ui('p:team:settings')
    const v = view()
    if (SETTINGS.some((s) => checkSetting(s, s.key in u.draft ? u.draft[s.key] : v.settings[s.key]))) { S.set(u, { tried: true }); return }
    const values = {}
    for (const [k, raw] of Object.entries(u.draft)) {
      const s = SETTINGS.find((x) => x.key === k)
      const val = s.type === 'num' ? Number(raw) : s.type === 'bool' ? raw === true || raw === 'true' : String(raw).trim()
      if (String(val) !== String(v.settings[k])) values[k] = val
    }
    if (!Object.keys(values).length) return
    if (await qm.send({ type: 'settingsSet', values })) { S.set(u, { draft: {}, tried: false }); S.dispatch({ type: 'toast', text: 'Settings saved. The team has been notified.' }) }
  }

  // Shift times in the sign-in come from the team settings.
  for (const sh of S.SHIFTS) {
    Object.defineProperty(sh, 'times', {
      configurable: true,
      get() {
        const s = qm.events ? view().settings : def
        if (sh.id === 'WEEKEND') return `Saturday–Sunday, ${s['early.start']}–${s['early.end']}`
        const k = sh.id === 'LATE' ? 'late' : 'early'
        return `${s[`${k}.start`]}–${s[`${k}.end`]}`
      },
    })
  }

  // ---------- Header: ServiceNow import health (replaces the simulated sync pill) ----------
  // Healthy while the last load is younger than the team's upload reminder, Due up to
  // twice that, then Stale. No load yet = No data.
  function importHealth(v = view(), now = Date.now()) {
    const lim = Number(v.settings.uploadReminder) * 60e3
    if (!v.latest) return { tone: 'warn', label: 'No data', age: null }
    const age = now - v.latest.at
    return age <= lim ? { tone: 'good', label: 'Healthy', age } : age <= 2 * lim ? { tone: 'warn', label: 'Due', age } : { tone: 'crit', label: 'Stale', age }
  }
  // ---------- QM duty: who loads the export, and when (lead, 2026-12-17) ----------
  // Today's Proci Backup owns QM (Weekend Support at the weekend). The export is due once
  // the last load is older than "Remind to load a new export after", but never before the
  // owner's shift starts: the first reminder of the day goes to them, not to the whole team
  // at the start of the day because of yesterday's data. Still not loaded one reminder
  // period later: everyone is told, since anyone can load it. Nothing is due outside the
  // team's shift hours, or at a weekend with no Weekend Support. No export ever loaded
  // counts as due from the shift start. The bell, the banner and the chime all use this.
  function qmDuty(v = view(), now = Date.now()) {
    const s = v.settings
    const lim = Math.max(1, Number(s.uploadReminder) || 45) * 60e3
    const day = S.rota ? S.rota.today() : dayOf(now)
    const r = S.rota ? S.rota.dayRoles(day) : {}
    const owner = r.weekend || r.backup || null
    const plan = owner && S.schedule ? S.schedule.planFor(owner, day) : null
    const w = shiftWindow(plan && plan.shift && plan.shift !== 'OFF' ? plan.shift : 'EARLY', s, now)
    const open = Math.min(at(now, s['early.start']), at(now, s['late.start']))
    const close = Math.max(at(now, s['early.end']), at(now, s['late.end']))
    const dueSince = Math.max(v.latest ? v.latest.at + lim : 0, owner ? w.start : open)
    const due = now >= dueSince && now >= open && now < close && !(r.wd >= 5 && !r.weekend)
    return { owner, role: r.weekend ? 'Weekend Support' : 'Proci Backup', due, everyone: due && now >= dueSince + lim, dueSince, lim, age: v.latest ? now - v.latest.at : null, key: `${day}|${v.latest ? v.latest.id : 'none'}` }
  }
  // Home and My queue, for today's QM owner only, while the export is due.
  function qmDutyBanner(me) {
    if (!me || !qm.loadedAt) return ''
    const v = view()
    const d = qmDuty(v)
    if (!d.due || d.owner !== me.soeid) return ''
    return html`<div class="${cls('callout', d.everyone ? 'crit' : 'warn')}" data-key="qm-duty">${icon('upload', 16)}<span>
      <b>You own QM today: load a fresh ServiceNow export.</b>
      ${v.latest ? `The last one was loaded ${fmtAgo(d.age)} ago by ${nameOf(v.latest.by)}.` : 'No export has been loaded yet.'}
      ${d.everyone ? 'It is overdue, so the whole team has been reminded too.' : `The team loads one every ${v.settings.uploadReminder} minutes.`}</span>
      <span class="spacer"></span><button class="btn sm primary nowrap" data-click="queue.goImport">${icon('upload', 14)}Import data</button></div>`
  }
  function importPill() {
    const v = view()
    const h = importHealth(v)
    const open = v.tickets.filter(isOpen)
    const p1 = open.filter((t) => t.p === 1).length
    const unassigned = open.filter((t) => !owner(t)).length
    const breached = open.filter((t) => health(t, v.settings).slaBreached).length
    const today = startOfDay(Date.now())
    const loadsToday = v.imports.filter((x) => x.at >= today && !v.undone.has(x.id))
    const pop = S.pop === 'snow'
    const dot = { good: 'live', warn: 'warn', crit: 'crit' }[h.tone]
    remindModal()
    return html`<div class="pop-anchor" data-pop-anchor="snow" data-tour="snow">
      <button class="snow-pill" data-click="app.pop" data-v="snow" aria-expanded="${pop}" title="ServiceNow export: ${h.label}">
        <span class="snow-ic">${icon('upload', 15)}</span>
        <b>ServiceNow import</b>
        <span class="row tight muted snow-live"><span class="${cls('dot', dot)}"></span>${h.age == null ? 'No export yet' : `${h.label} · ${fmtAgo(h.age)} ago`}</span>
      </button>
      <button class="btn sm primary snow-import" data-click="queue.goImport">${icon('upload', 14)}Import data</button>
      ${pop && html`<div class="popover popover-center" style="width:min(480px, calc(100vw - 32px))">
        <div class="card-h"><h3>Import health</h3><span class="spacer"></span><span class="${cls('pill', h.tone)}">${h.label}</span></div>
        <div class="card-b stack">
          ${(v.latest ? [
            ['Source', 'ServiceNow incident export (CSV)'],
            ['Last load', `${S.fmtTime(v.latest.at)} by ${nameOf(v.latest.by)}`],
            ['File', v.latest.file || '—'],
            ['Data age', `${fmtAgo(h.age)} · fresh within ${v.settings.uploadReminder} min`],
            ['In the last load', `${v.latest.rows} tickets · ${v.latest.added} new · ${v.latest.updated} updated`],
            ['Loads today', loadsToday.length],
            ['Open tickets', `${open.length} · ${open.filter((t) => t.eers).length} EERS`],
            ['P1 open', p1],
            ['Waiting for someone on shift', unassigned],
            ['Past SLA', breached],
            ['Export time zone', v.settings.exportTz === 'local' ? "This computer's clock" : `UTC${Number(v.settings.exportTz) >= 0 ? '+' : ''}${v.settings.exportTz}`],
          ] : [['Source', 'ServiceNow incident export (CSV)'], ['Status', 'Nothing loaded yet']]).map(([k, val]) => html`<div class="row" style="justify-content:space-between;gap:16px;flex-wrap:nowrap"><span class="muted nowrap" style="flex:none">${k}</span><b class="num" style="text-align:right;min-width:0">${val}</b></div>`)}
          ${h.tone !== 'good' && html`<div class="muted small">${v.latest ? 'The team loads a fresh export every ' + v.settings.uploadReminder + ' minutes; anyone can do it.' : 'Export the incident list from ServiceNow as CSV and load it.'}</div>`}
          <label class="${cls('qm-drop sm', imp().drag && 'on')}" style="margin-top:6px" data-dragover="queue.dragover" data-dragleave="queue.dragleave" data-drop="queue.popDrop">
            ${icon('upload', 16)}
            <span><b>Drop the CSV here</b> or <u>choose the file</u></span>
            <input type="file" accept=".csv,text/csv" class="sr-only" data-change="queue.popFile">
          </label>
          <div class="row"><span class="spacer"></span><button class="btn sm ghost" data-click="queue.goQueue">Open Team queue</button></div>
        </div>
      </div>`}
    </div>`
  }

  // ---------- Exports ----------
  S.queueErr = (q, list, i) => queueErr(q, list, i)
  const settingLabel = (k) => (SETTINGS.find((s) => s.key === k) || {}).label || k
  S.queue = { handledSince, settingLabel, eersKeywords, inQueueToday, givenToday, underLimit, targets, createdAt, queuedAt, queueHealth, slaPill, fmtHm, fmtWhen, soundOn, chime, SOUND_KEY, scheduledToday, waitingReason, snowHref, incLink, detailsBtn, parseCsv, readText, workingOn, strikeCount, canOverrideStrikes, dayOf, at, minutes, startOfDay, DEFAULT_QUEUES, cleanQueue, strikeCutoff, tagPill, eersPill, ownerCell, healthPills, importHealth, qmDuty, qmDutyBanner, QUEUE_COLORS, QUEUE_ROLES, kindOf, isIncKind, splitList, groupFromFilter, routeOf, qPill, dedicatedLabel, importPill, importAction, importModal, onShiftStack, handover, ticketTable, view, owner, onShift, loadToday, health, isOpen, plan, handOut, rebalancePlan, rebalancePreview, rebalance, TAGS, myTickets, teamQueue, ticketDrawer, settingsPanel, nameOf,
    _test: { parseCsv, normalise, parseWhen, eersMatch, fold, shiftWindow, rebalancePlan } }

  // Loading the export lives on Home; the ticket list on Queue Management → Team queue.
  function goImport() { S.pop = null; if (S.route.page !== 'home') S.nav('home'); S.set(imp(), { open: true }) }
  function goQueue() { S.pop = null; S.nav('home'); S.set(S.ui('p:home:tabs', { tab: 'queue' }), { tab: 'queue' }) }

  // ---------- Handlers ----------
  const page = () => S.ui('p:qm')
  S.on({
    'queue.qshow': (el) => S.set(S.ui(el.dataset.u || 'p:qm:queue'), { show: el.value }),
    'queue.qf': (el) => S.set(S.ui(el.dataset.u || 'p:qm:queue'), { qf: el.value }),
    'queue.byAnalyst': (el) => S.set(S.ui(el.dataset.u || 'p:qm:queue'), { byAnalyst: el.checked }),
    'queue.q': (el) => S.set(S.ui(el.dataset.u || 'p:qm:queue'), { q: el.value }),
    'queue.open': (el) => S.set(page(), { tsel: el.dataset.v, tnote: '', moveTo: '' }),
    'queue.close': () => S.set(page(), { tsel: null }),
    // The INC link opens ServiceNow in a new tab (the browser does that); this only logs when.
    // One log per person per assignment is enough for the ticket history.
    'queue.snOpen': (el) => {
      const me = qm.me()
      const t = view().ticketMap.get(el.dataset.v)
      if (!me || !t || t.opens.some((o) => o.by === me.soeid && o.at >= (t.assignedAt || 0))) return
      qm.send({ type: 'ticketOpened', n: t.n })
    },
    'queue.noteText': (el) => { const p = page(); const was = !!(p.tnote || '').trim(); p.tnote = el.value; if (was !== !!el.value.trim()) S.render() },
    'queue.note': async (el) => { const p = page(); if (await qm.send({ type: 'ticketNote', n: el.dataset.v, text: (p.tnote || '').trim() })) S.set(p, { tnote: '' }) },
    'queue.tagSel': async (el) => {
      const n = el.dataset.v
      const g = el.value
      if (g === 'Resolved' && S.liveResolve) { el.value = 'Assigned'; S.liveResolve.start(n); return }
      if (await qm.send({ type: 'ticketTag', n, tag: g })) S.dispatch({ type: 'toast', text: g === 'On Hold' ? `${n} is On Hold: in ServiceNow it moves to the user's regional 3-Strike queue` : `${n} tagged ${g}` })
      else S.render()
    },
    'queue.tag': async (el) => { if (await qm.send({ type: 'ticketTag', n: el.dataset.v, tag: el.dataset.t })) S.dispatch({ type: 'toast', text: `${el.dataset.v} tagged ${el.dataset.t}` }) },
    'queue.moveTo': (el) => S.set(page(), { moveTo: el.value }),
    'queue.move': async (el) => {
      const p = page()
      if (p.moveTo && await qm.send({ type: 'ticketsAssigned', override: true, list: [{ n: el.dataset.v, to: p.moveTo, reason: `Moved by ${nameOf((qm.me() || {}).soeid)}` }] })) {
        S.dispatch({ type: 'toast', text: `${el.dataset.v} moved to ${nameOf(p.moveTo)}` }); S.set(p, { moveTo: '' })
      }
    },
    'queue.reassign': async (el) => {
      const n = el.dataset.v
      const t = view().tickets.find((x) => x.n === n)
      if (!t || !el.value || el.value === owner(t)) return
      if (await qm.send({ type: 'ticketsAssigned', override: true, list: [{ n, to: el.value, reason: `Moved by ${nameOf((qm.me() || {}).soeid)}` }] })) S.dispatch({ type: 'toast', text: `${n} moved to ${nameOf(el.value)}` })
      else S.render()
    },
    'queue.file': (el) => { readFile(el.files && el.files[0], el.dataset.v); el.value = '' },
    'queue.dragover': (el, ev) => { ev.preventDefault(); if (imp().drag !== (el.dataset.v || true)) S.set(imp(), { drag: el.dataset.v || true }) },
    'queue.dragleave': () => S.set(imp(), { drag: null }),
    'queue.drop': (el, ev) => { ev.preventDefault(); S.set(imp(), { drag: null }); readFile(ev.dataTransfer && ev.dataTransfer.files[0], el.dataset.v) },
    'queue.cancel': () => S.set(imp(), { slots: imp().slots.map((x) => newSlot(x.queue)) }),
    'queue.pickOpen': () => S.set(imp(), { pickOpen: !imp().pickOpen }),
    // Tick a queue: it gets its own drop zone (in the queues' order). Untick: its zone goes,
    // unless it's the last one (an import loads at least one queue).
    'queue.pickQueue': (el) => {
      const u = imp(); const id = el.dataset.v
      const has = u.slots.some((x) => x.queue === id)
      if (el.checked && !has) {
        const order = pickable().map((q) => q.id)
        S.set(u, { slots: [...u.slots, newSlot(id)].sort((a, b) => order.indexOf(a.queue) - order.indexOf(b.queue)) })
      } else if (!el.checked && has) {
        if (u.slots.length === 1) { el.checked = true; return }
        S.set(u, { slots: u.slots.filter((x) => x.queue !== id) })
      }
    },
    'queue.remUpload': () => { S.set(remind(), { open: false }); goImport() },
    'queue.remLater': () => { const r = remind(); S.storage.set(SNOOZE_KEY, JSON.stringify({ step: r.step, until: 0 })); S.set(r, { open: false }) },
    'queue.remSnooze': (el) => { const r = remind(); const m = Number(el.dataset.v) || 5; S.storage.set(SNOOZE_KEY, JSON.stringify({ step: r.step, until: Date.now() + m * 60e3 })); S.set(r, { open: false }); S.dispatch({ type: 'toast', text: `Reminder snoozed for ${m} minutes` }) },
    'queue.remCols': () => S.set(remind(), { cols: !remind().cols }),
    'queue.slotClear': (el) => { const sl = slotOf(el.dataset.v); if (sl) { Object.assign(sl, { file: null, preview: null, error: null, hint: '' }); S.render() } },
    'queue.confirm': () => confirmImport(),
    'queue.undo': async (el) => { if (await qm.send({ type: 'importUndo', importId: el.dataset.v })) { S.set(imp(), { last: null }); S.dispatch({ type: 'toast', text: 'Load undone' }) } },
    'queue.handout': async () => { const p = await handOut(null); S.dispatch({ type: 'toast', text: p.list.length ? `Handed out ${p.list.length} tickets` : 'Nobody on shift before their cutoff' }) },
    'queue.set': (el) => { const u = S.ui('p:team:settings'); u.draft = { ...u.draft, [el.dataset.k]: el.value }; S.render() },
    'queue.setReset': () => S.set(S.ui('p:team:settings'), { draft: {}, tried: false }),
    'queue.setSave': () => saveSettings(),
    'queue.goImport': () => goImport(),
    'queue.goQueue': () => goQueue(),
    'queue.impOpen': () => S.set(imp(), { open: true }),
    'queue.impClose': () => S.set(imp(), { open: false, last: null, busy: false, pickOpen: false, slots: [newSlot('inc')] }),
    // From the header popover: go Home and open the import first (navigating resets the
    // import state), then read the file so its preview shows next to "Load and hand out".
    'queue.popFile': (el) => { const f = el.files && el.files[0]; el.value = ''; if (f) { goImport(); readFile(f) } },
    'queue.popDrop': (el, ev) => { ev.preventDefault(); const f = ev.dataTransfer && ev.dataTransfer.files[0]; S.set(imp(), { drag: null }); if (f) { goImport(); readFile(f) } },
  })
})()
