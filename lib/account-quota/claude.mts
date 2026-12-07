import { createHash } from 'node:crypto';
import { readKeychain } from './keychain.mts';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { z } from 'zod';
import { checkBackoff, collectFor, percent, QuotaFailure, quotaGet, readJson, resetTime } from './shared.mts';
import type { QuotaContext, QuotaRecord, QuotaWindow } from './shared.mts';

const usageWindow = z.object({ utilization: percent, resets_at: z.string().nullable() });
const scopeName = z.object({ display_name: z.string() }).nullish();
const meters = z.array(z.object({
  kind: z.string(), group: z.string(), percent, resets_at: z.string().nullable(),
  scope: z.object({ model: scopeName, surface: scopeName }).nullish(),
}));

export function parseClaudeUsage(data: unknown) {
  const { limits, ...fields } = z.record(z.string(), z.unknown()).parse(data);
  const windows = new Map<string, QuotaWindow>();
  for (const [id, entry] of Object.entries(fields)) {
    // 只有带 utilization 的才是额度窗口：seven_day_breakdown（各产品占比）这类同前缀的字段不是
    if (id === 'extra_usage' || typeof entry !== 'object' || entry === null || !('utilization' in entry)) continue;
    const weekly = id.startsWith('seven_day');
    const session = id.startsWith('five_hour');
    const { utilization, resets_at } = usageWindow.parse(entry);
    windows.set(id, {
      id, label: id.replace(/^(seven_day|five_hour)_?/, '').replaceAll('_', ' '),
      minutes: weekly ? 10080 : session ? 300 : null,
      remainingPercent: 100 - utilization, resetsAt: resetTime(resets_at),
    });
  }
  if (limits != null) {
    for (const row of meters.parse(limits)) {
      const names = [row.scope?.model?.display_name, row.scope?.surface?.display_name].filter(Boolean);
      const label = names.join(' · ');
      const weekly = row.group === 'weekly';
      const session = row.group === 'session';
      const prefix = weekly ? 'seven_day' : session ? 'five_hour' : row.kind;
      const id = label ? prefix + '_' + label.toLowerCase().replaceAll(' ', '_') : prefix;
      windows.set(id, { id, label: label || (weekly || session ? '' : row.kind), minutes: weekly ? 10080 : session ? 300 : null,
        remainingPercent: 100 - row.percent, resetsAt: resetTime(row.resets_at) });
    }
  }
  return { windows: [...windows.values()] };
}

export function keychainService(env: NodeJS.ProcessEnv) {
  const dir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR;
  return 'Claude Code-credentials' + (dir ? '-' + createHash('sha256').update(dir.normalize('NFC')).digest('hex').slice(0, 8) : '');
}

async function credentials(ctx: QuotaContext, dir: string) {
  if (process.platform === 'darwin') {
    const username = ctx.env.USER || userInfo().username;
    const account = /^[a-zA-Z0-9._-]+$/.test(username) ? username : 'claude-code-user';
    const text = await readKeychain(keychainService(ctx.env), account);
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
  'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_GATEWAY', 'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CODE_CUSTOM_OAUTH_URL'];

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
    checkBackoff(ctx);
    const response = await quotaGet('https://api.anthropic.com/api/oauth/usage', {
      Authorization: 'Bearer ' + oauth.accessToken, 'anthropic-beta': 'oauth-2025-04-20',
    });
    return { ...parseClaudeUsage(response), ...(oauth.subscriptionType && {plan: oauth.subscriptionType}) };
  });
  return result.error || result.windows.length || result.plan ? [result] : [];
}
