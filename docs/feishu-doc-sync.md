# Markdown 与飞书文档同步

Hare 将开发机项目里的 `.md` / `.markdown` 文件绑定到飞书或 Lark docx 文档。relay 比较本地文件和云端修订号，只有一边更改时同步到另一边。每个用户授权自己的飞书账号，新文档创建在这个用户的云空间中。

## 配置和连接

先按[部署配置](DEPLOYMENT.md)设置自建应用、权限和 OAuth 回调地址。桌面版打开「设置 → 飞书同步 → 连接飞书账号」，手机版在个人信息设置中连接。授权后回到设置页。

「断开账号」删除存储的 token，暂停这个账号的绑定，重新连接后继续。「解除绑定」只删除 Hare 里的绑定，不删除本地文件或云端文档。

## 建立绑定和导入

文档面板、目录预览和手机版的 Markdown 查看器共用「飞书同步」按钮。

- **同步到飞书（新建文档）**：默认放在个人云空间根目录，也可粘贴云空间文件夹链接。标题通过官方 Markdown 转块结果取第一个一级标题，没有则用文件名。
- **绑定已有飞书文档**：接受当前区域的 `/docx/…` 或 `/wiki/…` 链接。wiki 节点先解析为实际 docx token。初始内容不同会进入冲突，由用户选择来源。
- **导入为 markdown**：在设置中填写文档链接，选择在线开发机，填写项目绝对根目录和新的项目内相对路径。导入会创建文件并绑定。目标已存在时，应改用绑定方式。

一个文件同一时间只能绑定一篇文档，一篇 docx 文档只能绑定一个文件。设置列表显示文件、项目、开发机在线情况、云文档链接、同步状态、最近成功时间和最近失败的错误码及时间，提供立即同步、打开文档和解绑操作。

## 同步与冲突

每条绑定保存本地 SHA-256、云端 revision 和当时的 Markdown 文本作为基线。relay 每 **20 秒**轮询修订号。daemon 监视文件所在目录，因此编辑器以重命名方式保存文件后仍能收到变化；相同内容的重复事件不再上报。重连后由 relay 重新下发监视列表。

| 与基线相比 | 动作 |
| --- | --- |
| 两边都没变 | 保留基线 |
| 只有本地变 | 官方接口转块、替换云端正文，记录新的 revision |
| 只有云端变 | 获取官方 Markdown，原子写文件，记录新的 SHA-256 |
| 两边都变 | 不覆盖任何一边，显示冲突 |
| 开发机离线 | 等待上线，再比较两边 |
| 授权失效 | 显示需要重新授权 |

冲突界面并排显示两边全文，高亮不同的行。「以本地为准」「以飞书为准」会连同界面上看到的版本一起提交；期间任何一边又变了，会重新读取冲突，不应用过时的选择。本地写入前比较当前文件 hash，不一致时拒绝并返回当前 hash。文件被删除时报告文件缺失，不把它解释成删除云文档的指令。

向云端写入时，先追加新块、上传并设置图片，再删除旧正文。步骤之间发现云端变化就停止；部分请求失败时保留旧正文和旧基线，下次可能需要处理冲突。本地文件使用已有的原子写模块，先写图片，再写引用它们的 Markdown。

## 格式与图片

官方 Markdown 转块接口支持文本、一至九级标题、有序/无序列表、代码块、引用、待办事项、图片、表格和单元格。Hare 使用该接口和官方 Markdown 内容接口，不另写 Markdown 转换器。内容接口会将云文档的页标题作为首行导出；Hare 对照文档元数据，仅移除这一个标题前缀，保留正文里的标题，避免每次往返多出一个标题。插入表格前去除只读 `merge_info` 字段，按完整子树分批插入，每次最多 1000 块。

本地相对路径图片由 daemon 在项目内读取，relay 上传为 docx 图片素材并设置到对应图片块。云端图片预期存到 Markdown 旁的 `<文件名去扩展名>.assets/`，例如 `notes.md` 对应 `notes.assets/`，正文使用相对引用。绝对路径和外部 URL 图片会明确报错。单次上传接口有飞书规定的 20 MB 限制。

## 已知问题与限制

