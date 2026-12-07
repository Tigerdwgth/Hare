import { createHash } from 'node:crypto';
import { readKeychain } from './keychain.mts';
import { join } from 'node:path';
import { z } from 'zod';
import { collectFor, percent, QuotaFailure, quotaGet, readJson, resetTime } from './shared.mts';
import type { QuotaContext, QuotaRecord, QuotaWindow } from './shared.mts';

const usageWindow = z.object({ utilization: percent, resets_at: z.string().nullable() });
export function parseClaudeUsage(data: unknown) {
  const windows: QuotaWindow[] = [];
  for (const [id, entry] of Object.entries(z.record(z.string(), z.unknown()).parse(data))) {
    if (entry == null || id === 'extra_usage') continue;
    if (!/^five_hour|^seven_day/.test(id) && !(typeof entry === 'object' && 'utilization' in entry)) continue;
    const { utilization, resets_at } = usageWindow.parse(entry);
    const weekly = id.startsWith('seven_day');
    const label = id.replace(/^(seven_day|five_hour)_?/, '').replaceAll('_', ' ');
    windows.push({ id, label, minutes: weekly ? 10080 : id.startsWith('five_hour') ? 300 : null,
      remainingPercent: 100 - utilization, resetsAt: resetTime(resets_at) });
  }
  return { windows };
}

export function keychainService(env: NodeJS.ProcessEnv) {
  const dir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR;
  return 'Claude Code-credentials' + (dir ? '-' + createHash('sha256').update(dir.normalize('NFC')).digest('hex').slice(0, 8) : '');
}

async function credentials(ctx: QuotaContext, dir: string) {
  if (process.platform === 'darwin') {
    const text = await readKeychain(keychainService(ctx.env));
    if (text !== undefined) return JSON.parse(text);
  }
  return readJson(join(dir, '.credentials.json'));
}

const settings = z.object({ apiKeyHelper: z.string().optional(), env: z.record(z.string(), z.string()).optional() });
const auth = z.object({ claudeAiOauth: z.object({
  accessToken: z.string().min(1), expiresAt: z.number().nullish(), subscriptionType: z.string().nullish(),
  scopes: z.array(z.string()).optional(),
}).nullish() });
const otherAuth = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_CUSTOM_OAUTH_URL'];

export async function collectClaude(ctx: QuotaContext): Promise<QuotaRecord[]> {
  const dir = ctx.env.CLAUDE_CONFIG_DIR || join(ctx.home, '.claude');
  const profile = await readJson(join(ctx.env.CLAUDE_CONFIG_DIR || ctx.home, '.claude.json'));
  if (profile === undefined) return [];
  const account = z.object({ oauthAccount: z.object({accountUuid: z.string().min(1), emailAddress: z.string().min(1)}).nullish() }).parse(profile).oauthAccount;
  if (!account) return [];
  const identity = { provider: 'claude' as const, accountKey: account.accountUuid, accountLabel: account.emailAddress };
  const result = await collectFor(identity, async () => {
    const config = settings.optional().parse(await readJson(join(dir, 'settings.json')));
    const env = { ...config?.env, ...ctx.env };
    if (config?.apiKeyHelper || otherAuth.some(k => !!env[k] && env[k] !== '0' && env[k] !== 'false')) return { windows: [] };
    const store = ctx.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
    const raw = await credentials(ctx, store === undefined ? dir : store || join(ctx.home, '.claude'));
    const oauth = auth.optional().parse(raw)?.claudeAiOauth;
    if (!oauth || (!oauth.subscriptionType && !oauth.scopes?.includes('user:inference'))) return { windows: [] };
    if (oauth.expiresAt != null && oauth.expiresAt <= Date.now()) throw new QuotaFailure('expired');
    const response = await quotaGet('https://api.anthropic.com/api/oauth/usage', {
      Authorization: 'Bearer ' + oauth.accessToken, 'anthropic-beta': 'oauth-2025-04-20',
    });
    return { ...parseClaudeUsage(response), ...(oauth.subscriptionType && {plan: oauth.subscriptionType}) };
  });
  return result.error || result.windows.length || result.plan ? [result] : [];
}
