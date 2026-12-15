// Servidor MCP de Atlas (Streamable HTTP, respuestas JSON).
// Permite a Claude leer y cambiar Atlas en lenguaje natural: notas, fechas, pruebas de cada asignatura y tareas.
// Acceso: /mcp/<MCP_TOKEN> (o /api/mcp?k=<MCP_TOKEN>). Sin el token correcto no responde.
// Escribe en el mismo estado que la sincronización (atlas:state:<AGENDA_OWNER_KEY>) y marca cada campo cambiado en
// state.fieldTs, así cada dispositivo lo fusiona en su siguiente sincronización sin pisar nada.
// El modelo (asignaturas, evaluaciones oficiales y fechas oficiales) lo publica Atlas en atlas:model al sincronizar.
const crypto = require('crypto');

const CONVS = { ordinary: 'ordinaria', extraordinary: 'extraordinaria' };
const TZ = 'Europe/Madrid';
const todayISO = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const isDate = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v + 'T12:00:00Z'));
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const r2 = n => Math.round(n * 100) / 100;
const pct = w => r2(w * 100);
const key = (sid, i) => `${sid}_${i}`;
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// ---------- Tools ----------
const S = { type: 'string' }, N = { type: 'number' };
const ASIG = { type: 'string', description: 'Asignatura: abreviatura (SSOO, ECO…), nombre o id' };
const CONV = { type: 'string', enum: ['ordinaria', 'extraordinaria'], description: 'Convocatoria. Por defecto, la activa en Atlas' };
const PRUEBA = { type: ['integer', 'string'], description: 'Prueba: su número (como lo da ver_asignatura, desde 1) o su nombre' };
const TOOLS = [
  { name: 'ver_atlas', description: 'Resumen de todas las asignaturas: media actual, pruebas hechas, media necesaria en lo pendiente para aprobar, próximas fechas, y tareas pendientes. Úsalo primero para orientarte.', inputSchema: { type: 'object', properties: { convocatoria: CONV } }, annotations: { readOnlyHint: true } },
  { name: 'ver_asignatura', description: 'Detalle de una asignatura: cada prueba con su número, peso (%), nota mínima, nota y fecha; reglas de bloque; media y nota necesaria.', inputSchema: { type: 'object', properties: { asignatura: ASIG, convocatoria: CONV }, required: ['asignatura'] }, annotations: { readOnlyHint: true } },
  { name: 'nota_necesaria', description: 'Calcula la media que hace falta en las pruebas sin nota para llegar a un objetivo (5 por defecto), y si hay mínimos en juego.', inputSchema: { type: 'object', properties: { asignatura: ASIG, objetivo: { ...N, description: 'Nota final objetivo, 0-10 (por defecto 5)' }, convocatoria: CONV }, required: ['asignatura'] }, annotations: { readOnlyHint: true } },
  { name: 'poner_nota', description: 'Pone, cambia o borra (nota null) la nota de una prueba.', inputSchema: { type: 'object', properties: { asignatura: ASIG, prueba: PRUEBA, nota: { type: ['number', 'null'], description: '0-10, o null para borrarla' }, convocatoria: CONV }, required: ['asignatura', 'prueba', 'nota'] } },
  { name: 'poner_fecha', description: 'Pone, cambia o quita (fecha null) la fecha de una prueba en el calendario.', inputSchema: { type: 'object', properties: { asignatura: ASIG, prueba: PRUEBA, fecha: { type: ['string', 'null'], description: 'AAAA-MM-DD, o null para quitarla' }, convocatoria: CONV }, required: ['asignatura', 'prueba', 'fecha'] } },
  { name: 'definir_evaluacion', description: 'Reescribe la lista de pruebas de una asignatura (para añadir, quitar, renombrar o cambiar pesos y mínimos), como el editor de Atlas. Pasa la lista COMPLETA en orden. Para conservar una prueba existente con su nota y su fecha, indica su número actual en "de". Los pesos son % de la nota final y deben sumar 100. Llama antes a ver_asignatura.', inputSchema: { type: 'object', properties: { asignatura: ASIG, convocatoria: CONV, pruebas: { type: 'array', items: { type: 'object', properties: { nombre: S, peso: { ...N, description: '% de la nota final' }, minimo: { ...N, description: 'Nota mínima 0-10 (0 = sin mínimo)' }, de: { type: 'integer', description: 'Número actual de la prueba que se conserva (con su nota y fecha)' }, nota: { type: ['number', 'null'] }, fecha: { type: ['string', 'null'], description: 'AAAA-MM-DD' } }, required: ['nombre', 'peso'] } } }, required: ['asignatura', 'pruebas'] } },
  { name: 'ver_tareas', description: 'Tareas de asignaturas y personales, con su id, fecha y estado.', inputSchema: { type: 'object', properties: { incluir_hechas: { type: 'boolean' } } }, annotations: { readOnlyHint: true } },
  { name: 'crear_tarea', description: 'Crea una tarea de una asignatura (entrega, PL, práctica…) con fecha opcional.', inputSchema: { type: 'object', properties: { asignatura: ASIG, titulo: S, fecha: { ...S, description: 'AAAA-MM-DD' }, notas: S }, required: ['asignatura', 'titulo'] } },
  { name: 'crear_tarea_personal', description: 'Crea una tarea personal (sección Personal de Atlas).', inputSchema: { type: 'object', properties: { titulo: S, fecha: { ...S, description: 'AAAA-MM-DD' }, hora: { ...S, description: 'HH:MM' }, categoria: S, prioridad: { type: 'string', enum: ['alta', 'media', 'baja'] } }, required: ['titulo'] } },
  { name: 'editar_tarea', description: 'Cambia el título, la fecha (null para quitarla), las notas o la asignatura de una tarea por su id (de ver_tareas). En las personales también la hora.', inputSchema: { type: 'object', properties: { id: S, titulo: S, fecha: { type: ['string', 'null'], description: 'AAAA-MM-DD o null' }, hora: { type: ['string', 'null'], description: 'HH:MM (solo personales)' }, notas: S, asignatura: ASIG }, required: ['id'] } },
  { name: 'completar_tarea', description: 'Marca o desmarca como hecha una tarea (de asignatura o personal) por su id (de ver_tareas).', inputSchema: { type: 'object', properties: { id: S, hecha: { type: 'boolean' } }, required: ['id'] } },
];

