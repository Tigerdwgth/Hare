import { formatNumber } from './i18n';
import type { TFunction } from './i18n/react';

export const providers = ['claude', 'codex', 'agy', 'grok', 'opencode'] as const;

export type Provider = typeof providers[number];
export interface QuotaWindow {
  id: string;
  label: string;
  minutes: number | null;
  remainingPercent: number;
  resetsAt: number | null;
}
interface QuotaError {
  machineId: string;
  code: 'expired' | 'unauthorized' | 'request_failed' | 'rate_limited' | 'invalid_data' | 'keychain_locked';
  fetchedAt: number;
  retryAt?: number;
}
export interface AccountQuota {
  provider: Provider;
  accountKey: string;
  accountLabel: string;
  plan?: string;
  windows: QuotaWindow[];
  fetchedAt: number;
  machines: string[];
  errors: QuotaError[];
  credits?: { hasCredits: boolean; unlimited: boolean; balance: string | null };
}

export const WEEK = 7 * 24 * 60;
export const MINUTE = 60_000;
export const DAY_MINUTES = 24 * 60;

/** 距重置还剩多久，按分钟向上取整：整天数和不满一天的零头分钟。 */
export function untilReset(resetsAt: number, now: number) {
  const minutes = Math.max(0, Math.ceil((resetsAt - now) / MINUTE));
  return { minutes, days: Math.floor(minutes / DAY_MINUTES), rest: minutes % DAY_MINUTES };
}

export function summaryWindow(windows: QuotaWindow[]) {
  const weekly = windows.filter(w => w.minutes === WEEK);
  const candidates = weekly.length ? weekly : windows;
  return candidates.reduce<QuotaWindow | undefined>((best, w) => {
    if (!best) return w;
    const duration = w.minutes ?? 0;
    const longest = best.minutes ?? 0;
    return duration > longest || (duration === longest && w.remainingPercent < best.remainingPercent) ? w : best;
  }, undefined);
}

export function level(percent: number) {
  return percent < 20 ? 'danger' : percent <= 50 ? 'warning' : 'normal';
}

export function percentText(percent: number, t: TFunction) {
  return formatNumber(percent / 100, { style: 'percent', maximumFractionDigits: 1 }, t.locale);
}

export function windowName(w: QuotaWindow, t: TFunction) {
  let duration: string;
  switch (w.minutes) {
    case WEEK: duration = t('quota.weekly'); break;
    case 300: duration = t('quota.fiveHours'); break;
    case 1440: duration = t('quota.daily'); break;
    case 43200: duration = t('quota.monthly'); break;
    case null: return w.label || t('quota.period');
    default: duration = w.minutes % 60 === 0
      ? t('quota.hours', { count: w.minutes / 60 }) : t('quota.minutes', { count: w.minutes });
  }
  return w.label ? t('quota.modelWindow', { model: w.label, window: duration }) : duration;
}

export function errorText(error: QuotaError, provider: string, t: TFunction) {
  const keys = {
    expired: 'quota.expired', unauthorized: 'quota.unauthorized', request_failed: 'quota.requestFailed',
    rate_limited: 'quota.rateLimited', invalid_data: 'quota.invalidData', keychain_locked: 'quota.keychainLocked',
  } as const;
  return t(keys[error.code], { machine: error.machineId, provider });
}
