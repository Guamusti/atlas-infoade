// Agenda pública de solo lectura para widgets (exámenes, entregas y tareas personales con fecha).
// PUT: lo envía Atlas tras sincronizar, solo desde el dispositivo cuyo hash coincide con AGENDA_OWNER_KEY.
// GET /api/semana (o /api/agenda?dias=N): devuelve lo de hoy a hoy+N-1 (N=7 por defecto), sin clave.
// POST {id, done}: marca o desmarca una tarea de la agenda publicada, sin clave (cualquiera con la URL y el id puede hacerlo).
const KEY = 'atlas:agenda:public';
const MAX_BYTES = 200 * 1024;
const TZ = 'Europe/Madrid';

const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const isDate = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const todayISO = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const addDays = (iso, n) => {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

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

  try {
    if (req.method === 'GET') {
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=5');
      const dias = Math.min(31, Math.max(1, parseInt(req.query?.dias, 10) || 7));
      const desde = todayISO(), hasta = addDays(desde, dias - 1);
      const raw = await redis(['GET', KEY]);
      const saved = raw ? JSON.parse(raw) : { updatedAt: null, items: [] };
      const items = (saved.items || []).filter(i => i.date >= desde && i.date <= hasta);
      return res.status(200).json({ desde, hasta, actualizado: saved.updatedAt, items });
    }
    if (req.method === 'PUT') {
      res.setHeader('Cache-Control', 'no-store');
      const owner = process.env.AGENDA_OWNER_KEY;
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
        color: /^#[0-9a-fA-F]{6}$/.test(i.color || '') ? i.color : '',
        sid: str(i.sid, 40),
        id: str(i.id, 64),
        done: !!i.done,
      }));
      const payload = JSON.stringify({ updatedAt: new Date().toISOString(), items });
      if (Buffer.byteLength(payload) > MAX_BYTES) return res.status(413).json({ error: 'too_large' });
      await redis(['SET', KEY, payload]);
      return res.status(200).json({ ok: true, count: items.length });
    }
    if (req.method === 'POST') {
      // Marcar o desmarcar una tarea desde el widget. Solo vale para tareas que ya están en la agenda publicada.
      res.setHeader('Cache-Control', 'no-store');
      const owner = process.env.AGENDA_OWNER_KEY;
      if (!owner) return res.status(503).json({ error: 'owner_not_configured' });
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
      const id = str(body.id, 64), done = !!body.done;
      if (!id) return res.status(400).json({ error: 'bad_body' });
      const agendaRaw = await redis(['GET', KEY]);
      const agenda = agendaRaw ? JSON.parse(agendaRaw) : { items: [] };
      const item = (agenda.items || []).find(i => i.id === id && (i.kind === 'entrega' || i.kind === 'personal'));
      if (!item) return res.status(404).json({ error: 'unknown_task' });
      const stateKey = `atlas:state:${owner}`, raw = await redis(['GET', stateKey]);
      if (raw == null) return res.status(404).json({ error: 'no_state' });
      const saved = JSON.parse(raw), st = saved.state || {}, now = new Date().toISOString();
      const list = item.kind === 'entrega' ? st.tasks : st.personalTasks, task = Array.isArray(list) ? list.find(t => t && t.id === id) : null;
      if (!task) return res.status(404).json({ error: 'unknown_task' });
      if (item.kind === 'entrega') task.completed = done; else task.done = done;
      st.fieldTs = st.fieldTs || {};
      st.fieldTs[(item.kind === 'entrega' ? 'tasks/' : 'pt/') + id] = now;
      st.updatedAt = now;
      await redis(['SET', stateKey, JSON.stringify({ state: st, updatedAt: now })]);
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
