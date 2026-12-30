import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Docs } from '../docs/FolderDocsProvider';
import { describeServerMessage } from '../i18n/server-errors';
import { parseWsMessage } from '../ws-message';
import type { KeptPage } from './project-work';
import { UNFILED, keyOf } from './waiting';

const PROJECT_DOCS = 'project-docs/1';

/**
 * What the relay keeps for this page besides todos and documents: directories, and documents of sessions that have ended
 * (packages/server/project-pages.mts). Read when the page is shown, and again when the relay says it has changed or when
 * a session of the project comes or goes. `kept` is null until the first answer, and always on a relay without it.
 */
export function usePageDocuments(folderId: string, token: string, visible: boolean) {
  const { client: { ws }, features, sessions } = useContext(Docs)!;
  const supported = folderId !== UNFILED && !!features?.includes(PROJECT_DOCS);
  const [kept, setKept] = useState<KeptPage | null>(null), [error, setError] = useState('');
  /** Why the last change was not kept. Reading again does not take that back; it goes with the page. */
  const [refused, setRefused] = useState('');
  useEffect(() => (visible ? () => setRefused('') : undefined), [visible]);
  const newest = useRef(0), ticket = useRef(token);
  useEffect(() => { ticket.current = token; }, [token]);
  /** Resolves to what went wrong, or null. */
  const call = useCallback(async (change?: object): Promise<string | null> => {
    const id = ++newest.current;
    try {
      const response = await fetch(`/api/project-folders/${encodeURIComponent(folderId)}/page`, {
        headers: { Authorization: `Bearer ${ticket.current}`, ...(change && { 'Content-Type': 'application/json' }) },
        ...(change && { method: 'POST', body: JSON.stringify(change) }),
      });
      const answer = await response.json();
      if (!response.ok) return describeServerMessage(answer, response.statusText);
      if (id === newest.current) setKept(answer);
      return null;
    } catch (error) { return (error as Error).message; }
  }, [folderId]);
  const live = sessions.filter(s => s.folderId === folderId).map(keyOf).sort().join('\n');
  useEffect(() => {
    if (!supported || !visible || !ws) return undefined;
    let current = true;
    const read = () => void call().then(problem => { if (current) setError(problem ?? ''); });
    const changed = (event: MessageEvent) => {
      const msg = parseWsMessage(event);
      if (msg?.type === 'project_page_changed' && msg.folderId === folderId) read();
    };
    read();
    ws.addEventListener('message', changed);
    return () => { current = false; ws.removeEventListener('message', changed); };
  }, [supported, visible, ws, live, folderId, call]);
  const edit = useCallback(async (change: object) => {
    const problem = await call(change);
    setRefused(problem ?? '');
    return problem === null;
  }, [call]);
  return useMemo(() => ({ supported, kept, error: refused || error, edit }), [supported, kept, refused, error, edit]);
}
export type PageDocuments = ReturnType<typeof usePageDocuments>;
