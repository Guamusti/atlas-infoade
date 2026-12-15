// Notificaciones push de Atlas (Web Push con VAPID).
//   POST /api/push            {subscription}  guarda la suscripción de este dispositivo (cabecera x-sync-key del dueño)
//   POST /api/push?prueba=1                    manda ya una notificación de prueba (dueño)
//   DELETE /api/push          {endpoint}       borra una suscripción (dueño)
//   GET  /api/push?tick=1&k=<PUSH_CRON_TOKEN>  lo llama un cron cada minuto: manda lo que toque y nada dos veces
// Qué manda (hora de Madrid):
//   - Cada clase del horario, state.timetable.reminderMinutes antes (20 por defecto), dentro del periodo lectivo.
//   - A las 20:00, lo de mañana: exámenes, entregas y tareas personales con fecha.
//   - A las 07:30, los exámenes de hoy.
const webpush = require('web-push');
const { makeAtlas } = require('./mcp.js');

const TZ = 'Europe/Madrid', SUBS = 'atlas:push:subs', EVENING = 20 * 60, MORNING = 7 * 60 + 30, WINDOW = 120;
const DAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

// Local date, weekday (1 = lunes … 7 = domingo) and minute of the day in Madrid.
function madrid(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(now).map(x => [x.type, x.value]));
  const date = `${p.year}-${p.month}-${p.day}`, wd = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[p.weekday];
  return { date, wd, min: Number(p.hour) * 60 + Number(p.minute) };
}
const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const toMin = hhmm => { const [h, m] = String(hhmm || '').split(':').map(Number); return h * 60 + m; };

