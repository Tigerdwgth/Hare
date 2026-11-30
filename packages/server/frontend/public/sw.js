// Hare 的 Service Worker：只做一件事 —— 收 Web Push、弹系统通知、点通知打开那个会话
// （docs/notifications.md）。不缓存任何页面资源（入口页一律 no-cache，见 static-assets.js）。
//
// 推送内容（服务端 notify-delivery.js）：{ title, body, kind, tag, url }，tag = machineId::sessionId，
// 同一会话的新通知替换旧的；url = 订阅时的入口 + ?open=machineId::sessionId（deep-link.js 的格式）。

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  const data = event.data ? event.data.json() : {};
  event.waitUntil(self.registration.showNotification(data.title || 'Hare', {
    body: data.body || '',
    tag: data.tag || 'hare',
    renotify: true,
    icon: '/apple-touch-icon.png',
    data: { url: data.url || '/m' },
  }));
});

// 点通知：已经开着同一个入口（/m 或 /）的页面 → 切过去，让它按深链接打开会话（页面在 notify-client.js 里接这条消息）；
// 没开着 → 新开一个带 ?open= 的页面。
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || '/m', self.location.origin);
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const same = wins.find(c => new URL(c.url).pathname === url.pathname);
    if (same) {
      await same.focus();
      same.postMessage({ type: 'hare-open', search: url.search });
      return;
    }
    await self.clients.openWindow(url.toString());
  })());
});