// ---------- Atlas logic (mirrors index.html) ----------
function makeAtlas(st, model) {
  const subjects = model.subjects || [];
  const conv = c => (c === 'extraordinaria' || c === 'extraordinary' ? 'extraordinary' : c === 'ordinaria' || c === 'ordinary' ? 'ordinary' : st.activeConv === 'extraordinary' ? 'extraordinary' : 'ordinary');
  const find = q => {
    const n = norm(q); if (!n) throw new Error('Falta la asignatura.');
    const hit = subjects.find(s => norm(s.id) === n || norm(s.short) === n) || subjects.find(s => norm(s.name) === n) || subjects.filter(s => norm(s.name).includes(n) || n.split(' ').includes(norm(s.short)));
    if (Array.isArray(hit)) { if (hit.length === 1) return hit[0]; throw new Error(hit.length ? `"${q}" puede ser: ${hit.map(s => `${s.short} (${s.name})`).join(', ')}.` : `No encuentro la asignatura "${q}". Asignaturas: ${subjects.map(s => s.short).join(', ')}.`); }
    return hit;
  };
  const official = (sid, c) => model.evaluations?.[sid]?.[c] || { exams: [], rules: [] };
  const cfg = (sid, c) => st.config?.[`${sid}:${c}`] || st.config?.[sid] || { exams: (official(sid, c).exams || []).map(e => ({ ...e })) };
  const custom = (sid, c) => !!(st.config?.[`${sid}:${c}`] || st.config?.[sid]);
  const grade = (sid, c, i) => { const v = st.grades?.[c]?.[key(sid, i)]; return v === undefined || v === '' || v === null ? null : Number(v); };
  const date = (sid, c, i) => st.dates?.[c]?.[key(sid, i)] || (c === 'ordinary' && !custom(sid, c) ? model.slotDates?.[sid]?.[i] : '') || '';
  const rules = (sid, c) => (cfg(sid, c).rulesOff ? [] : official(sid, c).rules || []);
  function info(sid, c) {
    const x = cfg(sid, c); let sum = 0, w = 0, filled = 0, remaining = 0; const minFail = [];
    x.exams.forEach((e, i) => { const v = grade(sid, c, i); if (v === null) { remaining += Number(e.weight); return; } sum += v * e.weight; w += Number(e.weight); filled++; if (Number(e.min) > 0 && v < Number(e.min)) minFail.push(e.name); });
    rules(sid, c).forEach(r => { const vals = r.indices.map(i => grade(sid, c, i)); if (vals.every(v => v !== null)) { const rw = r.indices.reduce((a, i) => a + Number(x.exams[i]?.weight || 0), 0), avg = rw ? r.indices.reduce((a, i, k) => a + vals[k] * Number(x.exams[i].weight), 0) / rw : 0; if (avg < r.min) minFail.push(`${r.label} (mín. ${r.min})`); } });
    const g = w ? sum / w : null;
    return { grade: g, filled, total: x.exams.length, sum, remaining, minFail, needed: remaining ? (5 - sum) / remaining : null, passed: g !== null && g >= 5 && !minFail.length && filled === x.exams.length };
  }
  const pick = (sid, c, p) => {
    const ex = cfg(sid, c).exams;
    if (typeof p === 'number' || /^\d+$/.test(String(p))) { const i = Number(p) - 1; if (ex[i]) return i; throw new Error(`La prueba ${p} no existe: hay ${ex.length}.`); }
    const n = norm(p), hits = ex.map((e, i) => [e, i]).filter(([e]) => norm(e.name) === n || norm(e.name).includes(n));
    if (hits.length === 1) return hits[0][1];
    throw new Error(hits.length ? `"${p}" coincide con varias pruebas: ${hits.map(([e, i]) => `${i + 1}. ${e.name}`).join('; ')}.` : `No hay una prueba "${p}". Pruebas: ${ex.map((e, i) => `${i + 1}. ${e.name}`).join('; ')}.`);
  };
  return { subjects, conv, find, cfg, custom, grade, date, rules, info, pick, official };
}

