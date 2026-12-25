// packages/server/open-pages.mts
// 告诉菜单栏状态灯（packages/menubar-macos）：你现在从哪些网址开着 Hare 页面。
//
// 同一个服务器有好几个入口（docs/multi-relay.md），每个入口是不同的网址，配置里也列不全（http 会跳到 https，还有本机转发的端口）。
// 页面自己知道：浏览器建 WebSocket 时带着 Origin，转发的入口原样传过来（lib/http-proxy.mts）。
// 握手时带 capability=own-pages/1 的连接收到 { type: 'open_pages', origins }：同一个用户现在连着的页面的网址，去重，最近连上的在前。
// 连上时发一份，之后变了才再发。别人的网址不会发给他。
export const OWN_PAGES_CAPABILITY = 'own-pages/1';
export const MAX_ORIGINS = 16;
/** 变化攒多久再发：页面重连、换主时一批连接断开又连上，只发最后的结果 */
const SETTLE_MS = 500;
const MAX_ORIGIN_LENGTH = 300;

/** 浏览器握手带的 Origin → 网址来源（scheme://主机[:端口]）；不是网页（没带、null、别的协议）返回 null。 */
export function pageOrigin(header: string | undefined): string | null {
  if (!header || header.length > MAX_ORIGIN_LENGTH) return null;
  const url = URL.parse(header);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.href !== `${url.origin}/`) return null;
  return url.origin;
}

export interface PageConnection {
  user: { username: string };
  capabilities: string[];
  pageOrigin: string | null;
  /** 上次发给这条连接的内容；要了这项功能的连接才有 */
  sentPages?: string;
}

export class OpenPages<C extends PageConnection> {
  /** 按连上的先后（relay.browsers 是 Map，新连接总在最后） */
  readonly #connections: () => Iterable<C>;
  readonly #send: (to: C, message: { type: 'open_pages'; origins: string[] }) => void;
  readonly #pending = new Map<string, NodeJS.Timeout>();

  constructor(connections: () => Iterable<C>, send: (to: C, message: { type: 'open_pages'; origins: string[] }) => void) {
    this.#connections = connections;
    this.#send = send;
  }

  #origins(username: string): string[] {
    const origins: string[] = [];
    for (const c of this.#connections()) if (c.user.username === username && c.pageOrigin) origins.push(c.pageOrigin);
    return [...new Set(origins.reverse())].slice(0, MAX_ORIGINS);
  }

  /** 新连接：要这项功能的当场收到一份；它自己是页面时，通知同一个用户的其他连接。 */
  connected(connection: C): void {
    if (connection.capabilities.includes(OWN_PAGES_CAPABILITY)) this.#update(connection, this.#origins(connection.user.username));
    this.#changed(connection);
  }

  disconnected(connection: C): void {
    this.#changed(connection);
  }

  #changed({ pageOrigin: origin, user: { username } }: C): void {
    if (!origin || this.#pending.has(username)) return;
    this.#pending.set(username, setTimeout(() => {
      this.#pending.delete(username);
      const origins = this.#origins(username);
      for (const c of this.#connections()) {
        if (c.user.username === username && c.sentPages !== undefined) this.#update(c, origins);
      }
    }, SETTLE_MS).unref());
  }

  #update(connection: C, origins: string[]): void {
    const next = JSON.stringify(origins);
    if (connection.sentPages === next) return;
    connection.sentPages = next;
    this.#send(connection, { type: 'open_pages', origins });
  }
}
