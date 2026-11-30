// 直接浏览 HTML 看板（docs/project-docs.md 第 11 节）在前端的纯函数部分：
//   · 这次能不能走新方式（relay 与开发机的 daemon 都支持才行），不能的话为什么；
//   · 预览地址怎么拼、iframe 的沙箱属性、iframe 发来的消息认不认。
// 没有 React 依赖，桌面版与手机版共用。

/** relay 在 whoami 的 features、daemon 在 machine_list 的 capabilities 里声明的同一个名字 */
export const SITE_FEATURE = 'site/1';

/**
 * 面板里那个 iframe 的沙箱：与 relay 给每个预览响应加的 CSP sandbox 同一组（两者取交集）。
 * 没有 allow-same-origin：页面运行在不透明的源里，碰不到 Dashboard 的登录票、localStorage 和接口。
 */
export const SITE_SANDBOX = 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads';

/** relay 的 markdown 中转页发来的消息带的标记（site-preview-http.mts 的 FRAME_MESSAGE_SOURCE） */
export const FRAME_MESSAGE_SOURCE = 'hare-site-preview';

export type SiteSupport = { mode: 'site' } | { mode: 'legacy', reason: string | null };

const LEGACY_LIMITS = 'HTML 按单文件方式显示：页面脚本取不到同目录的数据文件，相对模块、CSS 里的图片和字体也加载不了';

/**
 * @param relayFeatures whoami 带来的 features；旧 relay 不带这个字段（传 null / undefined）
 * @param machine machine_list 里这台机器的那一项；不在线时为 undefined
 */
export function siteSupport(
  relayFeatures: readonly string[] | null | undefined,
  machine: { capabilities?: readonly string[] } | undefined,
): SiteSupport {
  if (!relayFeatures?.includes(SITE_FEATURE)) {
    return { mode: 'legacy', reason: `Dashboard 服务器（relay）是旧版本，${LEGACY_LIMITS}。relay 升级后自动换成直接浏览` };
  }
  // 机器不在线：两种方式都读不到，读的时候自然报错，这里不另说
  if (!machine) return { mode: 'legacy', reason: null };
  if (!machine.capabilities?.includes(SITE_FEATURE)) {
    return { mode: 'legacy', reason: `这台开发机的 daemon 是旧版本（或 Node 低于 22.18），${LEGACY_LIMITS}。升级并重启 daemon 后自动换成直接浏览` };
  }
  return { mode: 'site' };
}

/** 未编码的相对路径 → 地址里的路径（逐段编码），与 relay 的 encodeRelPath 一致。 */
export function encodeRelPath(rel: string): string {
  return rel.split('/').map(encodeURIComponent).join('/');
}

/**
 * iframe 里正在看的那一页（relay 记下的、未编码的相对路径 + 原样的查询串）→ 预览地址。
 * @param base relay 给的 `/preview/<凭据>/`
 */
export function pageUrl(base: string, page: string): string {
  const q = page.indexOf('?');
  return q === -1 ? base + encodeRelPath(page) : base + encodeRelPath(page.slice(0, q)) + page.slice(q);
}

/**
 * iframe 发来的「请面板打开这篇 markdown」：路径必须是项目根里的 markdown，否则不理。
 * @returns 要打开的绝对路径与锚点；不认这条消息返回 null
 */
export function docRequestFrom(data: unknown, root: string): { path: string, hash: string } | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (d.source !== FRAME_MESSAGE_SOURCE || d.type !== 'open-doc' || typeof d.path !== 'string') return null;
  const parts: string[] = [];
  for (const part of d.path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return null;
    parts.push(part);
  }
  if (!parts.length || !/\.(md|markdown|mdx)$/i.test(parts[parts.length - 1])) return null;
  return { path: `${root.replace(/\/+$/, '')}/${parts.join('/')}`, hash: typeof d.hash === 'string' ? d.hash : '' };
}
