import type { CSSProperties } from 'react';
import { needsYouSessions } from '../folder-tree';
import { useT } from '../i18n/react';
import { Icon } from '../icons';
import { effectiveSessionPhase } from '../pixel-office/sessionPhase';
import { isSameSession } from '../session-key';
import { SessionLight } from '../SessionListParts';
import type { Half, Halves, Ref } from '../split/halves';
import { useTheme } from '../theme';
import { shownIn, shutDrawer, uncover, viewPage, type Cover, type DocsPage, type ProjectCover } from './tablet-halves';
import './tablet-header.css';

// 平板上终端顶栏多出来的按钮（docs/split-view.md）：有别的会话在等你时，点一下去下一个；这个会话所在的项目；它的文档。
// 只有平板加载（tablet.ts）。

type Docs = Omit<DocsPage, 'recent' | 'own'>;

type Page = Docs | Pick<ProjectCover, 'folderId'>;

/** 这一页正开在屏幕上的哪一半。只画着当前那一半时（roomy 为假），另一半里开着的看不见，不算 */
function seenIn(halves: Halves<Cover>, page: Page, roomy: boolean) {
  const half = shownIn(halves, page);
  return half && (roomy || half.id === halves.active) ? half : undefined;
}

/** 点「文档」、点项目名：那一页没开就打开，盖着终端的列表让开；开着就关上 */
export function togglePage(halves: Halves<Cover>, id: Half['id'], page: Page, roomy: boolean): Halves<Cover> {
  const open = seenIn(halves, page, roomy);
  return open ? uncover(halves, open.id) : viewPage(shutDrawer(halves, id), id, page, roomy);
}

/**
 * 要我处理、又不在屏幕上的会话：有几个，下一个是哪个。顺序和列表里的「需要你」一样，从 from 后面找起：
 * 第一个看过了、还没处理，再点就到它后面那个。
 */
export function waitingElsewhere<S extends Ref>(sessions: S[], username: string, from: Ref | null, onScreen: (Ref | null)[]): { count: number; next?: S } {
  const needed: S[] = needsYouSessions(sessions, username), at = needed.findIndex(({ machineId, sessionId }) => isSameSession(from, machineId, sessionId));
  const elsewhere = ({ machineId, sessionId }: S) => !onScreen.some(shown => isSameSession(shown, machineId, sessionId));
  return { count: needed.filter(elsewhere).length, next: [...needed.slice(at + 1), ...needed.slice(0, at + 1)].find(elsewhere) };
}

/** docs：这条顶栏的会话，和它的文档从哪个目录找；folder：它所在的项目，有项目页才给；onScreen：终端看得见的会话，被文档页、项目页盖着的不算 */
export default function TabletHeader<S extends Ref & Parameters<typeof effectiveSessionPhase>[0]>({ id, halves, roomy, docs, folder, sessions, username, onScreen, onOpen, onPage }: {
  id: Half['id']; halves: Halves<Cover>; roomy: boolean; docs: Docs; folder?: { id: string; name: string }; sessions: S[]; username: string; onScreen: (Ref | null)[];
  onOpen: (session: S) => void; onPage: (change: (halves: Halves<Cover>) => Halves<Cover>) => void;
}) {
  const T = useTheme(), t = useT(), { count, next } = waitingElsewhere(sessions, username, docs, onScreen);
  /** 按下去打开或关上那一页的按钮 */
  const toggles = (page: Page) => {
    const open = !!seenIn(halves, page, roomy);
    return { type: 'button' as const, 'aria-pressed': open, style: { color: open ? T.accent : T.textSecondary }, onClick: () => onPage(now => togglePage(now, id, page, roomy)) };
  };
  return <>
    {next && <button type="button" className="tablet-header-button tablet-header-waiting" onClick={() => onOpen(next)} aria-label={t('mobile.nextWaiting', { count })}>
      <span><SessionLight phase={effectiveSessionPhase(next)}/><span className="tablet-header-word">{t('pixel.countWaiting', { count })}</span><span className="tablet-header-count">{count}</span></span>
    </button>}
    {folder && <button {...toggles({ folderId: folder.id })} className="tablet-header-button tablet-header-project" aria-label={t('mobile.projectPage', { name: folder.name })}>
      <Icon name="folder" size={18}/><span>{folder.name}</span>
    </button>}
    <button {...toggles(docs)} className="tablet-header-button tablet-header-docs" aria-label={t('dashboard.docs')}>
      <Icon name="book" size={20}/><span className="tablet-header-word">{t('dashboard.docs')}</span>
    </button>
  </>;
}
