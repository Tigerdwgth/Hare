import { createContext, useEffect, useRef, useState } from 'react';
import { folderAncestry } from './folder-tree.js';

// 侧栏搜索里点了某个文件夹结果：退出搜索，在树里把它（连同上级、所在的置顶区）展开，滚到它并短暂高亮。
// 桌面侧栏和手机会话列表共用。

/** 正在高亮的文件夹 id（没有为 null）：文件夹行读它决定要不要亮一下。 */
export const RevealContext = createContext(null);

/** 高亮持续多久（毫秒）。 */
export const REVEAL_FLASH_MS = 1600;

/**
 * @param {object} opts
 * @param {Array|null} opts.folders  项目文件夹（整棵树）
 * @param {{ expand: (ids: string[]) => void }} opts.collapse  useFolderCollapse 的返回值
 * @param {() => void} opts.showPinned  展开置顶区（文件夹在置顶区里显示时调用）
 * @param {() => void} opts.clearSearch  清空搜索框，回到树
 * @param {boolean} opts.searching  当前是否还在搜索（树渲染出来之后才能滚过去）
 * @param {{ current: HTMLElement | null }} opts.scrollerRef  装着文件夹行的滚动容器
 */
export function useFolderReveal({ folders, collapse, showPinned, clearSearch, searching, scrollerRef }) {
  const [revealed, setRevealed] = useState(null);
  // 高亮从点下去那一刻起算：放在下面的 effect 里的话，定位后马上又搜索，effect 收尾清掉计时器，
  // 高亮就一直挂着，清空搜索回到树时还会再滚一次
  const flash = useRef(null);
  useEffect(() => () => clearTimeout(flash.current), []);

  function reveal(folderId) {
    const chain = folderAncestry(folders, folderId);
    collapse.expand(chain);
    // 链上任何一级置顶了，它都被提到置顶区里显示（见 folder-tree.js 的 splitPinnedFolders）
    const byId = new Map(folders.map(f => [f.id, f]));
    if (chain.some(id => byId.get(id).pinnedOrder !== undefined)) showPinned();
    setRevealed(folderId);
    clearTimeout(flash.current);
    flash.current = setTimeout(() => setRevealed(null), REVEAL_FLASH_MS);
    clearSearch();
  }

  useEffect(() => {
    if (!revealed || searching) return;
    const row = [...scrollerRef.current.querySelectorAll('[data-folder-id]')].find(el => el.dataset.folderId === revealed);
    // 定位前这个文件夹被删了（别的窗口里删的）就没有行可滚，只是不高亮
    if (row) row.scrollIntoView({ block: 'center' });
  }, [revealed, searching, scrollerRef]);

  return { revealed, reveal };
}
