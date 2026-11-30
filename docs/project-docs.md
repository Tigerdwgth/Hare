# 项目文档面板

在会话旁边直接看这个项目的核心文档（README、CLAUDE.md、docs/ 下的设计与计划……），
支持「先改文档、再让 agent 照着做」的文档驱动开发。2026-11-29 起。

## 1. 入口

| 位置 | 入口 | 效果 |
|---|---|---|
| 桌面版 | 右上角视图切换那一排最前面的「📚 文档」（要先打开一个会话） | 文档面板和终端**并排**出现在右侧 |
| 桌面版「目录」Tab | 点 `.md` / `.html` 文件 | 用同一个渲染器整页预览那一个文件 |
| 手机版 `/m` | 会话行的 ⋯ →「项目文档」 | 全屏文档页：先是清单，点一篇进文档，「‹ 清单」回去 |

桌面面板的操作：

- 拖面板左边缘调宽度（面板最窄 320px，也始终给终端留 320px）；标题栏「展开」铺满整宽盖住终端，「并排」回来。
- 「清单 ▾」收起 / 显示文档清单。面板窄时清单在上、文档在下；够宽（≥ 760px 或展开）时清单在左。
- 开关、展开、宽度、清单是否收起、文内目录是否展开都按浏览器记住（`localStorage` 的
  `hare-docs-panel` / `hare-docs-list-collapsed` / `hare-docs-toc-open`）。
- 换到另一个项目的会话，面板跟着换成那个项目的文档。

文档上方的按钮：

| 按钮 | 作用 |
|---|---|
| ← | 退回上一篇（点文内链接跳走之后才有） |
| 目录 | 这篇 markdown 的标题目录，点一项滚过去 |
| 把路径给 agent | 把这篇文档的路径（带引号转义）敲进当前会话的终端输入，**不回车** —— 接着自己写要它做什么 |
| 复制路径 | 复制绝对路径 |
| 刷新 | 立刻重读正文，并重读它引用的图片 / 样式 / 脚本 |

面板里不能编辑文档：文档由 agent 或你在编辑器里改，面板负责看和「指给 agent」。

## 2. 哪些文件算核心文档

项目根由开发机按会话的目录现算：在 git 工作区里就是这个工作区的顶层（链接工作树有自己的顶层，
看到的是那棵工作树里的文档），不在仓库里就是会话目录本身。

| 分组 | 范围 | 类型 |
|---|---|---|
| 核心 | 项目根目录下的文件（不递归） | markdown（`.md` `.markdown` `.mdx`）、html（`.html` `.htm`） |
| 各文档目录 | 根下的 `docs/` `doc/` `spec/` `specs/` `design/` `rfcs/` `adr/` `plans/`，递归 | markdown、html |
| agent 目录 | 根下的 `.claude/` `.codex/`，递归 | 只列 markdown |

- 核心组里置顶的顺序：`README*` → `CLAUDE.md` → `AGENTS.md` → `LESSONS_LEARNED.md` → `CHANGELOG*` → `CONTRIBUTING*`，
  其余按名字排在后面。
- 递归时跳过：点开头的目录和文件、`node_modules` `dist` `build` `out` `target` `coverage` `vendor`
  `__pycache__` `venv` `site-packages` `_build` `_site`，以及 `.claude/worktrees`（那里面是另一棵工作树，不是这个项目的文档）。
- 指向文件的软链接照常列出（按真实位置过黑名单）；指向目录的软链接不跟进去。
- `fileAccess.blockedDirs` 黑名单里的路径不列，也读不了。

清单有上限，**到了上限会在清单底部写明**，不会悄悄少：

| 上限 | 默认 | 到了之后 |
|---|---|---|
| `maxDocs` | 400 篇 | 「文档超过 400 篇，只列出了前 400 篇」 |
| `maxDepth` | 6 层（`docs/` 自己算第 1 层） | 「目录超过 6 层的没有进去：…」，列出目录名（最多 5 个）和总数 |
| `maxEntries` | 20000 个目录项 | 「文档目录里的文件太多，只扫了前 20000 项」 |
| 读不了的目录 | — | 「这些目录读不了：…」 |

## 3. 清单上的标记

每篇一行：名字、类型（html 标「HTML」）、git 状态、修改时间（「刚刚」「5 分钟前」……）。

| git 状态 | 显示 | 含义 |
|---|---|---|
| `untracked` / `added` | 新文件 | 还没提交过 |
| `modified` | 改过未提交 | 相对上次提交有改动（暂存没暂存都算） |
| `ignored` | 已忽略 | 被 `.gitignore` 忽略 |
| `clean` | 不标 | 与上次提交一致 |

