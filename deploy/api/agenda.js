// Agenda pública para widgets (exámenes, entregas y tareas personales con fecha).
// PUT: lo envía Atlas tras sincronizar, solo desde el dispositivo cuyo hash coincide con AGENDA_OWNER_KEY.
// GET /api/semana (o /api/agenda?dias=N): devuelve lo de hoy a hoy+N-1 (N=7 por defecto) y la lista de asignaturas, sin clave.
// POST {id, done}: marca o desmarca una tarea de la agenda publicada.
// POST {op: "add", sid, date, type}: crea una tarea de una asignatura publicada, con un tipo de TYPES como título.
// Los POST no piden clave: cualquiera con la URL puede marcar tareas de la agenda o añadir tareas (máximo ADDS_PER_DAY al día).
const KEY = 'atlas:agenda:public';
const MAX_BYTES = 200 * 1024;
const TZ = 'Europe/Madrid';
const TYPES = ['PL', 'Práctica', 'Entrega', 'Examen', 'Trabajo', 'Test'];
const ADDS_PER_DAY = 40;

const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const isDate = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const isColor = v => /^#[0-9a-fA-F]{6}$/.test(v || '');
const todayISO = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const addDays = (iso, n) => {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const uuid = () => (globalThis.crypto && crypto.randomUUID ? crypto.randomUUID() : require('crypto').randomUUID());

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return res.status(503).json({ error: 'storage_not_configured' });
  const redis = async command => {
    const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(command) });
    if (!r.ok) throw new Error(`redis_${r.status}`);
    return (await r.json()).result;
  };
  const owner = process.env.AGENDA_OWNER_KEY;
  const loadAgenda = async () => { const raw = await redis(['GET', KEY]); return raw ? JSON.parse(raw) : { updatedAt: null, items: [], subjects: [] }; };
  const loadState = async () => { const raw = await redis(['GET', `atlas:state:${owner}`]); return raw == null ? null : JSON.parse(raw); };
  const saveState = async (st, now) => { st.updatedAt = now; await redis(['SET', `atlas:state:${owner}`, JSON.stringify({ state: st, updatedAt: now })]); };

  try {
    if (req.method === 'GET') {
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=5');
      const dias = Math.min(31, Math.max(1, parseInt(req.query?.dias, 10) || 7));
      const desde = todayISO(), hasta = addDays(desde, dias - 1);
      const saved = await loadAgenda();
      const items = (saved.items || []).filter(i => i.date >= desde && i.date <= hasta);
      return res.status(200).json({ desde, hasta, actualizado: saved.updatedAt, items, asignaturas: saved.subjects || [], tipos: TYPES });
    }
    if (req.method === 'PUT') {
      res.setHeader('Cache-Control', 'no-store');
      if (!owner) return res.status(503).json({ error: 'owner_not_configured' });
      if (String(req.headers['x-sync-key'] || '') !== owner) return res.status(403).json({ error: 'not_owner' });
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (!body || !Array.isArray(body.items)) return res.status(400).json({ error: 'bad_body' });
      const items = body.items.slice(0, 300).filter(i => i && isDate(i.date)).map(i => ({
        date: i.date,
        time: /^\d{2}:\d{2}$/.test(i.time || '') ? i.time : '',
        kind: ['examen', 'entrega', 'personal'].includes(i.kind) ? i.kind : 'personal',
        title: str(i.title, 140),
        subject: str(i.subject, 80),
        short: str(i.short, 12),
        conv: str(i.conv, 16),
        color: isColor(i.color) ? i.color : '',
        sid: str(i.sid, 40),
        id: str(i.id, 64),
        done: !!i.done,
      }));
      const subjects = (Array.isArray(body.subjects) ? body.subjects : []).slice(0, 40).filter(s => s && str(s.id, 40)).map(s => ({ id: str(s.id, 40), short: str(s.short, 12), name: str(s.name, 80), color: isColor(s.color) ? s.color : '' }));
      const payload = JSON.stringify({ updatedAt: new Date().toISOString(), items, subjects });
      if (Buffer.byteLength(payload) > MAX_BYTES) return res.status(413).json({ error: 'too_large' });
      await redis(['SET', KEY, payload]);
      // Atlas' built-in evaluations and subjects, for the MCP server.
      if (body.model && Array.isArray(body.model.subjects)) {
        const model = JSON.stringify({ updatedAt: new Date().toISOString(), subjects: body.model.subjects.slice(0, 60), evaluations: body.model.evaluations || {}, slotDates: body.model.slotDates || {}, classSchedule: body.model.classSchedule || {} });
        if (Buffer.byteLength(model) <= 400 * 1024) await redis(['SET', 'atlas:model', model]);
      }
      return res.status(200).json({ ok: true, count: items.length });
    }
    if (req.method === 'POST') {
      res.setHeader('Cache-Control', 'no-store');
      if (!owner) return res.status(503).json({ error: 'owner_not_configured' });
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
      const agenda = await loadAgenda(), now = new Date().toISOString();

      if (body.op === 'add') {
        // Nueva tarea de una asignatura, desde hoy hasta 120 días.
        const s = (agenda.subjects || []).find(x => x.id === body.sid), type = TYPES.find(x => x === body.type), date = isDate(body.date) ? body.date : '';
        const today = todayISO();
        if (!s || !type || !date || date < today || date > addDays(today, 120)) return res.status(400).json({ error: 'bad_body' });
        const countKey = `atlas:agenda:adds:${today}`, n = await redis(['INCR', countKey]);
        if (n === 1) await redis(['EXPIRE', countKey, 172800]);
        if (n > ADDS_PER_DAY) return res.status(429).json({ error: 'too_many' });
        const saved = await loadState();
        if (!saved) return res.status(404).json({ error: 'no_state' });
        const st = saved.state || {}, id = uuid();
        st.tasks = Array.isArray(st.tasks) ? st.tasks : [];
        st.tasks.push({ id, subjectId: s.id, due: date, title: type, body: 'Añadida desde el widget', completed: false, createdAt: now });
        st.fieldTs = st.fieldTs || {};
        st.fieldTs['tasks/' + id] = now;
        await saveState(st, now);
        const item = { date, time: '', kind: 'entrega', title: type, subject: s.name, short: s.short, conv: '', color: s.color, sid: s.id, id, done: false };
        agenda.items = [...(agenda.items || []), item].sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')));
        await redis(['SET', KEY, JSON.stringify({ ...agenda, updatedAt: now })]);
        return res.status(200).json({ ok: true, item });
      }

      // Marcar o desmarcar una tarea que ya está en la agenda publicada.
      const id = str(body.id, 64), done = !!body.done;
      if (!id) return res.status(400).json({ error: 'bad_body' });
      const item = (agenda.items || []).find(i => i.id === id && (i.kind === 'entrega' || i.kind === 'personal'));
      if (!item) return res.status(404).json({ error: 'unknown_task' });
      const saved = await loadState();
      if (!saved) return res.status(404).json({ error: 'no_state' });
      const st = saved.state || {};
      const list = item.kind === 'entrega' ? st.tasks : st.personalTasks, task = Array.isArray(list) ? list.find(t => t && t.id === id) : null;
      if (!task) return res.status(404).json({ error: 'unknown_task' });
      if (item.kind === 'entrega') task.completed = done; else task.done = done;
      st.fieldTs = st.fieldTs || {};
      st.fieldTs[(item.kind === 'entrega' ? 'tasks/' : 'pt/') + id] = now;
      await saveState(st, now);
      item.done = done;
      await redis(['SET', KEY, JSON.stringify({ ...agenda, updatedAt: now })]);
      return res.status(200).json({ ok: true, id, done });
    }
    res.setHeader('Allow', 'GET, PUT, POST');
    return res.status(405).json({ error: 'method' });
  } catch (e) {
    return res.status(502).json({ error: 'storage_error' });
  }
};
