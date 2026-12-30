// Real schedule and attendance, from the team roster (replaces the prototype's sample
// Schedule & coverage and Attendance tabs when the server and roster are there).
//
// Who works when, per day:
//  - Role: the Proci rota (rota.js): Main Proci, Proci Backup, Weekend Support, rest, leave.
//  - Shift: by default Scope plans each weekday so the team's minimums are met (Team
//    settings: at least 2 on Early and 1 on Late, lead 2026-11-13): one person rotates
//    onto Late each day, everyone else is Early. A lead can set a person's shift for a
//    week (carried forward), and anyone can change their own shift for any single day
//    (shiftDaySet); a lead can change anyone's. A day entry wins over the week's shift,
//    which wins over the default. Changes that break the minimums are refused for
//    analysts (a lead can still make them; the day then shows as short).
//    The weekend is the Weekend Support person only, on Early hours.
// Sign-in uses this to fill in today's role and shift, so nobody picks them by hand.
// Guardrail: once signed in, anyone can change today's role or shift, with a reason;
// the change is recorded (who, when, from → to, why) and shown to the team.
// Attendance is the first sign-in of the day per person, compared with the shift start.
;(function () {
  const { html, cls, attrs, icon } = S
  const qm = S.qm
  const R = () => S.rota
  const nameOf = (soeid) => ((qm.roster.find((p) => p.soeid === soeid) || {}).name || soeid)
  const isLead = (soeid) => ((qm.roster.find((p) => p.soeid === soeid) || {}).accessRole === 'Lead')
  const WD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

  // ---------- Fold ----------
  let memo = { events: null }
  function fold(events) {
    const plan = new Map() // `${week}|${soeid}` -> shift
    const dayPlan = new Map() // `${day}|${soeid}` -> shift, one day only
    const presence = [] // every shiftStart, in order
    for (const ev of events) {
      const e = ev.e || {}
      if (e.type === 'shiftPlanSet' && isLead(ev.by) && e.week && e.soeid) {
        const k = `${R().mondayOf(e.week)}|${e.soeid}`
        if (e.shift === 'EARLY' || e.shift === 'LATE') plan.set(k, e.shift); else plan.delete(k)
      } else if (e.type === 'shiftDaySet' && qm.roster.some((p) => p.soeid === ev.by) && /^\d{4}-\d{2}-\d{2}$/.test(e.day || '') && e.soeid) {
        // Anyone on the team may set anyone's shift for a day (lead, 2026-11-27); the person
        // is told in their bell (liveNotifications).
        const k = `${e.day}|${e.soeid}`
        if (e.shift === 'EARLY' || e.shift === 'LATE') dayPlan.set(k, e.shift); else dayPlan.delete(k)
      } else if (e.type === 'shiftStart' && e.day) {
        presence.push({ soeid: ev.by, day: e.day, duty: e.duty, shift: e.shift, at: ev.at, edited: !!e.edited, reason: e.reason || '', auto: !!e.auto })
      }
    }
    return { plan, dayPlan, presence, defaults: new Map() }
  }
  const mins = () => { const st = S.queue ? S.queue.view().settings : {}; return { early: Number(st.minEarly ?? 2), late: Number(st.minLate ?? 1) } }
  // The default shifts for a weekday: whoever has no shift set is Early, except that
  // enough of them go Late to reach the Late minimum without dropping Early below its
  // own. Who goes Late rotates by day, in roster order, so it's shared out.
  function defaultShifts(day, v = view()) {
    if (v.defaults.has(day)) return v.defaults.get(day)
    const out = new Map()
    const wd = (R().parse(day).getDay() + 6) % 7
    if (wd < 5) {
      const working = qm.roster.filter((p) => p.active !== false && !['LEAVE', 'REST'].includes(R().roleOf(p.soeid, day)))
      const set = (p) => v.dayPlan.get(`${day}|${p.soeid}`) || plannedShift(p.soeid, day, v)
      const free = working.filter((p) => !set(p))
      const E = working.filter((p) => set(p) === 'EARLY').length
      const L = working.filter((p) => set(p) === 'LATE').length
      const m = mins()
      const late = Math.max(0, Math.min(m.late - L, free.length - Math.max(0, m.early - E)))
      const start = free.length ? Math.round(R().parse(day).getTime() / 864e5) % free.length : 0
      free.forEach((p, i) => out.set(p.soeid, ((i - start + free.length) % free.length) < late ? 'LATE' : 'EARLY'))
    }
    v.defaults.set(day, out)
    return out
  }
  // How a weekday stands against the minimums.
  function coverage(day) {
    const wd = (R().parse(day).getDay() + 6) % 7
    if (wd >= 5) return { early: 0, late: 0, short: [] }
    const pls = qm.roster.filter((p) => p.active !== false).map((p) => planFor(p.soeid, day))
    const e = pls.filter((x) => x.shift === 'EARLY').length
    const l = pls.filter((x) => x.shift === 'LATE').length
    const m = mins()
    return { early: e, late: l, short: [e < m.early && `Early ${e}/${m.early}`, l < m.late && `Late ${l}/${m.late}`].filter(Boolean) }
  }
  function view() {
    if (memo.events !== qm.events || memo.roster !== qm.roster) memo = { events: qm.events, roster: qm.roster, v: fold(qm.events || []) }
    return memo.v
  }
  const real = () => location.protocol !== 'file:' && !!qm.loadedAt && qm.roster.length > 0

  // The shift a lead set for this person, this week or carried from an earlier week.
  function plannedShift(soeid, day, v = view()) {
    const wk = R().mondayOf(day)
    let best = null; let bestWk = ''
    for (const [k, sh] of v.plan) {
      const [w, s] = k.split('|')
      if (s === soeid && w <= wk && w > bestWk) { best = sh; bestWk = w }
    }
    return best
  }
  // What the schedule says for a person on a day: { role, shift, ready }.
  // role: MAIN_PROCI | PROCI_BACKUP | WEEKEND_SUPPORT | ANALYST | REST | LEAVE | null (rota not set)
  // shift: EARLY | LATE | WEEKEND | OFF | null (not set)
  function planFor(soeid, day = R().today()) {
    const role = R().roleOf(soeid, day)
    const wd = (R().parse(day).getDay() + 6) % 7
    let shift
    if (role === 'LEAVE' || role === 'REST') shift = 'OFF'
    else if (wd >= 5) shift = role === 'WEEKEND_SUPPORT' ? 'WEEKEND' : 'OFF'
    else shift = view().dayPlan.get(`${day}|${soeid}`) || plannedShift(soeid, day) || defaultShifts(day).get(soeid) || null
    const auto = !view().dayPlan.has(`${day}|${soeid}`) && !plannedShift(soeid, day) && wd < 5 && !!shift && shift !== 'OFF'
    const working = shift && shift !== 'OFF'
    return { role, shift, ready: !!role && !!working, off: shift === 'OFF', oneDay: view().dayPlan.has(`${day}|${soeid}`), auto }
  }
  // Today's sign-ins: the latest one per person counts (an edit replaces the first).
  function todayPresence(day = R().today()) {
    const m = new Map()
    for (const p of view().presence) {
      if (p.day !== day) continue
      const prev = m.get(p.soeid)
      m.set(p.soeid, { ...p, firstAt: prev ? prev.firstAt : p.at, edits: [...(prev ? prev.edits : []), ...(p.edited ? [p] : [])] })
    }
    return m
  }

  // ---------- Schedule & coverage ----------
  // Every person × day is a cell. Click a day you may change (your own, or anyone's for a
  // lead) and a small menu offers the choices in words: Early, Late, On leave, Back to the
  // usual shift, and for a lead the whole week. Roles (Main Proci, Backup) come from the rota.
  const ui = () => S.ui('p:team:schedreal', () => ({ week: R().mondayOf(R().today()), menu: null }))
  const showWeek = (wk) => S.set(ui(), { week: wk })
  const ROLE_CHIP = { MAIN_PROCI: 'Main Proci', PROCI_BACKUP: 'Backup', WEEKEND_SUPPORT: 'Weekend' }
  const LABEL = { EARLY: 'Early', LATE: 'Late', LEAVE: 'Leave', CLEAR: 'Back to usual' }
  const brushLabel = (id) => LABEL[id] || id
  const isWeekendDay = (day) => (R().parse(day).getDay() + 6) % 7 >= 5

  // Who may change a cell: a lead anyone's; everyone else their own (shifts on weekdays, and leave).
  const canEdit = (soeid, lead) => !!qm.me() // anyone can change anyone's shift; the person is notified
  function cellBody(pl) {
    if (pl.role === 'LEAVE') return html`<span class="ev PL sc-chip">Leave</span>`
    if (pl.role === 'REST') return html`<span class="sc-chip off">Rest day</span>`
    if (pl.shift === 'OFF') return html`<span class="sc-chip off">Off</span>`
    if (pl.shift === 'WEEKEND') return html`<span class="ev W sc-chip">Weekend</span>`
    return html`${pl.shift
      ? html`<span class="${cls('ev sc-chip', pl.shift === 'EARLY' ? 'E' : 'L')}" title="${pl.oneDay ? 'Changed for this day only' : pl.auto ? "Scope's plan (meets the Early and Late minimums)" : "This week's shift"}">${S.shiftLabel(pl.shift)}${pl.oneDay && html`<i class="sc-dot" aria-label="changed for this day only"></i>`}</span>`
      : html`<span class="sc-chip unset" title="No shift set for this person">No shift</span>`}`
  }
  function cell(p, day, lead) {
    const pl = planFor(p.soeid, day)
    const today = day === R().today()
    const what = pl.role === 'LEAVE' ? 'on leave' : pl.role === 'REST' ? 'rest day' : pl.shift === 'OFF' ? 'off' : pl.shift ? S.shiftLabel(pl.shift) : 'no shift set'
    if (!canEdit(p.soeid, lead)) return html`<td class="${cls('sc-td', today && 'today')}"><div class="sc-cell ro">${cellBody(pl)}</div></td>`
    const open = S.pop === 'scmenu' && ui().menu && ui().menu.s === p.soeid && ui().menu.d === day
    return html`<td class="${cls('sc-td', today && 'today')}" data-pop-anchor="scmenu"><button class="${cls('sc-cell', open && 'open')}" data-click="sched.menu" data-s="${p.soeid}" data-d="${day}"
      aria-haspopup="menu" aria-expanded="${open}" aria-label="${p.name}, ${R().fmtDay(day)}: ${what}. Change">${cellBody(pl)}<span class="sc-edit" aria-hidden="true">${icon('chevDown', 12)}</span></button></td>`
  }
  // The menu for one cell, fixed to the screen under the clicked cell.
  function cellMenu(lead) {
    const m = ui().menu
    if (S.pop !== 'scmenu' || !m) return ''
    const pl = planFor(m.s, m.d)
    const own = qm.me() && qm.me().soeid === m.s
    const shifts = !isWeekendDay(m.d) && pl.role !== 'LEAVE' && pl.role !== 'REST'
    const who = nameOf(m.s).split(' ')[0]
    const W = 248
    const left = Math.max(8, Math.min(m.x, window.innerWidth - W - 8))
    const below = m.y + 300 < window.innerHeight
    const pos = below ? `left:${left}px;top:${m.y + 4}px` : `left:${left}px;bottom:${window.innerHeight - m.top + 4}px`
    const item = (b, label, sub, on) => html`<button role="menuitemradio" aria-checked="${!!on}" class="${cls('sc-mi', on && 'on')}" data-click="sched.set" data-b="${b}">
        <span class="sc-mi-ic">${on ? icon('check', 14) : ''}</span><span class="stack" style="gap:0"><span>${label}</span>${sub && html`<span class="small muted">${sub}</span>`}</span></button>`
    return html`<div class="sc-menu" role="menu" data-pop-anchor="scmenu" style="${pos};width:${W}px" aria-label="${who}, ${R().fmtDay(m.d)}">
      <div class="sc-mh"><b>${nameOf(m.s)}</b><span class="small muted">${R().fmtDay(m.d, { weekday: 'long', day: 'numeric', month: 'short' })}</span></div>
      ${pl.role === 'REST' && html`<div class="small muted sc-mnote">Rest day in the Proci rota.</div>`}
      ${isWeekendDay(m.d) && pl.role !== 'LEAVE' && html`<div class="small muted sc-mnote">Weekends follow the Proci rota.</div>`}
      ${shifts && html`<span class="eyebrow sc-msec">This day</span>
        ${item('EARLY', 'Early', null, pl.shift === 'EARLY')}
        ${item('LATE', 'Late', null, pl.shift === 'LATE')}`}
      ${pl.role === 'LEAVE' ? R().canLeave(m.s) && item('CLEAR', 'Remove leave', 'Back to work this day', false)
        : R().canLeave(m.s) && item('LEAVE', 'On leave', 'The rota adjusts by itself', false)}
      ${pl.oneDay && pl.role !== 'LEAVE' && item('CLEAR', "Back to the week's shift", 'Undo the change for this day', false)}
      ${lead && !isWeekendDay(m.d) && html`<span class="eyebrow sc-msec">Whole week of ${R().fmtDay(ui().week, { day: 'numeric', month: 'short' })}</span>
        <button role="menuitem" class="sc-mi" data-click="sched.setWeek" data-b="EARLY"><span class="sc-mi-ic"></span>Early all week</button>
        <button role="menuitem" class="sc-mi" data-click="sched.setWeek" data-b="LATE"><span class="sc-mi-ic"></span>Late all week</button>
        <button role="menuitem" class="sc-mi" data-click="sched.setWeek" data-b="CLEAR"><span class="sc-mi-ic"></span><span class="stack" style="gap:0"><span>Usual shift all week</span><span class="small muted">Carry last week's, or Scope's plan</span></span></button>`}
    </div>`
  }
  // ---------- Set shifts for any span (lead, 2026-11-27) ----------
  // A small month calendar: pick a person, a shift and a range of days (click the first day,
  // then the last). Weekdays in the range get that shift for the day; weekends follow the
  // Proci rota. Anyone can do it for anyone; the person is told in their bell.
  const rng = () => S.ui('sched:range', () => ({ open: false, who: null, shift: 'EARLY', from: null, to: null, month: R().today().slice(0, 7) }))
  function rangeModal() {
    const u = rng()
    if (!u.open) return ''
    const me = qm.me()
    const who = u.who || (me && me.soeid)
    const [y, mo] = u.month.split('-').map(Number)
    const first = new Date(y, mo - 1, 1)
    const startPad = (first.getDay() + 6) % 7
    const daysIn = new Date(y, mo, 0).getDate()
    const iso = (d) => `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    const lo = u.from && u.to ? (u.from < u.to ? u.from : u.to) : u.from
    const hi = u.from && u.to ? (u.from < u.to ? u.to : u.from) : u.from
    let n = 0; if (lo) for (let d = lo; d <= hi; d = R().addDays(d, 1)) if (!isWeekendDay(d)) n++
    const monthLabel = first.toLocaleDateString([], { month: 'long', year: 'numeric' })
    const quick = [['This week', R().mondayOf(R().today()), R().addDays(R().mondayOf(R().today()), 4)], ['Next week', R().addDays(R().mondayOf(R().today()), 7), R().addDays(R().mondayOf(R().today()), 11)],
      ['Rest of this month', R().today(), (() => { const t = R().parse(R().today()); const d = new Date(t.getFullYear(), t.getMonth() + 1, 0); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` })()], ['Next month', (() => { const d = new Date(y, mo, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01` })(), (() => { const d = new Date(y, mo + 1, 0); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` })()]]
    S.modal({
      title: 'Set shifts', sub: 'Pick the person, the shift and the days. Weekends follow the Proci rota.', onClose: 'sched.rangeClose',
      body: html`<div class="stack lg rg">
        <div class="form-grid">
          <label class="field"><span>Who</span><select class="in" data-change="sched.rangeWho">${qm.roster.filter((p) => p.active !== false).map((p) => html`<option value="${p.soeid}" ${attrs({ selected: p.soeid === who })}>${p.name}${me && p.soeid === me.soeid ? ' (you)' : ''}</option>`)}</select></label>
          <div class="field"><span>Shift</span>${S.seg([{ id: 'EARLY', label: 'Early' }, { id: 'LATE', label: 'Late' }, { id: 'CLEAR', label: 'Usual' }], u.shift, 'sched.rangeShift')}</div>
        </div>
        <div class="rg-cal">
          <div class="row"><button class="btn ghost sm" data-click="sched.rangeMonth" data-v="-1" aria-label="Previous month">${icon('chevL', 14)}</button><b class="rg-month">${monthLabel}</b><button class="btn ghost sm" data-click="sched.rangeMonth" data-v="1" aria-label="Next month">${icon('chevR', 14)}</button></div>
          <div class="rg-grid">${['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map((d) => html`<span class="rg-dow">${d}</span>`)}
            ${Array.from({ length: startPad }, () => html`<span></span>`)}
            ${Array.from({ length: daysIn }, (_, i) => { const d = iso(i + 1); const inR = lo && d >= lo && d <= hi; const edge = d === lo || d === hi; return html`<button class="${cls('rg-day', inR && 'in', edge && 'edge', isWeekendDay(d) && 'we', d === R().today() && 'today')}" data-click="sched.rangeDay" data-v="${d}">${i + 1}</button>` })}
          </div>
          <div class="row tight small">${quick.map(([l, a, b]) => html`<button class="btn sm" data-click="sched.rangeQuick" data-a="${a}" data-b="${b}">${l}</button>`)}</div>
        </div>
        <div class="small muted">${lo ? html`<b>${R().fmtDay(lo, { day: 'numeric', month: 'short' })}${hi !== lo ? ` – ${R().fmtDay(hi, { day: 'numeric', month: 'short' })}` : ''}</b> · ${n} weekday${n === 1 ? '' : 's'}${me && who !== me.soeid ? ` · ${nameOf(who).split(' ')[0]} will be notified` : ''}` : 'Click the first day, then the last.'}</div>
      </div>`,
      footer: html`<button class="btn ghost" data-click="sched.rangeClose">Cancel</button><button class="btn primary" data-click="sched.rangeSave" ${attrs({ disabled: !lo || !n })}>${u.shift === 'CLEAR' ? 'Back to usual' : `Set ${u.shift === 'EARLY' ? 'Early' : 'Late'}`}${n ? ` for ${n} day${n === 1 ? '' : 's'}` : ''}</button>`,
    })
    return ''
  }

  // Above the table: "This week's Proci" and a dropdown of which week the table shows.
  function prociStrip(days, week) {
    const thisWk = R().mondayOf(R().today())
    const opts = Array.from({ length: 17 }, (_, i) => R().addDays(thisWk, 7 * (i - 4)))
    if (!opts.includes(week)) opts.push(week)
    const label = week === thisWk ? "This week's Proci" : `Proci · week of ${R().fmtDay(week, { day: 'numeric', month: 'short' })}`
    return html`<div class="row ps-head">
      <b class="ps-h">${label}</b>
      <select class="in sm" aria-label="Which week" data-change="sched.weekSel">${opts.sort().map((w) => html`<option value="${w}" ${attrs({ selected: w === week })}>Week of ${R().fmtDay(w, { day: 'numeric', month: 'short', year: 'numeric' })}${w === thisWk ? ' (this week)' : ''}</option>`)}</select>
      <span class="spacer"></span>${R().pqControls(R().pqState())}
    </div>`
  }
  function schedulePanel() {
    const v = view()
    const me = qm.me()
    const lead = me && me.accessRole === 'Lead'
    const u = ui()
    const days = Array.from({ length: 7 }, (_, i) => R().addDays(u.week, i))
    // Rows: the Proci queue in order (drag to reorder), then anyone not in it.
    const st = R().pqState()
    const active = qm.roster.filter((p) => p.active !== false)
    const inQ = st.order.map((s) => active.find((p) => p.soeid === s)).filter(Boolean)
    const outQ = active.filter((p) => !st.order.includes(p.soeid)).sort((a, b) => a.name.localeCompare(b.name))
    const people = [...inQ, ...outQ]
    const qu = st.u
    const nowP = R().procOf(st.thisWeek)
    const nameCell = (p, i) => {
      const inQueue = i >= 0
      const wk = inQueue ? R().nextProciWeek(p.soeid, st) : null
      return html`<td class="sc-name"><div class="row tight" style="flex-wrap:nowrap">
        ${inQueue && lead && html`<span class="pq-grip" title="Drag to change the Proci order" aria-hidden="true">⋮⋮</span>`}
        ${inQueue && html`<span class="pq-n">${i + 1}</span>`}
        <span class="stack" style="gap:1px;min-width:0">
          <span class="nowrap">${p.name}${me && p.soeid === me.soeid && html` <span class="muted small">(you)</span>`}</span>
          ${inQueue ? html`<span class="small muted nowrap">${nowP === p.soeid ? 'Proci this week' : `Next Proci: week of ${R().fmtDay(wk, { day: 'numeric', month: 'short' })}`}</span>` : ''}
        </span>
        <span class="spacer"></span>
        ${lead && (inQueue ? html`<span class="pq-act">
            <button class="pq-btn" data-click="rota.qMove" data-v="${p.soeid}" data-d="-1" aria-label="Move ${p.name} earlier in the Proci order" ${attrs({ disabled: i === 0 })}>${icon('chevUp', 13)}</button>
            <button class="pq-btn" data-click="rota.qMove" data-v="${p.soeid}" data-d="1" aria-label="Move ${p.name} later in the Proci order" ${attrs({ disabled: i === inQ.length - 1 })}>${icon('chevDown', 13)}</button>
            <button class="pq-btn" data-click="rota.qRemove" data-v="${p.soeid}" aria-label="Take ${p.name} out of the Proci queue">${icon('x', 13)}</button></span>`
          : html`<button class="btn ghost sm" data-click="rota.qAdd" data-v="${p.soeid}">${icon('plus', 12)}Add to queue</button>`)}
      </div></td>`
    }
    const cover = days.map((d) => {
      const pl = people.map((p) => planFor(p.soeid, d))
      const r = R().dayRoles(d)
      return { early: pl.filter((x) => x.shift === 'EARLY').length, late: pl.filter((x) => x.shift === 'LATE').length, weekend: pl.filter((x) => x.shift === 'WEEKEND').length, unset: pl.filter((x) => x.shift === null && x.role !== 'LEAVE' && x.role !== 'REST').length, gaps: r.gaps, notes: r.notes }
    })
    const mn = mins()
    // The month calendar (roles, leave, coverage) is the main view; the week's shift grid,
    // whose rows are the Proci queue, sits under it. Gaps and changes go to the bell.
    return html`<div class="stack" style="gap:16px">
      ${R().rotaCalendar()}
      <div class="card" id="sched-grid">
        <div class="card-h">
          <button class="btn ghost sm" data-click="sched.week" data-v="${R().addDays(u.week, -7)}" aria-label="Previous week">${icon('chevL', 15)}</button>
          <b>Week of ${R().fmtDay(u.week, { day: 'numeric', month: 'long', year: 'numeric' })}</b>
          <button class="btn ghost sm" data-click="sched.week" data-v="${R().addDays(u.week, 7)}" aria-label="Next week">${icon('chevR', 15)}</button>
          ${u.week !== R().mondayOf(R().today()) && html`<button class="btn ghost sm" data-click="sched.week" data-v="${R().mondayOf(R().today())}">This week</button>`}
          <span class="spacer"></span>
          <button class="btn sm primary" data-click="sched.rangeOpen">${icon('cal', 14)}Set shifts</button>
        </div>
        <div class="card-b stack" style="gap:10px">
          ${prociStrip(days, u.week)}
        </div>
        <div class="tbl-wrap tbl-scroll" data-scroll="sched.scroll"><table class="tbl sched-real">
          <thead><tr><th>Analyst</th>${days.map((d, i) => html`<th class="${cls(d === R().today() && 'today')}">${WD[i]} <span class="muted">${R().fmtDay(d, { day: 'numeric' })}</span>${d === R().today() ? html` <span class="sc-today">Today</span>` : ''}</th>`)}</tr></thead>
          <tbody>
            ${[['main', 'Main Proci'], ['backup', 'Proci Backup'], ['weekend', 'Weekend Support']].map(([k, label]) => html`<tr class="sc-role-row" data-key="role-${k}">
              <td class="sc-name"><span class="sc-role-l">${icon('shield', 12)}${label}</span></td>
              ${days.map((d) => { const r = R().dayRoles(d); const s2 = (k === 'weekend') === isWeekendDay(d) ? r[k] : null; return html`<td class="${cls('sc-td', d === R().today() && 'today')}">${s2 ? html`<span class="sc-who">${nameOf(s2).split(' ')[0]}</span>` : html`<span class="muted small">—</span>`}</td>` })}</tr>`)}
            <tr class="pq-sep"><td colspan="${days.length + 1}">Shifts</td></tr>
            ${inQ.map((p, i) => html`<tr data-key="${p.soeid}" class="${cls('pq-tr', qu.drag === p.soeid && 'dragging', qu.over === p.soeid && qu.drag && qu.drag !== p.soeid && 'over', nowP === p.soeid && 'now')}"
              ${attrs({ draggable: lead ? 'true' : null })} data-v="${p.soeid}" data-dragstart="rota.qDragStart" data-dragover="rota.qDragOver" data-drop="rota.qDrop" data-dragend="rota.qDragEnd">
            ${nameCell(p, i)}
            ${days.map((d) => cell(p, d, lead))}</tr>`)}
            ${outQ.length > 0 && inQ.length > 0 && html`<tr class="pq-sep"><td colspan="${days.length + 1}">Not in the Proci queue</td></tr>`}
            ${outQ.map((p) => html`<tr data-key="${p.soeid}">${nameCell(p, -1)}${days.map((d) => cell(p, d, lead))}</tr>`)}</tbody>
          <tfoot><tr><td><b>Coverage</b><div class="small muted">Minimum ${mn.early} Early · ${mn.late} Late</div></td>${cover.map((c, i) => html`<td class="small">${i < 5 ? html`<span class="${cls((c.early < mn.early || c.late < mn.late) && 'warn-t')}">${c.early} Early · ${c.late} Late${(c.early < mn.early || c.late < mn.late) ? ' (short)' : ''}</span>` : html`${c.weekend} on Weekend`}${c.unset > 0 && html`<div class="warn-t">${c.unset} no shift</div>`}${c.gaps.length > 0 && html`<div class="warn-t" title="${c.gaps.join('; ')}">⚠️ ${c.gaps.length} gap${c.gaps.length > 1 ? 's' : ''}</div>`}</td>`)}</tr></tfoot>
        </table></div>
      </div>
      ${cellMenu(lead)}
      ${rangeModal()}
      ${R().leaveCard()}
    </div>`
  }

  // ---------- Today's BAU ----------
  // The table the team used to post by hand on Teams each morning (lead, 2026-12-02): one
  // row per person, what they cover in the Early hours and in the hour after Early ends.
  // Duties come from the rota (S.DUTIES): Main Proci = Proci + Sev, Backup = Proci Backup + QM.
  // Whoever is on Late covers Handover + QM once Early has gone (as in the team's own table).
  // Leave and rest days span both columns; a leave's note (SL, VL, ML…) is shown as written.
  const hm12 = (t) => { const [h, m] = String(t || '0:0').split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m || 0).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}` }
  function bauRows(day = R().today()) {
    const st = S.queue ? S.queue.view().settings : {}
    const win = { a: `${hm12(st['early.start'] || '05:00')} – ${hm12(st['early.end'] || '14:00')}`, b: `${hm12(st['early.end'] || '14:00')} – ${hm12(st['late.end'] || '15:00')}` }
    const r = R().dayRoles(day)
    const leaves = R().view().leaves
    const rank = (x) => x.soeid === r.main ? 0 : x.soeid === r.backup ? 1 : x.soeid === r.weekend ? 2 : x.span ? 4 : 3
    const rows = qm.roster.filter((p) => p.active !== false).map((p) => {
      const pl = planFor(p.soeid, day)
      const lv = pl.role === 'LEAVE' && leaves.find((l) => l.soeid === p.soeid && l.from <= day && l.to >= day)
      const duty = p.soeid === r.weekend ? 'Weekend Support' : p.soeid === r.main ? 'Proci + Sev' : p.soeid === r.backup ? 'Proci Backup + QM' : null
      let a = null; let b = null; let span = null; let tip = ''
      if (pl.role === 'LEAVE') { span = (lv && lv.note) || 'Leave'; tip = 'On leave' }
      else if (pl.role === 'REST') { span = 'Rest day'; tip = 'Rest day (Proci rota)' }
      else if (!pl.shift || pl.shift === 'OFF') { span = pl.shift === 'OFF' ? 'Off' : 'No shift set' }
      else { a = duty || '—'; b = pl.shift === 'LATE' ? 'Handover + QM' : null; tip = duty ? '' : 'Regular BAUs: INC, CMP and the Support Line' }
      return { soeid: p.soeid, name: p.name, a, b, span, tip, shift: pl.shift }
    }).sort((x, y) => rank(x) - rank(y) || x.name.localeCompare(y.name))
    return { day, win, rows, weekend: r.wd >= 5 }
  }
  // Each duty its own colour, so the board reads at a glance (lead, 2026-12-17).
  const BAU_TONE = { 'Proci + Sev': 'proci', 'Proci Backup + QM': 'backup', 'Weekend Support': 'weekend', 'Handover + QM': 'handover' }
  const bauChip = (s, tip = '') => (BAU_TONE[s] ? html`<span class="${cls('bau-chip', BAU_TONE[s])}" title="${tip}">${s}</span>` : html`<span class="bau-regular" title="${tip || 'Regular BAUs: INC, CMP and the Support Line'}">Regular BAU</span>`)
  function bauCard() {
    if (location.protocol === 'file:' || !qm.loadedAt) return ''
    const t = bauRows()
    const me = qm.me()
    const d = R().parse(t.day)
    return html`<section class="card bau-card">
      <div class="card-h bau-h">
        <span class="bau-date" aria-hidden="true"><b>${d.getDate()}</b><span>${d.toLocaleDateString(undefined, { month: 'short' })}</span></span>
        <span class="stack" style="gap:1px"><h3>Today's BAU</h3><span class="muted small">${R().fmtDay(t.day, { weekday: 'long', day: 'numeric', month: 'long' })} · who covers what</span></span>
        <span class="spacer"></span>
        ${S.infoTip('bau-how', "How Today's BAU is filled in", html`
          <span>Roles come from the Proci rota: <b>Main Proci</b> holds the Severity Line (Proci + Sev), the <b>Proci Backup</b> does QM.</span>
          <span>Whoever is on <b>Late</b> covers Handover + QM after the Early shift ends.</span>
          <span>— means regular BAUs: INC, CMP and the Support Line.</span>
          <span>Leave shows its note as written (SL, VL, ML…). Hours follow Team settings.</span>`)}
        <button class="btn ghost sm" data-click="sched.bauCopy">${icon('copy', 14)}Copy for Teams</button>
      </div>
      <div class="tbl-wrap"><table class="tbl bau-tbl">
        <thead><tr><th>Name</th><th><span class="bau-win">${icon('clock', 13)}${t.win.a}</span></th><th>${!t.weekend && html`<span class="bau-win">${icon('clock', 13)}${t.win.b}</span>`}</th></tr></thead>
        <tbody>${t.rows.map((x) => html`<tr data-key="${x.soeid}" class="${cls(x.span && 'bau-away', me && x.soeid === me.soeid && 'bau-me')}">
          <td class="nowrap"><span class="row tight" style="flex-wrap:nowrap"><span class="avatar bau-av">${S.initials(x.name)}</span><span>${x.name}${me && x.soeid === me.soeid && html` <span class="muted small">(you)</span>`}</span></span></td>
          ${x.span ? html`<td colspan="2" class="bau-span"><span class="bau-leave">${x.span}</span></td>`
            : html`<td>${bauChip(x.a, x.tip)}</td><td class="${cls(!x.b && 'bau-off')}">${x.b ? bauChip(x.b) : ''}</td>`}
        </tr>`)}</tbody>
      </table></div>
    </section>`
  }
  // Pastes into Teams as a table (rich text), with a plain-text fallback.
  function copyBau() {
    const t = bauRows()
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
    const td = 'border:1px solid #999;padding:4px 10px;text-align:center'
    const blue = 'background:#1fa2ef;'
    const rich = `<table style="border-collapse:collapse;font-family:Segoe UI,sans-serif;font-size:14px">
