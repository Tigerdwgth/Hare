// 跟语言有关的格式：相对时间、时长、日期时刻、文件大小、数字、列表。
// 默认取当前界面语言，也可以显式传 locale（测试、服务端对拍）。
//
// 相对时间为什么不直接用 Intl.RelativeTimeFormat：它的中文输出是「3分钟前」（数字与单位之间没有空格），
// 和本项目一直以来的「3 分钟前」不一致，「刚刚」它也给不出来（numeric:'auto' 给的是「现在」）。
// 所以相对时间与时长走词条（time 功能域）+ Intl.PluralRules 选单复数；日期、时刻、数字用 Intl。
import { translate } from './catalog';
import { getLocale } from './store';
import type { Locale } from './types';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface RelativeOptions {
  now?: number;
  /** long：「3 分钟前 / 3 minutes ago」；short：「3m」（会话列表右侧那一小列） */
  style?: 'long' | 'short';
  locale?: Locale;
}

/** 某个时刻距今多久：刚刚 / 3 分钟前 / 2 小时前 / 5 天前。时间戳在未来时按刚刚算。 */
export function formatRelativeTime(at: number, { now = Date.now(), style = 'long', locale = getLocale() }: RelativeOptions = {}): string {
  const diff = Math.max(0, now - at);
  const short = style === 'short';
  if (diff < MINUTE) return translate(locale, short ? 'time.shortJustNow' : 'time.justNow');
  if (diff < HOUR) return translate(locale, short ? 'time.shortMinutes' : 'time.minutesAgo', { count: Math.floor(diff / MINUTE) });
  if (diff < DAY) return translate(locale, short ? 'time.shortHours' : 'time.hoursAgo', { count: Math.floor(diff / HOUR) });
  return translate(locale, short ? 'time.shortDays' : 'time.daysAgo', { count: Math.floor(diff / DAY) });
}

/** 一段时长：5 分钟 / 3 小时 / 2 天（取最大的那个整单位）。不足一分钟时给「刚刚」，withSeconds 为真则给「45 秒」。 */
export function formatDuration(ms: number, { locale = getLocale(), withSeconds = false }: { locale?: Locale; withSeconds?: boolean } = {}): string {
  const span = Math.max(0, ms);
  if (span < MINUTE) {
    return withSeconds
      ? translate(locale, 'time.durationSeconds', { count: Math.floor(span / 1000) })
      : translate(locale, 'time.justNow');
  }
  if (span < HOUR) return translate(locale, 'time.durationMinutes', { count: Math.floor(span / MINUTE) });
  if (span < DAY) return translate(locale, 'time.durationHours', { count: Math.floor(span / HOUR) });
  return translate(locale, 'time.durationDays', { count: Math.floor(span / DAY) });
}

const dateTimeCache = new Map<string, Intl.DateTimeFormat>();
function dateTimeFormat(locale: Locale, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let fmt = dateTimeCache.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, options);
    dateTimeCache.set(key, fmt);
  }
  return fmt;
}

/** 按 Intl.DateTimeFormat 格式化一个时刻（options 同 Intl）。 */
export function formatDateTime(at: number | Date, options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' }, locale: Locale = getLocale()): string {
  return dateTimeFormat(locale, options).format(at);
}

/** 时:分（24 小时制，两种语言一样写成 14:05）。 */
export function formatClock(at: number | Date, { seconds = false }: { seconds?: boolean } = {}): string {
  const d = at instanceof Date ? at : new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return seconds ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` : `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 文件大小：512 B / 1.5 KB / 12 KB / 3.2 MB / 1.1 GB。单位两种语言相同；不加千分位（「1000 KB」，和原来一致）。 */
export function formatBytes(bytes: number, locale: Locale = getLocale()): string {
  const num = (value: number, digits: number) => new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false }).format(value);
  if (bytes < 1024) return `${num(bytes, 0)} B`;
  if (bytes < 1024 * 1024) return `${num(bytes / 1024, bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${num(bytes / 1024 / 1024, 1)} MB`;
  return `${num(bytes / 1024 / 1024 / 1024, 1)} GB`;
}

/** 数字（带千分位）。 */
export function formatNumber(value: number, options: Intl.NumberFormatOptions = {}, locale: Locale = getLocale()): string {
  return new Intl.NumberFormat(locale, options).format(value);
}

/** 列表：中文「甲、乙和丙」，英文「a, b, and c」（type 同 Intl.ListFormat）。 */
export function formatList(items: readonly string[], type: 'conjunction' | 'disjunction' | 'unit' = 'conjunction', locale: Locale = getLocale()): string {
  return new Intl.ListFormat(locale, { type, style: 'long' }).format(items);
}
