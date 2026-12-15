/* Publica en /api/agenda los próximos 60 días (exámenes, entregas y tareas personales con fecha)
   para que un widget los lea en /api/semana. Solo se envía tras sincronizar y solo si cambió algo.
   El servidor solo acepta el envío desde el código de sincronización configurado en AGENDA_OWNER_KEY.
   Las tareas llevan su id y si están hechas, para que el widget pueda marcarlas (POST /api/agenda).
   Enlaces directos para el widget:
     #nueva-tarea?asig=<id>&fecha=AAAA-MM-DD  abre "Nueva tarea" con la asignatura y la fecha puestas
     #nuevo-examen?fecha=AAAA-MM-DD           coloca un examen en esa fecha (el mismo flujo del calendario) */
(function () {
  let last = '', timer = null;
  const iso = d => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);

  const colorOf = sid => { try { const s = SUBJECTS.find(x => x.id === sid), c = s ? subjectColor(s) : ''; return /^#[0-9a-f]{6}$/i.test(c) ? c : ''; } catch (e) { return ''; } };
  function build() {
    const now = Date.now(), from = iso(new Date(now - 86400000)), to = iso(new Date(now + 60 * 86400000));
    const inRange = d => d && d >= from && d <= to, items = [];
    try {
      for (const e of getEvents()) if (inRange(e.date)) items.push({ date: e.date, kind: 'examen', title: e.name, subject: e.subject, short: e.short, sid: e.sid, color: colorOf(e.sid), conv: e.conv === 'extraordinary' ? 'extraordinaria' : 'ordinaria' });
    } catch (e) {}
    for (const t of state.tasks || []) if (t.id && inRange(t.due)) {
      const s = SUBJECTS.find(x => x.id === t.subjectId);
      items.push({ id: t.id, done: !!t.completed, date: t.due, kind: 'entrega', title: t.title, subject: s ? s.name : '', short: s ? s.short : '', sid: s ? s.id : '', color: s ? colorOf(s.id) : '' });
    }
    for (const t of state.personalTasks || []) if (t.id && inRange(t.date)) items.push({ id: t.id, done: !!t.done, date: t.date, time: t.time || '', kind: 'personal', title: t.title, subject: t.cat || '', short: '' });
    items.sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')));
    return items;
  }

  async function publish() {
    if (typeof syncKey === 'undefined' || !syncKey) return;
    let subjects = [];
    try { subjects = SUBJECTS.map(s => ({ id: s.id, short: s.short || '', name: s.name || '', color: colorOf(s.id) })); } catch (e) {}
    // The model the MCP server needs to read and edit evaluations like Atlas does.
    let model = null;
    try {
      model = { subjects: SUBJECTS.map(s => ({ id: s.id, name: s.name || '', short: s.short || '', q: s.q || null, ects: s.ects || null, custom: !!s.custom })),
        evaluations: Object.fromEntries(SUBJECTS.map(s => [s.id, OFFICIAL_EVALUATIONS[s.id] || null])), slotDates: typeof OFFICIAL_SLOT_DATES === 'object' ? OFFICIAL_SLOT_DATES : {}, classSchedule: typeof CLASS_SCHEDULE === 'object' ? CLASS_SCHEDULE : {} };
    } catch (e) {}
    const body = JSON.stringify({ items: build(), subjects, model }), sig = body + iso(new Date());
    if (sig === last) return;
    try {
      const r = await fetch('/api/agenda', { method: 'PUT', headers: { 'x-sync-key': syncKey, 'Content-Type': 'application/json' }, body });
      if (r.ok || r.status === 403 || r.status === 503) last = sig;
    } catch (e) {}
  }
  const schedule = () => { clearTimeout(timer); timer = setTimeout(publish, 2500); };

  if (typeof syncNow === 'function') {
    const original = syncNow;
    syncNow = async function (...args) { const r = await original.apply(this, args); schedule(); return r; };
  }

  // Enlaces directos desde el widget.
  function openFromHash() {
    const m = location.hash.match(/^#(nueva-tarea|nuevo-examen)(?:\?(.*))?$/);
    if (!m) return;
    const p = new URLSearchParams(m[2] || ''), fecha = /^\d{4}-\d{2}-\d{2}$/.test(p.get('fecha') || '') ? p.get('fecha') : '', asig = p.get('asig') || '';
    history.replaceState(null, '', location.pathname + location.search);
    setTimeout(() => {
      try {
        if (m[1] === 'nuevo-examen') { addExamToDate(fecha || iso(new Date())); return; }
        openTaskModal();
        if (asig && SUBJECTS.some(s => s.id === asig)) $('#taskSubject').value = asig;
        if (fecha) $('#taskDue').value = fecha;
      } catch (e) {}
    }, 300);
  }
  window.addEventListener('hashchange', openFromHash);
  window.addEventListener('load', () => { schedule(); openFromHash(); });
  window.atlasPublishAgenda = publish;
})();
