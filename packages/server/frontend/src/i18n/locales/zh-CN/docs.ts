// 「docs」功能域的简体中文词条（源语言：键与参数以这份为准，见 docs/i18n.md）
// 项目文档面板：清单、查看器、HTML 直接浏览 / 单文件方式、markdown 里的图片与图表。
import type { Domain } from '../../types';

export default {
  // ── 清单（doc-paths.js / DocList.jsx） ──
  gitModified: '改过未提交',
  gitNew: '新文件',
  gitIgnored: '已忽略',
  groupCore: '核心',
  /** 接在目录名列表后面：dirCount 比列出来的多时 */
  capsMoreDirs: { other: ' 等 {count} 个目录' },
  capsMaxDocs: '文档超过 {limit} 篇，只列出了前 {limit} 篇',
  capsMaxDepth: '目录超过 {limit} 层的没有进去：{dirs}{more}',
  capsMaxEntries: '文档目录里的文件太多，只扫了前 {limit} 项',
  capsUnreadable: '这些目录读不了：{dirs}{more}',
  filterPlaceholder: { other: '过滤 {count} 篇文档…' },
  filterLabel: '过滤文档',
  noCoreDocs: '这个项目里没有找到核心文档（根目录的 markdown / html，以及 docs/、spec/、design/ 这些目录）',
  noMatch: '没有匹配「{filter}」的文档',
  gitStatusFailed: 'git 状态没取到：{error}',
  // ── 面板（ProjectDocsPanel.jsx） ──
  panelTitle: '项目文档',
  showList: '显示文档清单',
  hideList: '收起文档清单',
  list: '清单',
  sideBySideTitle: '回到和终端并排',
  expandTitle: '展开到整宽（盖住终端）',
  sideBySide: '并排',
  expand: '展开',
  closePanel: '关闭文档面板',
  noCwd: '这个会话没有工作目录信息，定位不到它的项目',
  listLoading: '正在读取文档清单…',
  listFailed: '文档清单读取失败：{error}',
  // ── 查看器（DocViewer.jsx） ──
  copyBlocked: '浏览器不让复制，路径是 {path}',
  notDocCopied: '不是文档，已复制它的路径：{path}',
  back: '回到上一篇',
  updated: '已更新',
  refreshFailed: '刷新失败：{error}',
  toc: '目录',
  tocTitle: '这篇文档的标题目录',
  tocLabel: '文档目录',
  insertPath: '把路径给 agent',
  insertPathTitle: '把这篇文档的路径放进会话的终端输入（不回车，接着写你要 agent 做什么）',
  pathInserted: '路径已放进终端输入，还没有回车',
  copyPath: '复制路径',
  pathCopied: '已复制路径',
  newTab: '新标签页',
  newTabTitle: '在浏览器的新标签页里整页打开（预览链接一段时间后过期，过期了回到这里重新打开）',
  reloadTitle: '重新读一遍（文档变了会自动刷新，一般不用点）',
  skippedResources: { other: '页面引用的 {count} 个资源没有加载' },
  readFailed: '文件读取失败：{error}',
  // ── HTML（site-preview.ts / SiteFrame.tsx / HtmlDoc.jsx / html-inline.js） ──
  legacyLimits: 'HTML 按单文件方式显示：页面脚本取不到同目录的数据文件，相对模块、CSS 里的图片和字体也加载不了',
  legacyRelay: 'Dashboard 服务器（relay）是旧版本，{limits}。relay 升级后自动换成直接浏览',
  legacyDaemon: '这台开发机的 daemon 是旧版本（或 Node 低于 22.18），{limits}。升级并重启 daemon 后自动换成直接浏览',
  previewFailed: '预览准备失败：{error}',
  preparingPage: '正在准备页面…',
  notInlined: '这类引用不会内联（只内联图片、样式表、脚本）',
  // ── markdown（MarkdownDoc.jsx / MermaidBlock.jsx） ──
  imageNotLoaded: '图片未加载：{src}（{error}）',
  imageLoading: '图片加载中…',
  mermaidFailed: '图表渲染失败：{error}',
  // ── 与开发机通信（doc-client.js） ──
  disconnected: '连接已断开',
  notConnected: '还没连上服务器',
  noResponse: '开发机没有回应（可能不在线，或那台机器的 daemon 还没升级到支持项目文档的版本）',
} as const satisfies Domain;
