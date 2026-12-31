import { bridgeScript } from './annotation-bridge.mts';
// packages/server/site-preview.mts
// 直接浏览 HTML 看板：relay 这一侧（设计见 docs/project-docs.md 第 11 节）。
//
//   1. 凭据：已登录的前端经 WebSocket 发 site_grant{machineId, path, cwd?, sessionId?}，鉴权规则与 read_file /
//      list_project_docs 同一档（BROWSER_POLICY；给了 sessionId 就按会话归属与共享校验）。relay 让开发机定出
//      项目根（site_root），签一张只认「这个人 + 这台机器 + 这个项目根 + 到期时间 + 签发时的 token_version」的预览凭据。
//      凭据放在地址的路径段里（/preview/<凭据>/<相对路径>），页面里的相对引用自然带上它；不是登录票，换不来任何接口权限。
//   2. 取文件：浏览器对 /preview/… 的 GET / HEAD 由这里翻成 site_open / site_pull / site_close 发给开发机（lib/site-files.mts），
//      按块拉回来边收边写给浏览器（窗口 STREAM_WINDOW 块，浏览器读得慢就停下来等 drain）。Range、ETag、Last-Modified、条件请求在这里判。
//   3. 隔离：每个响应都带 CSP sandbox（不含 allow-same-origin）等一组头（site-preview-http.mts）。
//   4. 刷新：记下每张凭据实际取过哪些文件、各自的 etag；前端定时发 site_changes，relay 让开发机重新 stat 这些文件，报出变了的。
import crypto from 'node:crypto';
import type { TrafficMeter } from './traffic-stats.mts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import auth from './auth.js';
import {
  applySecurityHeaders, parsePreviewUrl, encodeRelPath, parseRange, resolveRange, parseEtagList, isNotModified, rangeStillValid,
  sendErrorPage, markdownStub,
} from './site-preview-http.mts';
import { t, whyRefused } from './i18n/preview.mts';
import type { Locale } from './i18n/catalog.mts';
import type { SiteErrorCode } from '../../lib/site-files.mts';

/** relay 支持直接浏览：whoami 的 features 里带上，前端据此决定走新方式还是退回单文件方式。 */
export const FEATURE = 'site/1';
/** 开发机 daemon 支持直接浏览（lib/site-files.mts 的 CAPABILITY，register 时声明）。 */
export const CAPABILITY = 'site/1';
export const BROWSER_TYPES: ReadonlySet<string> = new Set(['site_grant', 'site_changes']);
const MACHINE_TYPES: ReadonlySet<string> = new Set(['site_root_result', 'site_meta', 'site_chunk', 'site_stats']);

/** 一块的原始字节数，与开发机的 CHUNK_BYTES 一致（开发机按 min(要的长度, 它的块大小) 给）。 */
const CHUNK_BYTES = 256 * 1024;
/** 一个响应同时在路上的块数：吞吐够用，relay 内存里每个响应最多压 1MB */
const STREAM_WINDOW = 4;
/** 一张凭据最多记多少个文件的 etag（刷新检测用）；再多的不记。路径和 etag 由开发机报，长得不像样的也不记 */
const MAX_TRACKED_FILES = 1000;
const MAX_PATH_LENGTH = 4096;
const MAX_ETAG_LENGTH = 256;
/** 开发机说的拒绝原因最多显示多长 */
const MAX_REASON_LENGTH = 1000;
const TOKEN_PREFIX = 'p1';
const MARKDOWN_PATH = /\.(md|markdown|mdx)$/i;
/** 浏览器把它当页面打开的请求（Fetch Metadata）：只有这几种才给 markdown 中转页、才记「iframe 里当前在看哪一页」 */
const DOCUMENT_DESTS = new Set(['document', 'iframe', 'frame']);

export interface PreviewOptions {
  tokenTtlMinutes: number;      // 预览凭据多久过期
  maxStreamsPerMachine: number; // 每台开发机同时在传的文件数
  maxQueuedPerMachine: number;  // 超过并发后最多排多少个请求，再多的直接 503
  openTimeoutMs: number;        // 等开发机回 site_open / site_root / site_stat 的时限（也是排队的时限）
  chunkTimeoutMs: number;       // 等一块数据的时限
}

