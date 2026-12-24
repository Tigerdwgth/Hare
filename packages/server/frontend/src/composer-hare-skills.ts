import { hareActions, type HareAction } from './composer-hare-actions';
import type { Locale } from './i18n';
import { interpolate } from './i18n/catalog';
import zhActions from './i18n/locales/zh-CN/composerActions';
import enActions from './i18n/locales/en/composerActions';

// 两种语言的名字都能搜到，所以两份都带上。只有这里用到它们：不放进首屏要下载的词条（locales/*/index.ts）
const ACTIONS: Readonly<Record<Locale, Readonly<Record<string, string>>>> = { 'zh-CN': zhActions, en: enActions };

export interface HareSkill {
  id: string;
  group: 'a2a' | 'orchestration';
  name: string;
  description: string;
  template: string;
  search: string;
}

function toolSignature({ tool, args }: HareAction): string {
  const fields = Object.entries(args).map(([key, value]) => {
    // User-supplied values occur just once, in the editable command below the signature.
    if (Array.isArray(value) || value === '@' || value === '#' || String(value).startsWith('{')) return key;
    return `${key}=${value}`;
  });
  return fields.length ? `${tool}(${fields.join(', ')})` : tool;
}

export function getHareSkills(locale: Locale): HareSkill[] {
  const otherLocale = locale === 'en' ? 'zh-CN' : 'en';
  return hareActions.map(row => {
    const texts = ACTIONS[locale], other = ACTIONS[otherLocale];
    const name = texts[row.id], description = texts[`${row.id}Hint`];
    const command = interpolate(row.cli, texts);
    const template = interpolate(row.id === 'migrationStart' ? texts.startMigration : texts.useTool, { name, tool: toolSignature(row), command });
    const search = [name, description, other[row.id], other[`${row.id}Hint`], row.tool, row.cli].join(' ');
    return { id: row.id, group: row.group, name, description, template, search };
  });
}
