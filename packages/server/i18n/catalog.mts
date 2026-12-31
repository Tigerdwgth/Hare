// packages/server/i18n/catalog.mts
// relay 自己拼文字时用的取词工具（docs/i18n.md 第 10 节）：没有前端替它渲染的地方才用，现在是通知正文（notify.mts）
// 和预览的提示页（preview.mts）。

export type Locale = 'zh-CN' | 'en';

/** 另一种语言的词条：键与源语言一模一样，少一个、多一个类型检查都报错。 */
export type Translation<D> = { readonly [K in keyof D]: string };

/** 两份词条 → 取词函数：按语言取词，再把 `{name}` 换成参数。 */
export function translator<D extends Readonly<Record<string, string>>>(zh: D, en: Translation<D>) {
  const catalogs = { 'zh-CN': zh, en };
  return (locale: Locale, key: keyof D & string, params: Readonly<Record<string, string>> = {}): string =>
    catalogs[locale][key].replace(/\{(\w+)\}/g, (whole, name: string) => params[name] ?? whole);
}
