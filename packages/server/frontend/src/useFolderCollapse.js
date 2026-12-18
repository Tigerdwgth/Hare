import { useCollapsePreference } from './useStoredCollapse';
import { useCommittedCallback } from './useCommittedCallback';

// 项目文件夹这棵树在 localStorage 里的 scope。带 @ 是为了和旧版「一台开发机一份」的键
// （`folderCollapsed:<machineId>`）错开：机器名里不会有这个字符。
export const PROJECT_FOLDERS_SCOPE = '@projects';

function readFolders(saved) {
  const map = JSON.parse(saved);
  if (!map || typeof map !== 'object' || Array.isArray(map) || !Object.values(map).every(v => typeof v === 'boolean')) {
    throw new TypeError('Invalid folder collapse preference');
  }
  return map;
}

// 文件夹折叠状态（纯前端 UI state），一棵树存一份 { folderId: true } 到 localStorage。
// 默认展开（无记录 = 未折叠）。风格与 useResizable.js 的 localStorage 用法一致。
// 文件夹树现在只有一棵（跨开发机的项目文件夹），桌面版与手机版都传 PROJECT_FOLDERS_SCOPE。
export default function useFolderCollapse(scope) {
  const key = `folderCollapsed:${scope || 'local'}`;
  const [map, save, storageFailed] = useCollapsePreference(key, {}, readFolders);
  const toggle = useCommittedCallback(folderId => {
    const next = { ...map };
    if (next[folderId]) delete next[folderId];
    else next[folderId] = true;
    save(next);
  });
  // 一次展开一串（搜索里点文件夹结果：它和它的上级都要打开）；本来都开着就不写存储
  const expand = useCommittedCallback(folderIds => {
    if (!folderIds.some(id => map[id])) return;
    const next = { ...map };
    for (const id of folderIds) delete next[id];
    save(next);
  });
  return { isCollapsed: folderId => !!map[folderId], toggle, expand, storageFailed };
}
