import { useEffect, useMemo, useState } from 'react';
import { PROJECT_FRONT, type DocumentNavigation, type DocumentVisit } from '../feishu';
import { readLoginId } from '../session-ticket';
import { isTextField } from '../split/side';
import type { ShowItem } from './useSessionShow';

// 右侧面板里开着的标签。每个会话一组，跟着会话切换；没有打开会话时另有一组。
// 主动打开的内容（清单、最近展示、agent 展示、终端里的路径、「目录」里的文件、项目文件夹）各占一个标签，已经开着的就切过去；
// 在文档里点链接是在本标签内跳转，可以退回。
// 存在 sessionStorage：刷新页面后标签还在，关掉浏览器标签页就没了（要找回用「最近展示」）。
// 跟着这次登录：标签里有机器名和文件路径，换人登录不接着用。退出可能是在别的标签页点的，所以认登录号，不靠退出时清。

const STORAGE_KEY = 'hare-doc-tabs';
/** 没有打开会话时的那一组（从侧栏打开项目文件夹或文件）。 */
export const NO_SESSION = '-';

/** seq：带锚点的每次打开都不同，同一个锚点再点一次也要再滚过去。 */
export interface Visit { item: ShowItem; presentationId?: string; hash?: string; search?: string; seq?: number }
export type ShowTab = { id: string; kind: 'show'; visits: Visit[] };
export type DocTab = ShowTab
  /** navigation：项目页里开着哪份文档、能退回哪几份。没有就是项目页自己 */
  | { id: string; kind: 'project'; folderId: string; navigation?: DocumentNavigation }
  | { id: string; kind: 'file'; machineId: string; path: string; seq: number };
/** active 为 null = 清单。 */
export interface TabGroup { tabs: DocTab[]; active: string | null }
type Groups = Record<string, TabGroup>;

/** 把焦点交给面板里正看着的那个标签：方向键、空格接着能滚。正文还没到手时先放在标签的面板上 */
export function focusDocument(panel: Element | null) {
  const tab = panel?.querySelector<HTMLElement>('.doc-tab-panel[data-active="true"]');
  (tab?.querySelector<HTMLElement>('[data-doc-scroll]') ?? tab)?.focus({ preventScroll: true });
}

/** 正在面板里写字：从输入框里出来，焦点还在这一页上。没在写字是 false */
export function leaveField(panel: Element): boolean {
  const focused = document.activeElement;
  if (!isTextField(focused) || !panel.contains(focused)) return false;
  focusDocument(panel);
  return true;
}

/** 这一组摆在眼前的，是不是这个项目的这一份文档；没点名哪一份的，是这个项目就算 */
export function inFront(group: TabGroup | undefined, folderId: string, visit?: DocumentVisit): boolean {
  const tab = group?.tabs.find(({ id }) => id === group.active);
  if (tab?.kind !== 'project' || tab.folderId !== folderId) return false;
  const now = tab.navigation?.visits[tab.navigation.index];
  return !visit || (now?.documentId === visit.documentId && now.url === visit.url);
}

const EMPTY: TabGroup = { tabs: [], active: null };
let opened = 0;
const newId = () => `${Date.now().toString(36)}-${++opened}`;

function load(loginId: string | null): Groups {
  const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? '{}');
  return saved.loginId === loginId ? saved.groups : {};
}

const same = (a: DocTab, b: DocTab) =>
  (a.kind === 'show' && b.kind === 'show' && a.visits.at(-1)!.item.target === b.visits.at(-1)!.item.target)
  || (a.kind === 'project' && b.kind === 'project' && a.folderId === b.folderId)
  || (a.kind === 'file' && b.kind === 'file' && a.machineId === b.machineId && a.path === b.path);

/** 打开并切过去。已经开着同一份内容时用新的位置（锚点、展示编号）更新那个标签。 */
function opening(group: TabGroup, tab: DocTab): TabGroup {
  const existing = group.tabs.find(other => same(other, tab));
  if (!existing) return { tabs: [...group.tabs, tab], active: tab.id };
  const updated: DocTab = existing.kind === 'show' && tab.kind === 'show'
    ? { ...existing, visits: [...existing.visits.slice(0, -1), ...tab.visits] } : { ...existing, ...tab, id: existing.id };
  return { tabs: group.tabs.map(other => other === existing ? updated : other), active: existing.id };
}

/** 替掉 replaced 的这次打开：带锚点的每次都滚过去；没带的，锚点也没变就留在正在看的地方。 */
const jump = (visit: Visit, at: number, replaced?: Visit): Visit => ({ ...visit, seq: visit.hash ? at : replaced?.seq });

