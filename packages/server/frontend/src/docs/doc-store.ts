import type { createDocClient } from './doc-client';

// 读过的文档留在浏览器里：再打开、退回、切回来时先显示手里这份，同时问开发机变了没有（带 knownMtime，没变只回一句话）。
// 按登录的这次页面（client.owner）分开放：重连换了客户端还在，退出登录就没了。

export type DocClient = ReturnType<typeof createDocClient>;
export interface ReadDoc {
  /** 什么时候从开发机确认过（performance.now） */
  at: number; content: string; mtime: number;
  /** 旧版 daemon 不报 */
  realPath?: string; projectRoot?: string }
interface Asset { url: string; mtime: number }
interface ReadOptions {
  sessionId?: string; includeProjectRoot?: boolean;
  /** 不带修改时间，整份重读 */
  fresh?: boolean;
  /** 正开着的那份：太大、没留在 docs 里的也只问变没变 */
  held?: ReadDoc | null;
}
interface GrantOptions { path: string; cwd?: string; sessionId?: string; annotated?: boolean; /** Every page reports to the panel (annotation-bridge.mts); links between pages stay in the frame */ bridged?: boolean }
export interface Grant { token: string; url: string; base: string; root: string; rel: string; expiresAt: number }

/** 按总字符数封顶，超了先丢最久没用的。 */
class Shelf<T> {
  #kept = new Map<string, { value: T; size: number }>();
  #size = 0;
  #limit: number;
  constructor(limit: number) { this.#limit = limit; }
  get(key: string): T | undefined {
    const entry = this.#kept.get(key);
    if (!entry) return undefined;
    this.#kept.delete(key);
    this.#kept.set(key, entry);
    return entry.value;
  }
  set(key: string, value: T, size: number) {
    this.delete(key);
    if (size > this.#limit) return;
    this.#kept.set(key, { value, size });
    this.#size += size;
    for (const [old, entry] of this.#kept) {
      if (this.#size <= this.#limit) break;
      this.#size -= entry.size;
      this.#kept.delete(old);
    }
  }
  delete(key: string) {
    this.#size -= this.#kept.get(key)?.size ?? 0;
    this.#kept.delete(key);
  }
}

interface Store { docs: Shelf<ReadDoc>; assets: Shelf<Asset>; lists: Map<string, object> }
const stores = new WeakMap<object, Store>();
function storeOf(client: DocClient): Store {
  let store = stores.get(client.owner);
  if (!store) stores.set(client.owner, store = { docs: new Shelf(8_000_000), assets: new Shelf(24_000_000), lists: new Map() });
  return store;
}
/** 正在路上的请求：预读和真正打开同一篇时合用一个。 */
const inFlight = new WeakMap<object, Map<string, Promise<unknown>>>();
function share<T>(client: DocClient, key: string, start: () => Promise<T>): Promise<T> {
  let running = inFlight.get(client);
  if (!running) inFlight.set(client, running = new Map());
  const existing = running.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const request = start().finally(() => running.delete(key));
  running.set(key, request);
  return request;
}

const keyOf = (machineId: string, path: string) => `${machineId}\0${path}`;

/** 开发机 / relay 明确回了「不行」（没权限、文件没了……），不是连接断了、机器不在线这类等等就好的。 */
export const isRefusal = (error: Error & { code?: string }) => 'code' in error && error.code !== 'machine_unavailable';

/** 刚读到的（多半是点下去时预读的那次）不用马上再核对一遍。 */
const JUST_READ_MS = 2000;
export const justRead = (doc: ReadDoc) => performance.now() - doc.at < JUST_READ_MS;

/** 手里那份（可能已经旧了）；没读过为 undefined。 */
export const peekDoc = (client: DocClient, machineId: string, path: string) => storeOf(client).docs.get(keyOf(machineId, path));

export function readDoc(client: DocClient, machineId: string, path: string, { sessionId, includeProjectRoot, fresh, held }: ReadOptions = {}): Promise<ReadDoc> {
  const key = keyOf(machineId, path), { docs } = storeOf(client);
  return share(client, JSON.stringify(['doc', key, sessionId, !!includeProjectRoot, !!fresh]), async () => {
    const known = fresh ? undefined : docs.get(key) ?? held;
    try {
      const reply = await client.readFile(machineId, path, { knownMtime: known?.mtime, includeProjectRoot, sessionId }) as Partial<ReadDoc> & { mtime: number; unchanged?: boolean };
      const doc = {
        at: performance.now(), content: reply.unchanged ? known!.content : reply.content!, mtime: reply.mtime, realPath: reply.realPath,
        projectRoot: reply.projectRoot ?? known?.projectRoot,
      };
      docs.set(key, doc, doc.content.length);
      // 经软链接读的：打开时用的是真实路径，按它也找得到
      if (doc.realPath && doc.realPath !== path) docs.set(keyOf(machineId, doc.realPath), doc, doc.content.length);
      return doc;
    } catch (error) {
      if (isRefusal(error as Error)) docs.delete(key);
      throw error;
    }
  });
}

/** 多半马上要打开（指针移上去了）：先读回来。读不到不提示，真打开时会再读一次并说明原因。 */
export function prefetchDoc(client: DocClient, machineId: string, path: string, options?: ReadOptions) {
  if (!peekDoc(client, machineId, path)) readDoc(client, machineId, path, options).catch(() => {});
}

/**
 * 文档引用的图片 / 样式 / 脚本，拼成 data: URL。每次都问一遍；手里那份没变时开发机不再传内容（旧版 relay / daemon 不认 knownMtime，照传）。
 * cwd 用来定项目根：开发机按它现算，根外的文件不给。
 */
export function readAsset(client: DocClient, machineId: string, cwd: string, path: string, sessionId?: string): Promise<string> {
  const key = keyOf(machineId, path), { assets } = storeOf(client);
  return share(client, JSON.stringify(['asset', key, cwd, sessionId]), async () => {
    const known = assets.get(key);
    const reply = await client.request({ type: 'read_project_asset', machineId, cwd, path, ...(sessionId && { sessionId }), ...(known && { knownMtime: known.mtime }) });
    const url = reply.unchanged ? known!.url : `data:${reply.mime};base64,${reply.data}`;
    assets.set(key, { url, mtime: reply.mtime }, url.length);
    return url;
  });
}

/**
 * 直接浏览：为开发机上的一个 html（或目录）申请预览凭据。开发机按 cwd（会话所在目录）定项目根，文件不在那个项目里就按文件所在目录定。
 * 失败时 Error 带 code（offline / machine_outdated / forbidden / not_found …）。
 */
const requestGrant = (client: DocClient, machineId: string, { path, cwd, sessionId, annotated, bridged }: GrantOptions): Promise<Grant> => client.request({
  type: 'site_grant', ...(annotated && { annotated }), ...(bridged && { bridged }), machineId, path, ...(cwd && { cwd }), ...(sessionId && { sessionId }),
});
/** 这张预览凭据取过的文件里哪些变了（报过的不再报）。凭据过期 / 作废时回执带 code（expired / revoked / invalid）。 */
export const siteChanges = (client: DocClient, machineId: string, token: string): Promise<{ changed?: string[]; page?: string | null; tracked?: number; code?: string }> =>
  client.request({ type: 'site_changes', machineId, token });

/** 点下去就先申请，等页面真要用时已经在手里或在路上。每张只交出去一次。 */
const early = new WeakMap<object, Map<string, Promise<Grant>>>();
const EARLY_GRANT_MS = 15_000;
const grantKey = (machineId: string, options: GrantOptions) => JSON.stringify([machineId, options.path, options.cwd, options.sessionId, !!options.annotated, !!options.bridged]);
export function grantEarly(client: DocClient, machineId: string, options: GrantOptions) {
  let grants = early.get(client);
  if (!grants) early.set(client, grants = new Map());
  const key = grantKey(machineId, options), grant = requestGrant(client, machineId, options);
  grants.set(key, grant);
  const forget = () => { if (grants.get(key) === grant) grants.delete(key); };
  grant.catch(forget);   // 失败的不留，页面自己再申请一次并显示原因
  setTimeout(forget, EARLY_GRANT_MS);
}
export function grantSite(client: DocClient, machineId: string, options: GrantOptions): Promise<Grant> {
  const grants = early.get(client), key = grantKey(machineId, options), ready = grants?.get(key);
  grants?.delete(key);
  return ready ?? requestGrant(client, machineId, options);
}

/** 项目文档清单：换个会话再打开同一个项目时先显示上次那份。 */
export const peekList = (client: DocClient, machineId: string, cwd: string) => storeOf(client).lists.get(keyOf(machineId, cwd));
export const keepList = (client: DocClient, machineId: string, cwd: string, list: object) => { storeOf(client).lists.set(keyOf(machineId, cwd), list); };