export const DEFAULT_OPTIONS: Readonly<PreviewOptions> = Object.freeze({
  tokenTtlMinutes: 60, maxStreamsPerMachine: 16, maxQueuedPerMachine: 64, openTimeoutMs: 15000, chunkTimeoutMs: 30000,
});

// ── 凭据 ──────────────────────────────────────────────────────

/** 凭据里签进去的内容。 */
export interface PreviewClaims {
  annotated?: string;   // 只有这一页带小脚本，点到别的页由面板另开
  bridged?: true;       // 每一页都带小脚本，页间照常跳转
  u: string;    // 用户名
  tv: number;   // 签发时的 token_version：改密码（撤销登录）后不再等于当前值，凭据作废
  m: string;    // 开发机
  r: string;    // 项目根（开发机上的绝对路径，开发机定的）
  exp: number;  // 到期时刻（毫秒）
  n: string;    // 随机串：同一个人对同一个目录的两次签发互不相同，刷新检测按它分开记
  s?: string;   // 从会话打开时的会话 id：每次请求都重新按会话归属与共享判（取消共享、转交之后凭据随之失效）；没有 = 不绑会话
}

export type VerifyResult = { ok: true, claims: PreviewClaims } | { ok: false, reason: 'invalid' | 'expired' | 'revoked' };

let _key: Buffer | null = null;
/** 签名密钥由登录票的密钥派生（auth.deriveSecret），首次用到时才取：只 import 本模块的进程不该去碰密钥文件 */
const signingKey = () => (_key ??= auth.deriveSecret('site-preview'));
const mac = (data: string) => crypto.createHmac('sha256', signingKey()).update(data).digest();

