import { join } from 'node:path';
import { z } from 'zod';
import { checkBackoff, collectFor, percent, QuotaFailure, quotaGet, readJson, resetTime } from './shared.mts';
import type { QuotaContext, QuotaRecord, QuotaWindow } from './shared.mts';

const subscriptionsUrl = 'https://grok.com/rest/subscriptions';
const billingUrl = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits';
const instant = z.iso.datetime({ offset: true });
const session = z.object({
  key: z.string().min(1), user_id: z.string().min(1), email: z.string().nullish(),
  create_time: instant, expires_at: instant.nullish(),
});
const provenance = z.object({ auth_mode: z.string(), oidc_issuer: z.string().nullish() });
const store = z.record(z.string(), z.unknown());

const credits = z.object({ config: z.object({
  creditUsagePercent: percent.optional(),
  currentPeriod: z.object({ type: z.string().optional(), start: instant.optional(), end: instant.optional() }).nullish(),
  billingPeriodEnd: instant.nullish(),
  // Older billing config returns Cent messages. Protobuf omits a zero val.
  monthlyLimit: z.object({ val: z.number().nonnegative().default(0) }).nullish(),
  used: z.object({ val: z.number().nonnegative().default(0) }).nullish(),
}) });

export function parseGrokUsage(payload: unknown): QuotaWindow[] {
  const { config } = credits.parse(payload);
  const period = config.currentPeriod;
  const kind = period?.type;
  let id: 'weekly' | 'monthly' | 'daily' | 'period' = 'period';
  if (kind?.includes('WEEK')) id = 'weekly';
  else if (kind?.includes('MONTH')) id = 'monthly';
  else if (kind?.includes('DAY')) id = 'daily';
  const minutes = { weekly: 10080, monthly: 43200, daily: 1440, period: null };
  const resetsAt = resetTime(period?.end ?? config.billingPeriodEnd ?? null);
  if (period || config.creditUsagePercent != null) {
    // creditUsagePercent is a proto3 scalar. Zero usage is omitted on the wire.
    return [{ id, label: '', minutes: minutes[id], remainingPercent: 100 - (config.creditUsagePercent ?? 0), resetsAt }];
  }
  if (config.monthlyLimit && config.monthlyLimit.val > 0) {
    const usedPercent = (config.used?.val ?? 0) / config.monthlyLimit.val * 100;
    return [{ id: 'monthly', label: '', minutes: 43200, remainingPercent: Math.max(0, 100 - usedPercent), resetsAt }];
  }
  throw new QuotaFailure('invalid_data');
}

const subscriptionList = z.object({ subscriptions: z.array(z.object({
  status: z.string(), tier: z.string().optional(), activeOffer: z.object({ providerOfferId: z.string().optional() }).nullish(),
})) });

export function grokSubscription(payload: unknown) {
  const { subscriptions } = subscriptionList.parse(payload);
  const active = subscriptions.find(sub => sub.status === 'SUBSCRIPTION_STATUS_ACTIVE');
  if (!active) return undefined;
  if (active.activeOffer?.providerOfferId && /^heavy-p\d+m-\d{1,2}-[a-z]{3}\d{4}$/i.test(active.activeOffer.providerOfferId)) return 'SuperGrok Heavy';
  switch (active.tier) {
    case 'SUBSCRIPTION_TIER_SUPER_GROK_HEAVY': return 'SuperGrok Heavy';
    case 'SUBSCRIPTION_TIER_SUPER_GROK_LITE': return 'SuperGrok Lite';
    case 'SUBSCRIPTION_TIER_SUPER_GROK':
    case 'SUBSCRIPTION_TIER_SUPER_GROK_PRO': return 'SuperGrok';
    default: return active.tier?.replace(/^SUBSCRIPTION_TIER_/, '').replaceAll('_', ' ') ?? 'Grok';
  }
}

export async function collectGrok(ctx: QuotaContext): Promise<QuotaRecord[]> {
  // Grok Build storage.rs / model.rs: the file maps login scopes to GrokAuth.
  const file = ctx.env.GROK_AUTH_PATH || join(ctx.env.GROK_HOME || join(ctx.home, '.grok'), 'auth.json');
  const raw = await readJson(file);
  if (raw === undefined) return [];
  const accounts = new Map<string, z.infer<typeof session>>();
  for (const value of Object.values(store.parse(raw))) {
    const { auth_mode, oidc_issuer } = provenance.parse(value);
    if ((auth_mode !== 'oidc' && auth_mode !== 'external') || oidc_issuer !== 'https://auth.x.ai') continue;
    const login = session.parse(value);
    const previous = accounts.get(login.user_id);
    if (!previous || Date.parse(login.create_time) > Date.parse(previous.create_time)) accounts.set(login.user_id, login);
  }
  const records: QuotaRecord[] = [];
  let backoff: QuotaFailure | undefined;
  for (const login of accounts.values()) {
    const identity = { provider: 'grok' as const, accountKey: login.user_id, accountLabel: login.email || login.user_id };
    const record = await collectFor(identity, async () => {
      const expiry = login.expires_at ? Date.parse(login.expires_at) : Date.parse(login.create_time) + 30 * 86400000;
      if (expiry <= Date.now()) throw new QuotaFailure('expired');
      if (backoff) throw backoff;
      checkBackoff(ctx);
      const headers = { Authorization: 'Bearer ' + login.key, Accept: 'application/json', 'User-Agent': 'Hare',
        'x-grok-client-surface': 'grok-build', 'x-grok-client-version': '1.0.0' };
      const plan = grokSubscription(await quotaGet(subscriptionsUrl, headers));
      if (!plan) return { windows: [] };
      const payload = await quotaGet(billingUrl, { ...headers, 'X-XAI-Token-Auth': 'xai-grok-cli', 'x-userid': login.user_id });
      return { plan, windows: parseGrokUsage(payload) };
    });
    if (record.error || record.windows.length) records.push(record);
    if (record.error?.code === 'rate_limited') backoff = new QuotaFailure('rate_limited', record.error.retryAt);
  }
  return records;
}