function describeSubject(A, s, c, target = 5) {
  const x = A.cfg(s.id, c), g = A.info(s.id, c), lines = [`${s.short} · ${s.name} (${CONVS[c]})`];
  x.exams.forEach((e, i) => { const v = A.grade(s.id, c, i), d = A.date(s.id, c, i); lines.push(`${i + 1}. ${e.name} — ${pct(e.weight)}%${Number(e.min) > 0 ? `, mín. ${e.min}` : ''} — nota: ${v === null ? '—' : v}${d ? ` — fecha: ${d}` : ''}`); });
  const rs = A.rules(s.id, c); if (rs.length) lines.push('Reglas: ' + rs.map(r => `${r.label}: media de las pruebas ${r.indices.map(i => i + 1).join(', ')} ≥ ${r.min}`).join('; '));
  if (x.rulesOff) lines.push('(Las reglas oficiales de bloque están desactivadas porque se cambió la lista de pruebas.)');
  lines.push(g.grade === null ? 'Sin notas aún.' : `Media con lo hecho: ${r2(g.grade)} (${g.filled}/${g.total} pruebas, ${r2(g.sum)} puntos asegurados de 10).`);
  if (g.remaining) { const need = (target - g.sum) / g.remaining; lines.push(need <= 0 ? `Ya tienes asegurado un ${target}.` : need > 10 ? `No se llega a un ${target}: harían falta ${r2(need)} de media en lo pendiente.` : `Para un ${target} necesitas una media de ${r2(need)} en lo pendiente (${pct(g.remaining)}% de la nota).`); }
  if (g.minFail.length) lines.push('Mínimos sin cumplir: ' + g.minFail.join(', ') + '.');
  return lines.join('\n');
}

