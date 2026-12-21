// lib/account-quota/crs.mts
// 自建中转（claude-relay-service，下称 CRS）上挂的 Codex 账号额度。
//
// 走中转的机器上 Codex 用的是中转发的 API key，本机没有 ChatGPT 登录，lib/account-quota/codex.mts 读不到这些号；
// 号本身登录在中转里。CRS 每转发一次 Codex 请求，都把上游回的 x-codex-* 额度头记在该账号上，管理接口
// GET /admin/openai-accounts 会带出来（codexUsage）。这里用管理员账号读这份记录。
//
// fetchedAt 取 CRS 记下这份额度的时间（codexUsage.updatedAt），不是读取时间：没流量的号数据就是旧的，
// 浮条会照实标「已过期」；同一个号本机也登录着的话，本机现查的那份更新，会盖过它。
import { z } from 'zod';
import { failureRecord, percent, QuotaFailure } from './shared.mts';
import type { QuotaIdentity, QuotaRecord, QuotaWindow } from './shared.mts';

/** config.json 里 accountQuota.crs 的一项 */
export const crsSource = z.object({
  name: z.string().min(1),
  url: z.url(),
  username: z.string().min(1),
  password: z.string().min(1),
});
export type CrsSource = z.infer<typeof crsSource>;

const usageWindow = z.object({
  usedPercent: percent.nullable(), windowMinutes: z.number().nonnegative().nullable(), resetAt: z.string().nullable(),
});
const account = z.object({
  id: z.string().min(1),
  name: z.string(),
  email: z.string().nullish(),
  accountId: z.string().nullish(),
  planType: z.string().nullish(),
  isActive: z.boolean(),
  codexUsage: z.object({ updatedAt: z.string().nullable(), primary: usageWindow, secondary: usageWindow }).nullable(),
});
const listing = z.object({ success: z.literal(true), data: z.array(account) });

function windows(usage: NonNullable<z.infer<typeof account>['codexUsage']>): QuotaWindow[] {
  const out: QuotaWindow[] = [];
  for (const slot of ['primary', 'secondary'] as const) {
    const w = usage[slot];
    // 没有第二个窗口时 CRS 记成 0 分钟、0%
    if (w.usedPercent === null || !w.windowMinutes) continue;
    const resetsAt = w.resetAt === null ? null : Date.parse(w.resetAt);
    if (resetsAt !== null && !Number.isFinite(resetsAt)) throw new QuotaFailure('invalid_data');
    out.push({ id: 'codex-' + slot, label: '', minutes: w.windowMinutes, remainingPercent: 100 - w.usedPercent, resetsAt });
  }
  return out;
}

/** 一台 CRS 的读取器：管理员会话令牌留着复用，过期（401）再登录一次 */
export class CrsQuotaSource {
  private token?: string;
  private previous: QuotaIdentity[] = [];
  private readonly source: CrsSource;

  constructor(source: CrsSource) {
    this.source = source;
  }

  private endpoint(path: string) {
    return new URL(path, this.source.url).toString();
  }

  private async login(): Promise<string> {
    const res = await fetch(this.endpoint('/web/auth/login'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: this.source.username, password: this.source.password }),
      redirect: 'manual', signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 401 || res.status === 403) throw new QuotaFailure('unauthorized');
    if (!res.ok) throw new QuotaFailure('request_failed');
    const body = z.object({ token: z.string().min(1) }).parse(await res.json());
    return body.token;
  }

  private async list(): Promise<unknown> {
    for (const fresh of [false, true]) {
      if (fresh || !this.token) this.token = await this.login();
      const res = await fetch(this.endpoint('/admin/openai-accounts'), {
        headers: { Authorization: 'Bearer ' + this.token }, redirect: 'manual', signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) return res.json();
      if (res.status !== 401 || fresh) throw new QuotaFailure(res.status === 401 || res.status === 403 ? 'unauthorized' : 'request_failed');
    }
    throw new QuotaFailure('request_failed');
  }

  private label(email: string | null | undefined, name: string) {
    return `${email || name}（${this.source.name}）`;
  }

  async collect(): Promise<QuotaRecord[]> {
    try {
      const { data } = listing.parse(await this.list());
      const rows: QuotaRecord[] = [];
      for (const a of data) {
        // 停用的号不调度；没有过额度记录的号（还没转发过请求）和 free 号都没有可显示的周额度
        if (!a.isActive || !a.codexUsage?.updatedAt || a.planType === 'free') continue;
        const fetchedAt = Date.parse(a.codexUsage.updatedAt);
        if (!Number.isFinite(fetchedAt)) throw new QuotaFailure('invalid_data');
        rows.push({
          provider: 'codex', accountKey: a.accountId || a.email || 'crs:' + a.id, accountLabel: this.label(a.email, a.name),
          ...(a.planType && { plan: a.planType }), windows: windows(a.codexUsage), fetchedAt,
        });
      }
      this.previous = rows.map(({ provider, accountKey, accountLabel, plan }) => ({ provider, accountKey, accountLabel, ...(plan && { plan }) }));
      return rows;
    } catch (error) {
      // 读不到时报到上次见过的号上（浮条保留它们上次的数），一个都没见过就报在中转名下
      const identities = this.previous.length ? this.previous
        : [{ provider: 'codex' as const, accountKey: 'crs:' + this.source.url, accountLabel: this.source.name }];
      return identities.map(identity => failureRecord(identity, error));
    }
  }
}