<tr><th colspan="3" style="${td}">BAU · ${esc(R().fmtDay(t.day, { weekday: 'short', day: 'numeric', month: 'short' }))}</th></tr>
<tr><th style="${td};${blue}"></th><th style="${td};${blue}">${esc(t.win.a)}</th><th style="${td};${blue}">${t.weekend ? '' : esc(t.win.b)}</th></tr>
${t.rows.map((x) => `<tr><td style="${td};text-align:left">${esc(x.name.split(' ')[0])}</td>${x.span ? `<td colspan="2" style="${td};${blue}">${esc(x.span)}</td>` : `<td style="${td}">${esc(x.a === '—' ? '-' : x.a)}</td><td style="${td};${x.b ? '' : blue}">${esc(x.b || '')}</td>`}</tr>`).join('\n')}
</table>`
    const text = [`BAU · ${R().fmtDay(t.day)}`, `Name\t${t.win.a}\t${t.weekend ? '' : t.win.b}`, ...t.rows.map((x) => `${x.name.split(' ')[0]}\t${x.span || (x.a === '—' ? '-' : x.a)}\t${x.span ? '' : x.b || ''}`)].join('\n')
    const ok = () => S.dispatch({ type: 'toast', text: "Today's BAU copied. Paste it in Teams." })
    if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
      return navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([rich], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }) })]).then(ok, () => legacy())
    }
    legacy()
    // Plain http on the team share isn't a secure context: copy a selected element instead.
    function legacy() {
      const el = document.createElement('div'); el.innerHTML = rich; el.style.cssText = 'position:fixed;left:-9999px;top:0'
      document.body.appendChild(el)
      const range = document.createRange(); range.selectNodeContents(el); const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range)
      let done = false; try { done = document.execCommand('copy') } catch (e) { done = false }
      sel.removeAllRanges(); el.remove()
      if (done) ok(); else S.dispatch({ type: 'toast', text: "Couldn't copy; select the table instead" })
    }
  }

  // ---------- Home: Schedule this week (the prototype's week preview, on real data) ----------
  // Read-only. Proci and leave bars come from the rota; each day shows how many work and
  // the Early/Late split. A day is "short" when the rota has a gap or someone has no shift.
  const PREVIEW_LANES = 2
  const ini = (name) => name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase()
  function weekPreview() {
    const today = R().today()
    const wk = R().mondayOf(today)
    const rv = R().view()
    const days = Array.from({ length: 7 }, (_, i) => R().addDays(wk, i))
    const people = qm.roster.filter((p) => p.active !== false).sort((a, b) => a.name.localeCompare(b.name))
    const me = qm.me()
    const info = days.map((d) => {
      const pl = people.map((p) => ({ p, pl: planFor(p.soeid, d) }))
      const r = R().dayRoles(d)
      const n = (sh) => pl.filter((x) => x.pl.shift === sh).length
      const unset = pl.filter((x) => x.pl.shift === null && x.pl.role !== 'LEAVE' && x.pl.role !== 'REST').length
      return { d, r, pl, e: n('EARLY'), l: n('LATE'), w: n('WEEKEND'), unset, ok: !r.gaps.length && !unset && !coverage(d).short.length }
    })
    const short = info.filter((x) => !x.ok).length
    const t = info.find((x) => x.d === today)
    const pres = todayPresence(today)
    const who = (f) => t.pl.filter(f).map((x) => x.p)
    const groups = [
      ['Signed in', people.filter((p) => pres.has(p.soeid)), 'E'],
      ...(t.r.wd >= 5 ? [['Weekend', who((x) => x.pl.shift === 'WEEKEND'), 'W']] : [['Early', who((x) => x.pl.shift === 'EARLY'), 'M'], ['Late', who((x) => x.pl.shift === 'LATE'), 'L']]),
      ['On leave', who((x) => x.pl.role === 'LEAVE'), 'PL'],
    ]
    const detail = (p) => { const pl = planFor(p.soeid, today); const pr = pres.get(p.soeid); return [pl.role && !['ANALYST', 'LEAVE'].includes(pl.role) ? S.dutyLabel(pl.role) : '', pl.shift && pl.shift !== 'OFF' ? S.shiftLabel(pl.shift) : '', pr ? `in ${S.fmtTime(pr.firstAt)}` : ''].filter(Boolean).join(' · ') }
    const open = S.pop === 'cal-today'
    const bars = R().leaveBars(wk, rv)
    const lanes = Math.min(PREVIEW_LANES, Math.max(0, ...bars.map((b) => b.lane + 1)))
    const hidden = days.map((_, i) => bars.filter((b) => b.lane >= PREVIEW_LANES && i >= b.start && i < b.start + b.span).length)
    const P = R().procOf(wk)
    const role = (label, s) => html`<span class="today-chip">${label} <b>${s ? nameOf(s) : '—'}</b></span>`
    return html`<div class="card cal cal-preview">
      <div class="cal-head">
        <div class="stack" style="gap:2px"><h2>Schedule this week</h2><span class="muted small">${R().fmtDay(days[0], { month: 'short', day: 'numeric' })} – ${R().fmtDay(days[6], { month: 'short', day: 'numeric' })}</span></div>
        <span class="spacer"></span>
        <span class="pill ${short ? 'crit' : 'good'}" title="${short ? 'A day is short when the rota has a gap or someone has no shift set' : ''}">${icon(short ? 'alert' : 'check', 12, { stroke: 2.4 })}${short ? `${short} day${short > 1 ? 's' : ''} short` : 'Fully covered'}</span>
        <button class="btn ghost sm" data-click="live.sched" data-v="${wk}">Open schedule ${icon('arrowR', 14)}</button>
      </div>
      <div class="row tight live-roles">
        ${t.r.wd >= 5 ? role('Weekend Support', t.r.weekend) : html`${role('Main Proci', t.r.main)}${role('Proci Backup', t.r.backup)}`}
      </div>
      <div class="today-dd" data-pop-anchor="cal-today">
        <button class="today-btn" aria-expanded="${open}" aria-haspopup="true" data-click="cal.todayPop">
          <b>Today</b>
          ${groups.map(([l, list, tone]) => html`<span class="today-chip"><i class="ev-sw ${tone}"></i>${l} <b class="num">${list.length}</b></span>`)}
          <span class="spacer"></span>${icon(open ? 'chevUp' : 'chevDown', 16)}
        </button>
        ${open && html`<div class="today-pop" role="dialog" aria-label="Who is working today">
          ${groups.map(([l, list, tone]) => html`<div class="today-g"><span class="eyebrow"><i class="ev-sw ${tone}"></i>${l} · ${list.length}</span>
            ${list.length ? list.map((p) => html`<div class="today-row"><span class="ev-av">${ini(p.name)}</span><span class="ev-t">${p.name}</span><span class="small muted">${detail(p)}</span></div>`) : html`<span class="small muted">Nobody</span>`}</div>`)}
        </div>`}
      </div>
      <div class="cal-month">
        <div class="cal-dow">${days.map((d) => html`<span>${R().fmtDay(d, { weekday: 'short' }).slice(0, 2)}</span>`)}</div>
        <div class="cal-week" style="${S.style({ gridTemplateRows: `32px 30px ${'30px '.repeat(lanes)}minmax(44px, 1fr)` })}">
          ${info.map((x, i) => html`<button class="${cls('cal-day', x.r.wd >= 5 && 'we')}" data-key="d${x.d}" style="grid-column:${i + 1};grid-row:1 / -1" data-click="live.sched" data-v="${wk}"
            title="${[...x.r.notes, ...x.r.gaps.map((g) => `⚠ ${g}`), x.unset ? `${x.unset} with no shift set` : ''].filter(Boolean).join('\n')}"
            aria-label="${R().fmtDay(x.d, { weekday: 'long', month: 'long', day: 'numeric' })}: ${x.e + x.l + x.w} working${x.ok ? '' : ', short'}">
            <span class="${cls('cal-num', x.d === today && 'today')}">${R().parse(x.d).getDate()}</span>
            <span class="cal-cell-foot">
              ${hidden[i] > 0 && html`<span class="cal-more">+${hidden[i]}</span>`}
              <span class="cal-working"><b class="num">${x.e + x.l + x.w}</b> on</span>
              <span class="cov ${x.ok ? 'ok' : 'low'}">${x.r.wd >= 5 ? `${x.w} W` : `${x.e}E ${x.l}L`}${!x.ok && ' ⚠'}</span>
            </span>
          </button>`)}
          <button class="${cls('ev', P ? 'W' : 'rota-unset', P && me && P === me.soeid && 'mine')}" style="grid-column:1 / span 7;grid-row:2" data-click="live.sched" data-v="${wk}" title="${P ? `${nameOf(P)} is this week's Proci` : 'No Proci set for this week'}">
            ${P ? html`<span class="ev-av">${ini(nameOf(P))}</span><span class="ev-t">Proci · ${nameOf(P)}</span>` : html`<span class="ev-av">${icon('alert', 12)}</span><span class="ev-t">No Proci set this week</span>`}
          </button>
          ${bars.filter((b) => b.lane < PREVIEW_LANES).map((b) => html`<button class="${cls('ev PL', me && b.l.soeid === me.soeid && 'mine')}" data-key="l${b.l.id}" style="grid-column:${b.start + 1} / span ${b.span};grid-row:${b.lane + 3}" data-click="live.sched" data-v="${wk}" title="${nameOf(b.l.soeid)} on leave">
            <span class="ev-av">${ini(nameOf(b.l.soeid))}</span><span class="ev-t">${nameOf(b.l.soeid).split(' ')[0]} · Leave</span></button>`)}
        </div>
      </div>
    </div>`
  }

  // ---------- Attendance ----------
  function attendancePanel() {
    const today = R().today()
    const pres = todayPresence(today)
    const s = S.queue ? S.queue.view().settings : {}
    const startOf = (shift) => (shift === 'LATE' ? s['late.start'] : s['early.start']) || '00:00'
    const atTime = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); const d = new Date(); d.setHours(h, m, 0, 0); return d.getTime() }
    const people = qm.roster.filter((p) => p.active !== false).sort((a, b) => a.name.localeCompare(b.name))
    const rows = people.map((p) => {
      const pl = planFor(p.soeid, today)
      const pr = pres.get(p.soeid)
      const shift = pr ? pr.shift : pl.shift
      const after = pr && shift && shift !== 'OFF' ? Math.round((pr.firstAt - atTime(startOf(shift))) / 60e3) : null
      return { p, pl, pr, shift, after }
    })
    // Last 30 days: days the schedule had them working vs days they signed in, and leave days.
    const days = Array.from({ length: 30 }, (_, i) => R().addDays(today, -i - 1))
    const signed = new Set(view().presence.map((x) => `${x.day}|${x.soeid}`))
    const month = people.map((p) => {
      let sched = 0; let inDays = 0; let leave = 0
      for (const d of days) { const pl = planFor(p.soeid, d); if (pl.role === 'LEAVE') leave++; else if (pl.ready) { sched++; if (signed.has(`${d}|${p.soeid}`)) inDays++ } }
      return { p, sched, inDays, leave, other: [...signed].filter((k) => k.endsWith(`|${p.soeid}`) && days.includes(k.split('|')[0])).length }
    })
    const scheduledToday = rows.filter((r) => r.pl.ready)
    return html`<div class="stack" style="gap:16px">
      <section class="grid g-kpi">
        ${S.kpi({ label: 'Signed in today', icon: 'clock', value: rows.filter((r) => r.pr).length, unit: `/ ${scheduledToday.length} scheduled` })}
        ${S.kpi({ label: 'Not signed in yet', icon: 'user', tone: 'warn', value: scheduledToday.filter((r) => !r.pr).length, foot: 'Scheduled today' })}
        ${S.kpi({ label: 'On leave', icon: 'cal', tone: 'azure', value: rows.filter((r) => r.pl.role === 'LEAVE').length })}
        ${S.kpi({ label: 'Changed today\'s role or shift', icon: 'edit', tone: 'navy', value: rows.filter((r) => r.pr && r.pr.edits.length).length, foot: 'After signing in' })}
      </section>
      <section class="grid g-2">
        <div class="card"><div class="card-h"><b>Today</b><span class="muted small">From sign-ins. Minutes after the shift start are shown, not judged.</span></div>
          <div class="tbl-wrap"><table class="tbl">
            <thead><tr><th>Analyst</th><th>Scheduled</th><th>Signed in</th><th>Today as</th></tr></thead>
            <tbody>${rows.map((r) => html`<tr data-key="${r.p.soeid}">
              <td class="nowrap">${r.p.name}</td>
              <td class="small">${r.pl.role === 'LEAVE' ? 'Leave' : r.pl.role === 'REST' ? 'Rest day' : r.pl.off ? 'Off' : html`${r.pl.shift ? S.shiftLabel(r.pl.shift) : 'Shift not set'}${r.pl.role && r.pl.role !== 'ANALYST' ? ` · ${S.dutyLabel(r.pl.role)}` : ''}`}</td>
              <td class="nowrap">${r.pr ? html`<span class="mono">${S.fmtTime(r.pr.firstAt)}</span>${r.after != null && html` <span class="muted small">${r.after <= 0 ? 'before start' : `${r.after} min after start`}</span>`}` : html`<span class="muted">—</span>`}</td>
              <td class="small">${r.pr ? html`${S.dutyLabel(r.pr.duty)} · ${S.shiftLabel(r.pr.shift)}${r.pr.edits.length > 0 && html` <span class="pill warn" title="${r.pr.edits.map((e) => `${S.fmtTime(e.at)}: ${e.reason}`).join('\n')}">Changed: ${r.pr.edits[r.pr.edits.length - 1].reason}</span>`}` : ''}</td></tr>`)}</tbody>
          </table></div></div>
        <div class="card"><div class="card-h"><b>Last 30 days</b><span class="muted small">Days scheduled vs days signed in</span></div>
          <div class="tbl-wrap"><table class="tbl">
            <thead><tr><th>Analyst</th><th class="r">Scheduled</th><th class="r">Signed in</th><th class="r">Leave days</th></tr></thead>
            <tbody>${month.map((m) => html`<tr data-key="${m.p.soeid}"><td class="nowrap">${m.p.name}</td><td class="r">${m.sched}</td><td class="r">${m.inDays}${m.other > m.inDays && html` <span class="muted small" title="Signed in on days not scheduled">+${m.other - m.inDays}</span>`}</td><td class="r">${m.leave}</td></tr>`)}</tbody>
          </table></div></div>
      </section>
    </div>`
  }

  // ---------- Guardrail: change today's role or shift after signing in ----------
  const edit = () => S.ui('schedEdit', () => ({ open: false, duty: null, shift: null, reason: '', tried: false }))
  function editModal() {
    const u = edit()
    if (!u.open) return ''
    const m = qm.me()
    const t = qm.today() || {}
    const pl = m ? planFor(m.soeid) : {}
    const same = !!qm.today() && u.duty === t.duty && u.shift === t.shift
    return S.modal({
      title: qm.today() ? "Change today's role or shift" : "Start today's shift",
      sub: html`<span class="muted small">Scheduled: ${pl.role && pl.role !== 'ANALYST' ? S.dutyLabel(pl.role) : 'Analyst'} · ${pl.shift && pl.shift !== 'OFF' ? S.shiftLabel(pl.shift) : 'not set'}. The change is recorded with your reason and shown to the team.</span>`,
      onClose: 'sched.editClose',
      body: html`<div class="stack" style="gap:12px">
        <div class="stack" style="gap:6px"><span class="eyebrow">Role today</span><div class="row tight" role="radiogroup">${S.DUTIES.map((d) => html`<button class="${cls('btn sm', u.duty === d.id && 'primary')}" role="radio" aria-checked="${u.duty === d.id}" data-click="sched.editDuty" data-v="${d.id}">${d.label}</button>`)}</div></div>
        <div class="stack" style="gap:6px"><span class="eyebrow">Shift today</span><div class="row tight" role="radiogroup">${S.SHIFTS.map((s) => html`<button class="${cls('btn sm', u.shift === s.id && 'primary')}" role="radio" aria-checked="${u.shift === s.id}" data-click="sched.editShift" data-v="${s.id}">${s.label} <span class="muted small">${s.times}</span></button>`)}</div></div>
        <label class="field"><span>Reason <span class="hint">required</span></span><input class="in" maxlength="200" value="${u.reason}" placeholder="e.g. swapped with Cal, covering a colleague" data-input="sched.editReason"></label>
        ${u.tried && !u.reason.trim() && html`<span class="qm-err" role="alert">Say why, so the team knows.</span>`}
      </div>`,
      footer: html`<button class="btn" data-click="sched.editClose">Cancel</button><button class="btn primary" data-click="sched.editSave" ${attrs({ disabled: same })}>Save change</button>`,
    })
  }

  // ---------- Team: Today's BAU and the roster (real) ----------
  // data/roster.json on the host is the source; Scope reads it, it doesn't edit it.
  // Team roster → In queue (lead, 2026-11-27): a switch per person for today's hand-out, and
  // a ticket limit when it's on. Signing in puts them in; on leave = out. Anyone on the
  // roster can switch anyone, signed in or not (lead, 2026-12-02).
  function queueCell(p, day, can) {
    const q = S.queue.inQueueToday(p, day)
    const given = S.queue.givenToday(p.soeid)
    const sub = q.why === 'leave' ? 'On leave' : q.why === 'signed' ? 'Automatic: signed in' : q.why === 'toggle' ? `${q.ok ? 'Switched on' : 'Switched off'} by ${q.set.by === (qm.me() || {}).soeid ? 'you' : nameOf(q.set.by).split(' ')[0]}` : q.scheduled ? 'Not signed in yet' : 'Not scheduled today'
    const locked = !can || q.why === 'leave'
    return html`<div class="rq">
      <label class="${cls('switch', locked && 'locked')}" title="${sub}">
        <input type="checkbox" role="switch" ${attrs({ checked: q.ok, disabled: locked })} data-change="sched.queue" data-s="${p.soeid}" aria-label="${p.name} in today's queue">
        <span class="switch-track"><span class="switch-thumb"></span></span>
      </label>
      <span class="rq-sub small muted">${sub}</span>
      ${q.ok && html`<label class="rq-limit small"><span class="muted">Limit</span>
        <input class="in sm num" type="number" min="1" step="1" placeholder="—" value="${q.limit || ''}" ${attrs({ disabled: !can })} data-change="sched.queueLimit" data-s="${p.soeid}" aria-label="${p.name}'s ticket limit today">
        <span class="${cls('muted', q.limit && given >= q.limit && 'crit-ink')}" title="Given today (INC + 3-Strike)">${given}${q.limit ? ` / ${q.limit}` : ''}</span></label>`}
    </div>`
  }
  function rosterPanel() {
    const me = qm.me()
    const lead = me && me.accessRole === 'Lead'
    const today = R().today()
    const pres = todayPresence(today)
    const Qv = S.queue ? S.queue.view() : { tickets: [] }
    const all = qm.roster.slice().sort((a, b) => (a.active === false) - (b.active === false) || a.name.localeCompare(b.name))
    const canQueue = !!me // anyone on the roster (lead, 2026-12-02)
    // Team tab (lead, 2026-12-17): Today's BAU on top, then the roster. No KPI tiles.
    return html`<div class="stack" style="gap:16px">
      ${bauCard()}
      <div class="card">
        <div class="card-h"><h3>Team roster</h3><span class="muted small">From <span class="code-chip">data\\roster.json</span> on the host${lead ? '. To add someone, change an access role or mark a leaver, edit that file and reload.' : ''}</span><span class="spacer"></span>
          <span class="rs-legend small muted"><span><span class="rs-dot on"></span>Online, in queue</span><span><span class="rs-dot queued"></span>In queue, not signed in</span><span><span class="rs-dot"></span>Offline</span></span></div>
        <div class="tbl-wrap"><table class="tbl">
          <thead><tr><th>Name</th><th>SOEID</th><th>Access</th><th>Today</th><th>Signed in</th><th title="Who gets tickets today. Signing in puts someone in automatically. Anyone can switch anyone in or out, signed in or not; the latest of the switch and their sign-in wins. On leave: never. Limit: the most tickets they get today.">In queue</th><th class="r">Handled today</th><th class="r">Open now</th></tr></thead>
          <tbody>${all.map((p) => { const pl = planFor(p.soeid, today); const pr = pres.get(p.soeid); const l = S.queue ? S.queue.loadToday(p.soeid) : { total: 0 }; return html`<tr data-key="${p.soeid}" class="${cls(p.active === false && 'muted')}">
            <td class="nowrap">${(() => { if (p.active === false) return html`<span class="rs-dot" title="Inactive"></span>`; const q = S.queue.inQueueToday(p, today); const st = q.ok && q.signedIn ? ['on', 'Online and in the queue'] : q.ok ? ['queued', 'In the queue, not signed in yet'] : q.why === 'leave' ? ['', 'On leave'] : ['', q.signedIn ? 'Signed in, out of the queue' : 'Offline, not in the queue']; return html`<span class="${cls('rs-dot', st[0])}" title="${st[1]}" aria-label="${st[1]}"></span>` })()}${p.name}${p.active === false && html` <span class="pill">Inactive</span>`}</td>
            <td class="mono small">${p.soeid}</td>
            <td><span class="${cls('pill', p.accessRole === 'Lead' && 'accent')}">${p.accessRole === 'Lead' ? 'Lead' : 'Analyst'}</span></td>
            <td class="small">${p.active === false ? '—' : pl.role === 'LEAVE' ? 'On leave' : pl.role === 'REST' ? 'Rest day' : pl.off ? 'Off' : html`${pl.shift ? S.shiftLabel(pl.shift) : 'Shift not set'}${pl.role && pl.role !== 'ANALYST' ? ` · ${S.dutyLabel(pl.role)}` : ''}`}</td>
            <td class="nowrap small">${pr ? html`<span class="mono">${S.fmtTime(pr.firstAt)}</span>` : html`<span class="muted">—</span>`}</td>
            <td>${p.active === false ? html`<span class="muted">—</span>` : queueCell(p, today, canQueue)}</td>
            <td class="r">${l.total}</td>
            <td class="r">${Qv.tickets.filter((t) => S.queue.isOpen(t) && S.queue.owner(t) === p.soeid).length}</td></tr>` })}</tbody>
        </table></div>
      </div>
    </div>`
  }

  // ---------- Bell notifications on real data ----------
  // Replaces the prototype's sample notifications once you're signed in from the roster.
  // Needs action: rota gaps and missing shifts in the next 7 days, a week's Proci on leave,
  // tickets waiting or past SLA, manual entries to verify. Updates: schedule changes from
  // the shared log (last 7 days, by other people), today's rota adjustments, tickets
  // handed to you. Ids are stable, so read/unread survives re-renders.
  function liveNotifications() {
    if (!real() || !qm.me()) return null
    const me = qm.me()
    const lead = me.accessRole === 'Lead'
    const now = Date.now()
    const today = R().today()
    const fd = (d) => R().fmtDay(d)
    const fw = (w) => R().fmtDay(w, { day: 'numeric', month: 'short' })
    const first = (s) => nameOf(s).split(' ')[0]
    const sched = { page: 'team', tab: 'schedule' }
    const out = []
    const active = qm.roster.filter((p) => p.active !== false)

    // Needs action: the coming 7 days.
    for (let i = 0; i < 7; i++) {
      const d = R().addDays(today, i)
      const r = R().dayRoles(d)
      const cv = coverage(d)
      if (cv.short.length) out.push({ id: `cov|${d}|${cv.short.join('|')}`, group: 'action', kind: 'coverage', tone: i === 0 ? 'crit' : 'warn', title: `${i === 0 ? 'Today' : fd(d)}: short on ${cv.short.join(', ')}`, sub: 'Below the Early / Late minimums in Team settings', at: now - i - 0.5, ...sched })
      if (r.gaps.length) out.push({ id: `gap|${d}|${r.gaps.join('|')}`, group: 'action', kind: 'coverage', tone: i === 0 ? 'crit' : 'warn', title: `${i === 0 ? 'Today' : fd(d)}: ${r.gaps.join(', ')}`, sub: lead ? 'Set the order in the shift grid or a week on the calendar' : 'A lead sets the Proci rota', at: now - i, ...sched })
    }
    // Shifts not set in the coming 7 days: one notification, per person how many days.
    if (lead) {
      const miss = new Map()
      for (let i = 0; i < 7; i++) {
        const d = R().addDays(today, i)
        if ((R().parse(d).getDay() + 6) % 7 >= 5) continue
        for (const p of active) { const pl = planFor(p.soeid, d); if (pl.shift === null && pl.role !== 'LEAVE' && pl.role !== 'REST') miss.set(p.soeid, (miss.get(p.soeid) || 0) + 1) }
      }
      if (miss.size) out.push({ id: `unset|${today}|${[...miss].join(',')}`, group: 'action', kind: 'coverage', tone: 'warn', title: `${miss.size} ${miss.size > 1 ? 'people have' : 'person has'} no shift set in the next 7 days`, sub: [...miss].map(([s, n]) => `${first(s)} (${n} day${n > 1 ? 's' : ''})`).join(', '), at: now - 0.5, ...sched })
    }
    // A week's Proci on leave during their duty (next 4 weeks).
    const wk = R().mondayOf(today)
    for (let k = 0; k < 4; k++) {
      const w = R().addDays(wk, 7 * k)
      const P = R().procOf(w)
      if (!P) continue
      const away = [0, 1, 2, 3, 5, 6].map((i) => R().addDays(w, i)).filter((d) => d >= today && R().onLeave(P, d))
      if (away.length) out.push({ id: `clash|${w}|${P}|${away.join(',')}`, group: 'action', kind: 'leave', tone: 'warn', title: `${first(P)} is the Proci for the week of ${fw(w)} but on leave ${away.map((d) => R().fmtDay(d, { weekday: 'short' })).join(', ')}`, sub: 'The Backup moves up on those days. Swap the week on the calendar if they are away all week.', at: now - 10 - k, ...sched })
    }
    // Tickets.
    if (S.queue) {
      const v = S.queue.view()
      const open = v.tickets.filter(S.queue.isOpen)
      // Upload reminder (QM duty, S.queue.qmDuty): once the export is due, today's Proci
      // Backup (Weekend Support at the weekend) and the leads are told first, from the
      // Backup's shift start at the earliest; one reminder period later, everyone is.
      const dq = S.queue.qmDuty(v, now)
      if (dq.due) {
        const qmOwner = dq.owner
        const stale = dq.everyone
        if (stale || lead || me.soeid === qmOwner) {
          const mins = Math.floor((dq.age || 0) / 60e3)
          const ago = mins < 120 ? `${mins} min` : mins < 2880 ? `${Math.floor(mins / 60)} h` : `${Math.floor(mins / 1440)} days`
          const who = me.soeid === qmOwner ? 'You own QM today: load' : qmOwner ? `${first(qmOwner)} owns QM today. Anyone can load` : 'Load'
          // The id changes with each load, each day and once more when everyone is told, so the bell rings again.
          out.push({ id: `upload|${dq.key}|${stale ? 'all' : 'qm'}`, group: 'action', kind: 'sla', tone: stale ? 'crit' : 'warn', title: v.latest ? `ServiceNow data is ${stale ? 'overdue' : 'due'}: last loaded ${ago} ago` : `No ServiceNow export loaded yet${stale ? ' (overdue)' : ''}`, sub: `${who} a fresh export (reminder every ${v.settings.uploadReminder} min)`, at: now - 19, page: 'home' })
        }
      }
      const waiting = open.filter((t) => !S.queue.owner(t))
      if (waiting.length) out.push({ id: `wait|${waiting.map((t) => t.n).join(',')}`, group: 'action', kind: 'assign', tone: 'warn', title: `${waiting.length} ticket${waiting.length > 1 ? 's' : ''} waiting for someone on shift`, sub: 'They go out automatically when someone signs in', at: now - 20, page: 'home' })
      const late = open.filter((t) => S.queue.health(t, v.settings, now).slaBreached && (lead || S.queue.owner(t) === me.soeid))
      if (late.length) out.push({ id: `sla|${late.map((t) => t.n).join(',')}`, group: 'action', kind: 'sla', tone: 'crit', title: `${late.length} ${lead ? '' : 'of your '}ticket${late.length > 1 ? 's' : ''} past SLA`, sub: late.slice(0, 4).map((t) => t.n).join(', ') + (late.length > 4 ? '…' : ''), at: now - 21, page: 'home' })
      const mine = v.tickets.filter((t) => t.to === me.soeid && t.assignedAt > now - 8 * 3600e3 && S.queue.isOpen(t)).sort((a, b) => b.assignedAt - a.assignedAt)
      if (mine.length > 3) out.push({ id: `as|${mine.map((t) => t.n).join(',')}`, group: 'action', kind: 'assign', tone: 'accent', title: `${mine.length} tickets were assigned to you`, sub: mine.slice(0, 5).map((t) => t.n).join(', ') + (mine.length > 5 ? '…' : ''), at: mine[0].assignedAt, page: 'qm' })
      else for (const t of mine) out.push({ id: `as|${t.n}|${t.assignedAt}`, group: 'action', kind: 'assign', tone: 'accent', title: `${t.n} was assigned to you`, sub: t.reason, at: t.assignedAt, page: 'qm', tab: 'tickets', ticket: t.n })
    }
    if (lead) {
      const pend = (qm.entries || []).filter((x) => x.status === 'Pending' && x.by !== me.soeid)
      if (pend.length) out.push({ id: `verify|${pend.map((x) => x.id).join(',')}`, group: 'action', kind: 'approval', tone: 'accent', title: `${pend.length} manual INC entr${pend.length > 1 ? 'ies' : 'y'} to verify`, sub: pend.map((x) => `${x.inc} (${first(x.by)})`).slice(0, 3).join(', '), at: now - 22, page: 'home', tab: 'verify' })
    }
    // Updates: today's and tomorrow's rota adjustments (leave succession).
    for (let i = 0; i < 2; i++) {
      const d = R().addDays(today, i)
      for (const n of R().dayRoles(d).notes) out.push({ id: `note|${d}|${n}`, group: 'update', kind: 'rota', tone: 'accent', title: `${i === 0 ? 'Today' : 'Tomorrow'}: ${n}`, sub: fd(d), at: now - 30 - i, ...sched })
    }
    // Updates: schedule changes in the shared log, last 7 days, by others.
    // A burst of shift edits by one person (one-click painting) becomes one notification.
    const since = now - 7 * 864e5
    const bursts = new Map()
    for (const ev of qm.events || []) {
      const e = ev.e || {}
      if (ev.at < since || ev.by === me.soeid) continue
      const who = first(ev.by)
      const push = (kind, title, sub) => out.push({ id: `ev|${ev.seq}`, group: 'update', kind, tone: 'accent', title, sub, at: ev.at, ...sched })
      if (e.type === 'leaveAdd') push('leave', ev.by === e.soeid ? `${who} added leave: ${fd(e.from)}${e.from !== e.to ? ` – ${fd(e.to)}` : ''}` : `${who} added leave for ${first(e.soeid)}: ${fd(e.from)}${e.from !== e.to ? ` – ${fd(e.to)}` : ''}`, e.note || '')
      else if (e.type === 'leaveCancel') push('leave', `${who} cancelled a leave`, '')
      else if ((e.type === 'settingsSet' || e.type === 'queuesSet') && S.queue) {
        // Team settings saved by someone else: everyone hears about it, with what changed.
        const ch = e.type === 'settingsSet' ? S.queue.view().settingsLog.filter((x) => x.at === ev.at && x.by === ev.by) : []
        const fmt = (x) => `${S.queue.settingLabel(x.key)}: ${x.from === '' || x.from == null ? '—' : String(x.from)} → ${x.to === '' || x.to == null ? '—' : String(x.to)}`
        out.push({ id: `ev|${ev.seq}`, group: 'update', kind: 'info', tone: 'accent', title: e.type === 'queuesSet' ? `${who} changed the queues` : `${who} changed Team settings`, sub: e.type === 'queuesSet' ? (() => { const x = S.queue.view().queuesLog.find((l) => l.seq === ev.seq); const d = x && S.queuesPage ? S.queuesPage.diff(x.from, x.to) : []; return d.length ? d.slice(0, 2).map((c) => `${c.q}: ${c.what}`).join(' · ') + (d.length > 2 ? ` · +${d.length - 2} more` : '') : 'Queues' })() : ch.slice(0, 3).map(fmt).join(' · ') + (ch.length > 3 ? ` · +${ch.length - 3} more` : ''), at: ev.at, page: 'team', tab: e.type === 'queuesSet' ? 'queues' : 'settings' })
      }
      else if (e.type === 'shiftDaySet' && e.soeid === me.soeid) {
        // Someone else changed MY shift: one notification per range they set.
        const key = `mine|${ev.by}|${e.range || e.day}|${e.shift}`
        if (!bursts.has(key)) { bursts.set(key, 1); const [a, b] = String(e.range || `${e.day}|${e.day}`).split('|'); out.push({ id: `ev|${ev.seq}`, group: 'action', kind: 'shift', tone: 'accent', title: `${who} set your shift to ${e.shift ? S.shiftLabel(e.shift) : 'your usual one'}`, sub: a === b ? fd(a) : `${fd(a)} – ${fd(b)}`, at: ev.at, ...sched }) }
      }
      else if (e.type === 'queueSet' && e.day === today && e.soeid === me.soeid) out.push({ id: `ev|${ev.seq}`, group: 'action', kind: 'shift', tone: 'accent', title: e.on === true ? `${who} put you in today's queue` : e.on === false ? `${who} took you out of today's queue` : `${who} set your ticket limit${e.limit ? ` to ${e.limit}` : ' off'} for today`, sub: e.on === false ? 'You won\'t get new tickets today until someone switches you back on in Team Management → Team.' : '', at: ev.at, ...sched })
      else if (e.type === 'queueSet' && e.day === today) push('shift', e.on === true ? `${who} put ${first(e.soeid)} in today's queue` : e.on === false ? `${who} took ${first(e.soeid)} out of today's queue` : `${who} set ${first(e.soeid)}'s ticket limit${e.limit ? ` to ${e.limit}` : ' off'}`, '')
      else if (e.type === 'ticketsImported' && (e.queue || 'inc') === 'inc' && (e.part || 1) === 1 && ev.at > now - 12 * 3600e3) {
        const mine = (S.queue ? S.queue.view().tickets : []).filter((t) => t.to === me.soeid && t.assignedAt >= ev.at && t.assignedAt < ev.at + 5 * 60e3).length
        push('assign', `${who} loaded the ServiceNow export: ${e.total || 0} tickets`, mine ? `${mine} handed to you` : 'Shared out equally among everyone in the queue')
      }
      else if (e.type === 'rotaOrderSet') push('rota', `${who} changed the Proci order from the week of ${fw(e.from)}`, (e.order || []).map(first).join(' → '))
      else if (e.type === 'rotaSet') push('rota', e.soeid ? `${who} made ${first(e.soeid)} the Proci for the week of ${fw(e.week)}` : `${who} put the week of ${fw(e.week)} back to the Proci order`, '')
      else if (e.type === 'shiftStart' && e.edited) push('shift', `${who} changed today's role or shift: ${S.dutyLabel(e.duty)} · ${S.shiftLabel(e.shift)}`, e.reason || '')
      else if (e.type === 'shiftPlanSet' || e.type === 'shiftDaySet') {
        const key = ev.by
        const b = bursts.get(key)
        if (b && ev.at - b.last < 10 * 60e3) { b.n++; b.last = ev.at; b.people.add(e.soeid) } else {
          const nb = { seq: ev.seq, by: ev.by, n: 1, first: ev.at, last: ev.at, people: new Set([e.soeid]) }
          bursts.set(key, nb); out.push(nb)
        }
      }
    }
    // Turn the bursts into notifications.
    for (let i = 0; i < out.length; i++) {
      const b = out[i]
      if (!b.people) continue
      const ppl = [...b.people].map(first)
      out[i] = { id: `ev|${b.seq}|${b.n}`, group: 'update', kind: 'shift', tone: 'accent', title: `${first(b.by)} changed ${b.n} shift${b.n > 1 ? 's' : ''}`, sub: `For ${ppl.slice(0, 4).join(', ')}${ppl.length > 4 ? '…' : ''}`, at: b.last, ...sched }
    }
    return out.sort((a, b) => b.at - a.at).slice(0, 80)
  }

  S.liveNotifications = liveNotifications
  S.schedule = { view, bauRows, bauCard, coverage, defaultShifts, rosterPanel, real, planFor, plannedShift, todayPresence, schedulePanel, attendancePanel, editModal, showWeek, weekPreview, _test: { fold } }

  // Change one person's day (from the cell menu). brush: EARLY, LATE, LEAVE or CLEAR.
  async function setDay(soeid, day, brush) {
    const pl = planFor(soeid, day)
    const who = nameOf(soeid).split(' ')[0]
    const when = R().fmtDay(day)
    const toast = (text) => S.dispatch({ type: 'toast', text })
    if (brush === 'LEAVE') {
      const r = await R().addLeave(soeid, day, day)
      if (r === 'already') toast(`${who} is already on leave on ${when}`); else if (r) toast(`${who}: leave on ${when}`)
      return
    }
    if (brush === 'CLEAR') {
      if (pl.role === 'LEAVE') { if (await R().removeLeaveDay(soeid, day)) toast(`${who}: leave removed on ${when}`); return }
      if (pl.oneDay) { if (await qm.send({ type: 'shiftDaySet', day, soeid, shift: null })) toast(`${who}: back to the week's shift on ${when}`); return }
      toast(`Nothing to clear for ${who} on ${when}`)
      return
    }
    if (pl.role === 'LEAVE') { toast(`${who} is on leave on ${when}. Clear the leave first.`); return }
    if (pl.role === 'REST') { toast(`${when} is ${who}'s rest day in the Proci rota`); return }
    if (pl.shift === brush) return
    // Same as the week's shift: drop the one-day entry rather than store a copy.
    const shift = plannedShift(soeid, day) === brush ? null : brush
    // Analysts can't leave the day under the minimums; a lead can (the day shows short).
    const me = qm.me()
    if (!(me && me.accessRole === 'Lead')) {
      const c = coverage(day)
      const m = mins()
      const e = c.early - (pl.shift === 'EARLY' ? 1 : 0) + (brush === 'EARLY' ? 1 : 0)
      const l = c.late - (pl.shift === 'LATE' ? 1 : 0) + (brush === 'LATE' ? 1 : 0)
      if (e < m.early || l < m.late) { toast(`${when} needs at least ${m.early} on Early and ${m.late} on Late. Swap with someone, or ask a lead.`); return }
    }
    if (await qm.send({ type: 'shiftDaySet', day, soeid, shift })) toast(`${who}: ${brushLabel(brush)} on ${when}`)
    
  }
  // A lead sets one person's shift for the whole week shown (CLEAR = back to the carried shift).
  async function setWeek(soeid, brush) {
    const { week } = ui()
    const shift = brush === 'CLEAR' ? null : brush
    const oneDays = [...view().dayPlan.keys()].map((k) => k.split('|')).filter(([d, s]) => s === soeid && R().mondayOf(d) === week)
    if (!(await qm.send({ type: 'shiftPlanSet', week, soeid, shift }))) return
    for (const [d] of oneDays) if (!(await qm.send({ type: 'shiftDaySet', day: d, soeid, shift: null }))) return
    S.dispatch({ type: 'toast', text: `${nameOf(soeid)}: ${shift ? S.shiftLabel(shift) : 'back to the carried shift'} for the week of ${R().fmtDay(week, { day: 'numeric', month: 'short' })}` })
  }
  // The cell menu is fixed to the screen, so close it when the page or the grid scrolls.
  window.addEventListener('scroll', () => { if (S.pop === 'scmenu') { S.pop = null; S.render() } }, true)

  S.on({
    'sched.bauCopy': () => copyBau(),
    'sched.week': (el) => S.set(ui(), { week: el.dataset.v }),
    'sched.weekSel': (el) => S.set(ui(), { week: el.value }),
    'sched.rangeOpen': () => { const me = qm.me(); S.set(rng(), { open: true, who: me && me.soeid, from: null, to: null, month: R().today().slice(0, 7) }) },
    'sched.rangeClose': () => S.set(rng(), { open: false }),
    'sched.rangeWho': (el) => S.set(rng(), { who: el.value }),
    'sched.rangeShift': (el) => S.set(rng(), { shift: el.dataset.v }),
    'sched.rangeMonth': (el) => { const u = rng(); const [y, m] = u.month.split('-').map(Number); const d = new Date(y, m - 1 + Number(el.dataset.v), 1); S.set(u, { month: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` }) },
    'sched.rangeDay': (el) => { const u = rng(); const d = el.dataset.v; if (!u.from || u.to) S.set(u, { from: d, to: null }); else S.set(u, { to: d }) },
    'sched.rangeQuick': (el) => S.set(rng(), { from: el.dataset.a, to: el.dataset.b, month: el.dataset.a.slice(0, 7) }),
    'sched.rangeSave': async () => {
      const u = rng()
      const lo = u.to && u.to < u.from ? u.to : u.from; const hi = u.to ? (u.to < u.from ? u.from : u.to) : u.from
      const who = u.who || qm.me().soeid
      const shift = u.shift === 'CLEAR' ? null : u.shift
      let n = 0
      for (let d = lo; d <= hi; d = R().addDays(d, 1)) { if (isWeekendDay(d)) continue; if (!(await qm.send({ type: 'shiftDaySet', day: d, soeid: who, shift, range: `${lo}|${hi}` }))) break; n++ }
      S.set(u, { open: false })
      S.dispatch({ type: 'toast', text: `${nameOf(who).split(' ')[0]}: ${shift ? S.shiftLabel(shift) : 'usual shift'} on ${n} day${n === 1 ? '' : 's'}${qm.me().soeid !== who ? ' · they\'ll see it in their bell' : ''}` })
    },
    'sched.queue': async (el) => {
      const day = R().today(); const set = S.queue.view().inQueue.get(`${day}|${el.dataset.s}`)
      if (await qm.send({ type: 'queueSet', day, soeid: el.dataset.s, on: el.checked, limit: set ? set.limit : null })) S.dispatch({ type: 'toast', text: `${nameOf(el.dataset.s)} ${el.checked ? 'is in' : 'is out of'} today's queue` })
      else S.render()
    },
    'sched.queueLimit': async (el) => {
      const day = R().today(); const p = qm.roster.find((x) => x.soeid === el.dataset.s); const q = p && S.queue.inQueueToday(p, day)
      const n = Math.floor(Number(el.value)); const limit = el.value === '' || !(n > 0) ? null : n
      // Keep the switch only while it's what decides; otherwise a newer event would override their sign-in.
      if (await qm.send({ type: 'queueSet', day, soeid: el.dataset.s, on: q && q.why === 'toggle' ? q.set.on : null, limit })) S.dispatch({ type: 'toast', text: limit ? `${nameOf(el.dataset.s)}: at most ${limit} ticket${limit === 1 ? "" : "s"} today` : `${nameOf(el.dataset.s)}: no limit today` })
      else S.render()
    },
    'sched.menu': (el) => {
      const u = ui()
      const same = S.pop === 'scmenu' && u.menu && u.menu.s === el.dataset.s && u.menu.d === el.dataset.d
      const r = el.getBoundingClientRect()
      u.menu = same ? null : { s: el.dataset.s, d: el.dataset.d, x: r.left, y: r.bottom, top: r.top }
      S.pop = same ? null : 'scmenu'
      S.render()
    },
    'sched.set': async (el) => {
      const m = ui().menu
      S.pop = null; S.render()
      if (m) await setDay(m.s, m.d, el.dataset.b)
    },
    'sched.setWeek': async (el) => {
      const m = ui().menu
      S.pop = null; S.render()
      if (m) await setWeek(m.s, el.dataset.b)
    },
    'sched.editOpen': () => {
      S.pop = null
      // Not on shift yet (nothing scheduled today): start from what the rota and schedule say.
      const t = qm.today() || {}; const m = qm.me(); const pl = m ? planFor(m.soeid) : {}
      const role = S.DUTIES.some((d) => d.id === pl.role) ? pl.role : 'ANALYST'
      const shift = S.SHIFTS.some((x) => x.id === pl.shift) ? pl.shift : 'EARLY'
      S.set(edit(), { open: true, duty: t.duty || role, shift: t.shift || shift, reason: '', tried: false })
    },
    'sched.editClose': () => S.set(edit(), { open: false }),
    'sched.editDuty': (el) => S.set(edit(), { duty: el.dataset.v }),
    'sched.editShift': (el) => S.set(edit(), { shift: el.dataset.v }),
    'sched.editReason': (el) => { const u = edit(); const was = !!u.reason.trim(); u.reason = el.value; if (was !== !!el.value.trim() && u.tried) S.render() },
    'sched.editSave': async () => {
      const u = edit()
      if (!u.reason.trim()) { S.set(u, { tried: true }); return }
      if (await qm.changeToday(u.duty, u.shift, u.reason.trim())) { S.set(u, { open: false }); S.dispatch({ type: 'toast', text: `Today: ${S.dutyLabel(u.duty)} · ${S.shiftLabel(u.shift)}` }) }
    },
  })
})()
