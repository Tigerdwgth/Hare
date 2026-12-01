import { useState } from 'react';

// 一个分组（开发机 / 归属人 / 置顶）的折叠状态：纯前端 UI 状态，存 localStorage，刷新保留。
// 默认展开。存储不可用（隐私模式、配额满）时仍可折叠，只是刷新后不记得。
// 文件夹的折叠是「一台机器一份、里面按 folderId 记」的另一种形状，见 useFolderCollapse.js。
export function useCollapsePreference(storageKey, initial, decode) {
  const [state, setState] = useState(() => {
    try {
      const saved = localStorage.getItem(storageKey);
      return { value: saved === null ? initial : decode(saved), failed: false };
    } catch {
      return { value: initial, failed: true };
    }
  });
  function change(value) {
    try {
      localStorage.setItem(storageKey, JSON.stringify(value));
      setState({ value, failed: false });
    } catch {
      setState({ value, failed: true });
    }
  }
  return [state.value, change, state.failed];
}

function readBoolean(saved) {
  if (saved === 'true') return true;
  if (saved === 'false') return false;
  throw new TypeError('Invalid group collapse preference');
}

export default function useStoredCollapse(storageKey) {
  return useCollapsePreference(storageKey, false, readBoolean);
}
