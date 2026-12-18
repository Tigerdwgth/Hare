import { useT } from './i18n/react';
import { makeInputBase, useTheme } from './theme';

type SearchableSession = {
  sessionId: string;
  machineId?: string;
  cwd?: string;
  tool?: string;
};

/** folderPath：会话所在文件夹的完整路径（见 folder-tree.js 的 folderPathMap），搜文件夹名也能找到里面的会话。 */
export function matchesSession(session: SearchableSession, query: string, folderPath?: string) {
  const term = query.trim().toLowerCase();
  return [session.sessionId, session.machineId, session.cwd, session.tool, folderPath]
    .some(field => field?.toLowerCase().includes(term));
}

export default function SessionSearch({ query, onChange }: { query: string; onChange: (text: string) => void }) {
  const T = useTheme();
  const t = useT();
  return <input type="search" value={query} aria-label={t('sessions.search')}
    placeholder={t('sessions.search')} onChange={e => onChange(e.currentTarget.value)}
    style={{ ...makeInputBase(T), minHeight: T.controlSize, padding: '6px 10px' }} />;
}
