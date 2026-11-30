// 词条的类型约束（docs/i18n.md 第 2 节）。
//
// 简体中文那份是「源」：键集合、哪些词条带数量、每条要哪些插值参数，都从它的字面量类型推出来。
// 别的语言用 CatalogShape<源> 标注 —— 少一个键、多一个键、把带数量的词条写成普通字符串，
// `npm run typecheck` 都会报错。

export const LOCALES = ['zh-CN', 'en'] as const;
export type Locale = typeof LOCALES[number];

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

/** Intl.PluralRules 的类别。中文只有 other；英文用 one / other。 */
export type PluralCategory = Intl.LDMLPluralRule;

/** 带数量的词条：按 Intl.PluralRules(locale).select(count) 挑一个，没有那一类就用 other。 */
export type PluralForms = { readonly other: string } & { readonly [C in Exclude<PluralCategory, 'other'>]?: string };

export type Entry = string | PluralForms;
export type Domain = { readonly [key: string]: Entry };
export type Catalog = { readonly [domain: string]: Domain };

/** 一个功能域在另一种语言里必须长成的样子：键一模一样，带数量的仍带数量。 */
export type DomainShape<D> = { readonly [K in keyof D]: D[K] extends string ? string : PluralForms };
/** 整份词条在另一种语言里必须长成的样子。 */
export type CatalogShape<C> = { readonly [D in keyof C]: DomainShape<C[D]> };

/** 字符串里 `{name}` 形式的占位符名。 */
export type Placeholders<S> = S extends `${string}{${infer P}}${infer Rest}` ? P | Placeholders<Rest> : never;

/** 一条词条需要的参数名：带数量的词条一定要 count。 */
export type ParamNamesOf<E> = E extends string
  ? Placeholders<E>
  : E extends PluralForms ? Placeholders<E[keyof E] & string> | 'count' : never;

export type ParamValue = string | number;
