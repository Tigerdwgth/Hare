import { useT } from './i18n/react';
import { SESSION_SEARCH_ATTR } from './session-shortcuts';
import { isMacPlatform } from './terminal-clipboard-keys';
import { makeInputBase, useTheme } from './theme';

/** 会话搜索。快捷键见 session-shortcuts.ts，悬停提示里写着；回车 / ↑↓ 由侧栏根节点接（handleSearchKey） */
export default function SessionSearch({ query, onChange }: { query: string; onChange: (text: string) => void }) {
  const T = useTheme();
  const t = useT();
  const searchKey = isMacPlatform(navigator.platform) ? '⌘K' : 'Ctrl+K';
  return <input type="search" value={query} aria-label={t('sessions.search')} {...{ [SESSION_SEARCH_ATTR]: '' }}
    title={t('sessions.searchShortcutTitle', { searchKey })}
    placeholder={t('sessions.search')} onChange={e => onChange(e.currentTarget.value)}
    style={{ ...makeInputBase(T), minHeight: T.controlSize, padding: '6px 10px' }} />;
}
