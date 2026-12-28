# Markdown 与飞书文档同步

Hare 将开发机项目里的 `.md` / `.markdown` 文件绑定到飞书或 Lark docx 文档。relay 比较本地文件和云端修订号，只有一边更改时同步到另一边。每个用户授权自己的飞书账号，新文档创建在这个用户的云空间中。

## 配置

在 relay 进程中设置 Hare 专用飞书自建应用：

```sh
HARE_FEISHU_APP_ID=your-app-id
HARE_FEISHU_APP_SECRET=your-app-secret
HARE_FEISHU_DOMAIN=feishu
```

`HARE_FEISHU_DOMAIN` 支持 `feishu`（默认）和 `lark`。两个应用凭据都未配置时不显示同步入口；只配一个会报配置错误。修改配置后重启 relay。relay 和 daemon 须安装根目录依赖并一起升级；daemon 通过 `doc-sync/2` 能力声明支持正文与图片联合校验。

在开发者后台开通下表中的**用户权限**，发布应用版本，并将使用者加入应用可用范围。后台开通权限之后，还需要用户 OAuth 同意对应 scope。

| scope | 用途 | 范围 |
| --- | --- | --- |
| `offline_access` | 获取可刷新的用户令牌 | 同步必需；若后台显示刷新 user_access_token 开关，需开启并发布 |
| `docx:document` | 创建、读取和编辑文档，包括更新和删除指定块 | 同步必需；删除块接口的官方文档要求此项，不能仅用 `docx:document:write_only` 替代 |
| `docx:document.block:convert` | 官方 Markdown → 块转换 | 同步必需 |
| `docs:document.media:upload` | 上传本地图片 | 同步必需 |
| `docs:document.media:download` | 下载云端图片 | 同步必需 |
| `wiki:node:read` | 解析知识库链接 | 同步必需 |
| `drive:drive` | 云文档网页组件，包括编辑和评论 | 中国区面板嵌入需要用户身份权限 |
| `docs:document.content:read` | 真实验收中对照官方 Markdown 导出 | 验收额外权限 |
| `space:document:delete` | 删除验收创建的临时文档 | 验收额外权限；正常同步与解绑不删除云文档 |

Hare 的 OAuth 请求前六项，中国区应用另请求 `drive:drive`。运行完整真实验收时，应另行取得同一专用应用下、包含后两项的用户 token，放到 `HARE_FEISHU_TEST_USER_TOKEN` 环境变量。后台开通上述权限并不代表既有用户 token 自动取得新增授权。既有 lark-cli 应用的用户 token 缺少转块权限，不能替代专用应用的完整验收 token。

开发者后台的 OAuth 重定向地址格式是 `https://<relay 外部主机>[:端口]/api/feishu/callback`，例如：

```text
https://relay.example.com/api/feishu/callback
```

本地开发可登记 `http://localhost:3000/api/feishu/callback`。反向代理保留外部 `Host`；回调地址的协议、主机和端口取自浏览器 Origin。多个访问域名须分别登记。

OAuth state 同时绑定 Hare 用户和发起浏览器的 HttpOnly nonce cookie，五分钟有效、只能交换一次。cookie 为 SameSite=Lax，HTTPS 下带 Secure。断开账号会撤销待完成及正在交换 token 的授权；交换完成后保存前再次核对该授权仍有效。授权期间重启 relay，需重新发起。

飞书使用 v3 令牌接口，Lark 使用其公开的 v2 接口。access token 到期前刷新，刷新请求按具体 refresh token 合并。一天没人用的授权由 relay 每天续一次（每小时看一遍），不会因为几天没打开就要重新登录。旧请求的结果不能覆盖新连接，授权错误也只失效该次请求实际使用的凭据。保留原有 `JWT_SECRET` 或自动生成的 `jwt-secret` 文件；HKDF 派生 AES-256-GCM 密钥，更换 secret 后无法解密的连接显示需要重新授权。区域出站白名单只放行对应的 `open.*`、`accounts.*` 官方主机。

打开「设置 → 飞书同步 → 连接飞书账号」（手机版点顶栏的头像进设置）。「断开账号」删除 token、暂停绑定；「解除绑定」只删除 Hare 的关联。

## 在 Hare 里嵌入查看

打开项目文件夹的面板，点文档名即可在面板内进入飞书编辑器。飞书与本地文档共用一行标题栏。文件夹按钮回到项目列表，左右箭头在本面板的阅读历史中后退、前进；右侧可在新标签页打开当前文档、切换桌面并排或展开布局、关闭面板。手机在全屏页内查看。窄面板里的本地目录、复制路径和刷新操作位于「更多」中。文档、编辑和评论权限都随当前连接的飞书账号。

