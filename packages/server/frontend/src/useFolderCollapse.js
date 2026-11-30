import { useState, useCallback } from 'react';

// 项目文件夹这棵树在 localStorage 里的 scope。带 @ 是为了和旧版「一台开发机一份」的键
// （`folderCollapsed:<machineId>`）错开：机器名里不会有这个字符。
export const PROJECT_FOLDERS_SCOPE = '@projects';

// 文件夹折叠状态（纯前端 UI state），一棵树存一份 { folderId: true } 到 localStorage。
// 默认展开（无记录 = 未折叠）。风格与 useResizable.js 的 localStorage 用法一致。
// 文件夹树现在只有一棵（跨开发机的项目文件夹），桌面版与手机版都传 PROJECT_FOLDERS_SCOPE。
export default function useFolderCollapse(scope) {
  const key = `folderCollapsed:${scope || 'local'}`;
  const [map, setMap] = useState(() => {
    try { return JSON.parse(localStorage.getItem(key) || '{}'); } catch { return {}; }
  });

  const toggle = useCallback((folderId) => {
    setMap(prev => {
      const next = { ...prev };
      if (next[folderId]) delete next[folderId];
      else next[folderId] = true;
      try { localStorage.setItem(key, JSON.stringify(next)); } catch {}
      return next;
    });
  }, [key]);

  const isCollapsed = useCallback((folderId) => !!map[folderId], [map]);

  return { isCollapsed, toggle };
}
