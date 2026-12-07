import { join } from 'node:path';
import { z } from 'zod';
import { parse as parseToml } from 'smol-toml';
import hooks from '../agent-hooks.js';
import { checkBackoff, collectFor, percent, QuotaFailure, readJson, readOptional } from './shared.mts';
import type { QuotaContext, QuotaRecord, QuotaWindow } from './shared.mts';

const windowSchema = z.object({
  usedPercent: percent, windowDurationMins: z.int().positive().nullable(), resetsAt: z.int().nonnegative().nullable(),
});
const snapshot = z.object({
  limitId: z.string().nullish(), limitName: z.string().nullish(),
  primary: windowSchema.nullable(), secondary: windowSchema.nullable(),
  planType: z.string().nullish(),
  credits: z.object({ hasCredits: z.boolean(), unlimited: z.boolean(), balance: z.string().nullable() }).nullish(),
});
const response = z.object({
  accountId: z.string().min(1).nullish(), rateLimits: snapshot,
  rateLimitsByLimitId: z.record(z.string(), snapshot).nullish(),
});

export function parseCodexUsage(raw: unknown, expectedWorkspace?: string) {
  const { accountId, rateLimits: main, rateLimitsByLimitId } = response.parse(raw);
  // Newer app-servers identify the account attached to the actual usage read.
  // A login may have switched between reading auth.json and starting the RPC.
  if (expectedWorkspace && accountId && expectedWorkspace !== accountId) throw new QuotaFailure('invalid_data');
  const primaryId = main.limitId || 'codex';
  const buckets = { [primaryId]: main, ...rateLimitsByLimitId };
  const windows: QuotaWindow[] = [];
  for (const [id, bucket] of Object.entries(buckets)) {
    for (const slot of ['primary', 'secondary'] as const) {
      const w = bucket[slot];
      if (!w) continue;
      windows.push({
        id: id + '-' + slot, label: bucket.limitName || (id === primaryId ? '' : id),
        minutes: w.windowDurationMins, remainingPercent: 100 - w.usedPercent,
        resetsAt: w.resetsAt === null ? null : w.resetsAt * 1000,
      });
    }
  }
  return { windows, ...(main.planType && { plan: main.planType }), ...(main.credits && { credits: main.credits }) };
}

const authFile = z.object({
  auth_mode: z.string().nullish(), tokens: z.unknown().optional(), OPENAI_API_KEY: z.string().nullish(),
  personal_access_token: z.string().nullish(), bedrock_api_key: z.unknown().optional(), bedrock_access_keys: z.unknown().optional(),
});
const providerConfig = z.object({ model_provider: z.string().optional() });
const configSchema = providerConfig.extend({ profile: z.string().optional(), profiles: z.record(z.string(), providerConfig).optional() });
const tokenSchema = z.object({ account_id: z.string().min(1).nullish(), id_token: z.string().nullish() });
const claimsSchema = z.object({
  email: z.string().min(1).nullish(),
  'https://api.openai.com/auth': z.object({ chatgpt_account_id: z.string().min(1).optional() }).optional(),
});

function claimsFromToken(token: string) {
  const payload = token.split('.')[1];
  if (!payload) throw new QuotaFailure('invalid_data');
  return claimsSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
}

export async function collectCodex(ctx: QuotaContext): Promise<QuotaRecord[]> {
  const dir = ctx.env.CODEX_HOME || join(ctx.home, '.codex');
  const source = await readJson(join(dir, 'auth.json'));
  if (source === undefined) return [];
  const auth = authFile.parse(source);
  // AuthDotJson::resolved_mode selects explicit auth_mode first. In older files
  // any PAT, managed Bedrock credential or API key takes precedence over tokens.
  const chatgpt = auth.auth_mode == null
    ? [auth.personal_access_token, auth.bedrock_api_key, auth.bedrock_access_keys, auth.OPENAI_API_KEY].every(field => field == null)
    : auth.auth_mode === 'chatgpt' || auth.auth_mode === 'chatgptAuthTokens';
  if (!chatgpt || !auth.tokens) return [];
  const text = await readOptional(join(dir, 'config.toml'));
  if (text !== undefined) {
    const config = configSchema.parse(parseToml(text));
    const profile = config.profile ? config.profiles?.[config.profile] : undefined;
    const provider = profile?.model_provider ?? config.model_provider;
    if (provider && provider !== 'openai') return [];
  }
  const tokens = tokenSchema.parse(auth.tokens);
  const claims = tokens.id_token ? claimsFromToken(tokens.id_token) : undefined;
  const workspace = tokens.account_id ?? claims?.['https://api.openai.com/auth']?.chatgpt_account_id;
  const id = workspace ?? claims?.email;
  if (!id) throw new QuotaFailure('invalid_data');
  const identity = { provider: 'codex' as const, accountKey: id, accountLabel: claims?.email ?? id };
  const row = await collectFor(identity, async () => {
    checkBackoff(ctx);
    try {
      const raw = await hooks.withCodexAppServer({ home: ctx.home, codexHome: dir, env: ctx.env, cwd: ctx.home },
        request => request('account/rateLimits/read', {}));
      return parseCodexUsage(raw, workspace);
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      if (/\b429\b|too many requests/i.test(reason)) throw new QuotaFailure('rate_limited', Date.now() + 300_000);
      if (/token.{0,60}expired|refresh_token_(expired|reused|invalidated)/i.test(reason)) throw new QuotaFailure('expired');
      if (/\b(401|403)\b|unauthorized|account authentication required/i.test(reason)) throw new QuotaFailure('unauthorized');
      throw error;
    }
  });
  return row.plan === 'free' ? [] : [row];
}
