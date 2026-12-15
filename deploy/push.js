/* Avisos push de Atlas: se activan con el botón de avisos de clase de siempre.
   Con permiso concedido, este dispositivo se suscribe a /api/push y el servidor le avisa aunque Atlas esté cerrado:
   clases (con la antelación configurada), lo de mañana a las 20:00 y los exámenes del día a las 07:30.
   Mientras los push están activos, los avisos dentro de la página se apagan para no llegar dos veces. */
(function () {
  const VAPID = 'BO6kky6fatREh63dxlXTqjcfeSg1mgnjsPODOKa7lMkI4afmiUISvclj6A3KJXmPMR2SFxT9dhNd_quQwjo3VTY';
  const FLAG = 'atlasPush';
  const bytes = s => { const p = '='.repeat((4 - (s.length % 4)) % 4), b = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(b, c => c.charCodeAt(0)); };
  const key = () => (typeof syncKey !== 'undefined' && syncKey ? syncKey : '');
  const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const say = m => { try { toast(m); } catch (e) {} };

  async function save(sub) {
    const r = await fetch('/api/push', { method: 'POST', headers: { 'x-sync-key': key(), 'Content-Type': 'application/json' }, body: JSON.stringify({ subscription: sub.toJSON() }) });
    return r.ok;
  }
  async function subscribe() {
    if (!supported()) { say('Este navegador no admite avisos push. En iPhone, abre Atlas desde la pantalla de inicio.'); return false; }
    if (!key()) { say('Activa la sincronización para recibir avisos con Atlas cerrado'); return false; }
    const reg = await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(VAPID) }));
    if (!(await save(sub))) { say('No se pudieron activar los avisos push'); return false; }
    localStorage.setItem(FLAG, '1');
    fetch('/api/push?prueba=1', { method: 'POST', headers: { 'x-sync-key': key() } }).catch(() => {});
    return true;
  }
  async function unsubscribe() {
    localStorage.removeItem(FLAG);
    try {
      const reg = await navigator.serviceWorker.ready, sub = await reg.pushManager.getSubscription();
      if (!sub) return;
      if (key()) await fetch('/api/push', { method: 'DELETE', headers: { 'x-sync-key': key(), 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) });
      await sub.unsubscribe();
    } catch (e) {}
  }

  // Turning class reminders on also subscribes this device to push.
  if (typeof enableClassNotifications === 'function') {
    const original = enableClassNotifications;
    enableClassNotifications = async function (...args) {
      const r = await original.apply(this, args);
      if (supported() && Notification.permission === 'granted') {
        try { if (await subscribe()) say('Avisos push activados: te llegará uno de prueba'); } catch (e) { say('No se pudieron activar los avisos push'); }
      }
      return r;
    };
  }
  // Turning them off unsubscribes. Runs before the button's own handler, while the old state is still there.
  document.addEventListener('click', e => {
    if (e.target && e.target.closest && e.target.closest('#enableClassNotifications') && state.timetable && state.timetable.notifications && localStorage.getItem(FLAG) === '1') unsubscribe();
  }, true);
  // With push on, the server sends class reminders: the in-page ones would repeat them.
  if (typeof checkClassNotification === 'function') {
    const original = checkClassNotification;
    checkClassNotification = function (...args) { if (localStorage.getItem(FLAG) === '1') return; return original.apply(this, args); };
    try { startClassNotifications(); } catch (e) {}
  }
  // The browser can renew a subscription: keep the server's copy current.
  window.addEventListener('load', () => setTimeout(async () => {
    try {
      if (localStorage.getItem(FLAG) !== '1' || !key() || !supported()) return;
      const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
      if (sub) await save(sub); else localStorage.removeItem(FLAG);
    } catch (e) {}
  }, 4000));
  window.atlasPush = { subscribe, unsubscribe };
})();
