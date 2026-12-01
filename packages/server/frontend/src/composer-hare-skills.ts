import { hareActions, type HareAction } from './composer-hare-actions';
import { translate, type MessageKey, type Locale } from './i18n';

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
    const nameKey: MessageKey = `composerActions.${row.id}`;
    const hintKey: MessageKey = `composerActions.${row.id}Hint`;
    const name = translate(locale, nameKey);
    const description = translate(locale, hintKey);
    const command = row.cli.replace(/\{(\w+)\}/g, (_, key: string) => translate(locale, `composerActions.${key}`));
    const template = translate(locale, row.id === 'migrationStart' ? 'composerActions.startMigration' : 'composerActions.useTool', {
      name, tool: toolSignature(row), command,
    });
    const search = [name, description, translate(otherLocale, nameKey), translate(otherLocale, hintKey), row.tool, row.cli].join(' ');
    return { id: row.id, group: row.group, name, description, template, search };
  });
}
