// 在 jsdom 的 window 上装一座桥，另一头是 StandInApp（packages/mobile-contract/stand-in-app.mts）。应答和真 app 一样晚一拍到。
import { setNativeApp } from '../../src/native/app';
import { IOS_EVENT } from '../../src/native/host';
import { startNative } from '../../src/native/start';
import { StandInApp } from '../../../../mobile-contract/stand-in-app.mts';

export { StandInApp };

export function installBridge(app: StandInApp) {
  const reply = (text: string) => Promise.resolve().then(() => app.answer(text));
  if (app.platform === 'ios') {
    window.webkit = { messageHandlers: { hareNative: { postMessage: reply } } };
  } else {
    window.hareNative = { onmessage: null, postMessage(text) { void reply(text).then(data => this.onmessage!({ data })); } };
  }
  return {
    /** app 主动发来的事件 */
    emit(text: string) {
      if (app.platform === 'ios') window.dispatchEvent(new CustomEvent(IOS_EVENT, { detail: text }));
      else window.hareNative!.onmessage!({ data: text });
    },
    remove() {
      setNativeApp(null);
      delete window.webkit;
      delete window.hareNative;
    },
  };
}

/** 握完手，页面这边已经接好 */
export async function openInApp(app: StandInApp) {
  const bridge = installBridge(app);
  const failure = await startNative();
  if (failure) throw new Error('the stand-in app did not answer');
  return bridge;
}

/** relay 签的登录票的形状（packages/server/auth.js 的 signToken）；签名由 relay 核对，这里用不到 */
export function ticketFor(username: string, mark = '1') {
  const part = (value: object) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
    .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ username, mark })}.sig`;
}

