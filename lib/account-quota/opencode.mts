import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { z } from 'zod';
import { checkBackoff, collectFor, percent, QuotaFailure, quotaGet, readJson, readOptional, resetTime } from './shared.mts';
import type { QuotaContext, QuotaRecord, QuotaWindow } from './shared.mts';

const consoleServer = 'https://opencode.ai/console';
const keyUsage = 'https://opencode.ai/zen/go/v1/usage';
const providers = ['opencode-go', 'opencode'] as const;
const durations = { rolling: 300, weekly: 10080, monthly: 43200 };
const periods = ['rolling', 'weekly', 'monthly'] as const;
const timestamp = z.iso.datetime({ offset: true });
const goWindow = z.object({ status: z.enum(['ok', 'rate-limited']), percent, resetsAt: timestamp });
const goResponse = z.object({ usage: z.object({ rolling: goWindow, weekly: goWindow, monthly: goWindow }) });
const cents = z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]).pipe(z.number().nonnegative());
const meter = z.object({ usedMicroCents: cents, limitMicroCents: cents, resetsAt: timestamp.nullish() });
const statusResponse = z.object({ access: z.object({
  endsAt: timestamp.nullish(), meters: z.object({ fiveHour: meter, week: meter, month: meter }),
}).nullish() });

export function parseGoUsage(payload: unknown): QuotaWindow[] {
  const { usage } = goResponse.parse(payload);
  return periods.map(id => {
    const window = usage[id];
    return { id, minutes: durations[id], label: '', remainingPercent: window.status === 'rate-limited' ? 0 : 100 - window.percent,
      resetsAt: resetTime(window.resetsAt) };
  });
}

export function parseConsoleUsage(payload: unknown): QuotaWindow[] {
  const { access } = statusResponse.parse(payload);
  if (!access) return [];
  const { fiveHour: rolling, week: weekly, month: monthly } = access.meters;
  const meters = { rolling, weekly, monthly };
  return periods.map(id => {
    const { limitMicroCents: limit, usedMicroCents: used, resetsAt } = meters[id];
    const usedPercent = limit > 0 ? Math.min(100, used / limit * 100) : used > 0 ? 100 : 0;
    return { id, minutes: durations[id], label: '', remainingPercent: 100 - usedPercent, resetsAt: resetTime(resetsAt ?? access.endsAt ?? null) };
  });
}

const oauth = z.object({
  type: z.literal('oauth'), access: z.string().min(1), expires: z.number().nonnegative(),
  accountId: z.string().optional(), metadata: z.object({
    server: z.string().optional(), email: z.string().optional(), accountID: z.string().optional(),
    orgID: z.string().optional(), orgName: z.string().optional(),
  }).optional(),
});
const key = z.object({ type: z.enum(['key', 'api']), key: z.string().min(1) });
type Entry = { id?: string; label?: string; provider: string; value: unknown };
type Login = z.infer<typeof oauth> | z.infer<typeof key>;
const integration = z.object({ type: z.string() });
const sqlRow = z.object({ id: z.string(), integration_id: z.string(), label: z.string(), value: z.string() });
const entitlementError = z.object({ type: z.literal('error'), error: z.object({ type: z.literal('EntitlementError') }) });

async function readDatabase(file: string): Promise<Entry[] | undefined> {
  // v1 already used opencode.db for sessions. Presence of the credential table
  // identifies the new source of truth even if the user removed every login.
  try { await stat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='credential'").get()) return undefined;
    const rows = db.prepare("SELECT id, integration_id, label, value FROM credential WHERE integration_id IN ('opencode', 'opencode-go') ORDER BY active DESC, time_updated DESC").all();
    return rows.map(row => {
      const { id, integration_id, label, value } = sqlRow.parse(row);
      return { id, provider: integration_id, label, value: JSON.parse(value) };
    });
  } finally { db.close(); }
}

async function storedEntries(ctx: QuotaContext): Promise<Entry[]> {
  const data = join(ctx.env.XDG_DATA_HOME || join(ctx.home, '.local', 'share'), 'opencode');
  if (ctx.env.OPENCODE_DB === ':memory:') return [];
  const dbEntries = await readDatabase(resolve(data, ctx.env.OPENCODE_DB || 'opencode.db'));
  if (dbEntries !== undefined) return dbEntries;
  const raw = ctx.env.OPENCODE_AUTH_CONTENT ? JSON.parse(ctx.env.OPENCODE_AUTH_CONTENT) : await readJson(join(data, 'auth.json'));
  if (raw === undefined) return [];
  const auth = z.record(z.string(), z.unknown()).parse(raw);
  return providers.filter(p => Object.hasOwn(auth, p)).map(provider => ({ provider, value: auth[provider] }));
}

const settings = z.object({ apiKey: z.string().optional(), baseURL: z.string().optional() });
const providerSettings = z.object({ settings: settings.optional() }).optional();
const legacySettings = z.object({ options: settings.optional() }).optional();
const config = z.object({
  provider: z.object({ opencode: legacySettings, 'opencode-go': legacySettings }).optional(),
  providers: z.object({ opencode: providerSettings, 'opencode-go': providerSettings }).optional(),
});