export function signPreviewToken(claims: PreviewClaims): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${TOKEN_PREFIX}.${payload}.${mac(`${TOKEN_PREFIX}.${payload}`).toString('base64url')}`;
}

/** 签名、到期、签发时的 token_version 与当前值（用户还在）三样都过才算数。 */
export function verifyPreviewToken(token: string, now = Date.now()): VerifyResult {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return { ok: false, reason: 'invalid' };
  const expected = mac(`${parts[0]}.${parts[1]}`);
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return { ok: false, reason: 'invalid' };
  let c: PreviewClaims;
  try { c = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { return { ok: false, reason: 'invalid' }; }
  if (!c || typeof c.u !== 'string' || typeof c.m !== 'string' || typeof c.r !== 'string'
    || !Number.isFinite(c.exp) || !Number.isInteger(c.tv) || typeof c.n !== 'string'
    || (c.s !== undefined && typeof c.s !== 'string')) return { ok: false, reason: 'invalid' };
  if (c.exp <= now) return { ok: false, reason: 'expired' };
  if (auth.tokenVersionOf(c.u) !== c.tv) return { ok: false, reason: 'revoked' };
  return { ok: true, claims: c };
}

// ── relay 的接口（只用到这几样） ───────────────────────────────

interface MachineEntry { capabilities?: string[] }
interface BrowserEntry { user: { username: string, role?: string } }
export interface RelayLike {
  machines: Map<string, MachineEntry>;
  _toMachine(machineId: string, obj: object): boolean;
  _sendTo(browser: BrowserEntry | undefined, msg: object): boolean;
  /** 会话归属与共享的唯一判据（session-owners.canAccess，含管理员的「隐藏他人会话」） */
  _canReadSessionDocument(browser: BrowserEntry, machineId: string, sessionId: string): boolean;
  /** 同一判据，不要求会话此刻在开发机上（daemon 重连、会话列表还没报上来时不误拒已经签出去的凭据） */
  _canAccess(browser: BrowserEntry | undefined, machineId: string, sessionId: string): boolean;
  /** 出错只记日志、不让异常结束进程（relay.js） */
  _safely(label: string, fn: () => void): void;
  /** 流量统计（traffic-stats.mts）：转给浏览器的文件字节记在 http / preview 下。 */
  traffic: Pick<TrafficMeter, 'ingress'>;
}

type Msg = Record<string, any>;

/** 开发机回的拒绝原因 → HTTP 状态码。 */
const STATUS_FOR_CODE: Readonly<Record<SiteErrorCode, number>> = {
  bad_path: 400, forbidden: 403, not_found: 404, not_file: 404, too_large: 413, busy: 503, io: 500,
};

class Waiter<T> {
  promise: Promise<T>;
  resolve!: (v: T) => void;
  reject!: (e: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** 已经有结果了（成功、失败、超时）：排队放行时跳过这种，否则槽位会转给一个已经走了的请求 */
  settled = false;
  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = (v) => { this.settled = true; res(v); };
      this.reject = (e) => { this.settled = true; rej(e); };
    });
    this.promise.catch(() => {});   // 没人 await 的那一刻被拒（响应已经断了）不算未处理
  }
}

/** 一次 HTTP 响应在开发机上对应的那个打开的文件：site_meta 与各块按 streamId 送回来。 */
class Stream {
  meta = new Waiter<Msg>();
  chunks = new Map<number, Waiter<Msg>>();
  failed: Error | null = null;
  machineId: string;
  id: string;
  constructor(machineId: string, id: string) {
    this.machineId = machineId;
    this.id = id;
  }
  deliver(msg: Msg) {
    if (msg.type === 'site_meta') { this.meta.resolve(msg); return; }
    const w = this.chunks.get(msg.offset);
    if (!w) return;
    this.chunks.delete(msg.offset);
    w.resolve(msg);
  }
  fail(err: Error) {
    this.failed = err;
    this.meta.reject(err);
    for (const w of this.chunks.values()) w.reject(err);
    this.chunks.clear();
  }
}

interface Tracked { exp: number, files: Map<string, string>, page: string | null, machineId: string, root: string }

/** 回给浏览器一页说明。say 给出标题和说明，发的时候才取词：要看浏览器要哪种语言。 */
class HttpError extends Error {
  status: number;
  say: (locale: Locale) => [title: string, detail?: string];
  constructor(status: number, say: HttpError['say']) {
    super(say('zh-CN')[0]);
    this.status = status;
    this.say = say;
  }
}

const busy = () => new HttpError(503, l => [t(l, 'busy'), t(l, 'busy.detail')]);
const offline = (machine: string) => new HttpError(503, l => [t(l, 'offline', { machine }), t(l, 'offline.detail')]);

/** express 的请求对象（index.js 把它挂在 /preview 下） */
type PreviewRequest = IncomingMessage & { acceptsLanguages(): string[] };

/**
 * 这些页面不带登录信息，语言只能看浏览器要哪种（Accept-Language）：中文和英文里它排在前面的那种；没写按中文（`*`），两种都没要的给英文。
 * 按它自己的顺序找：acceptsLanguages('zh', 'en') 对「en-US, zh-CN;q=0.9, en;q=0.8」答 zh，因为和 en 一字不差的那条权重最低。
 */
function localeFor(req: PreviewRequest): Locale {
  if (!req.headers['accept-language']) return 'zh-CN';
  const first = req.acceptsLanguages().find(language => /^(zh|en)\b|^\*$/i.test(language));
  return !first || /^en/i.test(first) ? 'en' : 'zh-CN';
}

export class SitePreview {
  relay: RelayLike;
  opts: PreviewOptions;
  /** streamId → 正在传的响应 */
  streams = new Map<string, Stream>();
  /** 内部请求号 → 等开发机回执（site_root_result / site_stats） */
  requests = new Map<string, { machineId: string, waiter: Waiter<Msg> }>();
  /** 每台开发机：在传的数量 + 排队的请求 */
  slots = new Map<string, { active: number, queue: Waiter<void>[] }>();
  /** 凭据的随机串 n → 它取过的文件（相对路径 → etag）与 iframe 里最近一次打开的页面 */
  tracked = new Map<string, Tracked>();

  constructor(relay: RelayLike, options: Partial<PreviewOptions> = {}) {
    this.relay = relay;
    this.opts = { ...DEFAULT_OPTIONS };
    for (const [k, v] of Object.entries(options || {})) {
      if (k in DEFAULT_OPTIONS && Number.isFinite(v) && (v as number) > 0) (this.opts as unknown as Record<string, number>)[k] = v as number;
    }
  }

  // ── 开发机 ────────────────────────────────────────────────

  _supports(machineId: string) {
    return !!this.relay.machines.get(machineId)?.capabilities?.includes(CAPABILITY);
  }

  /** 发给开发机一条带内部请求号的消息，等同号的回执；机器不在线 / 超时 / 断线都按失败结束。 */
  _ask(machineId: string, msg: object): Promise<Msg> {
    const requestId = crypto.randomBytes(9).toString('base64url');
    const waiter = new Waiter<Msg>();
    this.requests.set(requestId, { machineId, waiter });
    waiter.timer = setTimeout(() => waiter.reject(new Error('开发机没有回应')), this.opts.openTimeoutMs);
    waiter.promise.finally(() => { clearTimeout(waiter.timer); this.requests.delete(requestId); }).catch(() => {});
    if (!this.relay._toMachine(machineId, { ...msg, requestId })) waiter.reject(new Error('开发机不在线'));
    return waiter.promise;
  }

  /** 开发机发来的 site_* 回执；不是这几类返回 false，交给 relay 的其它分支。 */
  handleMachineMessage(machineId: string, msg: Msg): boolean {
    if (!MACHINE_TYPES.has(msg.type)) return false;
    if (msg.type === 'site_meta' || msg.type === 'site_chunk') {
      const s = typeof msg.streamId === 'string' ? this.streams.get(msg.streamId) : undefined;
      // 只认这台机器自己的流：别的机器报同一个 streamId 不能把数据塞进来
      if (s && s.machineId === machineId) s.deliver(msg);
      return true;
    }
    const pending = typeof msg.requestId === 'string' ? this.requests.get(msg.requestId) : undefined;
    if (pending && pending.machineId === machineId) pending.waiter.resolve(msg);
    return true;
  }

  /** 机器断线：它上面在传的、在等回执的全部失败，排队的也放出来（拿到槽位后会发现机器不在了）。 */
  onMachineClosed(machineId: string) {
    const gone = new Error('开发机断开了连接');
    for (const s of this.streams.values()) if (s.machineId === machineId) s.fail(gone);
    for (const p of this.requests.values()) if (p.machineId === machineId) p.waiter.reject(gone);
    const slot = this.slots.get(machineId);
    if (slot) for (const w of slot.queue.splice(0)) w.reject(gone);
  }

  async _acquire(machineId: string) {
    let slot = this.slots.get(machineId);
    if (!slot) { slot = { active: 0, queue: [] }; this.slots.set(machineId, slot); }
    if (slot.active < this.opts.maxStreamsPerMachine) { slot.active++; return; }
    if (slot.queue.length >= this.opts.maxQueuedPerMachine) throw busy();
    const w = new Waiter<void>();
    slot.queue.push(w);
    w.timer = setTimeout(() => w.reject(busy()), this.opts.openTimeoutMs);
    try {
      await w.promise;   // 放行时 _release 已经把槽位转给了这一个（active 不变）
    } finally {
      clearTimeout(w.timer);
      const i = slot.queue.indexOf(w);
      if (i !== -1) slot.queue.splice(i, 1);
    }
  }

  _release(machineId: string) {
    const slot = this.slots.get(machineId);
    if (!slot) return;
    let next = slot.queue.shift();
    while (next?.settled) next = slot.queue.shift();
    if (next) next.resolve();
    else if (--slot.active <= 0) this.slots.delete(machineId);
  }

  // ── 浏览器（WebSocket）：申请凭据、问「变了没有」 ────────────────

  handleBrowser(browser: BrowserEntry, msg: Msg) {
    if (msg.type !== 'site_grant' && msg.type !== 'site_changes') return;
    const running = msg.type === 'site_grant' ? this._grant(browser, msg) : this._changes(browser, msg);
    // 不在 relay 的逐条消息保护里了，没人接的拒绝会结束进程
    running.catch(e => this.relay._safely(String(msg.type), () => { throw e; }));
  }

  async _grant(browser: BrowserEntry, msg: Msg) {
    const reply = (extra: object) => this.relay._sendTo(browser, { type: 'site_granted', requestId: msg.requestId, machineId: msg.machineId, ...extra });
    const { machineId, sessionId } = msg;
    if (typeof msg.path !== 'string' || !msg.path.startsWith('/')) { reply({ code: 'bad_path', error: '路径必须是绝对路径' }); return; }
    // 从会话打开（文档面板）：按会话归属与共享规则校验。不走 BROWSER_POLICY 的 session —— 那条拒绝回的是 pty_error，
    // 前端会把它当成「会话被拒」关掉终端标签，而这里只该让预览失败
    const allowed = () => sessionId == null || (typeof sessionId === 'string' && this.relay._canReadSessionDocument(browser, machineId, sessionId));
    if (!allowed()) {
      reply({ code: 'forbidden', error: '无权访问该会话' });
      return;
    }
    if (!this.relay.machines.has(machineId)) { reply({ code: 'offline', error: '开发机不在线' }); return; }
    if (!this._supports(machineId)) {
      reply({ code: 'machine_outdated', error: '这台开发机的 daemon 不支持直接浏览（版本旧，或 Node 低于 22.18）' });
      return;
    }
    const tv = auth.tokenVersionOf(browser.user.username);
    if (tv === null) { reply({ code: 'revoked', error: '登录已失效' }); return; }
    let r: Msg;
    try {
      r = await this._ask(machineId, { type: 'site_root', path: msg.path, ...(typeof msg.cwd === 'string' ? { cwd: msg.cwd } : {}) });
    } catch (e) {
      reply({ code: 'offline', error: (e as Error).message });
      return;
    }
    if (r.error) { reply({ code: r.code || 'io', error: r.error }); return; }
    if (typeof r.root !== 'string' || typeof r.rel !== 'string') { reply({ code: 'io', error: '开发机返回的项目根不完整' }); return; }
    if (!allowed()) { reply({ code: 'forbidden', error: '无权访问该会话' }); return; }
    const ttlMs = this.opts.tokenTtlMinutes * 60_000;
    const exp = Date.now() + ttlMs;
    const n = crypto.randomBytes(12).toString('base64url');
    const token = signPreviewToken({ u: browser.user.username, tv, m: machineId, r: r.root, ...(msg.annotated === true ? { annotated: r.rel } : msg.bridged === true ? { bridged: true as const } : {}), exp, n,
      ...(typeof sessionId === 'string' ? { s: sessionId } : {}) });
    reply({ token, url: `/preview/${token}/${encodeRelPath(r.rel)}`, base: `/preview/${token}/`, root: r.root, rel: r.rel, expiresAt: exp, ttlMs });
  }

  async _changes(browser: BrowserEntry, msg: Msg) {
    const reply = (extra: object) => this.relay._sendTo(browser, { type: 'site_changes_result', requestId: msg.requestId, machineId: msg.machineId, ...extra });
    const v = verifyPreviewToken(msg.token);
    // 别人的凭据、别的机器的凭据：与无效同一个回答
    if (!v.ok || v.claims.u !== browser.user.username || v.claims.m !== msg.machineId) {
      reply({ code: v.ok ? 'invalid' : v.reason, changed: [] });
      return;
    }
    // 绑了会话的凭据：会话不再看得见（取消共享、转交）就停止报变化，前端换凭据时被 site_grant 拒掉
    if (v.claims.s !== undefined && !this.relay._canAccess(browser, v.claims.m, v.claims.s)) {
      reply({ code: 'forbidden', changed: [] });
      return;
    }
    const t = this.tracked.get(v.claims.n);
    if (!t || !t.files.size) { reply({ changed: [], page: t?.page ?? null, tracked: 0 }); return; }
    let r: Msg;
    try {
      r = await this._ask(t.machineId, { type: 'site_stat', root: t.root, paths: [...t.files.keys()] });
    } catch (e) {
      reply({ code: 'offline', error: (e as Error).message, changed: [] });
      return;
    }
    if (r.error) { reply({ code: r.code || 'io', error: r.error, changed: [] }); return; }
    const changed: string[] = [];
    for (const [p, etag] of t.files) {
      const now = this._saneEtag(r.etags?.[p]) ? r.etags[p] : null;
      if (now === etag) continue;
      changed.push(p);
      // 报过一次就记成新值：重新载入后页面不再取这个文件时，不会每 3 秒报一次
      if (now) t.files.set(p, now); else t.files.delete(p);
    }
    reply({ changed, page: t.page, tracked: t.files.size });
  }

  /** 开发机报来的，长得不像样的不记：记下的会一直占着内存 */
  _saneEtag(etag: unknown): etag is string {
    return typeof etag === 'string' && etag.length <= MAX_ETAG_LENGTH;
  }

  _track(claims: PreviewClaims, served: string, etag: string, page: string | null) {
    const now = Date.now();
    let t = this.tracked.get(claims.n);
    if (!t) {
      for (const [k, old] of this.tracked) if (old.exp <= now) this.tracked.delete(k);   // 顺手清掉过期的
      t = { exp: claims.exp, files: new Map(), page: null, machineId: claims.m, root: claims.r };
      this.tracked.set(claims.n, t);
    }
    const sane = typeof served === 'string' && served.length <= MAX_PATH_LENGTH && this._saneEtag(etag);
    if (sane && (t.files.has(served) || t.files.size < MAX_TRACKED_FILES)) t.files.set(served, etag);
    if (page !== null) t.page = page;
  }

  // ── 浏览器（HTTP）：/preview/<凭据>/<路径> ────────────────────

  /** express 挂在 /preview 下（req.url 已去掉前缀）。出任何错都回一页说明，绝不把凭据写进日志。 */
  async handleHttp(req: PreviewRequest, res: ServerResponse) {
    applySecurityHeaders(res);
    try {
      if (req.method === 'OPTIONS') {
        // 不透明源里带 Range / If-None-Match 的 fetch 可能先发预检
        res.statusCode = 204;
        res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD');
        res.setHeader('Access-Control-Allow-Headers', 'Range, If-None-Match, If-Modified-Since, If-Range');
        res.setHeader('Access-Control-Max-Age', '600');
        res.end();
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD, OPTIONS');
        throw new HttpError(405, l => [t(l, 'readOnly')]);
      }
      const parsed = parsePreviewUrl(req.url || '/');
      if (!parsed.ok) {
        if (parsed.redirect) { res.statusCode = 301; res.setHeader('Location', parsed.redirect); res.end(); return; }
        throw new HttpError(400, l => [t(l, 'badAddress')]);
      }
      const v = verifyPreviewToken(parsed.token);
      if (!v.ok) {
        if (v.reason === 'expired') throw new HttpError(410, l => [t(l, 'expired'), t(l, 'expired.detail')]);
        if (v.reason === 'revoked') throw new HttpError(401, l => [t(l, 'revoked'), t(l, 'revoked.detail')]);
        throw new HttpError(404, l => [t(l, 'invalid')]);
      }
      const { claims } = v;
      // 从会话打开的预览每次请求都重新判会话权限（凭据有效期内取消共享 / 转交，旧链接立刻失效）。HTTP 请求没有浏览器连接，按签发人当前的角色判
      if (claims.s !== undefined && !this.relay._canAccess({ user: { username: claims.u, role: auth.getRole(claims.u) ?? 'user' } }, claims.m, claims.s)) {
        throw new HttpError(403, l => [t(l, 'noAccess'), t(l, 'noAccess.detail')]);
      }
      if (!this.relay.machines.has(claims.m)) throw offline(claims.m);
      if (!this._supports(claims.m)) {
        throw new HttpError(503, l => [t(l, 'outdated', { machine: claims.m }), t(l, 'outdated.detail')]);
      }
      const dest = String(req.headers['sec-fetch-dest'] || '');
      res.setHeader('Vary', 'Sec-Fetch-Dest');
      // 页面里点了指向 markdown 的链接：给中转页，让面板用 markdown 渲染器打开（?raw 时给原文）
      if (DOCUMENT_DESTS.has(dest) && MARKDOWN_PATH.test(parsed.rel) && !/[?&]raw(=|&|$)/.test(parsed.query)) {
        const html = markdownStub(parsed.rel, localeFor(req));
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Length', Buffer.byteLength(html));
        res.end(req.method === 'HEAD' ? undefined : html);
        return;
      }
      await this._acquire(claims.m);
      try {
        await this._serve(req, res, claims, parsed, dest === 'iframe');
      } finally {
        this._release(claims.m);
      }
    } catch (e) {
      const locale = localeFor(req);
      if (e instanceof HttpError) { sendErrorPage(res, locale, e.status, ...e.say(locale)); return; }
      // 只记原因，不记地址：地址里有凭据
      console.error('[site-preview] 预览请求处理失败:', (e as Error)?.message || e);
      sendErrorPage(res, locale, 502, t(locale, 'failed'), t(locale, 'failed.detail', { reason: (e as Error)?.message || '' }));
    }
  }

  async _serve(req: IncomingMessage, res: ServerResponse, claims: PreviewClaims,
    parsed: { rel: string, query: string, lastSegment: string }, frameNav: boolean) {
    const streamId = crypto.randomBytes(12).toString('base64url');
    const stream = new Stream(claims.m, streamId);
    this.streams.set(streamId, stream);
    let requested = false;
    // 浏览器中途放弃（拖动视频进度条、关掉页面）：告诉开发机关掉文件
    const onClose = () => { if (!res.writableFinished) stream.fail(new Error('浏览器取消了请求')); };
    res.on('close', onClose);
    try {
      const range = parseRange(req.headers.range as string | undefined);
      // 顺带第一块：从 Range 的起点读（有 If-Range 时可能回整份，从 0 读）；HEAD、倒数 n 字节（不知道文件多大）不带
      const preload = req.method !== 'HEAD' && !(range && 'suffix' in range);
      const offset = range && 'start' in range && !req.headers['if-range'] ? range.start : 0;
      const sent = this.relay._toMachine(claims.m, {
        type: 'site_open', streamId, root: claims.r, path: parsed.rel, offset, preload,
        known: (claims.annotated || claims.bridged) && frameNav ? [] : parseEtagList(req.headers['if-none-match'] as string | undefined),
      });
      if (!sent) throw offline(claims.m);
      requested = true;
      const meta = await this._await(stream.meta, this.opts.openTimeoutMs);
      const refused = meta.error != null;
      requested = !refused && !meta.redirect && !meta.notModified;
      if (refused) {
        // 开发机可能是改过的：不认识的 code 按 io 说；error 不是文字也要变成文字，出错页的转义只认文字
        const code: SiteErrorCode = Object.hasOwn(STATUS_FOR_CODE, meta.code) ? meta.code : 'io', said = String(meta.error).slice(0, MAX_REASON_LENGTH);
        throw new HttpError(STATUS_FOR_CODE[code], l => [t(l, code === 'not_found' ? 'notFound' : 'notShown'), whyRefused(l, code, said)]);
      }
      if (meta.redirect) {
        res.statusCode = 301;
        res.setHeader('Location', `./${parsed.lastSegment}/${parsed.query}`);
        res.end();
        return;
      }
      const { size, mtime, etag: fileEtag, mime } = meta as { size: number, mtime: number, etag: string, mime: string };
      this._track(claims, meta.served, fileEtag, frameNav && mime.startsWith('text/html') ? parsed.rel + parsed.query : null);
      let suffix = Buffer.alloc(0);
      if ((claims.annotated || claims.bridged) && frameNav && mime.startsWith('text/html')) {
        const page = JSON.stringify({source:'hare-site-preview', type:'open-html', path:meta.served}).replaceAll('<', '\\u003c');
        suffix = Buffer.from(claims.bridged || claims.annotated === parsed.rel ? bridgeScript :
          `<script>parent.postMessage(Object.assign(${page},{search:location.search,hash:location.hash.slice(1)}),'*')</script>`);
      }
      const length = size + suffix.length;
      const etag = suffix.length ? `"${crypto.createHash('sha256').update(fileEtag).update(suffix).digest('hex')}"` : fileEtag;
      const modified = suffix.length ? undefined : mtime;
      res.setHeader('ETag', etag);
      if (modified !== undefined) res.setHeader('Last-Modified', new Date(modified).toUTCString());
      res.setHeader('Cache-Control', 'private, no-cache');   // 每次都问一句「变了没有」（304 很便宜），文件一改就能拿到新的
      res.setHeader('Accept-Ranges', 'bytes');
      if (meta.notModified || isNotModified(req.headers, etag, modified)) {
        res.statusCode = 304;
        res.end();
        return;
      }
      let start = 0;
      let end = length - 1;
      res.setHeader('Content-Type', mime);
      if (range && rangeStillValid(req.headers, etag, modified)) {
        const r = resolveRange(range, length);
        if (!r) {
          res.statusCode = 416;
          res.setHeader('Content-Range', `bytes */${length}`);
          res.end();
          return;
        }
        ({ start, end } = r);
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${length}`);
      } else {
        res.statusCode = 200;
      }
      res.setHeader('Content-Length', end - start + 1);
      if (req.method === 'HEAD') { res.end(); return; }
      const tail = suffix.subarray(Math.max(0, start - size), Math.max(0, end + 1 - size));
      if (start >= size) { res.end(tail); return; }
      const written = await this._pipe(res, stream, meta, start, Math.min(end, size - 1), tail);
      this.relay.traffic.ingress('http', 'preview', written, claims.u, claims.m);
    } finally {
      res.off('close', onClose);
      this.streams.delete(streamId);
      if (requested) this.relay._toMachine(claims.m, { type: 'site_close', streamId });
    }
  }

  /** 等开发机的一条回执；超时、流已失败（机器断线、浏览器取消）都抛出来。 */
  async _await(w: Waiter<Msg>, ms: number): Promise<Msg> {
    w.timer = setTimeout(() => w.reject(new Error('开发机没有回应')), ms);
    try {
      return await w.promise;
    } finally {
      clearTimeout(w.timer);
    }
  }

  /**
   * 把 [start, end] 写给浏览器：先用 site_meta 顺带的那一块（起点对得上时），其余按块拉，同时最多 STREAM_WINDOW 块在路上；
   * 浏览器读得慢（write 返回 false）就等 drain 再拉，relay 不替它攒数据。中途出错只能断开连接（响应头已经发出去了）。
   */
  /** @returns 实际写给浏览器的字节数（中途断开时是断开前写出去的那些） */
  async _pipe(res: ServerResponse, stream: Stream, meta: Msg, start: number, end: number, suffix: Buffer): Promise<number> {
    let pos = start;
    if (typeof meta.data === 'string' && meta.offset === start) {
      const first = Buffer.from(meta.data, 'base64').subarray(0, end - start + 1);
      pos += first.length;
      if (!res.write(first)) await drained(res);
    }
    const inflight: { offset: number, length: number, w: Waiter<Msg> }[] = [];
    let next = pos;
    try {
      while (pos <= end) {
        while (inflight.length < STREAM_WINDOW && next <= end) {
          const length = Math.min(CHUNK_BYTES, end - next + 1);
          const w = new Waiter<Msg>();
          stream.chunks.set(next, w);
          inflight.push({ offset: next, length, w });
          if (stream.failed) throw stream.failed;
          if (!this.relay._toMachine(stream.machineId, { type: 'site_pull', streamId: stream.id, offset: next, length })) {
            throw new Error('开发机断开了连接');
          }
          next += length;
        }
        const job = inflight.shift()!;
        const chunk = await this._await(job.w, this.opts.chunkTimeoutMs);
        if (chunk.error) throw new Error(chunk.error);
        const buf = Buffer.from(typeof chunk.data === 'string' ? chunk.data : '', 'base64');
        // 文件在传的过程中被截短：长度对不上，不能拿别的内容凑数
        if (buf.length !== job.length) throw new Error('文件在传输过程中变了');
        pos += buf.length;
        if (!res.write(buf)) await drained(res);
      }
      res.end(suffix);
    } catch (e) {
      for (const job of inflight) job.w.reject(e as Error);
      res.destroy();
    }
    return pos - start;
  }
}

/** 等浏览器把缓冲读走；连接已经断了就直接返回（下一轮写会发现 destroyed）。 */
function drained(res: ServerResponse): Promise<void> {
  if (res.destroyed) return Promise.reject(new Error('浏览器断开了连接'));
  return new Promise((resolve, reject) => {
    const done = () => { res.off('drain', done); res.off('close', closed); resolve(); };
    const closed = () => { res.off('drain', done); reject(new Error('浏览器断开了连接')); };
    res.once('drain', done);
    res.once('close', closed);
  });
}
