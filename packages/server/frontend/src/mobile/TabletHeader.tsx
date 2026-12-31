import type { CSSProperties } from 'react';
import { needsYouSessions } from '../folder-tree';
import { useT } from '../i18n/react';
import { Icon } from '../icons';
import { effectiveSessionPhase } from '../pixel-office/sessionPhase';
import { isSameSession } from '../session-key';
import { SessionLight } from '../SessionListParts';
import type { Half, Halves, Ref } from '../split/halves';
import { useTheme } from '../theme';
import { shutDrawer, uncover, viewDocs, type Cover, type DocsPage } from './tablet-halves';
import './tablet-header.css';

// 平板上终端顶栏多出来的两个按钮（docs/split-view.md）：有别的会话在等你时，点一下去下一个；这个会话的项目文档。
// 只有平板加载，main.jsx 先拉好再渲染。

type Docs = Omit<DocsPage, 'recent' | 'own'>;

/** 开着这个会话的文档页的那一半 */
const docsShownIn = (halves: Halves<Cover>, { machineId, sessionId }: Ref) =>
  halves.shown.find(({ docs }) => typeof docs === 'object' && isSameSession(docs, machineId, sessionId));

/** 点「文档」：没开就打开，盖着终端的列表让开；开着就关上 */
export function toggleDocs(halves: Halves<Cover>, id: Half['id'], docs: Docs, roomy: boolean): Halves<Cover> {
  const open = docsShownIn(halves, docs);
  return open ? uncover(halves, open.id) : viewDocs(shutDrawer(halves, id), id, docs, roomy);
}

/**
 * 要我处理、又不在屏幕上的会话：有几个，下一个是哪个。顺序和列表里的「需要你」一样，从 from 后面找起：
 * 第一个看过了、还没处理，再点就到它后面那个。
 */
export function waitingElsewhere<S extends Ref>(sessions: S[], username: string, from: Ref, onScreen: { terminal: Ref | null }[]): { count: number; next?: S } {
  const needed: S[] = needsYouSessions(sessions, username), at = needed.findIndex(({ machineId, sessionId }) => isSameSession(from, machineId, sessionId));
  const elsewhere = ({ machineId, sessionId }: S) => !onScreen.some(({ terminal }) => isSameSession(terminal, machineId, sessionId));
  return { count: needed.filter(elsewhere).length, next: [...needed.slice(at + 1), ...needed.slice(0, at + 1)].find(elsewhere) };
}

/** docs：这条顶栏的会话，和它的文档从哪个目录找；onScreen：屏幕上的每一半 */
export default function TabletHeader<S extends Ref & Parameters<typeof effectiveSessionPhase>[0]>({ id, halves, roomy, docs, sessions, username, onScreen, onOpen, onDocs }: {
  id: Half['id']; halves: Halves<Cover>; roomy: boolean; docs: Docs; sessions: S[]; username: string; onScreen: { terminal: Ref | null }[];
  onOpen: (session: S) => void; onDocs: (change: (halves: Halves<Cover>) => Halves<Cover>) => void;
}) {
  const T = useTheme(), t = useT(), { count, next } = waitingElsewhere(sessions, username, docs, onScreen), open = !!docsShownIn(halves, docs);
  return <>
    {next && <button type="button" className="tablet-header-button tablet-header-waiting" onClick={() => onOpen(next)} aria-label={t('mobile.nextWaiting', { count })}>
      <span><SessionLight phase={effectiveSessionPhase(next)}/><span className="tablet-header-word">{t('pixel.countWaiting', { count })}</span><span className="tablet-header-count">{count}</span></span>
    </button>}
    <button type="button" className="tablet-header-button tablet-header-docs" aria-pressed={open} onClick={() => onDocs(now => toggleDocs(now, id, docs, roomy))} aria-label={t('dashboard.docs')} style={{ color: open ? T.accent : T.textSecondary }}>
      <Icon name="book" size={20}/><span className="tablet-header-word">{t('dashboard.docs')}</span>
    </button>
  </>;
}
