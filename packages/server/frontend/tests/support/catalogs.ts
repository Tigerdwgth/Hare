// 两种语言的完整词条（直接引 locale 文件）。线上的 src/i18n/catalog.ts 按语言懒加载，测试要同时比对两份时从这里拿。
import zhCN from '../../src/i18n/locales/zh-CN';
import en from '../../src/i18n/locales/en';
import type { Locale } from '../../src/i18n';
import type { CatalogShape } from '../../src/i18n/types';
import type { SourceCatalog } from '../../src/i18n/catalog';

export const CATALOGS: Readonly<Record<Locale, CatalogShape<SourceCatalog>>> = { 'zh-CN': zhCN, en };
