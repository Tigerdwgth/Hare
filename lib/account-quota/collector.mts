import { homedir } from 'node:os';
import { collectAgy } from './agy.mts';
import { collectClaude } from './claude.mts';
import { collectCodex } from './codex.mts';
import { collectGrok } from './grok.mts';
import { collectOpenCode } from './opencode.mts';
import { failureRecord, PROVIDERS } from './shared.mts';
import type { Provider, QuotaContext, QuotaIdentity, QuotaRecord } from './shared.mts';

const collectors = { claude: collectClaude, codex: collectCodex, agy: collectAgy, grok: collectGrok, opencode: collectOpenCode };
export const QUOTA_INTERVAL = 5 * 60_000;

export class AccountQuotaCollector {
  private ctx: QuotaContext;
  private previous = new Map<Provider, QuotaRecord[]>();
  private pending?: Promise<QuotaRecord[]>;

  constructor(machineId: string) {
    this.ctx = { machineId, env: process.env, home: homedir() };
  }

  private async read(provider: Provider) {
    const previous = this.previous.get(provider);
    if (previous?.some(row => row.error?.retryAt !== undefined && row.error.retryAt > Date.now())) return previous;
    let accounts: QuotaRecord[];
    try {
      accounts = await collectors[provider](this.ctx);
    } catch (error) {
      // Discovery can fail before the collector knows an account ID (e.g. broken JSON).
      // Preserve previously known identities so the relay keeps their last successful windows.
      const identities: QuotaIdentity[] = previous?.length ? previous : [{ provider, accountKey: 'machine:'+this.ctx.machineId, accountLabel:this.ctx.machineId }];
      accounts = identities.map(({provider, accountKey, accountLabel, plan}) => failureRecord({provider, accountKey, accountLabel, plan}, error));
    }
    this.previous.set(provider, accounts);
    return accounts;
  }

  collect(): Promise<QuotaRecord[]> {
    if (!this.pending) this.pending = Promise.all(PROVIDERS.map(provider => this.read(provider)))
      .then(rows => rows.flat()).finally(() => { this.pending = undefined; });
    return this.pending;
  }
}
