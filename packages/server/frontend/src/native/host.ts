// 页面与原生 app 之间的桥。消息、字段和样例见 packages/mobile-contract/bridge-v1.json，两端的约定见 docs/mobile-apps.md 第 3 节。
//
// 请求、应答、事件都是 JSON 文本：
//  · Android：注入对象 hareNative。请求经 postMessage 发出，应答和事件都从 onmessage 来，应答按 id 配对；
//  · iOS：messageHandlers.hareNative.postMessage 返回 Promise，应答从那里来；事件由 app 在 window 上派发 hare-native，detail 是 JSON 文本。

import { readySound } from '../sound';

export const BRIDGE_VERSION = 1;
/** app 发给页面的事件，在 iOS 上是 window 上的这个事件 */
export const IOS_EVENT = 'hare-native';

export type Ticket = { token: string; username: string };
export type SessionRef = { machineId: string; sessionId: string };
export type ShareItem = { kind: 'text' | 'file'; name: string; mime: string; size: number; text?: string };
/** 页面铺到屏幕边缘时，四边各要避开多少；hole 是顶边上的摄像头。都是 CSS 像素，从窗口左上角量 */
export type Edges = { top: number; right: number; bottom: number; left: number; hole?: { left: number; right: number } };
type Empty = Record<never, never>;

export type PageToApp = {
  hello: {
    payload: { api: number; capabilities: string[] };
    result: { api: number; platform: 'android' | 'ios'; appVersion: string; capabilities: string[]; ticket: Ticket | null };
  };
  'ticket.set': { payload: Ticket; result: null };
  'ticket.clear': { payload: { token: string }; result: null };
  'server.info': { payload: { serverId: string; username: string; features: string[]; entries: string[] }; result: null };
  appearance: { payload: { theme: 'light' | 'dark'; language: 'zh-CN' | 'en'; background: string }; result: null };
  'clipboard.write': { payload: { text: string }; result: null };
  'clipboard.read': { payload: Empty; result: { text: string } };
  'back.state': { payload: { depth: number }; result: null };
  'session.visible': { payload: SessionRef | null; result: null };
  'servers.open': { payload: Empty; result: null };
  'notifications.open': { payload: Empty; result: null };
  /** 从 offset 起读第 index 项的一段；下一次的 offset 加上解码后的字节数 */
  'share.read': { payload: { id: string; index: number; offset: number }; result: { base64: string; done: boolean } };
  'share.done': { payload: { id: string }; result: null };
};
export type PageMessage = keyof PageToApp;

export type AppToPage = {
  back: Empty;
  network: Empty;
  edges: Edges;
  share: { id: string; items: ShareItem[] };
};
export type AppEventHandlers = { [E in keyof AppToPage]: (payload: AppToPage[E]) => void };

type Reply = { v: number; id: string; ok: true; result: unknown } | { v: number; id: string; ok: false; error: { code: string } };
type AppEvent = { v: number; type: string; payload: unknown };

interface AndroidBridge { postMessage(text: string): void; onmessage: ((event: { data: string }) => void) | null }
interface IosBridge { postMessage(text: string): Promise<string> }
declare global {
  interface Window {
    hareNative?: AndroidBridge;
    webkit?: { messageHandlers?: { hareNative?: IosBridge } };
  }
}

/** app 没有照办：不认识这条消息（unsupported）、参数不对（invalid）、不许（forbidden） */
export class BridgeError extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.name = 'BridgeError';
    this.code = code;
  }
}

export type Request = <M extends PageMessage>(type: M, payload: PageToApp[M]['payload']) => Promise<PageToApp[M]['result']>;

/**
 * 接上 window 上的桥，返回发请求的函数。事件从这一刻起就会来，所以处理函数先给好。
 * 应答没有时限：剪贴板这类请求可能在等用户点系统的确认框。
 */
export function connectHost(handlers: AppEventHandlers): Request {
  let sent = 0;
  const waiting = new Map<string, (reply: Reply) => void>();

  function hear(event: AppEvent) {
    // 比这一版页面新的 app 会发不认识的事件
    if (Object.hasOwn(handlers, event.type)) handlers[event.type as 'back'](event.payload as Empty);
  }

  let post: (text: string, id: string) => Promise<Reply>;
  const ios = window.webkit?.messageHandlers?.hareNative;
  if (ios) {
    // The app runs this to send an event, so WebKit counts it as a gesture: a sound due later needs no other one
    window.addEventListener(IOS_EVENT, event => { readySound(); hear(JSON.parse((event as CustomEvent<string>).detail)); });
    post = async text => JSON.parse(await ios.postMessage(text));
  } else {
    const android = window.hareNative!;
    android.onmessage = ({ data }) => {
      const message = JSON.parse(data) as Reply | AppEvent;
      if (!('id' in message)) { hear(message); return; }
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    };
    post = (text, id) => new Promise(resolve => {
      waiting.set(id, resolve);
      android.postMessage(text);
    });
  }

  return async (type, payload) => {
    const id = String(++sent);
    const reply = await post(JSON.stringify({ v: BRIDGE_VERSION, id, type, payload }), id);
    if (!reply.ok) throw new BridgeError(reply.error.code);
    return reply.result as never;
  };
}
