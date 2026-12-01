// 通知设置的浏览器一端（docs/notifications.md）：设置接口 /api/notify*，以及这台设备的 Web Push 订阅。
//
// Web Push 的硬性前提（浏览器规定，不是我们定的）：
//  · 页面必须是安全上下文 —— https（或 localhost）。用内网 IP 的 http 地址（如 http://192.0.2.10:3000）打开的页面拿不到推送；
//  · iPhone / iPad（iOS 16.4+）：只有「添加到主屏幕」后从主屏幕图标打开的页面才有推送（manifest display=standalone）；
//  · 请求通知权限必须在用户点按钮的那一下里发起。

import { t } from './i18n';
import { describeServerMessage } from './i18n/server-errors';

/** 开不了推送的原因 → 说明文字。取值的那一刻按当前界面语言取词（显示它的组件要订阅语言）。 */
export const PUSH_UNSUPPORTED = Object.freeze({
  get insecure() { return t('notify.pushInsecure'); },
  get iosBrowser() { return t('notify.pushIosBrowser'); },
  get noApi() { return t('notify.pushNoApi'); },
});

/** 这台设备能不能开推送；不能的话给原因（PUSH_UNSUPPORTED 的键）。 */
export function pushSupport(win = window) {
  if (!win.isSecureContext) return { ok: false, reason: 'insecure' };
  const nav = win.navigator;
  const ios = /iP(hone|ad|od)/.test(nav.userAgent) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
  const standalone = nav.standalone === true || win.matchMedia?.('(display-mode: standalone)').matches;
  if (!('serviceWorker' in nav) || !('PushManager' in win)) return { ok: false, reason: ios && !standalone ? 'iosBrowser' : 'noApi' };
  return { ok: true };
}

/** VAPID 公钥（base64url）→ PushManager.subscribe 要的字节。 */
export function vapidKeyBytes(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64url.length % 4)) % 4);
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}

/** 点通知要打开的入口：手机版页面订阅的回 /m，桌面版回 /。 */
export function pushBase(loc = window.location) {
  return `${loc.origin}${loc.pathname.startsWith('/m') ? '/m' : '/'}`;
}

async function api(token, method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(describeServerMessage(data, t('notify.requestFailedHttp', { status: res.status })));
  return data;
}

export const notifyApi = {
  get: (token) => api(token, 'GET', '/api/notify'),
  setKinds: (token, kinds) => api(token, 'PUT', '/api/notify/kinds', { kinds }),
  setFeishu: (token, cfg) => api(token, 'PUT', '/api/notify/feishu', cfg),
  clearFeishu: (token) => api(token, 'DELETE', '/api/notify/feishu'),
  addDevice: (token, body) => api(token, 'POST', '/api/notify/devices', body),
  removeDevice: (token, endpoint) => api(token, 'DELETE', '/api/notify/devices', { endpoint }),
  test: (token, channel, endpoint) => api(token, 'POST', '/api/notify/test', { channel, ...(endpoint ? { endpoint } : {}) }),
};

/** 这台设备现有的推送订阅（没注册过 Service Worker / 没订阅 → null）。 */
export async function currentSubscription() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  const reg = await navigator.serviceWorker.getRegistration('/');
  return (await reg?.pushManager.getSubscription()) || null;
}

/** 开推送：要权限 → 注册 Service Worker → 订阅 → 报给服务端。必须在点击事件里调用。 */
export async function enablePush(token, vapidPublicKey) {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error(t(permission === 'denied' ? 'notify.permissionDenied' : 'notify.permissionNotGranted'));
  await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription()
    || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapidKeyBytes(vapidPublicKey) });
  return notifyApi.addDevice(token, { subscription: sub.toJSON(), base: pushBase(), ua: navigator.userAgent });
}

/** 关推送：退订并从服务端删掉这台设备。 */
export async function disablePush(token) {
  const sub = await currentSubscription();
  if (!sub) return;
  const [settings] = await Promise.all([notifyApi.removeDevice(token, sub.endpoint), sub.unsubscribe()]);
  return settings;
}