状态来自**一次** `git status --porcelain=v1 -z --untracked-files=all --ignored -- <文档所在的那几个路径>`
（`GIT_OPTIONAL_LOCKS=0`，不抢仓库锁；5 秒超时）。不在仓库里时不带 git 字段；git 跑失败时清单照给，底部写明原因。

## 4. 渲染

### markdown

- GFM（表格、任务列表、删除线、自动链接）、代码高亮（highlight.js 常用语言集）、标题锚点 + 目录。
- 开头的 frontmatter（`---` 包住的 `键: 值`）显示成一块元数据，不当正文。
- 文内链接：`#锚点` 在本篇里滚过去；指向项目里 `.md` / `.html` 的相对链接**在面板里打开**（可以「←」退回，带 `#锚点` 的打开后滚到那里）；
  站外链接开新标签页；指向别的文件的链接不打开，改为复制它的路径并提示。
- 相对路径的图片经开发机读回来显示（png / jpg / gif / webp / svg）；读不到的原地写明「图片未加载：路径（原因）」。
- ```` ```mermaid ```` 代码块画成图。mermaid 很大，只在文档里真有图时才动态加载；画失败时显示错误和原文。
- 宽表格、长代码行各自横向滚动，不撑破面板。浅色 / 深色主题各一套配色。
- **不解析文档里的原始 HTML**（没有启用 rehype-raw）：`<script>`、`<img onerror>` 之类原样显示成文字。

### html

报告、图表页这类 `.html` 放进沙箱 iframe 显示：

```html
<iframe sandbox="allow-scripts" srcdoc="…" referrerpolicy="no-referrer">
```

- **只给 `allow-scripts`**：页面里的脚本能跑（图表要靠它画）。**没有 `allow-same-origin`** ——
  页面来自开发机，不能让它读到 Dashboard 的登录票、`localStorage`、同源接口。也没有 `allow-top-navigation`、
  `allow-popups`：页面带不走 Dashboard，也开不了窗口。
- 页面引用的、项目里的相对资源在显示前换成 `data:` URL 一起塞进 `srcdoc`：`<img src>`、`<script src>`、
  `<link rel="stylesheet" href>` 三种。站外（http / https）的地址不动，由浏览器自己取。
- **没加载的资源在文档上方列出来**（「页面引用的 N 个资源没有加载」，点开看每一个的路径和原因）：
  不在项目目录内、超过大小上限、类型不支持、文件不存在、以及不内联的那些引用（`video`、`iframe`、图标等）。
- 页面里的链接由注入的一小段脚本接管：`#锚点` 在页面内滚动；指向项目里 `.md` / `.html` 的在面板里打开；
  站外的由面板开新标签页。页面自己 `preventDefault` 过的点击不管。
- 没写背景色的页面按白底显示（深色主题下也是），否则黑字看不见。

## 5. 自动刷新

只在面板看得见、且浏览器标签页在前台时才问开发机：

| 对象 | 间隔 | 做法 |
|---|---|---|
| 正在看的那篇 | 3 秒 | `read_file` 带上已知的 `knownMtime`；没变只回一句 `unchanged`，不传正文 |
| 文档清单 | 10 秒 | 重新 `list_project_docs`（新文档、git 标记、修改时间跟着变） |

内容真的变了才换，换的时候保持滚动位置，并显示几秒「已更新」。面板收起、切到别的视图、标签页切到后台，轮询全停；
面板重新露出来时清单立刻重读，正文在下一个 3 秒到点时检查。
刷新失败时旧内容留着，上方写「刷新失败：原因」。

markdown 引用的图片、html 引用的样式 / 脚本 / 图片变了**不会**自动发现（只盯正文的修改时间），点「刷新」重读。

## 6. 消息格式

浏览器 → relay → 开发机 daemon。两个新消息的回复按 `requestId` 只回给发起的那个浏览器连接。

### `list_project_docs`

