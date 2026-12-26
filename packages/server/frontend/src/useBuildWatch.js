import { useEffect, useRef } from 'react';

// 「前端更新了么」—— 这个页面自己回答。
//
// 本项目部署前端就是 rsync 一份新 dist（express.static 直接生效，不重启服务）。
// 代价是**开着的标签页永远不知道**：它手里的 index.html 是几天前拿的，里面钉死了旧
// bundle 的文件名，不手动刷新就一直跑旧代码 —— 而这个页面是开一整天、甚至好几天的。
//
// 做法：再要一次这个页面自己的 HTML，看里面的主文件是不是还是现在跑着的这一个（名字带内容哈希，改了哪里都会变）。
// 不能拿「第一次问到的版本号」当自己的：后退、恢复标签页时页面是从浏览器缓存里出来的，第一次问到的可能已经是新版。
// 在页面打开时、「页面重新可见」时和每 10 分钟各查一次，变了就提示；懒加载的面板没拉到时也问它（lazy-chunk.js）。
// 为什么挂 visibilitychange：真实用法是「切到别的窗口干活，过一阵切回来」，
// 这一刻比任何定时器都更接近「人正要开始用」。

const POLL_MS = 10 * 60 * 1000;

const mainFile = (text) => /\/assets\/(main|mobile)-[\w-]+\.js/.exec(text)?.[0];

/** 刷新会不会拿到另一版页面。问不到（断网、重启中）、回来的不是我们的页面（公共 Wi-Fi 的登录页）都算没换。 */
export async function pageUpdated(fetchImpl = globalThis.fetch) {
  try {
    const latest = mainFile(await (await fetchImpl(location.pathname, { cache: 'no-store' })).text());
    return latest !== undefined && latest !== mainFile(document.querySelector('script[type=module]').src);
  } catch {
    return false;
  }
}

/**
 * @param {() => void} onNewBuild 发现线上版本变了（只会在变化的那一刻调一次）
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
      if (!await pageUpdated(fetchImpl) || disposed) return;
      notifiedRef.current = true;
      onNewBuildRef.current();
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
