// React 侧：订阅当前语言（切换立即重新渲染，不刷新页面）。
//
// 没有另起一个 Context Provider：当前语言本来就是一份全局状态（非组件代码也要读），
// useSyncExternalStore 直接订阅它，memo 过的组件也照样收到更新，不存在「Provider 之外取不到」的情况。
import { Fragment, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { templateOf, translate, type LooseParams, type MessageKey, type TArgs } from './catalog';
import { getLocaleState, subscribeLocale, type LocaleState } from './store';
import type { Locale } from './types';

/** 当前语言的完整状态（来源、是否待写入账号）。 */
export function useLocaleState(): LocaleState {
  return useSyncExternalStore(subscribeLocale, getLocaleState, getLocaleState);
}

/** 当前语言。只用 format.ts 里的格式化函数、不用 t 的组件也要调它，切换时才会重新渲染。 */
export function useLocale(): Locale {
  return useLocaleState().locale;
}

export type RichParams = Readonly<Record<string, ReactNode>>;

export interface TFunction {
  <K extends MessageKey>(key: K, ...args: TArgs<K>): string;
  /** 参数可以是 React 节点（加粗的名字、链接、代码块）：返回节点数组，直接放进 JSX。 */
  rich(key: MessageKey, params: RichParams): ReactNode;
  readonly locale: Locale;
}

const PLACEHOLDER = /\{(\w+)\}/g;

/** 把模板按占位符切开，字符串参数直接拼进去，节点参数原样放进数组。 */
export function renderRich(template: string, params: RichParams): ReactNode {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of template.matchAll(PLACEHOLDER)) {
    const at = m.index ?? 0;
    if (at > last) out.push(template.slice(last, at));
    out.push(m[1] in params ? params[m[1]] : m[0]);
    last = at + m[0].length;
  }
  if (last < template.length) out.push(template.slice(last));
  return out.map((part, i) => <Fragment key={i}>{part}</Fragment>);
}

/** 组件里取词：const t = useT(); t('common.save')。语言不变时返回同一个函数（可以放进 deps）。 */
export function useT(): TFunction {
  const locale = useLocale();
  return useMemo(() => makeT(locale), [locale]);
}

/** 绑定到某种语言的取词函数（useT 的实现；测试里也可以直接拿某种语言的 t）。 */
export function makeT(locale: Locale): TFunction {
  const t = <K extends MessageKey>(key: K, ...args: TArgs<K>) => translate(locale, key, args[0] as LooseParams | undefined);
  return Object.assign(t, {
    rich: (key: MessageKey, params: RichParams) => {
      const counted = typeof params.count === 'number' ? { count: params.count } : undefined;
      return renderRich(templateOf(locale, key, counted), params);
    },
    locale,
  });
}
