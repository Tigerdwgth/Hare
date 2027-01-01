import { useEffect, useState } from 'react';

// 一个分组（开发机 / 归属人 / 置顶）的折叠状态：纯前端 UI 状态，存 localStorage，刷新保留。
// 默认展开。存储不可用（隐私模式、配额满）时仍可折叠，只是刷新后不记得。
// 文件夹的折叠是「一台机器一份、里面按 folderId 记」的另一种形状，见 useFolderCollapse.js。
// 平板左右分屏时两份会话列表可以同时开着：一份里收起的，另一份跟着收起，也不会拿自己的旧样子把它写回去。
const changes = new EventTarget();

export function useCollapsePreference(storageKey, initial, decode) {
  const read = () => {
    try {
      const saved = localStorage.getItem(storageKey);
      return { saved, value: saved === null ? initial : decode(saved), failed: false };
    } catch {
      return { value: initial, failed: true };
    }
  };
  const [state, setState] = useState(read);
  useEffect(() => {
    const follow = ({ detail }) => setState(detail);
    changes.addEventListener(storageKey, follow);
    setState(now => { const stored = read(); return stored.saved === now.saved ? now : stored; });   // 藏着的列表（Activity）听不见，再露面时补上
    return () => changes.removeEventListener(storageKey, follow);
  }, [storageKey]); // eslint-disable-line react-hooks/exhaustive-deps
  function change(value) {
    const saved = JSON.stringify(value);
    let failed = false;
    try { localStorage.setItem(storageKey, saved); } catch { failed = true; }
    changes.dispatchEvent(new CustomEvent(storageKey, { detail: { saved: failed ? undefined : saved, value, failed } }));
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