// ---------- Storage ----------
function store() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL, token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN, owner = process.env.AGENDA_OWNER_KEY;
  if (!url || !token || !owner) throw new Error('Falta configurar el almacén de Atlas.');
  const redis = async command => { const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(command) }); if (!r.ok) throw new Error(`Error del almacén (${r.status}).`); return (await r.json()).result; };
  const stateKey = `atlas:state:${owner}`;
  return {
    async load() {
      const [raw, modelRaw] = await Promise.all([redis(['GET', stateKey]), redis(['GET', 'atlas:model'])]);
      if (raw == null) throw new Error('Atlas aún no ha sincronizado nada: activa la sincronización en Atlas.');
      if (modelRaw == null) throw new Error('Atlas aún no ha publicado sus asignaturas: abre Atlas (versión nueva) con la sincronización activa.');
      return { raw, saved: JSON.parse(raw), model: JSON.parse(modelRaw) };
    },
    // Changes the state only if nobody else wrote it meanwhile; retries on a race.
    async mutate(fn) {
      for (let attempt = 0; attempt < 4; attempt++) {
        const { raw, saved, model } = await this.load(), st = saved.state || {}, now = new Date().toISOString(), touched = new Set();
        st.grades = { ordinary: {}, extraordinary: {}, ...(st.grades || {}) }; st.dates = { ordinary: {}, extraordinary: {}, ...(st.dates || {}) };
        st.config = st.config || {}; st.tasks = Array.isArray(st.tasks) ? st.tasks : []; st.personalTasks = Array.isArray(st.personalTasks) ? st.personalTasks : []; st.fieldTs = st.fieldTs || {};
        const out = await fn(st, makeAtlas(st, model), p => touched.add(p));
        if (!touched.size) return out;
        for (const p of touched) st.fieldTs[p] = now;
        st.updatedAt = now;
        const next = JSON.stringify({ state: st, updatedAt: now });
        const ok = await redis(['EVAL', "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2]) return 1 else return 0 end", '1', stateKey, raw, next]);
        if (Number(ok) === 1) return out;
      }
      throw new Error('Atlas se estaba sincronizando a la vez; vuelve a intentarlo.');
    },
  };
}