1. 为中国区企业自建应用开通用户身份权限 `drive:drive`，把使用者加入应用可用范围，按租户要求发布版本、完成管理员审批。
2. 在开发者后台「安全设置」登记 OAuth 重定向 URL `https://<relay 外部主机>/api/feishu/callback`。在 Hare 设置的「飞书同步」中连接账号，已连接的用户重新授权新增权限。组件接入指南未将网页应用能力或 H5 可信域名列为普通 Web 页面必备项。如果后台提示域名不匹配，在安全设置中核对 H5 可信域名与实际访问的 `https://<relay 外部主机>`。
3. 文档所有者在飞书分享设置中授予该账号相应权限。需要修改正文时授予编辑权限，需要划词评论与回复时允许该用户评论。

飞书 SDK 通过 Web Crypto 加密文档会话。浏览器在非安全 HTTP 页面上无法提供所需接口，Hare 会显示原因并提供飞书原文链接。在 relay 上设置 `HARE_PUBLIC_HTTPS_ORIGIN=https://relay.example.com`，或在 relay 的 `~/.hare/config.json` 中设置 `server.publicHttpsOrigin`，面板就会同时提供返回当前文档的 HTTPS 链接。填写用户能访问的 HTTPS 入口，包括主机和可选端口，省略路径、查询参数和片段。环境变量优先。修改后重启 relay。

