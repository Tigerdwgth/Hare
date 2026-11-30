// packages/server/i18n/notify.mts
// 手机 / 飞书通知正文的服务端词条（docs/i18n.md 第 10 节）。relay 在把通知发出去的那一刻就得
// 把标题、正文、按钮文字拼好 —— 推送服务与飞书机器人那边没有前端、做不了按界面语言渲染，
// 所以 relay 自己带一份小词条：zh-CN 与 en 两份，键集合在类型层面必须一致（少一个键、多一个键
// `npm run typecheck` 都报错），支持 `{name}` 插值与英文单复数。
//
// 收件人的语言偏好在 users.language（auth.js 的 getProfile 读）；没设过就用中文（保持现状）。
// 前端那份词条目录（frontend/src/i18n/locales/）不在这里复用：这是给服务端进程自己拼句子的，
// 与前端按 code 渲染是两条路，别 require 进来。

const zh = {
  'kind.permission': '等你确认',
  'kind.done': '做完了',
  'kind.ask': '在问你',
  'title.permission': '{name} 等你确认',
  'title.done': '{name} 做完了',
  'title.ask': '{name} 在问你',
  'body.ask': '{machine} · 点开回答',
  'body.view': '{machine} · 点开查看',
  'test.title': 'Hare 通知测试',
  'test.body': '收到这条说明通知通了',
  'button.mobile': '手机打开',
  'button.desktop': '电脑打开',
} as const;

export const LOCALES = ['zh-CN', 'en'] as const;
export type Locale = (typeof LOCALES)[number];

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

/** 带数量的词条：按 Intl.PluralRules(locale).select(count) 挑形式，没有那一类就用 other。 */
type PluralForms = { other: string } & { [C in Exclude<Intl.LDMLPluralRule, 'other'>]?: string };
type Entry = string | PluralForms;

/** 另一种语言里每个键必须长成的样子：键一模一样，带数量的仍带数量。 */
type Shape<D> = { readonly [K in keyof D]: D[K] extends string ? string : PluralForms };

const en: Shape<typeof zh> = {
  'kind.permission': 'needs you',
  'kind.done': 'finished',
  'kind.ask': 'is asking you',
  'title.permission': '{name} needs you',
  'title.done': '{name} finished',
  'title.ask': '{name} is asking you',
  'body.ask': '{machine} · Tap to reply',
  'body.view': '{machine} · Tap to view',
  'test.title': 'Hare notification test',
  'test.body': 'You got this because notifications are working',
  'button.mobile': 'Open on phone',
  'button.desktop': 'Open on computer',
};

type Catalog = { readonly [K in keyof typeof zh]: Entry };
const CATALOGS: Record<Locale, Catalog> = { 'zh-CN': zh, en };

export type MessageKey = keyof typeof zh & string;
type Params = Readonly<Record<string, string | number | undefined>>;

const PLACEHOLDER = /\{(\w+)\}/g;

function interpolate(template: string, params?: Params): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER, (whole, name: string) => {
    const value = params[name];
    return value === undefined ? whole : String(value);
  });
}

const pluralRulesCache = new Map<Locale, Intl.PluralRules>();
function pluralRules(locale: Locale): Intl.PluralRules {
  let rules = pluralRulesCache.get(locale);
  if (!rules) {
    rules = new Intl.PluralRules(locale);
    pluralRulesCache.set(locale, rules);
  }
  return rules;
}

/** 按指定语言取词并插值；带数量的键按 count 挑单复数。键不存在时原样返回键名（一眼能看出漏了词条）。 */
export function t(locale: Locale, key: MessageKey, params?: Params): string {
  const entry = CATALOGS[locale][key];
  if (entry === undefined) return key;
  const template = typeof entry === 'string'
    ? entry
    : entry[pluralRules(locale).select(Number(params?.count ?? 0))] ?? entry.other;
  return interpolate(template, params);
}
