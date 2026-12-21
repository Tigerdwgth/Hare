import { homedir } from 'node:os';
import { collectAgy } from './agy.mts';
import { collectClaude } from './claude.mts';
import { collectCodex } from './codex.mts';
import { collectGrok } from './grok.mts';
import { collectOpenCode } from './opencode.mts';
import { CrsQuotaSource } from './crs.mts';
import type { CrsSource } from './crs.mts';
import { failureRecord, PROVIDERS } from './shared.mts';
import type { Provider, QuotaContext, QuotaIdentity, QuotaRecord } from './shared.mts';

const collectors = { claude: collectClaude, codex: collectCodex, agy: collectAgy, grok: collectGrok, opencode: collectOpenCode };

export class AccountQuotaCollector {
  private ctx: QuotaContext;
  private previous = new Map<Provider, QuotaRecord[]>();
  private retryAt = new Map<Provider, number>();
  private pending?: Promise<QuotaRecord[]>;
  private crs: CrsQuotaSource[];

  /** crs：config.json 的 accountQuota.crs，自建中转上挂的 Codex 号（lib/account-quota/crs.mts） */
  constructor(machineId: string, crs: CrsSource[] = []) {
    this.ctx = { machineId, env: process.env, home: homedir() };
    this.crs = crs.map(source => new CrsQuotaSource(source));
  }

  private async read(provider: Provider) {
    const previous = this.previous.get(provider);
    const ctx = { ...this.ctx, retryAt: this.retryAt.get(provider) };
    let accounts: QuotaRecord[];
    try {
      accounts = await collectors[provider](ctx);
    } catch (error) {
      // Discovery can fail before the collector knows an account ID (e.g. broken JSON).
      // Preserve previously known identities so the relay keeps their last successful windows.
      const identities: QuotaIdentity[] = previous?.length ? previous : [{ provider, accountKey: 'machine:'+this.ctx.machineId, accountLabel:this.ctx.machineId }];
      accounts = identities.map(({provider, accountKey, accountLabel, plan}) => failureRecord({provider, accountKey, accountLabel, plan}, error));
    }
    for (const account of accounts) {
      if (account.error?.retryAt !== undefined) this.retryAt.set(provider, account.error.retryAt);
    }
    this.previous.set(provider, accounts);
    return accounts;
  }

  collect(): Promise<QuotaRecord[]> {
    if (!this.pending) this.pending = Promise.all([...PROVIDERS.map(provider => this.read(provider)), ...this.crs.map(source => source.collect())])
      .then(rows => dedupe(rows.flat())).finally(() => { this.pending = undefined; });
    return this.pending;
  }
}

/**
 * 同一个号本机登录着、中转上也挂着时会出现两条。relay 要求一台机器报上来的号不重复（重复就整份不收），
 * 这里留一条：读成功的优先，都成功取更新的那份。
 */
export function dedupe(rows: QuotaRecord[]): QuotaRecord[] {
  const kept = new Map<string, QuotaRecord>();
  for (const row of rows) {
    const key = row.provider + '\0' + row.accountKey;
    const other = kept.get(key);
    if (!other || (other.error && !row.error) || (!!other.error === !!row.error && row.fetchedAt > other.fetchedAt)) kept.set(key, row);
  }
  return [...kept.values()];
}