- **云端图片引用目前仍受阻。** 真实往返测试中，图片列举、上传和下载均成功，但官方 Markdown 内容接口省略了图片引用。Hare 返回 `sync_image_export`，停止覆盖本地文件。因此，当前接口下云端图片自动同步到本地尚未完整实现。需要官方提供保留图片引用的内容接口，或允许增加转换器，才能补齐。
- 本次测试账号的 CLI 用户授权缺少 `docx:document.block:convert`，真实 Markdown 推送测试返回 `99991679`。部署应用必须开通并授权该 scope；本环境没有完成具备该权限的全流程推送验证。
- 云端替换由多次请求组成，不是原子事务。显式 revision 检查能发现步骤之间的变化，但接口允许操作旧 revision，`document_revision_id` 不是原子的 CAS。无法保证恰好与某个写请求并发的云端编辑一定进入冲突。
- 评论、块 ID、颜色/下划线等样式、人员引用、嵌入表格/多维表格/图表/画板等无法通过官方 Markdown 转换器等价保留。替换正文也会更换块 ID，适合原本就用于 Markdown 交换的文档。
- 单棵子树超过 1000 块、图片超过单次上传上限时，当前实现无法上传，绑定上保留明确错误。
- wiki 解析按官方接口实现，但真实测试只允许新建个人云空间根目录文档，因此没有读取已有私有 wiki 来验证。Lark OAuth 和浏览器 OAuth 没有用真实登记的自建应用走通验证。

## 限流与存储

遇到 HTTP `429` 或平台错误码 `99991400` 时退避：优先使用返回的 `Retry-After` 秒数，否则从 1 秒开始翻倍，最多 1 分钟。其他失败留在绑定上，下一轮轮询或手动同步再处理。单篇文档编辑共享每秒 3 次的限制，各接口还有各自的限额。成功的编辑不会因为限流逻辑被重试。

`users.db` 保存加密的 access/refresh token 及到期时间、账号授权状态、绑定主人与路径、云文档标识和链接、基线文本/hash/revision、待处理冲突全文、最近成功时间与错误详情。daemon 不保存监视列表。relay 重启后恢复绑定并继续轮询。

relay 能看到被同步文档的明文，也会保存明文基线和冲突内容。token 加密保护的是落盘凭据，不能阻止同时持有数据库和 relay secret 的操作者解密。沿用本地合作者信任模型和已有文件访问策略：realpath 范围、扩展名及 `privatePathReason` 同时检查原始路径和解析后的路径。解绑和断开账号不会清理本地图片目录。

## 测试与截图

离线测试运行真实 relay、临时 SQLite 数据库、真实 WebSocket 和 daemon 文件操作模块，通过修订号/内容输入驱动状态机，不伪造飞书 HTTP 服务。

```sh
node --test tests/doc-sync-files.test.mts tests/ws-message-guard.test.js
node --test packages/server/tests/feishu-sync.test.mts
```

`packages/server/tests/feishu-live.test.mts` 没有 `HARE_FEISHU_TEST_USER_TOKEN` 时整组跳过。token 只放进进程环境变量，`HARE_FEISHU_TEST_DOMAIN` 选择 `feishu` 或 `lark`。测试在用户个人云空间根目录创建 `hare-sync-test-…` 文档，断言失败也执行删除清理。只有明确允许读取指定 wiki 时，才设置可选的 `HARE_FEISHU_TEST_WIKI_URL`。真实失败保留为失败，不修改为通过预期。

截图使用 `website/tools/demo-screenshots/feishu-demo.mts`：真实 relay、真实 WsClient、私有 tmux 和临时项目文件，不启动 agent 程序。`feishu-shots.mts` 通过现有 CDP 驱动拍摄。中性场景数据和暂停的轮询用于展示界面状态，不代表真实账号授权已经成功。完整演示环境也可用 `demo-env.js /tmp/hare-demo feishu` 装载同一组场景。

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
| Convert Markdown | [Convert](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/document-docx/docx-v1/document/convert) |
| Insert converted descendants | [Create nested blocks](https://open.feishu.cn/document/docs/docs/document-block/create-2) |
| Delete old body | [Batch delete](https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document-block/batch_delete) |
| Assign uploaded image | [Patch block](https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document-block/patch) |
| Get Markdown | [Document content](https://open.feishu.cn/document/docs/docs-v1/get) |
| Upload image | [Upload media](https://open.feishu.cn/document/server-docs/docs/drive-v1/media/upload_all) |
| Download image | [Download media](https://open.feishu.cn/document/server-docs/docs/drive-v1/media/download) |
| Resolve wiki node | [Get node](https://open.feishu.cn/document/server-docs/docs/wiki-v2/space-node/get_node) |
| Delete test document | [Delete file](https://open.feishu.cn/document/server-docs/docs/drive-v1/file/delete) |
| Throttling and API errors | [Rate limits](https://open.feishu.cn/document/ukTMukTMukTM/uUzN04SN3QjL1cDN), [Common errors](https://open.feishu.cn/document/server-docs/api-call-guide/generic-error-code) |
