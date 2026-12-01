// HTML 文档显示前的处理：把它引用的、项目里的相对资源换成 data: URL，再塞进沙箱 iframe 的 srcdoc。
//
// 为什么要换：iframe 用的是 srcdoc，没有自己的地址，页面里的 `report.css`、`img/a.png` 会被浏览器按
// Dashboard 的地址去取，取到的是 404。换成 data: URL 之后页面自己就带齐了，`defer` / `type=module` / `media`
// 这些属性的语义也原样保留（比改写成内联 <script> / <style> 稳）。
//
// 只换三种：<img src>、<script src>、<link rel=stylesheet href>。站外（http/https）的不动，让浏览器自己取；
// 其余引用了本地文件的元素（video、iframe、图标……）不换，但会报进 skipped —— 没加载的东西必须让人看得见。
import { resolveDocHref } from './doc-paths';
import { t } from '../i18n';

export const DOC_FRAME_SOURCE = 'hare-doc-frame';

// 注进页面的小脚本（iframe 在沙箱里、与 Dashboard 不同源，父页面碰不到它的 DOM，只能靠它自己往外报）：
//   · 点链接：`#锚点` 在页面里滚过去（srcdoc 页面的锚点链接会被浏览器当成跳去父页面的地址）；
//     其余的拦下来把 href 报给父页面，由面板决定在面板里打开还是开新标签页。页面自己处理过的点击不管。
//   · 滚动位置：报给父页面，文档刷新重载之后滚回原处。
// 写成字符串而不是函数：构建时的压缩会改写函数体里的标识符，toString() 出来的东西不可靠。
const FRAME_BOOTSTRAP = `(function (cfg) {
  var documentUrl = document.currentScript.dataset.documentUrl;
  if (documentUrl) history.replaceState(null, '', documentUrl);
  function post(msg) { msg.source = cfg.source; parent.postMessage(msg, '*'); }
  document.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button !== 0 || !e.target.closest) return;
    var a = e.target.closest('a[href], area[href]');
    if (!a) return;
    var href = a.getAttribute('href');
    if (/^\\s*javascript:/i.test(href)) return;
    e.preventDefault();
    if (href.charAt(0) !== '#') { post({ type: 'link', href: href }); return; }
    var id = href.slice(1);
    try { id = decodeURIComponent(id); } catch (err) { /* keep it as written */ }
    var el = id ? (document.getElementById(id) || document.getElementsByName(id)[0]) : document.documentElement;
    if (el) el.scrollIntoView();
  });
  var pending = false;
  window.addEventListener('scroll', function () {
    if (pending) return;
    pending = true;
    setTimeout(function () { pending = false; post({ type: 'scroll', y: window.scrollY }); }, 150);
  }, { passive: true });
  if (cfg.scrollY) window.addEventListener('load', function () { window.scrollTo(0, cfg.scrollY); });
})`;

/** 这个元素引用资源用的是哪个属性；能不能内联。 */
function referenceOf(el) {
  const tag = el.tagName.toLowerCase();
  if (tag === 'link') return { attr: 'href', inlinable: el.relList.contains('stylesheet') };
  if (tag === 'object') return { attr: 'data', inlinable: false };
  return { attr: 'src', inlinable: tag === 'img' || tag === 'script' };
}

/**
 * @param {string} html HTML 文档原文
 * @param {object} opts
 * @param {string} opts.docPath  这篇文档在开发机上的绝对路径
 * @param {string} [opts.root]   项目根
 * @param {string} [opts.search]
 * @param {string} [opts.hash]
 * @param {(absPath: string) => Promise<string>} opts.loadAsset  读开发机上的文件，给回 data: URL；
 *        根外的、超限的、类型不支持的由它拒绝（原因进 skipped）
 * @param {number} [opts.scrollY] 重载后要滚回的位置
 * @returns {Promise<{ html: string, skipped: Array<{ url: string, reason: string }> }>}
 */
export async function inlineHtmlResources(html, { docPath, root, search = '', hash = '', loadAsset, scrollY = 0 }) {
  // DOMParser 解析出来的文档是惰性的：里面的脚本不执行、资源不加载
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const notLoaded = [];      // 按元素在文档里的顺序记，读取先后不影响报出来的顺序
  const loads = new Map();   // 绝对路径 → 读取中的 Promise（同一个文件被引用多次只读一次）
  const jobs = [];

  for (const [index, el] of Array.from(doc.querySelectorAll('[src], link[href], object[data]')).entries()) {
    const { attr, inlinable } = referenceOf(el);
    const url = el.getAttribute(attr);
    if (url === null) continue;
    const target = resolveDocHref(url, { docPath, root });
    if (target.type !== 'file') continue;   // 站外地址、data:、空地址：不动
    // 没法加载的引用把属性摘掉：留着的话浏览器会按 Dashboard 的地址去取，白发一个注定 404 的请求
    const skip = (reason) => {
      notLoaded[index] = { url, reason };
      el.removeAttribute(attr);
      el.setAttribute('data-hare-not-loaded', url);
    };
    if (!inlinable) { skip(t('docs.notInlined')); continue; }
    if (!loads.has(target.path)) loads.set(target.path, loadAsset(target.path));
    jobs.push(loads.get(target.path).then(
      (dataUrl) => {
        el.setAttribute(attr, dataUrl);
        el.removeAttribute('srcset');   // 留着的话浏览器会优先按它（相对地址）去取
      },
      (err) => skip(err.message),
    ));
  }
  await Promise.all(jobs);

  const boot = doc.createElement('script');
  if (search || hash) {
    const url = new URL('about:srcdoc');
    url.search = search;
    url.hash = encodeURIComponent(hash);
    boot.dataset.documentUrl = url.href;
  }
  boot.textContent = `${FRAME_BOOTSTRAP}(${JSON.stringify({ source: DOC_FRAME_SOURCE, scrollY })});`;
  doc.head.prepend(boot);
  const doctype = doc.doctype ? '<!DOCTYPE html>\n' : '';
  return { html: doctype + doc.documentElement.outerHTML, skipped: notLoaded.filter(Boolean) };
}