// Only the user's global config supplies Go keys, never a workspace config.
async function configuredKeys(ctx: QuotaContext): Promise<Entry[]> {
  const dir = ctx.env.OPENCODE_CONFIG_DIR || join(ctx.env.XDG_CONFIG_HOME || join(ctx.home, '.config'), 'opencode');
  const files = ctx.env.OPENCODE_CONFIG ? [ctx.env.OPENCODE_CONFIG] : [join(dir, 'opencode.jsonc'), join(dir, 'opencode.json')];
  const result: Entry[] = [];
  for (const file of files) {
    const content = await readOptional(file);
    if (content === undefined) continue;
    const errors: ParseError[] = [];
    const parsed = parseJsonc(content, errors, { allowTrailingComma: true });
    if (errors.length) throw new QuotaFailure('invalid_data');
    const cfg = config.parse(parsed);
    for (const provider of providers) {
      const options = cfg.providers?.[provider]?.settings ?? cfg.provider?.[provider]?.options;
      if (!options?.apiKey || options.baseURL && !/^https:\/\/opencode\.ai\/zen\/(?:go\/)?v1\/?$/.test(options.baseURL)) continue;
      const selected = options.apiKey === '{env:OPENCODE_API_KEY}' ? ctx.env.OPENCODE_API_KEY : options.apiKey;
      if (selected && !selected.startsWith('{')) result.push({ provider, value: { type: 'key', key: selected } });
    }
  }
  if (ctx.env.OPENCODE_API_KEY) result.push({ provider: 'opencode-go', value: { type: 'key', key: ctx.env.OPENCODE_API_KEY } });
  return result;
}

function fingerprint(secret: string) {
  return createHash('sha256').update('hare:opencode-go:').update(secret).digest('hex');
}

function identify(login: Login, entry: Entry, ctx: QuotaContext) {
  if (login.type !== 'oauth') {
    // The key-based usage response omits member and workspace identifiers.
    const hash = fingerprint(login.key);
    const label = entry.label;
    const accountLabel = label && !['default', 'api key'].includes(label.toLowerCase()) && !label.includes(login.key)
      ? label : 'Go · ' + hash.slice(0, 8);
    return { provider: 'opencode' as const, accountKey: 'key:' + hash, accountLabel };
  }
  const meta = login.metadata;
  const member = meta?.accountID || login.accountId || meta?.email || [ctx.machineId, entry.id ?? 'opencode'].join('/');
  // Go Teams meters belong to a member in a particular workspace.
  const accountLabel = meta?.email || member;
  return { provider: 'opencode' as const, accountKey: JSON.stringify([member, meta?.orgID ?? null]),
    accountLabel: meta?.orgName ? accountLabel + ' · ' + meta.orgName : accountLabel };
}

async function query(login: Login, ctx: QuotaContext) {
  if (login.type === 'oauth') {
    if (login.expires && login.expires <= Date.now()) throw new QuotaFailure('expired');
    checkBackoff(ctx);
    const headers: Record<string, string> = { Authorization: 'Bearer ' + login.access, Accept: 'application/json' };
    if (login.metadata?.orgID) headers['x-org-id'] = login.metadata.orgID;
    const response = await quotaGet(consoleServer + '/api/go/status', headers, status => status === 404);
    return response === null ? [] : parseConsoleUsage(response);
  }
  checkBackoff(ctx);
  const response = await quotaGet(keyUsage, { Authorization: 'Bearer ' + login.key, Accept: 'application/json' },
    (status, body) => status === 403 && entitlementError.safeParse(body).success);
  return response === null ? [] : parseGoUsage(response);
}

export async function collectOpenCode(ctx: QuotaContext): Promise<QuotaRecord[]> {
  const entries = [...await storedEntries(ctx), ...await configuredKeys(ctx)];
  const seen = new Set<string>();
  const records: QuotaRecord[] = [];
  let backoff: QuotaFailure | undefined;
  for (const entry of entries) {
    const { type } = integration.parse(entry.value);
    if (type !== 'key' && type !== 'api' && !(entry.provider === 'opencode' && type === 'oauth')) continue;
    const login = (type === 'oauth' ? oauth : key).parse(entry.value);
    if (login.type === 'oauth' && login.metadata?.server &&
        ![consoleServer, 'https://console.opencode.ai'].includes(login.metadata.server.replace(/\/$/, ''))) continue;
    const identity = identify(login, entry, ctx);
    if (seen.has(identity.accountKey)) continue;
    seen.add(identity.accountKey);
    const record = await collectFor(identity, async () => {
      if (backoff) throw backoff;
      const windows = await query(login, ctx);
      return { windows, plan: 'OpenCode Go' };
    });
    if (record.error || record.windows.length) records.push(record);
    if (record.error?.code === 'rate_limited') backoff = new QuotaFailure('rate_limited', record.error.retryAt);
  }
  return records;
}