// ---------- Tool calls ----------
async function call(name, a = {}) {
  const db = store();
  const read = async () => { const { saved, model } = await db.load(); const st = saved.state || {}; st.grades = st.grades || { ordinary: {}, extraordinary: {} }; st.dates = st.dates || { ordinary: {}, extraordinary: {} }; return { st, A: makeAtlas(st, model) }; };
  switch (name) {
    case 'ver_atlas': {
      const { st, A } = await read(), c = A.conv(a.convocatoria), today = todayISO(), lines = [`Atlas · convocatoria ${CONVS[c]} · hoy ${today}`];
      for (const s of A.subjects) {
        const g = A.info(s.id, c), x = A.cfg(s.id, c), next = x.exams.map((e, i) => ({ e, d: A.date(s.id, c, i), done: A.grade(s.id, c, i) !== null })).filter(o => o.d && o.d >= today && !o.done).sort((p, q) => p.d.localeCompare(q.d))[0];
        lines.push(`- ${s.short} (${s.name}): ${g.grade === null ? 'sin notas' : `media ${r2(g.grade)}`} · ${g.filled}/${g.total} pruebas${g.needed !== null ? ` · necesitas ${r2(g.needed)} en lo pendiente` : ''}${g.minFail.length ? ` · mínimos sin cumplir: ${g.minFail.join(', ')}` : ''}${next ? ` · próxima: ${next.e.name} el ${next.d}` : ''}`);
      }
      const pend = (st.tasks || []).filter(t => !t.completed).length, pp = (st.personalTasks || []).filter(t => !t.done).length;
      lines.push(`Tareas pendientes: ${pend} de asignaturas, ${pp} personales (ver_tareas para el detalle).`);
      return lines.join('\n');
    }
    case 'ver_asignatura': { const { A } = await read(), s = A.find(a.asignatura); return describeSubject(A, s, A.conv(a.convocatoria)); }
    case 'nota_necesaria': {
      const { A } = await read(), s = A.find(a.asignatura), c = A.conv(a.convocatoria), target = a.objetivo === undefined ? 5 : Number(a.objetivo);
      if (!(target >= 0 && target <= 10)) throw new Error('El objetivo va de 0 a 10.');
      return describeSubject(A, s, c, target);
    }
    case 'poner_nota': return db.mutate((st, A, touch) => {
      const s = A.find(a.asignatura), c = A.conv(a.convocatoria), i = A.pick(s.id, c, a.prueba), k = key(s.id, i), e = A.cfg(s.id, c).exams[i];
      if (a.nota === null || a.nota === '') delete st.grades[c][k];
      else { const v = Number(a.nota); if (!(v >= 0 && v <= 10)) throw new Error('La nota va de 0 a 10.'); st.grades[c][k] = r2(v); }
      touch(`grades/${c}/${k}`);
      return `${a.nota === null || a.nota === '' ? 'Nota borrada' : `Nota ${r2(Number(a.nota))} puesta`} en ${e.name}.\n\n` + describeSubject(A, s, c);
    });
    case 'poner_fecha': return db.mutate((st, A, touch) => {
      const s = A.find(a.asignatura), c = A.conv(a.convocatoria), i = A.pick(s.id, c, a.prueba), k = key(s.id, i), e = A.cfg(s.id, c).exams[i];
      if (a.fecha === null || a.fecha === '') {
        delete st.dates[c][k];
        if (A.date(s.id, c, i)) throw new Error(`${e.name} tiene una fecha oficial (${A.date(s.id, c, i)}) que solo se quita editando la evaluación: usa definir_evaluacion.`);
      } else { if (!isDate(a.fecha)) throw new Error('La fecha va como AAAA-MM-DD.'); st.dates[c][k] = a.fecha; }
      touch(`dates/${c}/${k}`);
      return `${a.fecha ? `Fecha de ${e.name}: ${a.fecha}` : `Fecha de ${e.name} quitada`}.`;
    });
    case 'definir_evaluacion': return db.mutate((st, A, touch) => {
      const s = A.find(a.asignatura), c = A.conv(a.convocatoria), prev = A.cfg(s.id, c).exams, list = Array.isArray(a.pruebas) ? a.pruebas : [];
      if (!list.length) throw new Error('Hace falta al menos una prueba.');
      const total = list.reduce((t, p) => t + Number(p.peso || 0), 0);
      if (Math.abs(total - 100) > 0.1) throw new Error(`Los pesos suman ${r2(total)}%, no 100%.`);
      const used = new Set(), grades = {}, dates = {};
      const exams = list.map((p, n) => {
        const from = p.de === undefined || p.de === null ? null : Number(p.de) - 1;
        if (from !== null) { if (!prev[from]) throw new Error(`La prueba ${p.de} no existe.`); if (used.has(from)) throw new Error(`La prueba ${p.de} aparece dos veces.`); used.add(from); }
        const k = key(s.id, n), g = p.nota !== undefined && p.nota !== null ? Number(p.nota) : from !== null ? A.grade(s.id, c, from) : null, d = p.fecha || (from !== null ? A.date(s.id, c, from) : '');
        if (g !== null) { if (!(g >= 0 && g <= 10)) throw new Error('Las notas van de 0 a 10.'); grades[k] = r2(g); }
        if (d) { if (!isDate(d)) throw new Error('Las fechas van como AAAA-MM-DD.'); dates[k] = d; }
        const min = Math.max(0, Math.min(10, Number(p.minimo) || 0));
        return { name: String(p.nombre || 'Prueba').trim().slice(0, 120) || 'Prueba', weight: Math.max(0, Number(p.peso)) / 100, min };
      });
      // Official block rules point at positions: they stay only if every old test keeps its place.
      const keepsRules = prev.every((_, i) => list[i] && Number(list[i].de) === i + 1);
      for (const [bucket, vals, top] of [[st.grades[c], grades, 'grades'], [st.dates[c], dates, 'dates']]) {
        for (const k of Object.keys(bucket).filter(k => k.startsWith(s.id + '_'))) { delete bucket[k]; touch(`${top}/${c}/${k}`); }
        for (const [k, v] of Object.entries(vals)) { bucket[k] = v; touch(`${top}/${c}/${k}`); }
      }
      st.config[`${s.id}:${c}`] = keepsRules ? { exams } : { exams, rulesOff: true };
      touch(`config/${s.id}:${c}`);
      return 'Evaluación actualizada.\n\n' + describeSubject(A, s, c);
    });
    case 'ver_tareas': {
      const { st, A } = await read(), all = !!a.incluir_hechas, name = sid => (A.subjects.find(s => s.id === sid) || {}).short || sid;
      const t = (st.tasks || []).filter(x => all || !x.completed).sort((p, q) => String(p.due || '9').localeCompare(String(q.due || '9'))).map(x => `- [${x.completed ? 'x' : ' '}] ${name(x.subjectId)} · ${x.title}${x.due ? ` · ${x.due}` : ''} (id ${x.id})`);
      const p = (st.personalTasks || []).filter(x => all || !x.done).sort((p, q) => String(p.date || '9').localeCompare(String(q.date || '9'))).map(x => `- [${x.done ? 'x' : ' '}] ${x.title}${x.date ? ` · ${x.date}${x.time ? ' ' + x.time : ''}` : ''}${x.cat ? ` · ${x.cat}` : ''} (id ${x.id})`);
      return `Tareas de asignaturas:\n${t.join('\n') || '(ninguna)'}\n\nTareas personales:\n${p.join('\n') || '(ninguna)'}`;
    }
    case 'crear_tarea': return db.mutate((st, A, touch) => {
      const s = A.find(a.asignatura), title = String(a.titulo || '').trim().slice(0, 140);
      if (!title) throw new Error('Falta el título.'); if (a.fecha && !isDate(a.fecha)) throw new Error('La fecha va como AAAA-MM-DD.');
      const id = crypto.randomUUID(); st.tasks.push({ id, subjectId: s.id, due: a.fecha || '', title, body: String(a.notas || '').slice(0, 2000), completed: false, createdAt: new Date().toISOString() }); touch(`tasks/${id}`);
      return `Tarea creada: ${s.short} · ${title}${a.fecha ? ` · ${a.fecha}` : ''} (id ${id}).`;
    });
    case 'crear_tarea_personal': return db.mutate((st, A, touch) => {
      const title = String(a.titulo || '').trim().slice(0, 140);
      if (!title) throw new Error('Falta el título.'); if (a.fecha && !isDate(a.fecha)) throw new Error('La fecha va como AAAA-MM-DD.'); if (a.hora && !/^\d{2}:\d{2}$/.test(a.hora)) throw new Error('La hora va como HH:MM.');
      const id = crypto.randomUUID(); st.personalTasks.push({ id, title, date: a.fecha || '', time: a.hora || '', cat: String(a.categoria || ''), prio: ['alta', 'media', 'baja'].includes(a.prioridad) ? a.prioridad : 'media', notes: '', done: false, createdAt: new Date().toISOString() }); touch(`pt/${id}`);
      return `Tarea personal creada: ${title}${a.fecha ? ` · ${a.fecha}${a.hora ? ' ' + a.hora : ''}` : ''} (id ${id}).`;
    });
    case 'editar_tarea': return db.mutate((st, A, touch) => {
      const t = st.tasks.find(x => x.id === a.id), p = st.personalTasks.find(x => x.id === a.id), x = t || p;
      if (!x) throw new Error('No encuentro esa tarea: usa ver_tareas para ver los ids.');
      if (a.fecha && !isDate(a.fecha)) throw new Error('La fecha va como AAAA-MM-DD.');
      if (a.hora && !/^\d{2}:\d{2}$/.test(a.hora)) throw new Error('La hora va como HH:MM.');
      if (a.titulo !== undefined) { const title = String(a.titulo).trim().slice(0, 140); if (!title) throw new Error('El título no puede quedar vacío.'); x.title = title; }
      if (a.fecha !== undefined) { if (t) t.due = a.fecha || ''; else p.date = a.fecha || ''; }
      if (a.notas !== undefined) { if (t) t.body = String(a.notas).slice(0, 2000); else p.notes = String(a.notas).slice(0, 2000); }
      if (a.hora !== undefined && p) p.time = a.hora || '';
      if (a.asignatura !== undefined && t) t.subjectId = A.find(a.asignatura).id;
      x.updatedAt = new Date().toISOString();
      touch(t ? `tasks/${t.id}` : `pt/${p.id}`);
      const when = t ? t.due : p.date;
      return `Tarea actualizada: ${t ? ((A.subjects.find(s => s.id === t.subjectId) || {}).short || t.subjectId) + ' · ' : ''}${x.title}${when ? ` · ${when}` : ' · sin fecha'}.`;
    });
    case 'completar_tarea': return db.mutate((st, A, touch) => {
      const done = a.hecha !== false, t = st.tasks.find(x => x.id === a.id), p = st.personalTasks.find(x => x.id === a.id);
      if (t) { t.completed = done; touch(`tasks/${t.id}`); return `${done ? 'Hecha' : 'Pendiente'}: ${t.title}.`; }
      if (p) { p.done = done; touch(`pt/${p.id}`); return `${done ? 'Hecha' : 'Pendiente'}: ${p.title}.`; }
      throw new Error('No encuentro esa tarea: usa ver_tareas para ver los ids.');
    });
    default: throw new Error(`Herramienta desconocida: ${name}`);
  }
}