// Everything due at this minute, each with a unique id so it is sent once.
function due(st, model, now = new Date()) {
  const A = makeAtlas(st, model), t = madrid(now), out = [], tt = st.timetable || {}, terms = tt.terms || {};
  const inTerm = (q, d) => terms[q] && d >= terms[q].start && d <= terms[q].end;
  const q = tt.autoQuarter === false ? Number(tt.quarter) || 1 : [1, 2].find(k => inTerm(k, t.date)) || Number(tt.quarter) || 1;
  const lead = Number(tt.reminderMinutes) || 20, schedule = (model.classSchedule || {})[q] || [];
  const name = sid => (A.subjects.find(s => s.id === sid) || {}).short || sid;
  // Classes: from `lead` minutes before the start until the start.
  if (inTerm(q, t.date)) for (const c of schedule) {
    if (Number(c.day) !== t.wd) continue;
    const left = toMin(c.start) - t.min;
    if (left > 0 && left <= lead) out.push({ id: `clase:${t.date}:${c.sid}:${c.start}`, title: `${name(c.sid)} · ${c.type || 'Clase'} en ${left} min`, body: `${c.start}–${c.end} · Aula ${c.room}${c.faculty ? ' · ' + c.faculty : ''}`, tag: `clase-${c.sid}` });
  }
  // Exams, deliveries and personal tasks on a day.
  const conv = A.conv();
  const onDay = d => {
    const exams = [], tasks = [];
    for (const s of A.subjects) A.cfg(s.id, conv).exams.forEach((e, i) => { if (A.date(s.id, conv, i) === d && A.grade(s.id, conv, i) === null) exams.push(`${s.short} · ${e.name}`); });
    for (const x of st.tasks || []) if (!x.completed && x.due === d) tasks.push(`${name(x.subjectId)} · ${x.title}`);
    for (const x of st.personalTasks || []) if (!x.done && x.date === d) tasks.push(`${x.title}${x.time ? ' a las ' + x.time : ''}`);
    return { exams, tasks };
  };
  if (t.min >= EVENING && t.min < EVENING + WINDOW) {
    const tomorrow = addDays(t.date, 1), { exams, tasks } = onDay(tomorrow);
    if (exams.length || tasks.length) out.push({ id: `tarde:${t.date}`, title: exams.length ? `Mañana: ${exams.length === 1 ? 'examen de ' + exams[0].split(' · ')[0] : exams.length + ' exámenes'}` : `Mañana (${DAYS[new Date(tomorrow + 'T12:00:00Z').getUTCDay()]})`, body: [...exams.map(x => 'Examen · ' + x), ...tasks].join('\n'), tag: 'manana' });
  }
  if (t.min >= MORNING && t.min < MORNING + WINDOW) {
    const { exams } = onDay(t.date);
    if (exams.length) out.push({ id: `hoy:${t.date}`, title: exams.length === 1 ? `Hoy tienes examen de ${exams[0].split(' · ')[0]}` : `Hoy tienes ${exams.length} exámenes`, body: exams.join('\n') + '\n¡Suerte!', tag: 'hoy' });
  }
  return out;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL, token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  const owner = process.env.AGENDA_OWNER_KEY, pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
  if (!url || !token || !owner || !pub || !priv) return res.status(503).json({ error: 'push_not_configured' });
  const redis = async command => { const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(command) }); if (!r.ok) throw new Error(`redis_${r.status}`); return (await r.json()).result; };
  webpush.setVapidDetails('https://atlas-infoade-03.vercel.app', pub, priv);
  const send = async payload => {
    const subs = (await redis(['HVALS', SUBS])) || [];
    let sent = 0;
    for (const raw of subs) {
      const sub = JSON.parse(raw);
      try { await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 3600, urgency: 'high' }); sent++; }
      catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await redis(['HDEL', SUBS, sub.endpoint]); }
    }
    return sent;
  };
  const body = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body || '{}'); } catch (e) { return {}; } })() : req.body || {};

  try {
    if (req.method === 'GET' && req.query?.tick) {
      // A tick only sends what is due now and never twice, so it needs no secret: anyone can call it (GitHub Actions does).
      // A wrong token still fails, and the tick runs at most once a minute.
      const cron = process.env.PUSH_CRON_TOKEN;
      if (req.query.k && req.query.k !== cron) return res.status(404).json({ error: 'not_found' });
      const minute = new Date().toISOString().slice(0, 16);
      if ((await redis(['SET', `atlas:push:tick:${minute}`, '1', 'NX', 'EX', '120'])) !== 'OK') return res.status(200).json({ ok: true, skipped: 'already_ran_this_minute' });
      const [raw, modelRaw] = await Promise.all([redis(['GET', `atlas:state:${owner}`]), redis(['GET', 'atlas:model'])]);
      if (!raw || !modelRaw) return res.status(200).json({ ok: true, sent: 0, note: 'no_state' });
      const items = due(JSON.parse(raw).state || {}, JSON.parse(modelRaw));
      let sent = 0;
      for (const it of items) {
        const fresh = await redis(['SET', `atlas:push:sent:${it.id}`, '1', 'NX', 'EX', '172800']);
        if (fresh === 'OK') sent += await send({ title: it.title, body: it.body, tag: it.tag, url: '/' });
      }
      return res.status(200).json({ ok: true, due: items.length, sent });
    }
    if (String(req.headers['x-sync-key'] || '') !== owner) return res.status(403).json({ error: 'not_owner' });
    if (req.method === 'POST' && req.query?.prueba) {
      const sent = await send({ title: 'Atlas', body: 'Las notificaciones funcionan. Te avisaré de clases, exámenes y entregas.', tag: 'prueba', url: '/' });
      return res.status(200).json({ ok: true, sent });
    }
    if (req.method === 'POST') {
      const sub = body.subscription;
      if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) return res.status(400).json({ error: 'bad_subscription' });
      await redis(['HSET', SUBS, sub.endpoint, JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } })]);
      return res.status(200).json({ ok: true });
    }
    if (req.method === 'DELETE') { if (body.endpoint) await redis(['HDEL', SUBS, String(body.endpoint)]); return res.status(200).json({ ok: true }); }
    res.setHeader('Allow', 'GET, POST, DELETE');
    return res.status(405).json({ error: 'method' });
  } catch (e) {
    return res.status(502).json({ error: 'push_error' });
  }
};
module.exports.due = due;
