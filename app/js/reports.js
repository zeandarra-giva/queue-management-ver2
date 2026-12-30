// Report tables for the Access copy, one table per kind of thing: tickets, their history,
// 3-Strike, manual entries, shifts, rota, leave, queues, settings and end of day. The design
// follows Scope Lite's docs/ACCESS-MIGRATION.md (see docs/ACCESS-TABLES.md here).
// The rules (who owns a ticket, undone loads, 3-Strike windows, day totals) live in queue.js,
// strike.js and eod.js. This file only writes down what they already worked out, so Access
// always shows the same numbers as the app. It hands the rows to this computer's Scope QM
// window (POST api/reports), and access-mirror.ps1 saves the ones that changed.
//
// A row is one line: table, key, mark, then the columns, split by tabs. The mark is a
// fingerprint of the row, so unchanged rows are skipped. The columns must match
// $MirrorReports in access-mirror.ps1: change both, and its $MirrorReportVersion.
;(function () {
  const qm = S.qm
  const Q = () => S.queue
  const EVERY = 60e3 // at most this often
  const REFRESH = 10 * 60e3 // and this often with no new events: a 3-Strike window may have closed
  const PART = 300e3 // characters per request, under the server's 1 MB limit

  const pad = (n) => String(n).padStart(2, '0')
  const when = (ms) => { if (!ms) return ''; const d = new Date(ms); return `${Q().dayOf(ms)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` }
  const span = (from, to) => (from && to && to >= from ? to - from : null)
  const mins = (ms) => (ms == null ? '' : Math.round(ms / 60e3))
  const took = (ms) => (ms == null ? '' : Q().fmtHm(ms))
  const yes = (b) => (b ? '1' : '0')
  const text = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001f]+/g, ' ').trim()
  function mark(s) { // cyrb53: small and quick, only to notice changes
    let a = 0xdeadbeef; let b = 0x41c6ce57
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677) }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36)
  }

  function build(now = Date.now()) {
    const v = Q().view()
    const lines = []
    const add = (table, key, cols) => { const c = cols.map(text).join('\t'); lines.push(`${table}\t${key}\t${mark(c)}\t${c}`) }
    const name = (id) => (id ? Q().nameOf(id) : '')
    const queueName = (id) => (v.queues.find((q) => q.id === id) || {}).name || ''
    const importer = new Map(v.imports.map((x) => [x.id, x.by]))
    const days = new Set()
    const day = (ms) => { if (ms) days.add(Q().dayOf(ms)) }

    for (const t of v.tickets) {
      const to = Q().owner(t)
      const queue = queueName(t.qid) || [...new Set(t.sk.map((x) => queueName(x.queue)))].filter(Boolean).join(', ') || '3-Strike'
      // The times, as Home shows them: in our queue since, assigned at, tagged at. Finished =
      // tagged Resolved or Transferred by whoever has it now; blank while it's still open
      // (On Hold included) or if it left the queue without a tag.
      const queued = Q().queuedAt(t) || t.firstSeen
      const end = ['Resolved', 'Transferred'].includes(t.tag) && t.tagAt >= (t.assignedAt || 0) ? t.tagAt : null
      const wait = span(queued, t.assignedAt); const mine = span(t.assignedAt, end); const e2e = span(queued, end)
      add('Tickets', t.n, [t.short, t.priority, t.qid || (t.sk[0] || {}).queue || '', queue, when(Q().createdAt(t)), when(queued), name(to), to, when(t.assignedAt), t.tag, when(t.tagAt), when(end), mins(wait), mins(mine), mins(e2e), took(mine), took(e2e), yes(Q().isOpen(t)), t.group, t.state])
      let i = 0
      const step = (at, action, details, person, tag, by, note) => add('TicketHistory', `${t.n}-${String(++i).padStart(4, '0')}`, [t.n, when(at), action, details, name(person), tag, name(by), by, note])
      const loader = importer.get(t.importId)
      step(t.firstSeen, 'Loaded', 'first seen in an export', '', '', loader, '')
      for (const h of t.history) {
        const action = h.kind === 'assign' ? (h.what.startsWith('moved') ? 'Moved' : 'Assigned') : h.kind === 'tag' ? 'Tagged' : h.kind === 'open' ? 'Opened' : '3-Strike'
        step(h.at, action, h.what, h.to, h.tag, h.by, h.note)
      }
      t.notes.forEach((x, k) => add('TicketNotes', `${t.n}-${String(k + 1).padStart(4, '0')}`, [t.n, when(x.at), name(x.by), x.by, x.text]))
      for (const w of t.sk) {
        const key = `${t.n}|${w.key}`
        add('StrikeAssignments', key, [t.n, `${w.day} 00:00:00`, w.queue, queueName(w.queue), name(w.to), w.to, when(w.at), yes(w.override), name(w.by), w.by, w.reason])
        if (w.log) add('StrikeAttempts', key, [t.n, `${w.day} 00:00:00`, w.queue, w.log.strike, yes(w.log.reached), when(w.log.at), name(w.log.by), w.log.by])
        days.add(w.day)
      }
      day(t.assignedAt)
    }
    for (const x of qm.entries || []) {
      const d = x.history[x.history.length - 1] || {}
      add('ManualEntries', text(x.id), [x.inc, when(x.handledAt), when(x.at), name(x.by), x.by, x.group, x.actions, x.reason, x.status, name(d.by), when(d.at), d.note])
      day(x.handledAt)
    }

    // ---------- Queues and loads ----------
    for (const q of v.queues) add('Queues', q.id, [q.name, q.kind, yes(q.active), yes(q.priority), q.start, q.end, q.cutoff || '', q.keywords, q.groups, name(q.dedicatedTo), q.dedicatedRole, q.slo, q.sla, q.view])
    const load = (x, undone) => add('Imports', text(x.id), [x.queue, queueName(x.queue), x.file, x.total, undone ? '' : x.added, undone ? '' : x.updated, name(x.by), x.by, when(x.at), yes(undone)])
    for (const x of v.imports) load(x, false)
    const undone = new Set()
    for (const ev of qm.events || []) {
      const e = ev.e || {}
      if (e.type !== 'ticketsImported' || !v.undone.has(e.importId) || undone.has(e.importId)) continue
      undone.add(e.importId)
      load({ id: e.importId, queue: e.queue || 'inc', file: e.file, total: e.total, by: ev.by, at: ev.at }, true)
    }
    const changed = new Map(v.settingsLog.map((x) => [x.key, x])) // the last change of each
    for (const [k, val] of Object.entries(v.settings)) { const c = changed.get(k) || {}; add('Settings', k, [Q().settingLabel(k), val, name(c.by), when(c.at)]) }
    for (const [k, x] of v.inQueue) { const [d, who] = k.split('|'); add('QueueMembership', k, [`${d} 00:00:00`, name(who), who, x.on == null ? 'Usual' : x.on ? 'In' : 'Out', x.limit || '', name(x.by), when(x.at)]) }

    // ---------- People's time ----------
    const plans = S.schedule.view()
    const signins = new Map()
    for (const p of plans.presence) {
      const k = `${p.day}|${p.soeid}`; const prev = signins.get(k)
      signins.set(k, { ...p, firstAt: prev ? prev.firstAt : p.at, edited: p.edited || !!(prev && prev.edited), reason: p.reason || (prev ? prev.reason : '') })
    }
    for (const [k, p] of signins) add('ShiftSignins', k, [`${p.day} 00:00:00`, name(p.soeid), p.soeid, p.duty ? S.dutyLabel(p.duty) : '', p.shift ? S.shiftLabel(p.shift) : '', when(p.firstAt), when(p.at), yes(p.edited), p.reason])
    for (const [k, sh] of plans.plan) { const [w, who] = k.split('|'); add('ShiftPlans', k, [`${w} 00:00:00`, name(who), who, S.shiftLabel(sh)]) }
    for (const [k, sh] of plans.dayPlan) { const [d, who] = k.split('|'); add('ShiftDays', k, [`${d} 00:00:00`, name(who), who, S.shiftLabel(sh)]) }
    const rota = S.rota.view()
    for (const l of rota.allLeaves) add('Leave', text(l.id), [name(l.soeid), l.soeid, `${l.from} 00:00:00`, `${l.to} 00:00:00`, l.note, yes(l.cancelled), name(l.by), when(l.at)])
    for (const p of v.presence.values()) days.add(p.day)
    // The Proci of each week, from the first week with any work to four weeks ahead.
    const known = [...days].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()
    const lastWeek = S.rota.addDays(S.rota.mondayOf(Q().dayOf(now)), 28)
    for (let w = S.rota.mondayOf(known[0] || Q().dayOf(now)), i = 0; w <= lastWeek && i < 1000; w = S.rota.addDays(w, 7), i++) {
      const who = S.rota.procOf(w)
      if (who) add('RotaWeeks', w, [`${w} 00:00:00`, name(who), who, yes(rota.weeks.has(w))])
    }
    for (const d of days) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d > Q().dayOf(now)) continue
      for (const r of S.eod.report(d, now, { former: true }).people) {
        add('EndOfDay', `${d}|${r.p.soeid}`, [`${d} 00:00:00`, r.p.name, r.p.soeid, r.inc, r.closed, r.onHold, r.manual, r.sGiven, r.sDone, r.sMissed, r.sPending, r.total])
      }
    }
    return lines
  }

  const last = { events: null, roster: '', at: 0, busy: false }
  async function send() {
    if (last.busy || !qm.online || qm.offline || !qm.events || !qm.roster.length || !S.schedule.real()) return
    const now = Date.now()
    const roster = JSON.stringify(qm.roster)
    const changed = !last.events || last.events.length !== qm.events.length || last.roster !== roster
    if (now - last.at < (changed ? EVERY : REFRESH)) return
    last.busy = true
    try {
      // Off, or this computer can't open the shared drive: nothing to do.
      const st = await fetch('api/reports', { cache: 'no-store' })
      if (!st.ok || !(await st.json()).on) return
      const events = qm.events
      const parts = []; let part = []; let size = 0
      for (const l of build(now)) {
        if (size + l.length > PART && part.length) { parts.push(part); part = []; size = 0 }
        part.push(l); size += l.length + 1
      }
      parts.push(part)
      const id = `${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`
      for (let i = 0; i < parts.length; i++) {
        const r = await fetch('api/reports', { method: 'POST', headers: { 'Content-Type': 'text/tab-separated-values; charset=utf-8' }, body: [`${id}\t${i + 1}\t${parts.length}\t${events.length}`, ...parts[i]].join('\n') })
        if (!r.ok) return
      }
      Object.assign(last, { events, roster, at: now })
    } catch { /* reports never get in the way of the queue; the next round tries again */ } finally { last.busy = false }
  }
  setInterval(send, 10e3)

  S.reports = { build, send }
})()
