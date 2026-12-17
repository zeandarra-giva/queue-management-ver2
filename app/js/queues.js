// Team Management → Queues (lead, 2026-12-02; QueueManager's queue settings, 2026-12-17): the
// queues Scope routes tickets into, on a page of their own. Anyone on the team can add a
// queue, edit it in a window (Edit) or deactivate it, and mark INC queues as priority (★).
// Each change is saved on its own as a queuesSet (the whole list, as before), goes to
// everyone's bell, and shows in the activity history under the table.
//
// Kinds (queue.js cleanQueue): Standard INC (one, always on, takes every INC ticket no other
// queue claims), EERS (the INC tickets matching its keywords), INC queues (more queues out of
// the same Standard INC export, by keywords and assignment group) and 3-Strike (regional,
// its own export, worked in a window). Every queue can have a dedicated analyst and/or role
// (soft: falls back to everyone) and a colour; INC queues also SLO/SLA hours and priority.
// Queues are deactivated, never deleted, so the history and old imports keep their name.
;(function () {
  const { html, cls, attrs, icon } = S
  const qm = S.qm
  const Q = () => S.queue
  const ui = () => S.ui('p:team:qp', () => ({ edit: null, tried: false, kindF: '' }))
  const TIME_RE = /^\d{2}:\d{2}$/
  const hm = (t) => t || '—'
  const KIND = { inc: 'Standard INC', eers: 'EERS', group: 'INC queue', strike: '3-Strike' }
  const hrs = (x) => (x === '' || x == null ? '' : `${x} h`)
  const roleName = (k) => (Q().QUEUE_ROLES.find(([id]) => id === k) || [, k])[1]
  const who = (q) => (q.dedicatedTo || q.dedicatedRole ? Q().dedicatedLabel(q) : '')

  // What changed between two saved lists, in words.
  function diff(from, to) {
    const out = []
    const before = new Map(from.map((q) => [q.id, q]))
    const same = (a, b) => String(a == null ? '' : a) === String(b == null ? '' : b)
    for (const q of to) {
      const a = before.get(q.id)
      if (!a) { out.push({ q: q.name, what: `Added (${KIND[q.kind] || q.kind}${q.kind === 'strike' ? `, ${q.start}–${q.end}, cutoff ${q.cutoff} min` : ''})` }); continue }
      if (a.name !== q.name) out.push({ q: q.name, what: `Renamed from "${a.name}"` })
      if (!same(a.view, q.view)) out.push({ q: q.name, what: `ServiceNow filter: ${a.view || '—'} → ${q.view || '—'}` })
      if (!same(a.groups, q.groups)) out.push({ q: q.name, what: `Assignment groups: ${a.groups || '—'} → ${q.groups || '—'}` })
      if (!same(a.keywords, q.keywords)) out.push({ q: q.name, what: `Keywords: ${a.keywords || '—'} → ${q.keywords || '—'}` })
      if (!same(a.dedicatedTo, q.dedicatedTo)) out.push({ q: q.name, what: `Dedicated analyst: ${a.dedicatedTo ? Q().nameOf(a.dedicatedTo) : 'none'} → ${q.dedicatedTo ? Q().nameOf(q.dedicatedTo) : 'none'}` })
      if (!same(a.dedicatedRole, q.dedicatedRole)) out.push({ q: q.name, what: `Dedicated role: ${a.dedicatedRole ? roleName(a.dedicatedRole) : 'none'} → ${q.dedicatedRole ? roleName(q.dedicatedRole) : 'none'}` })
      if (!same(a.slo, q.slo) || !same(a.sla, q.sla)) out.push({ q: q.name, what: `SLO / SLA: ${hrs(a.slo) || 'team'} / ${hrs(a.sla) || 'team'} → ${hrs(q.slo) || 'team'} / ${hrs(q.sla) || 'team'}` })
      if (!same(a.color, q.color)) out.push({ q: q.name, what: `Colour: ${a.color || 'none'} → ${q.color || 'none'}` })
      if (!!a.priority !== !!q.priority) out.push({ q: q.name, what: q.priority ? 'Marked as priority queue' : 'No longer a priority queue' })
      if (a.start !== q.start || a.end !== q.end) out.push({ q: q.name, what: `Window: ${hm(a.start)}–${hm(a.end)} → ${hm(q.start)}–${hm(q.end)}` })
      if (Number(a.cutoff) !== Number(q.cutoff)) out.push({ q: q.name, what: `Cutoff: ${a.cutoff} → ${q.cutoff} min` })
      if ((a.active !== false) !== (q.active !== false)) out.push({ q: q.name, what: q.active !== false ? 'Activated' : 'Deactivated' })
    }
    for (const a of from) if (!to.some((q) => q.id === a.id)) out.push({ q: a.name, what: 'Removed' })
    return out
  }
  const changes = () => Q().view().queuesLog.slice().reverse().map((x) => ({ ...x, list: diff(x.from, x.to) })).filter((x) => x.list.length)

  async function saveList(list, toast) {
    const ok = await qm.send({ type: 'queuesSet', queues: list.map(Q().cleanQueue).filter(Boolean) })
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
    if (u.edit) editModal(u.edit)
    return html`<div class="stack" style="gap:16px">
      <section class="card">
        <div class="card-h"><h3>Queues</h3><span class="muted small">Every ticket Scope loads lands in one of these.</span><span class="spacer"></span>
          ${S.infoTip('queues', 'How queues work', html`
            <span><b>Standard INC</b> is the team's incident export. It's loaded as one file, and Scope sorts its tickets into the INC queues below. Whatever no other queue takes stays in Standard INC. It can be renamed, not turned off.</span>
            <span><b>Keyword routing:</b> a ticket whose short description or description has one of a queue's keywords (whole words) goes to that queue first. EERS is checked before the other INC queues.</span>
            <span><b>Assignment groups:</b> an INC queue also takes the tickets in its ServiceNow assignment groups (the export's assignment_group column).</span>
            <span><b>Dedicated analyst or role:</b> a soft preference. The analyst gets the queue's tickets while they're on shift and under their limit; then whoever holds the role today; otherwise everyone, as usual. Tickets handed out while they weren't available move to them when they are, unless someone moved a ticket by hand.</span>
            <span><b>★ Priority queue:</b> its tickets are handed out first and listed first on Home.</span>
            <span><b>SLO / SLA hours:</b> a queue's own targets. Empty uses Team settings. Critical (P1) always uses the Critical targets.</span>
            <span>Each <b>3-Strike</b> queue is one regional ServiceNow view with its own export, worked in its own window (Philippine time). When the window opens, its tickets are handed out automatically to whoever has the fewest tickets today. <b>Cutoff:</b> automatic hand-out stops this many minutes before the window closes.</span>
            <span><b>Deactivate</b> a queue to stop routing to it. Its history and past tickets stay.</span>`)}
          <select class="in sm" data-change="qp.kindF" aria-label="Type"><option value="" ${attrs({ selected: !u.kindF })}>All types</option>${Object.entries(KIND).map(([k, l]) => html`<option value="${k}" ${attrs({ selected: u.kindF === k })}>${l}</option>`)}</select>
          ${can && html`<button class="btn sm primary" data-click="qp.add">${icon('plus', 14)}Add queue</button>`}
        </div>
        <div class="card-b" style="padding-top:0"><div class="callout accent small qp-legend">${icon('key', 16)}<span>
          <b>Keyword routing:</b> tickets whose title or description has these keywords go here first. <b>Dedicated:</b> a preferred analyst or role, a soft preference that falls back to everyone. <b>★ Priority:</b> handed out first.</span></div></div>
        <div class="tbl-wrap"><table class="tbl qp-tbl">
          <thead><tr><th>Queue</th><th>Type</th><th>Routing</th><th>Dedicated to</th><th class="r">SLO</th><th class="r">SLA</th><th>Status</th><th class="r">Actions</th></tr></thead>
          <tbody>${rows.map((q) => row(q, can, v.settings))}</tbody></table></div>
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

  // ---------- A row ----------
  const typePill = (q) => (q.kind === 'inc' ? html`<span class="pill">Standard INC</span>` : q.kind === 'eers' ? html`<span class="pill sky">EERS</span>` : q.kind === 'group' ? html`<span class="pill">INC queue</span>` : html`<span class="pill warn">3-Strike</span>`)
  const chips = (s) => Q().splitList(s).map((k) => html`<span class="pill qp-kw">${k}</span>`)
  function routing(q) {
    if (q.kind === 'inc') return html`<span class="muted small">Every INC ticket no other queue takes</span>`
    if (q.kind === 'strike') return html`<div class="mono small">${q.start}–${q.end}</div><div class="muted small">Hand-out stops ${Q().strikeCutoff(q)} (cutoff ${q.cutoff} min)</div>`
    const kw = Q().splitList(q.keywords)
    const gr = Q().splitList(q.groups)
    return html`${kw.length > 0 && html`<div class="row tight qp-chips">${chips(q.keywords)}</div>`}
      ${gr.length > 0 && html`<div class="small ink2 qp-groups" title="${q.groups}">Group: ${gr.join(', ')}</div>`}
      ${!kw.length && !gr.length && html`<span class="muted small">Nothing yet</span>`}`
  }
  function target(q, k, s) {
    if (!Q().isIncKind(q.kind)) return html`<span class="muted">—</span>`
    if (q[k] !== '' && q[k] != null) return html`<b>${q[k]}h</b>`
    const team = s[`${q.kind === 'eers' ? 'eers' : 'inc'}.${k}Hours`]
    return html`<span class="muted" title="From Team settings">${team}h</span>`
  }
  function row(q, can, s) {
    const busy = !!ui().edit
    return html`<tr data-key="${q.id}" class="${cls(!q.active && 'qp-off')}">
      <td><div class="row tight" style="flex-wrap:nowrap;align-items:flex-start">
          <span class="qp-dot" style="${q.color ? `background:${Q().QUEUE_COLORS[q.color]}` : ''}" aria-hidden="true"></span>
          <div class="stack" style="gap:2px;min-width:0"><b>${q.priority && html`<span class="qp-star" title="Priority queue">★</span> `}${q.name}</b>
          <div class="small muted qp-view mono" title="${q.view}">${q.view || '—'}</div></div></div></td>
      <td class="nowrap">${typePill(q)}</td>
      <td>${routing(q)}</td>
      <td>${who(q) ? html`<span class="pill accent qp-ded" title="Soft preference: falls back to everyone">${who(q)}</span>` : html`<span class="muted small">Open to all</span>`}</td>
      <td class="r nowrap">${target(q, 'slo', s)}</td>
      <td class="r nowrap">${target(q, 'sla', s)}</td>
      <td>${q.active ? html`<span class="pill good">Active</span>` : html`<span class="pill">Inactive</span>`}</td>
      <td class="r"><div class="qp-acts">${can && !busy && html`
        <button class="btn ghost sm" data-click="qp.edit" data-v="${q.id}">${icon('edit', 13)}Edit</button>
        ${q.kind !== 'inc' && html`<button class="btn sm" data-click="qp.toggle" data-v="${q.id}">${q.active ? 'Deactivate' : 'Activate'}</button>`}
        ${Q().isIncKind(q.kind) && html`<button class="${cls('btn sm qp-starbtn', q.priority && 'on')}" data-click="qp.star" data-v="${q.id}" aria-pressed="${!!q.priority}" title="${q.priority ? 'Priority queue: its tickets are handed out first. Click to unset.' : 'Make this a priority queue: its tickets are handed out first'}">${q.priority ? 'Unset' : 'Set'} ★</button>`}`}</div></td>
    </tr>`
  }

  // ---------- Edit window ----------
  function editModal(q) {
    const u = ui()
    const list = Q().view().queues
    const i = list.findIndex((x) => x.id === q.id)
    const adding = i < 0
    const all = adding ? [...list, q] : list.map((x, j) => (j === i ? q : x))
    const err = u.tried ? S.queueErr(q, all, adding ? all.length - 1 : i) : null
    const k = q.kind
    const inc = Q().isIncKind(k)
    const s = Q().view().settings
    const team = (x) => s[`${k === 'eers' ? 'eers' : 'inc'}.${x}Hours`]
    const found = k === 'group' && !Q().splitList(q.groups).length ? Q().groupFromFilter(q.view) : ''
    const people = qm.roster.filter((p) => p.active !== false).sort((a, b) => a.name.localeCompare(b.name))
    const inp = (f, extra, c = 'in') => html`<input class="${c}" value="${q[f] == null ? '' : q[f]}" data-input="qp.f" data-keydown="qp.key" data-k="${f}" ${extra}>`
    const stops = k === 'strike' && TIME_RE.test(q.end || '') && q.cutoff !== '' && !isNaN(Number(q.cutoff)) ? Q().strikeCutoff(q) : '—'
    S.modal({
      title: adding ? 'Add queue' : 'Edit queue',
      sub: 'Saved for the whole team: everyone gets a notification, and the change is recorded with your name.',
      onClose: 'qp.close',
      body: html`<div class="stack qp-form" style="gap:14px">
        ${adding && html`<div class="field"><span class="field-label">Type</span>
          ${S.seg([{ id: 'group', label: 'INC queue (from the Standard INC export)' }, { id: 'strike', label: '3-Strike queue (its own export and window)' }], k, 'qp.kind')}</div>`}
        <label class="field"><span class="field-label">Queue display name *</span>${inp('name', attrs({ maxlength: 60, placeholder: 'e.g. the ServiceNow group or view name', 'data-autofocus': 'select' }))}</label>
        <label class="field"><span class="field-label">ServiceNow ${k === 'strike' ? 'view' : 'filter string'} <span class="muted">(optional)</span></span>
          ${inp('view', attrs({ maxlength: 400, placeholder: k === 'strike' ? 'e.g. NAM - 3 Strike (2 Hours)' : 'e.g. assignment_group.name=YOUR GROUP^assigned_toISEMPTY' }), 'in mono')}
          <span class="hint">${k === 'strike' ? 'The ServiceNow view its export is made from.' : 'For reference: the filter the export is made from.'}</span></label>
        ${k === 'group' && html`<label class="field"><span class="field-label">Assignment groups</span>
          ${inp('groups', attrs({ maxlength: 400, placeholder: 'Comma-separated, exactly as in the export\'s assignment_group column' }))}
          <span class="hint">Tickets in these groups come here.${found && html` <button class="link-plain qp-use" data-click="qp.useGroup">Use "${found}" from the filter</button>`}</span></label>`}
        ${(k === 'group' || k === 'eers') && html`<label class="field"><span class="field-label">Keyword routing${k === 'group' ? html` <span class="muted">(optional)</span>` : ' *'}</span>
          ${inp('keywords', attrs({ maxlength: 300, placeholder: 'e.g. EERS, #EERS: comma-separated keywords' }))}
          <span class="hint">Tickets whose title or description contains these keywords are routed here first.</span></label>`}
        <div class="qp-grid2">
          <label class="field"><span class="field-label">Dedicated analyst <span class="muted">(optional)</span></span>
            <select class="in" data-change="qp.f" data-k="dedicatedTo"><option value="" ${attrs({ selected: !q.dedicatedTo })}>None (open to all)</option>${people.map((p) => html`<option value="${p.soeid}" ${attrs({ selected: q.dedicatedTo === p.soeid })}>${p.name}</option>`)}</select>
            <span class="hint">Soft preference: falls back if they're unavailable.</span></label>
          <label class="field"><span class="field-label">Dedicated role <span class="muted">(optional)</span></span>
            <select class="in" data-change="qp.f" data-k="dedicatedRole"><option value="" ${attrs({ selected: !q.dedicatedRole })}>None</option>${Q().QUEUE_ROLES.map(([id, l]) => html`<option value="${id}" ${attrs({ selected: q.dedicatedRole === id })}>${l}</option>`)}</select>
            <span class="hint">Whoever holds it today, from the Proci rota.</span></label>
        </div>
        ${k === 'strike' && html`<div class="qp-grid3">
          <label class="field"><span class="field-label">Window opens *</span>${inp('start', attrs({ type: 'time' }))}</label>
          <label class="field"><span class="field-label">Window closes *</span>${inp('end', attrs({ type: 'time' }))}</label>
          <label class="field"><span class="field-label">Cutoff (min) *</span>${inp('cutoff', attrs({ type: 'number', min: 0, step: 5 }))}<span class="hint">Hand-out stops at <b class="mono">${stops}</b></span></label>
        </div>`}
        <div class="qp-grid3">
          ${inc && html`<label class="field"><span class="field-label">SLO hours</span>${inp('slo', attrs({ type: 'number', min: 0, step: 0.25, placeholder: `${team('slo')} (team)` }))}</label>
          <label class="field"><span class="field-label">SLA hours</span>${inp('sla', attrs({ type: 'number', min: 0, step: 0.25, placeholder: `${team('sla')} (team)` }))}</label>`}
          <div class="field"><span class="field-label">Colour tag</span>
            <div class="qp-colors" role="radiogroup" aria-label="Colour tag">
              <button class="${cls('qp-swatch none', !q.color && 'on')}" data-click="qp.color" data-v="" role="radio" aria-checked="${!q.color}" title="None">—</button>
              ${Object.entries(Q().QUEUE_COLORS).map(([c, hex]) => html`<button class="${cls('qp-swatch', q.color === c && 'on')}" style="background:${hex}" data-click="qp.color" data-v="${c}" role="radio" aria-checked="${q.color === c}" title="${c}" aria-label="${c}"></button>`)}
            </div></div>
        </div>
        <div class="stack" style="gap:10px">
          ${inc && html`<label class="row tight qp-toggle"><span class="switch"><input type="checkbox" role="switch" data-change="qp.flag" data-k="priority" ${attrs({ checked: !!q.priority })}><span class="switch-track"><span class="switch-thumb"></span></span></span>
            <span><b>Mark as priority queue</b> <span class="muted small">Its tickets are handed out first.</span></span></label>`}
          ${k !== 'inc' && html`<label class="row tight qp-toggle"><span class="switch"><input type="checkbox" role="switch" data-change="qp.flag" data-k="active" ${attrs({ checked: q.active !== false })}><span class="switch-track"><span class="switch-thumb"></span></span></span>
            <span><b>Active</b> <span class="muted small">Inactive queues take no tickets.</span></span></label>`}
        </div>
        ${err && html`<div class="callout crit small" role="alert">${icon('alert', 15)}<span>${err}</span></div>`}
      </div>`,
      footer: html`<button class="btn ghost" data-click="qp.close">Cancel</button><button class="btn primary" data-click="qp.save">${icon('check', 14)}${adding ? 'Add queue' : 'Save queue'}</button>`,
    })
  }

  const newId = (kind) => `${kind === 'group' ? 'grp' : 'strike'}-${S.uid('q').slice(-6).toLowerCase().replace(/[^a-z0-9]/g, '')}`
  const blank = (kind) => ({ id: newId(kind), kind, name: '', view: '', groups: '', keywords: '', start: '', end: '', cutoff: 30, active: true, dedicatedTo: '', dedicatedRole: '', slo: '', sla: '', color: '', priority: false })
  // The draft as it would be saved: trimmed, numbers as numbers.
  const draft = (e) => ({ ...e, name: String(e.name || '').trim(), view: String(e.view || '').trim(), groups: String(e.groups || '').trim(), keywords: String(e.keywords || '').trim(), cutoff: e.cutoff === '' ? '' : Number(e.cutoff), slo: e.slo === '' || e.slo == null ? '' : Number(e.slo), sla: e.sla === '' || e.sla == null ? '' : Number(e.sla) })

  S.queuesPage = { panel, diff, changes }
  S.on({
    'qp.kindF': (el) => S.set(ui(), { kindF: el.value }),
    'qp.add': () => S.set(ui(), { tried: false, edit: blank('group') }),
    'qp.kind': (el) => { const u = ui(); if (u.edit && u.edit.kind !== el.dataset.v) S.set(u, { edit: { ...blank(el.dataset.v), name: u.edit.name, view: u.edit.view, color: u.edit.color, dedicatedTo: u.edit.dedicatedTo, dedicatedRole: u.edit.dedicatedRole } }) },
    'qp.edit': (el) => { const q = Q().view().queues.find((x) => x.id === el.dataset.v); if (q) S.set(ui(), { tried: false, edit: { ...blank(q.kind), ...q } }) },
    'qp.close': () => S.set(ui(), { edit: null, tried: false }),
    'qp.f': (el) => { const u = ui(); S.set(u, { edit: { ...u.edit, [el.dataset.k]: el.value } }) },
    'qp.flag': (el) => { const u = ui(); S.set(u, { edit: { ...u.edit, [el.dataset.k]: el.checked } }) },
    'qp.color': (el) => { const u = ui(); S.set(u, { edit: { ...u.edit, color: el.dataset.v } }) },
    'qp.useGroup': () => { const u = ui(); S.set(u, { edit: { ...u.edit, groups: Q().groupFromFilter(u.edit.view) } }) },
    'qp.key': (el, ev) => { if (ev.key === 'Enter') { ev.preventDefault(); document.querySelector('[data-click="qp.save"]').click() } },
    'qp.save': async () => {
      const u = ui()
      const list = Q().view().queues.map((x) => ({ ...x }))
      const q = draft(u.edit)
      const i = list.findIndex((x) => x.id === q.id)
      const next = i < 0 ? [...list, q] : list.map((x, j) => (j === i ? q : x))
      if (S.queueErr(q, next, i < 0 ? next.length - 1 : i)) { S.set(u, { tried: true }); return }
      if (i >= 0 && !diff(list.map(Q().cleanQueue), next.map(Q().cleanQueue).filter(Boolean)).length) { S.set(u, { edit: null }); return }
      if (await saveList(next, i < 0 ? `${q.name} added.` : `${q.name} saved.`)) S.set(u, { edit: null, tried: false })
    },
    'qp.toggle': async (el) => {
      const list = Q().view().queues.map((x) => ({ ...x }))
      const q = list.find((x) => x.id === el.dataset.v)
      if (!q || q.kind === 'inc') return
      q.active = !q.active
      await saveList(list, `${q.name} ${q.active ? 'activated' : 'deactivated'}.`)
    },
    'qp.star': async (el) => {
      const list = Q().view().queues.map((x) => ({ ...x }))
      const q = list.find((x) => x.id === el.dataset.v)
      if (!q || !Q().isIncKind(q.kind)) return
      q.priority = !q.priority
      await saveList(list, q.priority ? `${q.name} is now a priority queue.` : `${q.name} is no longer a priority queue.`)
    },
  })
})()