```js
// 浏览器 →
{ type: 'list_project_docs', machineId, cwd, requestId }
// ← 开发机
{
  type: 'project_docs', requestId, cwd,
  root: '/Users/kai/work/shop',     // 项目根
  git: true,                        // 是不是在 git 工作区里
  docs: [
    { path: 'README.md', kind: 'md', group: 'core', pinned: true, size: 1834, mtime: 1795999999000, git: 'modified' },
    { path: 'docs/report.html', kind: 'html', group: 'docs', pinned: false, size: 20481, mtime: 1795999990000, git: 'untracked' },
  ],
  capsHit: [{ cap: 'maxDepth', limit: 6, dirs: ['docs/a/b/c/d/e/f'], dirCount: 1 }],   // 没到上限时为空数组
  limits: { maxDocs: 400, maxDepth: 6, maxEntries: 20000 },
  gitError: '…',                    // 只在 git status 失败时有
}
// 失败（cwd 不是绝对路径、目录不存在、被黑名单挡住……）
{ type: 'project_docs', requestId, cwd, error: '原因' }
```

`path` 是相对项目根的 posix 路径；`group` 是 `core` 或顶层目录名；不在仓库里时每篇没有 `git` 字段。

### `read_project_asset`

读文档引用的图片 / 样式 / 脚本。`path` 是绝对路径，必须落在 `cwd` 定出来的项目根里。

```js
{ type: 'read_project_asset', machineId, cwd, path, requestId }
// ←
{ type: 'project_asset', requestId, cwd, path, mime: 'image/png', size: 5120, mtime: 1795999999000, data: '<base64>' }
{ type: 'project_asset', requestId, cwd, path, error: '不在项目目录内' }
```

只认这几种扩展名：`.png` `.jpg` `.jpeg` `.gif` `.webp` `.svg` `.css` `.js` `.mjs`。
拒绝原因：`不支持的资源类型：.x`、`不在项目目录内`、`Access denied`（黑名单）、`文件不存在`、`Not a regular file`、
`文件太大（NKB，上限 MKB）`。软链接按真实位置判，指到项目根外面的同样拒绝。

### `read_file`（原有，有扩展）

```js
{ type: 'read_file', machineId, path, knownMtime? }
// ←
{ type: 'file_content', path, content, mtime, size }
{ type: 'file_content', path, unchanged: true, mtime, size }   // 带了 knownMtime 且文件没变
{ type: 'file_content', path, error: 'File too large (2100KB > 2048KB)' }
```

旧版 daemon 不认识 `knownMtime`，每次都回全文，面板照常工作（只是多传了正文）。
旧版 daemon 不认识两个新消息，面板 15 秒后提示「开发机没有回应（可能不在线，或那台机器的 daemon 还没升级…）」。

## 7. 大小上限

都在开发机 `~/.hare/config.json` 的 `fileAccess` 下，单位 KB。超过上限一律**明确报错**，不截断。

| 键 | 默认 | 管什么 |
|---|---|---|
| `maxDocSizeKB` | `2048` | markdown 正文 |
| `maxHtmlSizeKB` | `8192` | html 正文 |
| `maxAssetSizeKB` | `5120` | 文档引用的单个图片 / 样式 / 脚本 |
| `maxFileSizeKB` | `100` | 其它文件（`read_file` 原有的上限，没有变） |

## 8. 权限

和「目录」Tab 的 `list_dir` / `read_file` 同一档：登录用户都能对在线的开发机发，只受开发机侧 `fileAccess.blockedDirs` 约束
（这一点的收紧见 [roadmap.md](roadmap.md)「会话归属隔离」）。`read_project_asset` 比 `read_file` 更窄：限定扩展名、限定在项目根内。

## 9. 代码位置

| 部分 | 文件 |
|---|---|
| 开发机：扫描、git 状态、资源读取、各上限 | `lib/project-docs.js`（纯逻辑，不碰 WebSocket） |
| 开发机：收发消息 | `lib/ws-client.js` 的 `_listProjectDocs` / `_readProjectAsset` / `_readFile` |
| relay：放行、转发、回复定向 | `packages/server/relay.js`（`BROWSER_POLICY`、`REPLY_MATCH`） |
| 前端：请求与回复配对 | `packages/server/frontend/src/docs/doc-client.js` |
| 前端：面板、清单、文档、布局 | `src/docs/ProjectDocsPanel.jsx` `DocList.jsx` `DocViewer.jsx` `useDocsPanelLayout.js` |
| 前端：markdown / mermaid / html 渲染 | `src/docs/MarkdownDoc.jsx` `MermaidBlock.jsx` `HtmlDoc.jsx` `html-inline.js` |
| 前端：手机版文档页 | `src/mobile/MobileDocs.jsx` |

文档面板、markdown 渲染器、mermaid 各自是懒加载的分块，不进首屏。

## 10. 还没做的

见 [roadmap.md](roadmap.md)「项目文档」一节。
