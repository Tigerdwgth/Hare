import { useMemo } from 'react';
import { interpolate, pickPlural, type LooseParams } from '../i18n/catalog';
import { useLocale } from '../i18n/react';
import type { Entry, Locale, ParamNamesOf, ParamValue } from '../i18n/types';
import en from '../i18n/locales/en/projectPage';
import zh from '../i18n/locales/zh-CN/projectPage';

// The words of the project page come with its own chunk instead of the language file every page loads first.
const CATALOGS: Record<Locale, Record<Key, Entry>> = { 'zh-CN': zh, en };
type Key = keyof typeof zh;
type Params<K extends Key> = { [P in ParamNamesOf<typeof zh[K]>]: P extends 'count' ? number : ParamValue };
type Args<K extends Key> = [ParamNamesOf<typeof zh[K]>] extends [never] ? [] : [params: Params<K>];
export interface PageText { <K extends Key>(key: K, ...args: Args<K>): string; readonly locale: Locale }

export function usePageText(): PageText {
  const locale = useLocale();
  return useMemo(() => Object.assign(<K extends Key>(key: K, ...args: Args<K>) => {
    const entry: Entry = CATALOGS[locale][key], params = args[0] as LooseParams | undefined;
    return interpolate(typeof entry === 'string' ? entry : pickPlural(locale, entry, Number(params!.count)), params);
  }, { locale }), [locale]);
}
