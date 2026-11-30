// lib/reconnect-backoff.mts
// daemon 断线后多久再连 relay（lib/ws-client.js 用）。纯函数 + 一个小状态机，随机源与时钟都可注入，单测见 tests/reconnect-backoff.test.mts。
//
// 为什么不是固定间隔：从前固定 5 秒。relay 一重启，所有 daemon 在同一秒断开、5 秒后又在同一秒一起打回来；
// 托管场景下一个 relay 上几千台 daemon，这一下就是一次自制的 DDoS，接着每 5 秒再来一次。
//
// 算法：指数退避 + **等量抖动**（equal jitter）。第 n 次重连前等
//     window(n) = min(capMs, baseMs × 2^n)，delay = window/2 + random × window/2
// 选等量抖动而不是全抖动（delay = random × window）的理由：
//   - 两者都能把同时断开的客户端在时间上摊开（AWS Architecture Blog「Exponential Backoff And Jitter」的对比里，
//     全抖动的总请求数略少，等量抖动次之，都远好于不抖动）；
//   - 全抖动会抽到接近 0 的间隔：网络在闪断、或者 relay 握手后立刻关连接时，daemon 可能连着几次几乎不等就重连。
//     每次连上 daemon 都要全量扫一遍会话、relay 要广播一次机器列表，这种「几乎不等」的重连代价不小。
//     等量抖动保证至少等半个窗口。
// 例外（按关闭原因分）：
//   - restart：relay 主动以 1012（服务重启）/ 1001（going away）关闭 —— 它很快就回来，第一次用**全抖动**、窗口更小
//     （0 ~ restartWindowMs），之后照网络故障的节奏接着退；
//   - rejected：relay 明确拒绝（4001 令牌无效、4003 令牌被撤销、握手时 HTTP 401 / 403）—— 再连多少次答案都一样，
//     按慢节奏重试（rejectedBaseMs 起、rejectedCapMs 封顶，同样等量抖动）。不是完全不重试：管理员可能只是暂时撤了又恢复；
//   - tls：证书没通过校验（lib/relay-http.mts）—— 同 rejected，改好配置要重启 daemon 才生效，重试只是为了证书在 relay 侧被修好的情况；
//   - superseded：relay 以 4000 关闭（同一个 machineId 的另一个连接顶替了这一条）—— 多半是两台机器用了同一个 machineId，
//     或者同一台机器起了两个 daemon。马上连回去只会把对方顶掉、对方再把我们顶掉，按 rejected 的慢节奏。
// 连上之后稳定了 stableMs 才把次数清零：握手成功、几秒后又被断开的连接不算「好了」，否则会一直停在最短的间隔上。

export type CloseKind = 'network' | 'restart' | 'rejected' | 'tls' | 'superseded';

export interface BackoffPolicy {
  baseMs: number;
  capMs: number;
  restartWindowMs: number;
  rejectedBaseMs: number;
  rejectedCapMs: number;
  stableMs: number;
}

export const DEFAULT_POLICY: Readonly<BackoffPolicy> = Object.freeze({
  baseMs: 1000,
  capMs: 30_000,
  restartWindowMs: 1000,
  rejectedBaseMs: 60_000,
  rejectedCapMs: 10 * 60_000,
  stableMs: 30_000,
});

/** relay 侧的关闭码（packages/server/relay.js）：4001 握手鉴权失败、4003 令牌被撤销、4000 被新连接顶替。 */
export const CLOSE_UNAUTHORIZED = 4001;
export const CLOSE_REVOKED = 4003;
export const CLOSE_SUPERSEDED = 4000;
/** RFC 6455 / IANA：1001 going away、1012 service restart。 */
export const CLOSE_GOING_AWAY = 1001;
export const CLOSE_SERVICE_RESTART = 1012;

/**
 * 按关闭码与这条连接上最近一次错误判断断开原因。
 * @param tlsFailed 最近一次错误是不是证书没过（调用方用 lib/relay-http.mts 的 tlsVerifyCode 判断）
 * @param errorMessage 最近一次错误的消息：ws 在握手被 HTTP 拒绝时报「Unexpected server response: 401」
 */
export function classifyClose(code: number, { tlsFailed = false, errorMessage = '' }: { tlsFailed?: boolean; errorMessage?: string } = {}): CloseKind {
  if (tlsFailed) return 'tls';
  if (code === CLOSE_UNAUTHORIZED || code === CLOSE_REVOKED) return 'rejected';
  if (/Unexpected server response: 40[13]\b/.test(errorMessage)) return 'rejected';
  if (code === CLOSE_SUPERSEDED) return 'superseded';
  if (code === CLOSE_SERVICE_RESTART || code === CLOSE_GOING_AWAY) return 'restart';
  return 'network';
}

const equalJitter = (window: number, random: () => number): number => Math.round(window / 2 + random() * (window / 2));

/**
 * 第 attempt 次（从 0 起）重连前等多少毫秒。random 返回 [0, 1)。
 * restart 只影响第一次（attempt 0）；之后按 network 算。
 */
export function nextDelay(kind: CloseKind, attempt: number, random: () => number = Math.random, policy: BackoffPolicy = DEFAULT_POLICY): number {
  const n = Math.max(0, Math.floor(attempt));
  if (kind === 'restart' && n === 0) return Math.round(random() * policy.restartWindowMs);
  if (kind === 'rejected' || kind === 'tls' || kind === 'superseded') {
    return equalJitter(Math.min(policy.rejectedCapMs, policy.rejectedBaseMs * 2 ** Math.min(n, 30)), random);
  }
  return equalJitter(Math.min(policy.capMs, policy.baseMs * 2 ** Math.min(n, 30)), random);
}

export interface ReconnectBackoff {
  /** 连上了（WebSocket open）。 */
  opened(): void;
  /** 断开了：返回这次等多久、这是第几次连续重连（从 0 起）。 */
  closed(kind: CloseKind): { delayMs: number; attempt: number };
  /** 当前连续失败的次数（测试与日志用）。 */
  readonly attempt: number;
}

export function createReconnectBackoff({ policy = DEFAULT_POLICY, random = Math.random, now = Date.now }:
  { policy?: BackoffPolicy; random?: () => number; now?: () => number } = {}): ReconnectBackoff {
  let attempt = 0;
  let openedAt: number | null = null;
  return {
    opened() { openedAt = now(); },
    closed(kind) {
      if (openedAt !== null && now() - openedAt >= policy.stableMs) attempt = 0;
      openedAt = null;
      const n = attempt;
      attempt += 1;
      return { delayMs: nextDelay(kind, n, random, policy), attempt: n };
    },
    get attempt() { return attempt; },
  };
}
