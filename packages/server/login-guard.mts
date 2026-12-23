// packages/server/login-guard.mts
// 登录的两道闸（index.js 的 /api/login、auth.js 的 bcrypt 调用）：
//   1. LoginThrottle：按用户名记连续失败，到了次数就锁，锁的时长翻倍递增、有上限；登录成功清零。
//      不按 IP 记：跟随者 relay 把请求转给主时不带客户端地址，主这边看到的全是跟随者。
//      不存在的用户名同样计数、同样锁：否则「这个名字会不会被锁」本身就能用来枚举账号。
//      代价是别人可以故意输错把某个账号锁上一阵子（锁的时长有上限，成功登录一次就清零）。
//   2. BcryptGate：bcrypt 在唯一的 worker 线程里算（password-hash.mts，一次一两百毫秒），一次放一个进去，其余的在这里排队，
//      等太久就回「忙」。排队的请求会占满名额：有人拿随机用户名不停地刷时，真的登录也可能等到「忙」。
// 失败名额在跑 bcrypt 之前就占上（reserve）：等比对完才计数的话，同时发几十个请求能一口气绕过次数上限。

import crypto from 'node:crypto';

/** 连续失败多少次后开始锁 */
const FREE_FAILURES = 5;
/** 第一次锁多久；之后每多失败一次翻倍 */
const BASE_LOCK_MS = 30_000;
/** 锁的上限 */
const MAX_LOCK_MS = 15 * 60_000;
/** 多久没再失败就忘掉这个用户名的记录 */
const FORGET_MS = 60 * 60_000;
/** 记录条数上限：有人拿海量随机用户名来刷时，表不会无限长 */
const MAX_ENTRIES = 10_000;

/** 同时跑几个 bcrypt：只有一个 worker 线程，放两个进去也是轮流算 */
const BCRYPT_CONCURRENCY = 1;
/** 排队最多等多久 */
const BCRYPT_QUEUE_MS = 10_000;

/** 还锁着：retryAfterMs 之后再试。 */
export class LoginLockedError extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super('login locked');
    this.retryAfterMs = retryAfterMs;
  }
}

/** bcrypt 排队超时。 */
export class AuthBusyError extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super('auth busy');
    this.retryAfterMs = retryAfterMs;
  }
}

interface Entry { failures: number; lockedUntil: number; lastFailure: number }

export interface ThrottleOptions {
  freeFailures?: number;
  baseLockMs?: number;
  maxLockMs?: number;
  forgetMs?: number;
  maxEntries?: number;
  now?: () => number;
}

export class LoginThrottle {
  readonly #free: number;
  readonly #base: number;
  readonly #max: number;
  readonly #forget: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  /** 用户名（过长的取哈希）→ 记录；按最近一次失败的先后排（Map 的插入顺序），满了先丢最旧的 */
  readonly #entries = new Map<string, Entry>();

  constructor({ freeFailures = FREE_FAILURES, baseLockMs = BASE_LOCK_MS, maxLockMs = MAX_LOCK_MS,
    forgetMs = FORGET_MS, maxEntries = MAX_ENTRIES, now = Date.now }: ThrottleOptions = {}) {
    this.#free = freeFailures;
    this.#base = baseLockMs;
    this.#max = maxLockMs;
    this.#forget = forgetMs;
    this.#maxEntries = maxEntries;
    this.#now = now;
  }

  /** 还要锁多久（毫秒）；没锁返回 0。 */
  lockedFor(username: string): number {
    const entry = this.#entry(username);
    return entry ? Math.max(0, entry.lockedUntil - this.#now()) : 0;
  }

  /**
   * 占一个失败名额（比对密码之前调用；比对成功再 succeed 清零）。
   * 这一次是第 freeFailures 次及以后，就同时把锁加上：后来的请求在锁到期前直接被拒。
   * @throws LoginLockedError 已经锁着
   */
  reserve(username: string): void {
    const now = this.#now();
    const key = keyOf(username);
    const entry = this.#entry(username) ?? { failures: 0, lockedUntil: 0, lastFailure: 0 };
    if (entry.lockedUntil > now) throw new LoginLockedError(entry.lockedUntil - now);
    entry.failures += 1;
    entry.lastFailure = now;
    const over = entry.failures - this.#free;
    if (over >= 0) entry.lockedUntil = now + Math.min(this.#max, this.#base * 2 ** Math.min(over, 30));
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    this.#trim(now);
  }

  /** 登录成功：清零。 */
  succeed(username: string): void {
    this.#entries.delete(keyOf(username));
  }

  /** 现在记着几个用户名（测试与诊断用）。 */
  get size(): number {
    return this.#entries.size;
  }

  #entry(username: string): Entry | null {
    const key = keyOf(username);
    const entry = this.#entries.get(key);
    if (!entry) return null;
    const now = this.#now();
    if (entry.lockedUntil <= now && now - entry.lastFailure > this.#forget) {
      this.#entries.delete(key);
      return null;
    }
    return entry;
  }

  #trim(now: number): void {
    if (this.#entries.size <= this.#maxEntries) return;
    for (const [key, entry] of this.#entries) {
      if (entry.lockedUntil <= now && now - entry.lastFailure > this.#forget) this.#entries.delete(key);
    }
    for (const key of this.#entries.keys()) {
      if (this.#entries.size <= this.#maxEntries) break;
      this.#entries.delete(key);
    }
  }
}

/** 用户名做键；过长的（不会是真账号，只是来刷表的）取哈希，免得一个键就占几 KB。 */
function keyOf(username: string): string {
  return username.length <= 128 ? username : `sha256:${crypto.createHash('sha256').update(username).digest('base64url')}`;
}

export class BcryptGate {
  readonly #limit: number;
  readonly #queueMs: number;
  #running = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(limit = BCRYPT_CONCURRENCY, queueMs = BCRYPT_QUEUE_MS) {
    this.#limit = limit;
    this.#queueMs = queueMs;
  }

  /**
   * 占一个并发名额跑 fn。排队超过 queueMs 抛 AuthBusyError（fn 不会被调用）。
   * fn 同步抛出（例如 LoginThrottle.reserve 判定已锁）时名额照样归还。
   */
  async run<T>(fn: () => Promise<T> | T): Promise<T> {
    // 名额满了就排队；被唤醒时名额已经由放手的那一个直接转交过来（不先减再加，免得中间插进来一个超出上限）
    if (this.#running >= this.#limit) await this.#wait();
    else this.#running += 1;
    try {
      return await fn();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running -= 1;
    }
  }

  #wait(): Promise<void> {
    return new Promise((resolve, reject) => {
      const go = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        const i = this.#waiting.indexOf(go);
        if (i >= 0) this.#waiting.splice(i, 1);
        reject(new AuthBusyError(this.#queueMs));
      }, this.#queueMs);
      this.#waiting.push(go);
    });
  }
}

/** 进程里唯一的一份（index.js 与 auth.js 共用）。 */
export const loginThrottle = new LoginThrottle();
export const bcryptGate = new BcryptGate();