/**
 * 从标签外面再打开一次（清单里再点、agent 再展示）：没带锚点就留在正在看的地方，上次的锚点接着用，免得算成一次跳转。
 * 查询串不同是 HTML 的另一页，从头看。
 */
function reopened(visit: Visit, at: number, open?: Visit): Visit {
  const samePage = open !== undefined && (visit.search || '') === (open.search || '');
  return !visit.hash && samePage ? { ...visit, hash: open.hash, seq: open.seq } : jump(visit, at, open);
}

function following(tab: ShowTab, visit: Visit, at: number): ShowTab {
  // 还在同一篇（只换了锚点）：替换当前这一步
  const last = tab.visits.at(-1)!, here = last.item.target === visit.item.target;
  return { ...tab, visits: [...(here ? tab.visits.slice(0, -1) : tab.visits), jump(visit, at, here ? last : undefined)] };
}

export function useDocTabs() {
  const [loginId] = useState(readLoginId);
  const [groups, setGroups] = useState(() => load(loginId));
  useEffect(() => {
    // 展示编号只用来回报「看到了」，刷新之后不该再报一次
    const saved = JSON.stringify({ loginId, groups }, (key, value) => key === 'presentationId' ? undefined : value);
    sessionStorage.setItem(STORAGE_KEY, saved);
  }, [loginId, groups]);
  const actions = useMemo(() => {
    const change = (scope: string, fn: (group: TabGroup) => TabGroup) =>
      setGroups(groups => ({ ...groups, [scope]: fn(groups[scope] ?? EMPTY) }));
    const changeShow = (scope: string, id: string, fn: (tab: ShowTab) => ShowTab) => change(scope, group => ({
      ...group, tabs: group.tabs.map(tab => tab.id === id && tab.kind === 'show' ? fn(tab) : tab),
    }));
    /** 把一组标签并进另一组：没有会话时打开的内容跟进第一个打开的会话；会话改名。show 为 false：只收着，那边眼前还是原来那一个 */
    const move = (from: string, to: string, show = true) => setGroups(({ [from]: source, ...rest }) => {
      if (!source) return rest;
      const target = rest[to] ?? EMPTY, merged = source.tabs.reduce(opening, target);
      const active = source.tabs.find(tab => tab.id === source.active);
      return { ...rest, [to]: !show ? { ...merged, active: target.active } : active ? opening(merged, active) : merged };
    });
    return {
      openShow: (scope: string, visit: Visit) => {
        const at = Date.now();
        change(scope, group => {
          const tab: ShowTab = { id: newId(), kind: 'show', visits: [visit] };
          const open = group.tabs.find((other): other is ShowTab => same(other, tab));
          return opening(group, { ...tab, visits: [reopened(visit, at, open?.visits.at(-1))] });
        });
      },
      openProject: (scope: string, folderId: string, navigation?: DocumentNavigation) =>
        change(scope, group => opening(group, { id: newId(), kind: 'project', folderId, ...(navigation && { navigation }) })),
      navigate: (scope: string, id: string, next: (navigation: DocumentNavigation) => DocumentNavigation) => change(scope, group => ({
        ...group, tabs: group.tabs.map(tab => tab.id === id && tab.kind === 'project' ? { ...tab, navigation: next(tab.navigation ?? PROJECT_FRONT) } : tab),
      })),
      // seq：同一个文件再点一次，要从标签里跳走的地方回到它
      openFile: (scope: string, machineId: string, path: string) =>
        change(scope, group => opening(group, { id: newId(), kind: 'file', machineId, path, seq: Date.now() })),
      follow: (scope: string, id: string, visit: Visit) => {
        const at = Date.now();
        changeShow(scope, id, tab => following(tab, visit, at));
      },
      back: (scope: string, id: string) => changeShow(scope, id, tab => ({ ...tab, visits: tab.visits.slice(0, -1) })),
      select: (scope: string, id: string | null) => change(scope, group => ({ ...group, active: id })),
      close: (scope: string, id: string) => change(scope, group => {
        const index = group.tabs.findIndex(tab => tab.id === id);
        const tabs = group.tabs.filter(tab => tab.id !== id);
        return { tabs, active: group.active === id ? (tabs[index] ?? tabs[index - 1])?.id ?? null : group.active };
      }),
      move,
    };
  }, []);
  return useMemo(() => ({ groups, ...actions }), [groups, actions]);
}
export type DocTabs = ReturnType<typeof useDocTabs>;
