import { useCallback, useEffect, useRef, useState } from 'react';
import { keepList, peekList } from './doc-store';

// 一个项目的核心文档清单：面板看得见时读一次，之后只要标签页在前台就定时重读
//（agent 新写了文档、改了文档，清单上的「新文件 / 改过未提交」和修改时间要跟着变）。
// 重读时带上次回执里的 hash（knownHash）：开发机清单没变只回一句 unchanged，沿用手里的清单（docs/project-docs.md 第 5 节）。

const LIST_REFRESH_INTERVAL_MS = 10_000;

/**
 * @param {object} client     文档客户端（doc-client.js）
 * @param {string} machineId
 * @param {string} cwd        会话所在目录（开发机按它定项目根）；空串表示不知道，不发请求
 * @param {boolean} visible   面板看不见时不读也不轮询；重新露出来时立刻读一遍
 * @returns {{ list: null | { root: string, git: boolean, docs: object[], capsHit: object[], gitError?: string, receivedAt: number },
 *   error: string | null, retry: () => void }}
 *   retry 立刻再读一遍。
 *   list 为 null 且 error 为 null：还在读第一遍。读失败时已有的清单留着，error 说明原因
 */
export default function useProjectDocs(client, machineId, cwd, visible) {
  // 同一个项目在别的会话里看过：先显示上次那份，再去核对
  const [list, setList] = useState(() => (cwd ? peekList(client, machineId, cwd) ?? null : null));
  const [error, setError] = useState(null);
  // 手里这份清单是哪台机器、哪个目录的，它的 hash 是什么（面板收起再露出来时接着用）
  const known = useRef({ key: `${machineId}\0${cwd}`, hash: list?.hash });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => { setError(null); setAttempt(n => n + 1); }, []);

  useEffect(() => {
    if (!cwd || !visible) return undefined;
    const key = `${machineId}\0${cwd}`;
    if (known.current.key !== key) known.current = { key, hash: undefined };
    let cancelled = false;
    let busy = false;   // 上一次还没回来就不再发（开发机慢的时候不堆请求）
    const load = () => {
      if (busy) return;
      busy = true;
      client.listDocs(machineId, cwd, { knownHash: known.current.hash }).then(
        // receivedAt：清单上「几分钟前」按收到这份清单的时刻算（渲染函数里不能自己取当前时间）；没变时清单沿用，时刻照样更新
        (r) => {
          if (cancelled) return;
          if (r.unchanged) setList((prev) => prev && { ...prev, receivedAt: Date.now() });
          else {
            known.current.hash = r.hash;
            const next = { ...r, receivedAt: Date.now() };
            keepList(client, machineId, cwd, next);
            setList(next);
          }
          setError(null);
        },
        (err) => { if (!cancelled) setError(err.message); },
      ).finally(() => { busy = false; });
    };
    load();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') load();
    }, LIST_REFRESH_INTERVAL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [client, machineId, cwd, visible, attempt]);

  return { list, error, retry };
}
