// Team Management → Queues (lead, 2026-12-02): the queues Scope reads ServiceNow exports
// into, on a page of their own. Editing happens in the table row itself (Enter saves, Esc cancels). Anyone on the team can add a queue, edit it (name,
// ServiceNow view, and for 3-Strike its window and cutoff) or deactivate it. Each change
// is saved on its own as a queuesSet (the whole list, as before), goes to everyone's bell,
// and shows in the activity history under the table.
//
// Kinds: Standard INC (one, all day, always on; queue.js hands it out as it loads), EERS
// (one: the INC tickets matching its keywords, routed to the Proci Backup; inactive = no
// EERS tagging) and 3-Strike (regional, worked in a window). Home's tabs follow this list. A new queue is a 3-Strike queue: that's the
// only other kind Scope's hand-out runs. Queues are deactivated, never deleted, so the
// history and old imports keep their name.
;(function () {
  const { html, cls, attrs, icon } = S
  const qm = S.qm
  const Q = () => S.queue
  const ui = () => S.ui('p:team:qp', () => ({ edit: null, tried: false, kindF: '' }))
  const TIME_RE = /^\d{2}:\d{2}$/
  const hm = (t) => t || '—'

  // What changed between two saved lists, in words.
  function diff(from, to) {
    const out = []
    const before = new Map(from.map((q) => [q.id, q]))
    for (const q of to) {
      const a = before.get(q.id)
      if (!a) { out.push({ q: q.name, what: `Added${q.kind === 'strike' ? ` (3-Strike, ${q.start}–${q.end}, cutoff ${q.cutoff} min)` : ''}` }); continue }
      if (a.name !== q.name) out.push({ q: q.name, what: `Renamed from "${a.name}"` })
      if ((a.keywords || '') !== (q.keywords || '')) out.push({ q: q.name, what: `Keywords: ${a.keywords || '—'} → ${q.keywords || '—'}` })
      if (a.view !== q.view) out.push({ q: q.name, what: `ServiceNow view: ${a.view || '—'} → ${q.view || '—'}` })
      if (a.start !== q.start || a.end !== q.end) out.push({ q: q.name, what: `Window: ${hm(a.start)}–${hm(a.end)} → ${hm(q.start)}–${hm(q.end)}` })
      if (Number(a.cutoff) !== Number(q.cutoff)) out.push({ q: q.name, what: `Cutoff: ${a.cutoff} → ${q.cutoff} min` })
      if ((a.active !== false) !== (q.active !== false)) out.push({ q: q.name, what: q.active !== false ? 'Activated' : 'Deactivated' })
    }
    for (const a of from) if (!to.some((q) => q.id === a.id)) out.push({ q: a.name, what: 'Removed' })
    return out
  }
  const changes = () => Q().view().queuesLog.slice().reverse().map((x) => ({ ...x, list: diff(x.from, x.to) })).filter((x) => x.list.length)

  async function saveList(list, toast) {
    const ok = await qm.send({ type: 'queuesSet', queues: list.map(Q().cleanQueue) })
    if (ok) S.dispatch({ type: 'toast', text: `${toast} The team has been notified.` })
    return ok
  }

  // ---------- Page ----------
  function panel() {
    const v = Q().view()
    const u = ui()
    const me = qm.me()
    const can = !!me
    const rows = v.queues.filter((q) => !u.kindF || q.kind === u.kindF)
    const strikes = v.queues.filter((q) => q.kind === 'strike' && q.active)
    const overlap = strikes.some((a) => strikes.some((b) => a.id < b.id && a.start < b.end && b.start < a.end))
    const log = changes()
    return html`<div class="stack" style="gap:16px">
      <section class="card">
        <div class="card-h"><h3>Queues</h3><span class="muted small">Every ServiceNow export Scope loads goes into one of these.</span><span class="spacer"></span>
          ${S.infoTip('queues', 'How queues work', html`
            <span><b>Standard INC</b> runs all day: its tickets are handed out as soon as the export loads. It can be renamed, not turned off.</span>
            <span><b>EERS</b> isn't a separate export: it's the INC tickets whose short description or description has one of its keywords (whole words). They go to the Proci Backup and have their own tab on Home. Deactivate it and new loads tag nothing as EERS.</span>
            <span>Each <b>3-Strike</b> queue is one regional ServiceNow view, worked in its own window (Philippine time). When the window opens, its tickets are handed out automatically to everyone scheduled today, to whoever has the fewest tickets today.</span>
            <span><b>Cutoff:</b> automatic hand-out stops this many minutes before the window closes. After that the day's Main Proci, Proci Backup, Weekend Support or a lead can still hand out by hand.</span>
            <span><b>Deactivate</b> a queue to stop offering it when loading an export. Its history and past tickets stay.</span>
            <span><b>Daylight saving:</b> Manila's clock never changes, but the regions' hours do. Move the windows here on the day it happens.</span>`)}
          <select class="in sm" data-change="qp.kindF" aria-label="Type"><option value="" ${attrs({ selected: !u.kindF })}>All types</option><option value="inc" ${attrs({ selected: u.kindF === 'inc' })}>Standard INC</option><option value="eers" ${attrs({ selected: u.kindF === 'eers' })}>EERS</option><option value="strike" ${attrs({ selected: u.kindF === 'strike' })}>3-Strike</option></select>
          ${can && html`<button class="btn sm primary" data-click="qp.add" ${attrs({ disabled: !!u.edit })}>${icon('plus', 14)}Add queue</button>`}
        </div>
        <div class="tbl-wrap"><table class="tbl qp-tbl">
          <thead><tr><th>Queue</th><th>Type</th><th>Window opens</th><th>Window closes</th><th class="r">Cutoff</th><th>Hand-out stops</th><th>Status</th><th class="r">Actions</th></tr></thead>
          <tbody>${rows.map((q) => (u.edit && u.edit.id === q.id ? editRow(u.edit) : viewRow(q, can)))}${u.edit && !v.queues.some((q) => q.id === u.edit.id) ? editRow(u.edit) : ''}</tbody></table></div>
        ${overlap && html`<div class="card-b"><div class="callout warn small">${icon('alert', 15)}<span>Two active 3-Strike windows overlap. That works (each hands out its own tickets), but check it's intended.</span></div></div>`}
      </section>

      <section class="card">
        <div class="card-h"><h3>Activity</h3><span class="muted small">Every change to the queues: who, when, what.</span></div>
        ${log.length ? html`<div class="tbl-wrap"><table class="tbl">
          <thead><tr><th>When</th><th>Who</th><th>Queue</th><th>Change</th></tr></thead>
          <tbody>${log.flatMap((x) => x.list.map((c, i) => html`<tr data-key="${x.seq}-${i}">
            <td class="nowrap small">${i === 0 ? Q().fmtWhen(x.at) : ''}</td>
            <td class="nowrap">${i === 0 ? Q().nameOf(x.by) : ''}</td>
            <td><b>${c.q}</b></td>
            <td class="small">${c.what}</td></tr>`))}</tbody></table></div>`
          : html`<div class="card-b empty">No changes yet. The queues are the team's 3-Strike Monitoring Schedule as set up in Scope.</div>`}
      </section>
    </div>`
  }

  // ---------- Rows: read, or edited in place ----------
  function viewRow(q, can) {
    const busy = !!ui().edit
    return html`<tr data-key="${q.id}" class="${cls(!q.active && 'qp-off')}">
      <td><b>${q.name}</b>${q.kind === 'eers' ? html`<div class="small muted qp-view" title="Keywords: ${q.keywords}">Keywords: ${q.keywords || '—'}</div>` : html`<div class="small muted qp-view" title="${q.view}">${q.view || '—'}</div>`}</td>
      <td class="nowrap">${typePill(q)}</td>
      <td class="mono">${q.kind === 'strike' ? q.start : html`<span class="muted">All day</span>`}</td>
      <td class="mono">${q.kind === 'strike' ? q.end : ''}</td>
      <td class="r mono">${q.kind === 'strike' ? `${q.cutoff} min` : html`<span class="muted">—</span>`}</td>
      <td class="mono">${q.kind === 'strike' ? Q().strikeCutoff(q) : html`<span class="muted">—</span>`}</td>
      <td>${q.active ? html`<span class="pill good">Active</span>` : html`<span class="pill">Inactive</span>`}</td>
      <td class="r nowrap">${can && !busy && html`
        <button class="btn ghost sm" data-click="qp.edit" data-v="${q.id}">${icon('edit', 13)}Edit</button>
        ${q.kind === 'inc' ? html`<span class="qp-pad"></span>` : html`<button class="btn sm" data-click="qp.toggle" data-v="${q.id}">${q.active ? 'Deactivate' : 'Activate'}</button>`}`}</td>
    </tr>`
  }
  const typePill = (q) => (q.kind === 'inc' ? html`<span class="pill">Standard INC</span>` : q.kind === 'eers' ? html`<span class="pill sky">EERS</span>` : html`<span class="pill warn">3-Strike</span>`)
  function editRow(q) {
    const u = ui()
    const list = Q().view().queues
    const i = list.findIndex((x) => x.id === q.id)
    const all = i < 0 ? [...list, q] : list.map((x, j) => (j === i ? q : x))
    const err = u.tried ? S.queueErr(q, all, i < 0 ? all.length - 1 : i) : null
    const strike = q.kind === 'strike'
    const inp = (k, extra, c = '') => html`<input class="${cls('in sm', c)}" value="${q[k]}" data-input="qp.f" data-keydown="qp.key" data-k="${k}" ${extra}>`
    const stops = strike && TIME_RE.test(q.end || '') && q.cutoff !== '' && !isNaN(Number(q.cutoff)) ? Q().strikeCutoff(q) : '—'
    return html`<tr data-key="${q.id}-edit" class="qp-editing">
      <td><div class="stack" style="gap:6px">
        ${inp('name', attrs({ maxlength: 60, placeholder: 'Queue name', 'aria-label': 'Queue name', 'data-autofocus': 'select' }))}
        ${q.kind === 'eers' ? inp('keywords', attrs({ maxlength: 300, placeholder: 'Keywords, comma-separated, e.g. EERS, #EERS', 'aria-label': 'Keywords' }))
          : inp('view', attrs({ maxlength: 120, placeholder: strike ? 'ServiceNow view, e.g. NAM - 3 Strike (2 Hours)' : "ServiceNow view: the team's incident list", 'aria-label': 'ServiceNow view' }))}</div></td>
      <td class="nowrap">${typePill(q)}</td>
      <td>${strike ? inp('start', attrs({ type: 'time', 'aria-label': 'Window opens' })) : html`<span class="muted mono">All day</span>`}</td>
      <td>${strike ? inp('end', attrs({ type: 'time', 'aria-label': 'Window closes' })) : ''}</td>
      <td class="r">${strike ? inp('cutoff', attrs({ type: 'number', min: 0, step: 5, 'aria-label': 'Cutoff, minutes before the window closes' }), 'qp-num') : html`<span class="muted">—</span>`}</td>
      <td class="mono">${strike ? stops : html`<span class="muted">—</span>`}</td>
      <td>${q.kind !== 'inc' ? html`<select class="in sm" data-change="qp.active" aria-label="Status"><option value="on" ${attrs({ selected: q.active })}>Active</option><option value="off" ${attrs({ selected: !q.active })}>Inactive</option></select>` : html`<span class="pill good">Active</span>`}</td>
      <td class="r"><div class="qp-acts"><button class="btn primary sm" data-click="qp.save">${icon('check', 13)}${i < 0 ? 'Add' : 'Save'}</button><button class="btn ghost sm" data-click="qp.close">Cancel</button></div></td>
    </tr>
    ${err && html`<tr data-key="${q.id}-err" class="qp-err-row"><td colspan="8"><span class="small crit-ink" role="alert">${icon('alert', 13)} ${err}</span></td></tr>`}`
  }

  S.queuesPage = { panel, diff, changes }
  S.on({
    'qp.kindF': (el) => S.set(ui(), { kindF: el.value }),
    'qp.add': () => ui().edit ? null : S.set(ui(), { tried: false, edit: { id: `strike-${S.uid('q').slice(-6).toLowerCase().replace(/[^a-z0-9]/g, '')}`, kind: 'strike', name: '', view: '', start: '', end: '', cutoff: 30, active: true } }),
    'qp.edit': (el) => { const q = Q().view().queues.find((x) => x.id === el.dataset.v); if (q) S.set(ui(), { tried: false, edit: { ...q } }) },
    'qp.close': () => S.set(ui(), { edit: null, tried: false }),
    'qp.f': (el) => { const u = ui(); S.set(u, { edit: { ...u.edit, [el.dataset.k]: el.value } }) },
    'qp.active': (el) => { const u = ui(); S.set(u, { edit: { ...u.edit, active: el.value === 'on' } }) },
    'qp.key': (el, ev) => { if (ev.key === 'Enter') { ev.preventDefault(); document.querySelector('[data-click="qp.save"]').click() } else if (ev.key === 'Escape') { ev.preventDefault(); S.set(ui(), { edit: null, tried: false }) } },
    'qp.save': async () => {
      const u = ui()
      const list = Q().view().queues.map((x) => ({ ...x }))
      const q = { ...u.edit, name: String(u.edit.name || '').trim(), view: String(u.edit.view || '').trim(), cutoff: u.edit.cutoff === '' ? '' : Number(u.edit.cutoff) }
      const i = list.findIndex((x) => x.id === q.id)
      const next = i < 0 ? [...list, q] : list.map((x, j) => (j === i ? q : x))
      if (S.queueErr(q, next, i < 0 ? next.length - 1 : i)) { S.set(u, { tried: true }); return }
      if (i >= 0 && !diff(list, next).length) { S.set(u, { edit: null }); return }
      if (await saveList(next, i < 0 ? `${q.name} added.` : `${q.name} saved.`)) S.set(u, { edit: null, tried: false })
    },
    'qp.toggle': async (el) => {
      const list = Q().view().queues.map((x) => ({ ...x }))
      const q = list.find((x) => x.id === el.dataset.v)
      if (!q || q.kind === 'inc') return
      q.active = !q.active
      await saveList(list, `${q.name} ${q.active ? 'activated' : 'deactivated'}.`)
    },
  })
})()
