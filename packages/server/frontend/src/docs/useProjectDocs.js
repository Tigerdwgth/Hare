import { useEffect, useState } from 'react';

// 一个项目的核心文档清单：面板看得见时读一次，之后只要标签页在前台就定时重读
//（agent 新写了文档、改了文档，清单上的「新文件 / 改过未提交」和修改时间要跟着变）。

const LIST_REFRESH_INTERVAL_MS = 10_000;

/**
 * @param {object} client     文档客户端（doc-client.js）
 * @param {string} machineId
 * @param {string} cwd        会话所在目录（开发机按它定项目根）；空串表示不知道，不发请求
 * @param {boolean} visible   面板看不见时不读也不轮询；重新露出来时立刻读一遍
 * @returns {{ list: null | { root: string, git: boolean, docs: object[], capsHit: object[], gitError?: string, receivedAt: number },
 *   error: string | null }}
 *   list 为 null 且 error 为 null：还在读第一遍。读失败时已有的清单留着，error 说明原因
 */
export default function useProjectDocs(client, machineId, cwd, visible) {
  const [list, setList] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!cwd || !visible) return undefined;
    let cancelled = false;
    let busy = false;   // 上一次还没回来就不再发（开发机慢的时候不堆请求）
    const load = () => {
      if (busy) return;
      busy = true;
      client.listDocs(machineId, cwd).then(
        // receivedAt：清单上「几分钟前」按收到这份清单的时刻算（渲染函数里不能自己取当前时间）
        (r) => { if (!cancelled) { setList({ ...r, receivedAt: Date.now() }); setError(null); } },
        (err) => { if (!cancelled) setError(err.message); },
      ).finally(() => { busy = false; });
    };
    load();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') load();
    }, LIST_REFRESH_INTERVAL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [client, machineId, cwd, visible]);

  return { list, error };
}
