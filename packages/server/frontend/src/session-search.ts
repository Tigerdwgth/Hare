// 侧栏会话搜索的匹配规则（桌面侧栏与手机会话列表共用）。搜索框组件在 SessionSearch.tsx。
import { folderPathMap, searchFolders, searchKey } from './folder-tree';
import { compareSessionActivity } from './session-list-utils';

type SearchableSession = {
  sessionId: string;
  title?: string;
  machineId?: string;
  cwd?: string;
  tool?: string;
  mtime?: number | string;
};

/** folderPath：会话所在文件夹的完整路径（见 folder-tree.js 的 folderPathMap），搜文件夹名也能找到里面的会话。 */
function matchesSession(session: SearchableSession, query: string, folderPath?: string) {
  const term = searchKey(query.trim());
  return [session.sessionId, session.title, session.machineId, session.cwd, session.tool, folderPath]
    .some(field => field && searchKey(field).includes(term));
}

/**
 * 侧栏搜索（桌面与手机共用）：名字或完整路径命中的文件夹，和命中的会话 —— 会话除了自己的字段，也按所在文件夹的路径匹配，最近在动的在前。
 * folders 为 null（relay 不支持项目文件夹）时没有文件夹结果。
 */
export function searchSessionsAndFolders<S extends SearchableSession & { folderId?: string }>(folders: unknown[] | null, sessions: S[], query: string) {
  const pathOf = folderPathMap(folders);
  return {
    folderHits: searchFolders(folders, sessions, query),
    sessions: sessions.filter(s => matchesSession(s, query, s.folderId ? pathOf.get(s.folderId) : undefined)).sort(compareSessionActivity),
  };
}
