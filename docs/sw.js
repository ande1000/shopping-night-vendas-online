// Service Worker - Shopping Night
// Recebe as notificações push e mostra o aviso mesmo com o site (ou painel) fechado.
// O som do aviso é o som de notificação do próprio aparelho.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { corpo: e.data ? e.data.text() : '' }; }

  e.waitUntil((async () => {
    // Se a pessoa está olhando o site agora, a própria página já toca o som: não repete o aviso.
    const janelas = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (janelas.some((c) => c.visibilityState === 'visible' && c.focused)) return;

    await self.registration.showNotification(d.titulo || 'Shopping Night', {
      body: d.corpo || '',
      icon: d.icone,
      badge: d.icone,
      tag: d.tag || 'shopping-night',
      renotify: true,          // toca o som de novo mesmo se já houver um aviso com a mesma etiqueta
      silent: false,
      vibrate: [200, 100, 200],
      data: { url: d.url || '/' }
    });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const alvo = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin).href;
  e.waitUntil((async () => {
    const janelas = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of janelas) {
      if (c.url.startsWith(self.location.origin) && 'focus' in c) {
        await c.focus();
        c.postMessage({ tipo: 'abrir', url: alvo });
        return;
      }
    }
    await self.clients.openWindow(alvo);
  })());
});
