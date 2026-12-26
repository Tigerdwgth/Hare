// 构建后每个 import() 都从这里走：代替 Vite 自带的预加载（接法见 vite.config.js）。
//
// 分块、它静态引入的块和样式表全部拉到了，才让浏览器 import()。Vite 自带的那份只等样式表，脚本没拉到也照样 import()，
// 而 Safari 和 iPhone app 的网页引擎会一直记着失败过的 import()：连回来以后怎么重试都不再发请求，只能退出 app
// （2026-12-25 在 macOS 26.2 的 WKWebView 里实测；Chrome 不记）。
// 没拉到的文件下次用到时重新拉；Vite 自带的那份一个文件只拉一次，样式表失败过就再也没有了。

// 老一些的 Safari（17 以前）不认识 modulepreload
const SCRIPT = document.createElement('link').relList.supports('modulepreload') ? 'modulepreload' : 'preload';

/** 拉到的和正在拉的文件 */
const files = new Map<string, Promise<unknown>>();
/** 有过一次没拉到的 */
const failed = new Set<string>();

function link(href: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const el = document.createElement('link');
    el.rel = href.endsWith('.css') ? 'stylesheet' : SCRIPT;
    el.as = 'script';   // 只对 preload 有用，样式表不看它
    el.crossOrigin = '';
    el.onload = resolve;
    el.onerror = () => { el.remove(); reject(new Error(href)); };
    el.href = href;
    document.head.append(el);
  });
}

async function fetchFile(href: string) {
  try {
    // 上面那个引擎连没拉到的预加载也记着，不再发请求；用 fetch 要到一次它就忘了
    if (failed.has(href)) await (await fetch(href)).text();
    await link(href);
  } catch (error) {
    files.delete(href);
    failed.add(href);
    throw error;
  }
}

/** @param paths 分块自己和它要的文件，由 Vite 填进来，相对网站根目录；不引别的文件的分块（只有 Mermaid 里的两个）是空的 */
export function loadFiles<T>(load: () => Promise<T>, paths: string[] = []): Promise<T> {
  return Promise.all(paths.map(path => {
    const href = `/${path}`;
    // 入口页自己带的那些已经在了
    if (!files.has(href) && !document.querySelector(`link[href="${href}"]`)) files.set(href, fetchFile(href));
    return files.get(href);
  })).then(load);
}
