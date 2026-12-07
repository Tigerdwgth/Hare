import { readFile } from 'node:fs/promises';
import { z } from 'zod';

export const PROVIDERS = ['claude', 'codex', 'agy', 'grok', 'opencode'] as const;
export const QUOTA_CODES = ['expired', 'unauthorized', 'request_failed', 'rate_limited', 'invalid_data', 'keychain_locked'] as const;
export type Provider = typeof PROVIDERS[number];
export type QuotaCode = typeof QUOTA_CODES[number];
export type QuotaContext = { home: string; machineId: string; env: NodeJS.ProcessEnv; retryAt?: number };
export type QuotaWindow = { id: string; label: string; minutes: number | null; remainingPercent: number; resetsAt: number | null };
export type QuotaIdentity = { provider: Provider; accountKey: string; accountLabel: string; plan?: string };
export type QuotaData = { windows: QuotaWindow[]; plan?: string; credits?: { hasCredits: boolean; unlimited: boolean; balance: string | null } };
export type QuotaRecord = QuotaIdentity & QuotaData & { fetchedAt: number; error?: { code: QuotaCode; retryAt?: number } };

export class QuotaFailure extends Error {
  code: QuotaCode;
  retryAt?: number;
  constructor(code: QuotaCode, retryAt?: number) {
    super(code);
    this.code = code;
    this.retryAt = retryAt;
  }
}

// Local sign-out, account changes and expiry must still be observed during a remote backoff.
export function checkBackoff(ctx: QuotaContext) {
  if (ctx.retryAt !== undefined && ctx.retryAt > Date.now()) throw new QuotaFailure('rate_limited', ctx.retryAt);
}

export async function readOptional(path: string) {
  try { return await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function readJson(path: string): Promise<unknown> {
  const content = await readOptional(path);
  return content === undefined ? undefined : JSON.parse(content);
}

// Upstream response bodies and subprocess errors can contain bearer credentials.
export function failureRecord(identity: QuotaIdentity, error: unknown): QuotaRecord {
  let code: QuotaCode = 'request_failed';
  if (error instanceof QuotaFailure) code = error.code;
  else if (error instanceof SyntaxError || error instanceof z.ZodError) code = 'invalid_data';
  const retryAt = error instanceof QuotaFailure ? error.retryAt : undefined;
  return { ...identity, windows: [], fetchedAt: Date.now(), error: { code, ...(retryAt !== undefined && { retryAt }) } };
}

export async function collectFor(identity: QuotaIdentity, load: () => Promise<QuotaData>): Promise<QuotaRecord> {
  try { return { ...identity, ...await load(), fetchedAt: Date.now() }; }
  catch (error) { return failureRecord(identity, error); }
}

export async function quotaGet(url: string, headers: Record<string, string>, missing?: (status: number, body: unknown) => boolean) {
  const res = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
  if (res.ok) return res.json();
  if (res.status === 429) {
    const retry = res.headers.get('retry-after');
    const time = retry === null ? NaN : /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
    throw new QuotaFailure('rate_limited', Number.isFinite(time) ? time : Date.now() + 300_000);
  }
  if (missing && (res.status === 403 || res.status === 404)) {
    const body = await res.text();
    const data = body && res.headers.get('content-type')?.includes('json') ? JSON.parse(body) : undefined;
    if (missing(res.status, data)) return null;
  }
  throw new QuotaFailure(res.status === 401 || res.status === 403 ? 'unauthorized' : 'request_failed');
}

export const percent = z.number().min(0).max(100);
export function resetTime(iso: string | null) {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new QuotaFailure('invalid_data');
  return ms === 0 ? null : ms;
}
