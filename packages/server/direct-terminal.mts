// packages/server/direct-terminal.mts
// 终端直连（docs/direct-terminal.md）在 relay 这一端：给开发机发签名密钥、给浏览器签入场票、记着每条直连订阅，
// 观众离开 / 断线 / 权限没了的时候让开发机把订阅收回（direct_close）。
//
// relay 仍是唯一的权限判断者：票只在 _authorize 放行之后才签（与 open_terminal 同一条规则），
// 订阅在开发机上的寿命由这里控制；开发机只负责验票和推字节。
// 已经切到直连的观众，relay 不再把这个会话的 pty_data 转给他（VISIBILITY.pty_data 问 isDirect）。

import crypto from 'node:crypto';
import { DIRECT_CAPABILITY, TICKET_TTL_MS, newTicketKey, signTicket, isDirectUrl } from '../../lib/direct-ticket.mts';

export const DIRECT_FEATURE = DIRECT_CAPABILITY;
export { RELAY_FEED_CAPABILITY } from '../../lib/direct-ticket.mts';

interface DirectEntry {
  subId: string;
  machineId: string;
  /** 浏览器已经带着这个订阅号发过 open_terminal：输出由开发机直推，relay 不再转 */
  active: boolean;
}

/** relay.js 里浏览器连接对象上与直连有关的那一块（其余字段这里不关心）。 */
export interface DirectBrowser {
  direct?: Map<string, DirectEntry>;
}

type SendToMachine = (machineId: string, msg: object) => boolean;

export class DirectTerminals {
  /** 这个 relay 进程的编号：开发机据此知道 relay 重启过，之前的订阅全部作废 */
  readonly instance: string = crypto.randomUUID();
  readonly #send: SendToMachine;
  readonly #now: () => number;
  readonly #keys = new Map<string, string>();
  readonly #urls = new Map<string, string[]>();

  constructor(send: SendToMachine, now: () => number = Date.now) {
    this.#send = send;
    this.#now = now;
  }

  /** 开发机登记：声明了直连能力且报了合法地址，就发一把新密钥；否则这台机器不走直连。 */
  register(machineId: string, capabilities: readonly string[], direct: unknown): void {
    const urls = (direct && typeof direct === 'object' && Array.isArray((direct as { urls?: unknown }).urls)
      ? (direct as { urls: unknown[] }).urls : []).filter(isDirectUrl).slice(0, 4);
    if (!capabilities.includes(DIRECT_CAPABILITY) || !urls.length) {
      this.unregister(machineId);
      return;
    }
    const key = newTicketKey();
    this.#keys.set(machineId, key);
    this.#urls.set(machineId, urls);
    this.#send(machineId, { type: 'direct_key', key, instance: this.instance });
  }

  unregister(machineId: string): void {
    this.#keys.delete(machineId);
    this.#urls.delete(machineId);
  }

  /** machine_list 里给浏览器看的直连地址；这台机器不走直连时为 null。 */
  urls(machineId: string): string[] | null {
    return this.#urls.get(machineId) ?? null;
  }

  /**
   * 给已经通过鉴权的浏览器签一张票。同一个会话之前签过的（不管用没用上）先收回，一个浏览器一个会话只留一条订阅。
   * @param watchKey relay 观众表的键（session-owners.js 的 key(machineId, sessionId)）
   * @returns null = 这台机器没开直连
   */
  issue(browser: DirectBrowser, machineId: string, sessionId: string, watchKey: string): { subId: string; ticket: string } | null {
    const key = this.#keys.get(machineId);
    if (!key) return null;
    this.release(browser, watchKey);
    const subId = crypto.randomUUID();
    browser.direct ??= new Map();
    browser.direct.set(watchKey, { subId, machineId, active: false });
    return { subId, ticket: signTicket(key, { machineId, sessionId, subId, exp: this.#now() + TICKET_TTL_MS }) };
  }

  /**
   * 浏览器发 open_terminal：带着刚签的订阅号 = 这个会话改走直连；没带（或带错）= 走 relay，之前的直连订阅收回
   * （直连断了，浏览器退回 relay 时就是这样）。
   * @returns 这次打开是不是直连
   */
  open(browser: DirectBrowser, watchKey: string, subId: unknown): boolean {
    const entry = browser.direct?.get(watchKey);
    if (entry && typeof subId === 'string' && entry.subId === subId) {
      entry.active = true;
      return true;
    }
    this.release(browser, watchKey);
    return false;
  }

  /** 这个浏览器的这个会话是不是由开发机直推输出（relay 不再转发 pty_data）。 */
  isDirect(browser: DirectBrowser, watchKey: string): boolean {
    return browser.direct?.get(watchKey)?.active === true;
  }

  /** 观众离开这个会话（关标签、断线、权限没了、切到了 relay）：让开发机收回订阅。 */
  release(browser: DirectBrowser, watchKey: string, code = 'released'): void {
    const entry = browser.direct?.get(watchKey);
    if (!entry) return;
    browser.direct!.delete(watchKey);
    this.#send(entry.machineId, { type: 'direct_close', subId: entry.subId, code });
  }

  /** 浏览器断线 / 被踢（改密码）：它名下的订阅（含签了还没用的）全部收回。 */
  releaseAll(browser: DirectBrowser, code = 'browser_left'): void {
    for (const watchKey of [...(browser.direct?.keys() ?? [])]) this.release(browser, watchKey, code);
  }
}
