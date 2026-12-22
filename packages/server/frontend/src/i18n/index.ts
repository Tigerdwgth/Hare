// 界面多语言的入口（用法见 docs/i18n.md）。
//
//   组件里：   const t = useT();  t('common.cancel')  t('sessions.count', { count: n })
//   非组件里： import { t } from './i18n';  —— 取的是调用那一刻的语言
//
// 组件必须经 useT() / useLocale() 订阅，切换语言时才会重新渲染；只在组件外调 t() 的组件不会跟着变。
import { translate, type MessageKey, type TArgs, type LooseParams } from './catalog';
import { getLocale } from './store';

export { LOCALES, isLocale, type Locale } from './types';
export type { MessageKey, PlainMessageKey, TArgs } from './catalog';
export { translate, loadCatalog, hasCatalog } from './catalog';
export {
  LOCALE_NAMES, LOCALE_STORAGE_KEY, guessLocale, getLocale, getLocaleState, subscribeLocale,
  chooseLocale, applyAccountLocale, markLocalePushed, bootLocale,
  type LocaleSource, type LocaleState,
} from './store';
export {
  formatRelativeTime, formatDuration, formatDateTime, formatClock, formatBytes, formatNumber, formatList,
} from './format';

/** 按当前界面语言取词并插值。 */
export function t<K extends MessageKey>(key: K, ...args: TArgs<K>): string {
  return translate(getLocale(), key, args[0] as LooseParams | undefined);
}