// ---------- JSON-RPC over HTTP ----------
const INSTRUCTIONS = 'Atlas es el organizador del curso INFOADE de Marcos (UAH). Las notas van de 0 a 10. Los pesos son % de la nota final. Antes de cambiar una evaluación, mira la asignatura con ver_asignatura y conserva las pruebas existentes con "de". Si un peso se da relativo a un bloque ("30% del laboratorio, que vale un 60%"), conviértelo a % de la nota final y reparte el resto del bloque como diga la persona; si no está claro, pregunta antes de escribir. Después de cambiar algo, resume qué cambió y la nota necesaria.';

async function handle(msg) {
  const { id, method, params } = msg || {};
  if (id === undefined || id === null) return null; // notification
  const ok = result => ({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize': return ok({ protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'atlas-infoade', version: '1.0.0' }, instructions: INSTRUCTIONS });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS });
    case 'tools/call': {
      try { const text = await call(params?.name, params?.arguments || {}); return ok({ content: [{ type: 'text', text }] }); }
      catch (e) { return ok({ content: [{ type: 'text', text: e.message || String(e) }], isError: true }); }
    }
    default: return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const token = process.env.MCP_TOKEN, given = req.query?.k || '';
  if (!token || !given || !safeEq(given, token)) return res.status(404).json({ error: 'not_found' });
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'method' }); }
  let body = req.body;
  try { if (typeof body === 'string') body = JSON.parse(body); } catch (e) { return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  const out = Array.isArray(body) ? (await Promise.all(body.map(handle))).filter(Boolean) : await handle(body);
  if (out === null || (Array.isArray(out) && !out.length)) return res.status(202).end();
  res.setHeader('Content-Type', 'application/json');
  return res.status(200).send(JSON.stringify(out));
};
// Shared with api/push.js.
module.exports.makeAtlas = makeAtlas;
