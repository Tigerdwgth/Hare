import { useT } from './i18n/react';
import { makeInputBase, useTheme } from './theme';

type SearchableSession = {
  sessionId: string;
  machineId?: string;
  cwd?: string;
  tool?: string;
  summary?: string;
};

export function matchesSession(session: SearchableSession, query: string) {
  const term = query.trim().toLowerCase();
  return [session.sessionId, session.machineId, session.cwd, session.tool, session.summary]
    .some(field => field?.toLowerCase().includes(term));
}

export default function SessionSearch({ query, onChange }: { query: string; onChange: (text: string) => void }) {
  const T = useTheme();
  const t = useT();
  return <input type="search" value={query} aria-label={t('sessions.search')}
    placeholder={t('sessions.search')} onChange={e => onChange(e.currentTarget.value)}
    style={{ ...makeInputBase(T), minHeight: T.controlSize, padding: '6px 10px' }} />;
}
