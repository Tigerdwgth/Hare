// 直接浏览 HTML 看板（docs/project-docs.md 第 11 节）在前端的纯函数部分：
//   · 这次能不能走新方式（relay 与开发机的 daemon 都支持才行），不能的话为什么；
//   · 预览地址怎么拼、iframe 的沙箱属性、iframe 发来的消息认不认。
// 没有 React 依赖，桌面版与手机版共用。
//
// siteSupport 给的 reason 按调用那一刻的界面语言取词：调用方（Dashboard / MobileShell）在渲染时调它，
// 它们订阅了界面语言，切换时会重新调用。
import { t } from '../i18n';
import { decodePart } from './doc-paths';

/** relay 在 whoami 的 features、daemon 在 machine_list 的 capabilities 里声明的同一个名字 */
export const SITE_FEATURE = 'site/1';

/**
 * 面板里那个 iframe 的沙箱：与 relay 给每个预览响应加的 CSP sandbox 同一组（两者取交集）。
 * 没有 allow-same-origin：页面运行在不透明的源里，碰不到 Dashboard 的登录票、localStorage 和接口。
 */
export const SITE_SANDBOX = 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads';

/** relay 的 markdown 中转页发来的消息带的标记（site-preview-http.mts 的 FRAME_MESSAGE_SOURCE） */
export const FRAME_MESSAGE_SOURCE = 'hare-site-preview';

/**
 * waiting：机器不在线，或刚连上、还没报能力（relay 先报机器、再补上能力）。daemon 或 relay 重启时会经过这两步，
 * 已经开着的看板不该因此拆掉重来（DocViewer）。
 */
export type SiteSupport = { mode: 'site' } | { mode: 'legacy', reason: string | null, waiting?: boolean };

/**
 * @param relayFeatures whoami 带来的 features；旧 relay 不带这个字段（传 null / undefined）
 * @param machine machine_list 里这台机器的那一项；不在线时为 undefined
 */
export function siteSupport(
  relayFeatures: readonly string[] | null | undefined,
  machine: { capabilities?: readonly string[] } | undefined,
): SiteSupport {
  if (!relayFeatures?.includes(SITE_FEATURE)) {
    return { mode: 'legacy', reason: t('docs.legacyRelay', { limits: t('docs.legacyLimits') }) };
  }
  // 机器不在线：两种方式都读不到，读的时候自然报错，这里不另说
  if (!machine) return { mode: 'legacy', reason: null, waiting: true };
  if (!machine.capabilities?.includes(SITE_FEATURE)) {
    return { mode: 'legacy', reason: t('docs.legacyDaemon', { limits: t('docs.legacyLimits') }), waiting: !machine.capabilities?.length };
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
export function docRequestFrom(data: unknown, root: string, annotated = false): { path: string, hash: string, search?: string } | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (d.source !== FRAME_MESSAGE_SOURCE || (d.type !== 'open-doc' && !(annotated && d.type === 'open-html')) || typeof d.path !== 'string') return null;
  const parts: string[] = [];
  for (const part of d.path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return null;
    parts.push(part);
  }
  const extension = d.type === 'open-html' ? /\.html?$/i : /\.(md|markdown|mdx)$/i;
  if (!parts.length || !extension.test(parts[parts.length - 1])) return null;
  const search = d.type === 'open-html' && typeof d.search === 'string' && d.search.startsWith('?') ? d.search : '';
  return { path: `${root.replace(/\/+$/, '')}/${parts.join('/')}`, hash: typeof d.hash === 'string' ? decodePart(d.hash) : '', ...(search && { search }) };
}
