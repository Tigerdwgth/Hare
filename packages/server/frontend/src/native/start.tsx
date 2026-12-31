// app 里才下载的那一块：握手，再把页面与桥接起来。main.jsx 等它完成才渲染。
import type { ReactElement } from 'react';
import { closeTop, depth, subscribe } from '../back-stack';
import { getLocale, subscribeLocale } from '../i18n';
import type { TicketStore } from '../session-ticket';
import { setNativeApp } from './app';
import { AppLayer } from './AppLayer';
import { BridgeFailure } from './BridgeFailure';
import { applyEdges } from './edges';
import { BRIDGE_VERSION, connectHost, type PageMessage, type PageToApp, type Request } from './host';
import { savePower } from './power';
import { offerShare } from './share';
import { createAppTickets } from './ticket';

/** app 这么久没应答 hello，就停在出错页上 */
export const HANDSHAKE_TIMEOUT_MS = 3000;

/** relay 的 whoami；serverId、entries 旧 relay 不带 */
interface Whoami { username: string; features?: string[]; serverId?: string; entries?: string[] }

export type Tell = <M extends PageMessage>(type: M, payload: PageToApp[M]['payload']) => void;

/** 页面其余部分看到的 app */
export interface NativeApp {
  platform: PageToApp['hello']['result']['platform'];
  tickets: TicketStore;
  /** 与 navigator.clipboard 同一个形状。app 没报会处理的那一半是浏览器自己的，http 页面上没有 */
  clipboard: Partial<Pick<Clipboard, 'readText' | 'writeText'>>;
  /** app 在 hello 里报了会处理这条消息 */
  can(message: PageMessage): boolean;
  request: Request;
  /** 告诉 app 一件事，不等结果。早一点的 app 会答「不认识」，页面照常用 */
  tell: Tell;
  /** relay 认出了登录的人（whoami） */
  signedIn(whoami: Whoami): void;
  /** 切到后台一阵之后断开 relay 连接，回来马上连。返回停止照看的函数 */
  savePower: typeof savePower;
  /** 挂在主界面里：报告正在看哪个会话，接收分享进来的内容 */
  Layer: typeof AppLayer;
  /** 顶栏、状态栏的颜色跟着页面走 */
  appearance(dark: boolean, background: string): void;
}

function wireBack(tell: Tell) {
  let told: number | undefined;
  let waiting = false;
  const report = () => {
    waiting = false;
    if (depth() === told) return;
    told = depth();
    tell('back.state', { depth: told });
  };
  // 换一层是先撤后登记，同一轮里的几次变化只报最后的结果
  const later = () => {
    if (waiting) return;
    waiting = true;
    queueMicrotask(report);
  };
  subscribe(later);
  report();   // 重新加载之后，app 那边还是上一页的层数
}

function wireAppearance(tell: Tell): NativeApp['appearance'] {
  let shown: { dark: boolean; background: string } | undefined;
  const report = () => {
    if (shown) tell('appearance', { theme: shown.dark ? 'dark' : 'light', language: getLocale(), background: shown.background });
  };
  subscribeLocale(report);
  return (dark, background) => {
    shown = { dark, background };
    report();
  };
}

/** @returns 要显示的出错页；握手成功是 null，页面照常渲染 */
export async function startNative(): Promise<ReactElement | null> {
  const request = connectHost({
    back: () => { closeTop(); },
    // 换网：与浏览器自己的 online 事件同一个意思，relay-reconnect.ts 会探一次连接
    network: () => { window.dispatchEvent(new Event('online')); },
    share: offerShare,
    edges: applyEdges,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let app: PageToApp['hello']['result'];
  try {
    app = await Promise.race([
      request('hello', { api: BRIDGE_VERSION, capabilities: ['back', 'network', 'share', 'edges'] }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), HANDSHAKE_TIMEOUT_MS); }),
    ]);
  } catch (error) {
    return <BridgeFailure reason={(error as Error).message} />;
  } finally {
    clearTimeout(timer);
  }
  const tell: Tell = (type, payload) => {
    request(type, payload).catch((error: Error) => console.warn(`[app] ${type}: ${error.message}`));
  };
  const can: NativeApp['can'] = message => app.capabilities.includes(message);
  const browser: Clipboard | undefined = navigator.clipboard;
  setNativeApp({
    platform: app.platform,
    tickets: createAppTickets(request, app.ticket),
    clipboard: {
      // 不能先问 app、被拒了再用浏览器的：那时已经不在点按的调用栈里，浏览器不让复制（clipboard.js）
      writeText: can('clipboard.write') ? async text => { await request('clipboard.write', { text }); } : browser?.writeText.bind(browser),
      readText: can('clipboard.read') ? async () => (await request('clipboard.read', {})).text : browser?.readText.bind(browser),
    },
    can,
    request,
    tell,
    // 没有编号的旧 relay 不报：app 靠编号把几个入口认成同一台服务器，不能拿空的凑
    signedIn({ serverId, username, features = [], entries = [] }) {
      if (serverId) tell('server.info', { serverId, username, features, entries });
    },
    savePower,
    Layer: AppLayer,
    appearance: wireAppearance(tell),
  });
  wireBack(tell);
  return null;
}
