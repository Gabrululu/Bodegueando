// Service worker de Bodegueando. A propósito no guarda la app en caché: los saldos, el fiado y
// los pagos tienen que leerse siempre en vivo, y una versión vieja de la app en caché podría
// firmar transacciones con lógica desactualizada. Hace dos cosas:
// - si se abre una página sin internet, muestra /offline.html en vez del error del navegador;
// - muestra las notificaciones push (lib/push.ts) y, al tocarlas, abre la página que indican.
const CACHE = "bodegueando-offline-v1";
const OFFLINE_URL = "/offline.html";
const OFFLINE_ASSETS = [OFFLINE_URL, "/icons/icon-192.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(OFFLINE_ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(() => caches.match(OFFLINE_URL)));
    return;
  }
  // Lo que usa la página sin conexión; todo lo demás va directo a la red, sin pasar por acá.
  const url = new URL(request.url);
  if (request.method === "GET" && url.origin === self.location.origin && OFFLINE_ASSETS.includes(url.pathname)) {
    event.respondWith(fetch(request).catch(() => caches.match(request)));
  }
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : "" };
  }
  const title = payload.title || "Bodegueando";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: payload.body || "",
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      tag: payload.tag,
      lang: "es",
      // Solo rutas propias: una notificación nunca abre otro sitio.
      data: { url: typeof payload.url === "string" && payload.url.startsWith("/") ? payload.url : "/app" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/app", self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      // Si la app ya está abierta, se reutiliza esa ventana en vez de abrir otra.
      const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
      // navigate() falla si esa ventana no la controla este service worker (p. ej. se abrió antes
      // de instalarlo): en ese caso se abre una nueva para que tocar la notificación nunca quede en nada.
      if (open) {
        return open
          .navigate(target)
          .then((client) => (client || open).focus())
          .catch(() => self.clients.openWindow(target));
      }
      return self.clients.openWindow(target);
    }),
  );
});
