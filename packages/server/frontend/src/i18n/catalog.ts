// 词条表与取词。当前语言、切换、记忆见 ./store.ts。
//
// 两种语言的词条各是一个懒加载分块，首屏只下载当前语言那份：入口在 createRoot 之前 await loadCatalog，
// 切换语言时 store 先等新语言加载完再切（docs/i18n.md）。t() 仍是同步的，只查已经加载的词条。
import type zhCN from './locales/zh-CN';
import type { CatalogShape, Entry, Locale, ParamNamesOf, ParamValue, PluralForms } from './types';

/** 源语言的词条类型：键集合与参数都从它推出来 */
export type SourceCatalog = typeof zhCN;
type LocaleCatalog = CatalogShape<SourceCatalog>;

const IMPORTERS: Readonly<Record<Locale, () => Promise<{ default: LocaleCatalog }>>> = {
  'zh-CN': () => import('./locales/zh-CN'),
  en: () => import('./locales/en'),
};
const catalogs: Partial<Record<Locale, LocaleCatalog>> = {};
const loading = new Map<Locale, Promise<void>>();

/** 这种语言的词条已经加载了吗（加载完才能同步取词）。 */
export function hasCatalog(locale: Locale): boolean {
  return catalogs[locale] !== undefined;
}

/** 加载一种语言的词条；同一种语言并发调用共用一次下载，失败了下次再调会重试。 */
export function loadCatalog(locale: Locale): Promise<void> {
  if (hasCatalog(locale)) return Promise.resolve();
  let pending = loading.get(locale);
  if (!pending) {
    pending = IMPORTERS[locale]().then(
      (module) => { catalogs[locale] = module.default; },
      (error: unknown) => { loading.delete(locale); throw error; },
    );
    loading.set(locale, pending);
  }
  return pending;
}

type DomainName = keyof SourceCatalog & string;

/** 所有合法的键：`功能域.键名`，例如 'common.cancel'。 */
export type MessageKey = { [D in DomainName]: `${D}.${keyof SourceCatalog[D] & string}` }[DomainName];

type EntryOf<K extends string> = K extends `${infer D}.${infer N}`
  ? D extends DomainName ? N extends keyof SourceCatalog[D] ? SourceCatalog[D][N] : never : never
  : never;

/** 某个键要的参数：没有占位符的键不收参数；带数量的键 count 必须是数字。 */
export type ParamsOf<K extends MessageKey> = { [P in ParamNamesOf<EntryOf<K>>]: P extends 'count' ? number : ParamValue };

/** 不带占位符的键（可以存进变量 / 表格再统一 t(key) 的那种，例如页签名表）。 */
export type PlainMessageKey = { [K in MessageKey]: [ParamNamesOf<EntryOf<K>>] extends [never] ? K : never }[MessageKey];

/** t(key) 的剩余参数：没有占位符时不许传，有占位符时必须传齐。 */
export type TArgs<K extends MessageKey> = [ParamNamesOf<EntryOf<K>>] extends [never] ? [] : [params: ParamsOf<K>];

/** 运行时用的宽松形状（类型约束只在 TS 调用方身上，.jsx 调用方靠 i18n:check 核对键名） */
export type LooseParams = Readonly<Record<string, ParamValue | undefined>>;

const pluralRulesCache = new Map<Locale, Intl.PluralRules>();
function pluralRules(locale: Locale): Intl.PluralRules {
  let rules = pluralRulesCache.get(locale);
  if (!rules) {
    rules = new Intl.PluralRules(locale);
    pluralRulesCache.set(locale, rules);
  }
  return rules;
}

/** 找到一条词条；键不存在（只可能来自没做类型检查的 .jsx 里的笔误）返回 undefined。那种语言必须已经加载。 */
export function lookup(locale: Locale, key: string): Entry | undefined {
  const dot = key.indexOf('.');
  if (dot <= 0) return undefined;
  // 只认自有属性：'errors.constructor' 这种来自服务端的 code 不能摸到 Object.prototype 上去
  const catalog = catalogs[locale] as Readonly<Record<string, Readonly<Record<string, Entry>>>> | undefined;
  if (!catalog) throw new Error(`i18n: the ${locale} catalog is used before loadCatalog() finished`);
  const domainName = key.slice(0, dot);
  const name = key.slice(dot + 1);
  if (!Object.hasOwn(catalog, domainName) || !Object.hasOwn(catalog[domainName], name)) return undefined;
  return catalog[domainName][name];
}

/** 带数量的词条按 Intl.PluralRules 挑形式；那一类没写就用 other。 */
export function pickPlural(locale: Locale, forms: PluralForms, count: number): string {
  const category = pluralRules(locale).select(count);
  return forms[category] ?? forms.other;
}

const PLACEHOLDER = /\{(\w+)\}/g;

/** 把 `{name}` 换成参数值；没给的占位符原样留着，一眼能看出漏传了什么。 */
export function interpolate(template: string, params?: LooseParams): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER, (whole, name: string) => {
    const value = params[name];
    return value === undefined ? whole : String(value);
  });
}

/** 词条在给定参数下的模板（还没插值）。 */
export function templateOf(locale: Locale, key: string, params?: LooseParams): string {
  const entry = lookup(locale, key);
  if (entry === undefined) return key;
  if (typeof entry === 'string') return entry;
  const count = Number(params?.count ?? 0);
  return pickPlural(locale, entry, count);
}

/** 按指定语言取词并插值。 */
export function translate(locale: Locale, key: string, params?: LooseParams): string {
  return interpolate(templateOf(locale, key, params), params);
}

/** 一条词条里出现的占位符名（测试用它核对两种语言的参数一致）。 */
export function placeholdersOf(entry: Entry): string[] {
  const texts = typeof entry === 'string' ? [entry] : Object.values(entry).filter((v): v is string => typeof v === 'string');
  const names = new Set<string>();
  for (const text of texts) for (const m of text.matchAll(PLACEHOLDER)) names.add(m[1]);
  return [...names].sort();
}
