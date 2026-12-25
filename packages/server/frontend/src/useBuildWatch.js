import { useEffect, useRef } from 'react';

// 「前端更新了么」—— 这个页面自己回答。
//
// 本项目部署前端就是 rsync 一份新 dist（express.static 直接生效，不重启服务）。
// 代价是**开着的标签页永远不知道**：它手里的 index.html 是几天前拿的，里面钉死了旧
// bundle 的文件名，不手动刷新就一直跑旧代码 —— 而这个页面是开一整天、甚至好几天的。
// 以前判断「线上是不是新版」只能去比对 bundle 文件名。
//
// 做法：服务端 /api/build 回 dist/index.html 的 mtime，这里记下首次拿到的值（懒加载的面板没拉到时也拿它判断，见 lazy-chunk.js），
// 之后在「页面重新可见」和每 10 分钟各查一次，变了就提示。
// 为什么挂 visibilitychange：真实用法是「切到别的窗口干活，过一阵切回来」，
// 这一刻比任何定时器都更接近「人正要开始用」。

const POLL_MS = 10 * 60 * 1000;

/** 这个页面自己的版本：第一次问到的那个，所以页面一打开就要问一次 */
let pageBuild = null;

/** 线上换了一版前端就返回它的版本号；没换、问不到（断网、重启中、老版本服务端没这个接口）返回 null。 */
export async function newBuild(fetchImpl = globalThis.fetch) {
  try {
    const res = await fetchImpl('/api/build', { cache: 'no-store' });
    if (!res.ok) return null;
    const { buildId } = await res.json();
    if (!buildId || buildId === 'unknown') return null;
    pageBuild ??= buildId;
    return buildId === pageBuild ? null : buildId;
  } catch {
    return null;
  }
}

/**
 * @param {(buildId: string) => void} onNewBuild 发现线上版本变了（只会在变化的那一刻调一次）
 * @param {{fetchImpl?: Function, pollMs?: number}} [options] 注入点，单测用
 */
export default function useBuildWatch(onNewBuild, { fetchImpl, pollMs = POLL_MS } = {}) {
  const notifiedRef = useRef(false);
  const onNewBuildRef = useRef(onNewBuild);
  useEffect(() => { onNewBuildRef.current = onNewBuild; });

  useEffect(() => {
    let disposed = false;

    async function check() {
      if (notifiedRef.current) return;             // 只提示一次，别每轮刷屏
      const buildId = await newBuild(fetchImpl);
      if (disposed || !buildId) return;
      notifiedRef.current = true;
      onNewBuildRef.current(buildId);
    }

    check();
    const timer = setInterval(check, pollMs);
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      disposed = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [fetchImpl, pollMs]);
}

export { POLL_MS };