relay 使用当前用户的 JSAPI ticket，按宿主页面的协议、主机、端口和路径签名，省略查询串与片段。浏览器用签名启动官方组件，组件宽高跟随标题栏下方的可用区域。中国区 docx 链接直接加载。Lark 文档保留外部打开入口。[组件鉴权流程](https://open.feishu.cn/document/uYjL24iN/uUDO3YjL1gzN24SN4cjN) · [快速接入，第 3 步「调用组件」](https://open.feishu.cn/document/uYjL24iN/uYDO3YjL2gzN24iN3cjN/introduction)

对知识库链接，relay 用当前用户已有的 `wiki:node:read` 权限调用 `get_node`，在原租户域名下以底层文档或表格的类型和 token 构造组件地址，保留查询参数和锚点。飞书 FAQ 第 22 条明确要求按此方式加载知识库文档。SDK 1.0.13 的 `getSrc` 会把传入的 `/wiki/` 原样放进 iframe URL，不解析节点。项目文档可用标题栏的文件夹按钮切换，需要飞书全站导航或打开组件不支持的类型时，用标题栏的外部链接返回原知识库页面。[官方 FAQ，第 22 条](https://open.feishu.cn/document/uYjL24iN/uYDO3YjL2gzN24iN3cjN/faq) · [获取知识空间节点信息](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/wiki-v2/space/get_node)

桌面飞书正文里的 docx、wiki 超链接在当前面板打开，普通网页链接在新标签页打开。本地 Markdown 的飞书文档链接以及指向本地 Markdown、HTML 的相对链接也加入同一阅读历史。刷新页面后恢复当前文档。飞书移动端 SDK 的功能表仅在 PC 栏标记支持宿主处理正文链接；移动端原生编辑器内的链接遵循飞书自身行为。[功能配置「内容」](https://open.feishu.cn/document/uYjL24iN/uYDO3YjL2gzN24iN3cjN/feature-config) · [超链接点击事件](https://open.feishu.cn/document/uYjL24iN/uYDO3YjL2gzN24iN3cjN/event-listener/hyperlink-click)

SDK 1.0.13 插入 iframe 后等待文档握手，15 秒后仍未收到便依次触发 `onMountTimeout` 和 `onError(-500)`。文档仍可继续加载。用已授权账号实测，同一知识库原链接和底层 docx 均在超时后触发了 `onMountSuccess`。Hare 保留当前组件，握手成功时自动收起提示条。此时可以继续等，也可重新加载或在飞书打开。[SDK 1.0.13 原件](https://sf1-scmcdn-cn.feishucdn.com/obj/feishu-static/docComponentSdk/lib/1.0.13.js)

## 建立绑定和导入

文档面板、目录预览和手机版的 Markdown 查看器共用「飞书同步」按钮。

- **同步到飞书（新建文档）**：默认放在个人云空间根目录，也可粘贴云空间文件夹链接。标题通过官方 Markdown 转块结果取第一个一级标题，没有则用文件名。
- **绑定已有飞书文档**：接受当前区域的 `/docx/…` 或 `/wiki/…` 链接。wiki 节点先解析为实际 docx token。初始内容不同会进入冲突，由用户选择来源。
- **导入为 markdown**：在设置中填写文档链接，选择在线开发机，填写项目绝对根目录和新的项目内相对路径。导入会创建文件并绑定。目标已存在时，应改用绑定方式。首次导入的创建条件随绑定持久化。检查后编辑器创建了草稿时，双方内容进入冲突。

一个文件同一时间只能绑定一篇文档，一篇 docx 文档只能绑定一个文件。设置列表显示文件、项目、开发机在线情况、云文档链接、同步状态、最近成功时间和最近失败的错误码及时间，提供立即同步、打开文档和解绑操作。

## 同步与冲突

每条绑定保存本地 SHA-256、云端 revision、当时的 Markdown 文本和云端块树作为基线。本地指纹包含正文及其引用的本地图片路径和内容摘要。升级前含图文档的旧基线在首次同步时重新比对；若云端也有更新，进入冲突供用户选择。relay 每 **20 秒**轮询修订号，无变化时跳过写库；等着处理的冲突两边都没再动时，也不重新读取正文和图片，同一轮产生的变更集中刷盘。daemon 监视正文和引用图片所在目录，因此编辑器以重命名方式保存任一文件后仍能收到变化；相同内容的重复事件不再上报。重连后由 relay 重新下发监视列表。

| 与基线相比 | 动作 |
| --- | --- |
| 两边都没变 | 保留基线 |
| 只有本地变 | 官方接口转块、增量更新变更块，记录新的 revision |
| 只有云端变 | 读取官方块列表、序列化 Markdown，原子写文件，记录新的 SHA-256 |
| 两边都变 | 不覆盖任何一边，显示冲突 |
| 开发机离线 | 等待上线，再比较两边 |
| 授权失效 | 显示需要重新授权 |

冲突界面并排显示两边全文，高亮不同的行。「以本地为准」「以飞书为准」会连同界面上看到的版本一起提交；期间任何一边又变了，会重新读取冲突，不应用过时的选择。显式选择排在当前任务之后执行，使用自己的结果；普通变化通知可以合并。本地写入前比较当前文件 hash，不一致时拒绝并返回当前 hash。文件被删除时报告文件缺失，不把它解释成删除云文档的指令。

向云端写入时，先为子树计算可复用的内容标识，裁去相同前后缀，再用 Hirschberg 算法比较变更区域的块序列。较长的比较会让出事件循环。普通文字编辑保留 Markdown 省略的资源块。如果删除容器会连带删除其中的资源，推送在首次云端写入前返回对应块类型的错误。相同块保留原 ID，不碰其中的协作者修改。文字块用官方单块 PATCH 更新；需要替换块类型时先插入替代块，再删除该旧块。每次改写或删除旧块前，单独 GET 该块并与基线比较；删除容器还逐一比较其子树。内容不同立即停止，读取真实云端内容供冲突界面使用。图片直接比较素材内容，未变图片保留原块。

每个文档编辑请求前比较 revision，成功返回的 revision 必须恰好等于检查版本加 1。限流等待后重新比较版本和目标块，不能直接重发旧写请求。发现额外版本推进立即停止后续操作，不推进基线。显式「以本地为准」通过 expected 检查后，以当前云端块树为比较起点。旧落盘基线没有块树时，按其历史 revision 读取；下一次同步保存完整块树。本地文件先写图片，再原子替换正文。

解绑与同步共用每条绑定的串行队列。解绑开始即拒绝新操作，已排队任务执行前确认绑定仍存在；现有任务完成后移除绑定和文件监视。

## 格式与图片

Markdown → 飞书仍完全使用官方转换接口。飞书 → Markdown 使用官方文档块列表，以父子顺序序列化，不再依赖官方内容接口生成正文。支持文本、九级标题、有序/无序列表及嵌套、代码块、引用、待办、图片、普通表格、引用容器和文件名。页标题是元数据，不重复加入正文。标题七至九级与官方导出一致降为六级；普通表格输出 GFM，首行作为表头；分栏依次展开，高亮块输出引用。与文档面板一致，不启用原始 HTML 渲染。

图片由官方 Markdown 转块返回的图片映射读取本地相对文件并上传。云端每张图片按块的位置输出 `![](notes.assets/<block-id>.png)`，存到文档旁的 `<文件名去扩展名>.assets/`，路径中的空格等按 URL 路径段编码。同名文件内容相同时复用，内容不同时将新图片写到独立版本文件，待所有图片就绪后原子替换正文。已有图片保留在原路径，其他文档仍可引用。本地绝对路径与外部图片 URL 不受支持。单次上传受官方 20 MB 限制。插入块按完整子树分批，每次最多 1000 块，去除表格只读 `property.merge_info`。

### 与官方导出的实测对照

本轮真实个人空间测试文档覆盖 30 种块类型：1–15、17、18、19、22–27、30–34、43。包括嵌套列表、连续序号、勾选状态、特殊字符、软换行、文字样式、公式、分栏、普通与合并表格。文字与官方导出对照，不读取其他人的文档。

差异逐项如下：

- 页标题：官方作为第一行导出，Hare 按元数据移除，防止往返重复标题。
- 图片：官方导出省略引用；Hare 在原块位置插入本地图片引用并下载素材。
- 代码中的反引号：实测官方 inline-code 输出以反斜线处理反引号，Hare 使用足够长的 Markdown 代码定界符，保留字面内容。普通 inline-code 和代码块与官方一致。
- 文本实体与链接：按 Markdown 语法转义，以实际 react-markdown 渲染后的文字和 href 为准，不复用会再次转义实体的字符串形式。
- 表格：官方 HTML 改为 GFM，避免文档面板显示原始标签；合并单元格内容保留在左上角，其他被覆盖位置留空。
- 分栏、高亮块：官方 HTML 分别改为顺序正文和引用，保留文字，布局不同。
- iframe：用可见 URL 链接替代官方空目标链接，使嵌入资源可访问。
- 末尾空行：不要求 Markdown 源码换行数量相同。渲染回归逐项验证文字、href 和表格结构。

## 已知问题与限制

- 尚未完成**全部官方枚举块类型**的真实文档验收。21（流程图）、29（思维笔记）、41（Jira）、44（议程）经两种创建接口实测返回 `1770029`；只读同步块/AI 模板/任务、群卡片、OKR、wiki 子目录、消息预览及第三方小组件还需要已有资源或 UI 创建，不能在本次仅建个人根目录测试文档的范围内构造完整样本。未验证的分支不能算验收通过。
- 官方 Markdown 导出本身省略多维表格、电子表格、画板等嵌入资源的内容。块列表也不包含其内部文字，序列化保持该行为。这类文档不能无损双向同步；评论、块 ID、颜色/下划线等样式也不能保留。人员引用和提醒缺少可直接恢复显示文本的数据时明确报错，避免用内部 ID 冒充文字。
- 本机现有 CLI token 缺少 `docx:document.block:convert`，完整「本地相对图片 Markdown 推送 → 云端编辑 → 拉回落盘」用例已实现，但仍在真实转换处失败，等待 Hare 专用应用授权。图片块上传、下载、位置序列化已有独立真实验证。
- 云端不是原子事务。官方定义返回值为操作成功后的版本，并允许操作旧版本，没有承诺所有块操作统一的固定步长。实测本实现使用的正文插入、图片替换和删除请求每次加 1；素材上传不增加文档版本；创建嵌入多维表格/电子表格/画板另有初始化，总计加 2。遇到额外推进一律进入冲突。
- **不可避免的并发窗口**：目标块最后一次读取与该块 PATCH / DELETE 在云端执行之间，协作者仍可能修改同一块；官方接口没有内容 CAS。返回 revision 可停止后续步骤，却不能回滚该请求。删除子树的检查也不是原子快照。未变块不会被整篇重写删除；同一个正在更新或删除的目标块仍有这个窄窗口。部分完成时云端可能包含部分新内容或替换块的重复副本。
- GFM 不支持合并单元格、列宽、分栏布局、高亮背景及单元格内多段布局；这些不保真。合并文字保留在左上角，多段折成一行。首行作为表头会改变无表头表格的视觉样式。
- 单棵子树超过 1000 块或图片超过单次上传上限时，绑定保留明确错误。wiki、Lark OAuth 和正式浏览器 OAuth 未在本次个人根目录测试范围内完成真实全流程验证。

## 限流与存储

遇到 HTTP `429` 或平台错误码 `99991400` 时退避：优先使用返回的 `Retry-After` 秒数，否则从 1 秒开始翻倍，最多 1 分钟。其他失败留在绑定上，下一轮轮询或手动同步再处理。单篇文档编辑共享每秒 3 次的限制，各接口还有各自的限额。API 层仅对读取和无副作用的格式转换自动退避；文档写入由编排器退避并重新检查版本。素材上传单独按相同退避规则重试，不计算文档 revision；完成后的图片 PATCH 重新检查 revision。新建文档限流会作为错误返回。

`users.db` 保存加密的 access/refresh token 及到期时间、账号授权状态、绑定主人与路径、云文档标识和链接、基线文本/hash/revision/块树、待处理冲突全文、最近成功时间与错误详情。状态列表仅返回绑定摘要，打开冲突窗口时再按绑定读取两侧内容。daemon 不保存监视列表。relay 重启后恢复绑定并继续轮询。

relay 能看到被同步文档的明文，也会保存明文基线和冲突内容。token 加密保护的是落盘凭据，不能阻止同时持有数据库和 relay secret 的操作者解密。沿用本地合作者信任模型和已有文件访问策略：`resolveProjectRoot` 先取得实际 Git 工作树根（非 Git 目录保留原有语义），再以该根计算路径、执行 realpath 范围、扩展名与 `privatePathReason` 检查。不能通过把 `.claude` 移进传入 root 来绕过。解绑和断开账号不会清理本地图片目录。

## 测试与截图

离线测试运行真实 relay、临时 SQLite 数据库、真实 WebSocket 和 daemon 文件操作模块，通过修订号/内容输入驱动状态机，不伪造飞书 HTTP 服务。

```sh
node --test tests/doc-sync-files.test.mts tests/ws-message-guard.test.js
node --test packages/server/tests/feishu-sync.test.mts
```

`packages/server/tests/feishu-live.test.mts` 没有 `HARE_FEISHU_TEST_USER_TOKEN` 时整组跳过。token 只放进进程环境变量，`HARE_FEISHU_TEST_DOMAIN` 选择 `feishu` 或 `lark`。测试在用户个人云空间根目录创建 `hare-sync-test-…` 文档，断言失败也执行删除清理。只有明确允许读取指定 wiki 时，才设置可选的 `HARE_FEISHU_TEST_WIKI_URL`。真实失败保留为失败，不修改为通过预期。

截图使用 `website/tools/demo-screenshots/feishu-demo.mts`：真实 relay、真实 WsClient、私有 zmx 和临时项目文件，不启动 agent 程序。`feishu-shots.mts` 通过现有 CDP 驱动拍摄。中性场景数据和暂停的轮询用于展示界面状态，不代表真实账号授权已经成功。完整演示环境也可用 `demo-env.js /tmp/hare-demo feishu` 装载同一组场景。

## 官方接口资料

| 操作 | 官方文档 |
| --- | --- |
| Authorization code | [Feishu authorize](https://open.feishu.cn/document/authentication-management/access-token/obtain-oauth-code) |
| Get user token | [Feishu v3 token](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/get-user-access-token-v3) |
| Refresh user token | [Feishu v3 refresh](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/refresh-user-access-token-v3) |
| Lark user token | [Lark v2 token](https://open.larksuite.com/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/get-user-access-token) |
| Lark refresh/authorization | [Lark v2 refresh](https://open.larksuite.com/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/refresh-user-access-token) |
| Create document | [Create](https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document/create) |
| Get revision | [Get document](https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document/get) |
| List document blocks | [List blocks](https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document/list) |
| Get individual block | [Get block](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/document-docx/docx-v1/document-block/get) |
| Batch update (available; individual PATCH keeps target checks adjacent) | [Batch update](https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document-block/batch_update) |
| Convert Markdown | [Convert](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/document-docx/docx-v1/document/convert) |
| Insert converted descendants | [Create nested blocks](https://open.feishu.cn/document/docs/docs/document-block/create-2) |
| Delete changed block | [Batch delete](https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document-block/batch_delete) |
| Update text / assign image | [Patch block](https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document-block/patch) |
| Get Markdown | [Document content](https://open.feishu.cn/document/docs/docs-v1/get) |
| Upload image | [Upload media](https://open.feishu.cn/document/server-docs/docs/drive-v1/media/upload_all) |
| Download image | [Download media](https://open.feishu.cn/document/server-docs/docs/drive-v1/media/download) |
| Resolve wiki node | [Get node](https://open.feishu.cn/document/server-docs/docs/wiki-v2/space-node/get_node) |
| Delete test document | [Delete file](https://open.feishu.cn/document/server-docs/docs/drive-v1/file/delete) |
| Throttling and API errors | [Rate limits](https://open.feishu.cn/document/ukTMukTMukTM/uUzN04SN3QjL1cDN), [Common errors](https://open.feishu.cn/document/server-docs/api-call-guide/generic-error-code) |
| Block schemas | [Block data structure](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/document-docx/docx-v1/data-structure/block) |
| Create fixture children | [Create children](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/document-docx/docx-v1/document-block-children/create) |
