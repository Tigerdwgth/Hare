# 会话重命名 + 项目文件夹（跨开发机）+ 置顶

Dashboard「会话」页签支持给会话重命名、用任意层级嵌套的文件夹组织会话、把常用会话置顶。
文件夹**不挂在哪台开发机下面**：一个项目的会话散在几台机器上（本机写代码、GPU 机跑训练），
它们可以放进同一个文件夹。

## 界面

侧栏从上到下是置顶、项目文件夹、未归类会话。项目文件夹属于登录用户，始终显示所有在线开发机上的会话。
每行用 `machine-name.js` 标出机器短名，完整名在悬停提示里。同名会话用 `machineId + sessionId` 区分。
桌面和手机的未归类会话平铺显示；管理员查看全部会话时保留按人分组，每个人下面同样平铺，不再按开发机分组。
未归类会话按 `mtime` 最近活动时间倒序：daemon 上报毫秒时间戳（对话文件修改时间，否则终端活动时间），
恢复中的占位会话使用 ISO 时间字符串。没有时间的会话排在最后；同一时间按完整机器名、会话显示名排序
（数字按数值比较），显示名相同再按 `sessionId` 排，保证桌面、手机和推送刷新之间顺序稳定。

桌面和手机在新建会话表单内选择在线开发机，默认沿用上次在表单中选择的机器，否则选第一台在线机器。
普通新建预填该机器上次使用的目录，再取 `defaultWorkDir`；从目录或历史进入时，来源机器保留来源路径，切到其它机器则用那台机器自己的默认目录。
历史页默认显示所有机器，每条标出机器短名；顶部的「全部 / 各机器」筛选只影响历史，恢复使用该条记录的机器。
目录页在顶部单独选择一台机器，并记住上次选择。目录、历史与启动表单的选择互不影响。
手机版未归类列表同样显示所有机器，每行标出机器短名；负载通过列表标题栏的按钮展开。

文件夹按用户保存的顺序显示，每层先子文件夹、后会话。文件夹里的会话同样按用户保存的顺序显示，
不随名字、机器或活跃时间重新排序。排序保存在 relay，在桌面、手机与其它登录设备之间同步。

置顶的会话只在置顶组里出现，原文件夹记录保留；取消置顶就回到原位。主动拖动或用菜单移动置顶会话时，
同时取消置顶，让它立即出现在目标位置。

### 操作

| 操作 | 桌面 | 手机 |
|---|---|---|
| 新建文件夹 | 项目文件夹标题的按钮；右键文件夹新建子文件夹 | 文件夹按钮；文件夹 ⋯ 新建子文件夹 |
| 放入文件夹 | 拖到文件夹标题中部；会话右键选目标 | 会话 ⋯ → 移动到文件夹 → 选目标与位置 |
| 移出文件夹 | 拖到未归类列表（含标题、空白和会话行）或「拖到这里移出文件夹」条；会话右键移出 | 移动到文件夹 → 不放进文件夹 |
| 文件夹改层级 | 拖到另一个文件夹标题中部；嵌套文件夹拖到「移到最外层」条回根级 | 文件夹 ⋯ → 移动到… → 目标与位置 |
| 同级文件夹排序 | 拖到目标文件夹标题顶部四分之一 / 底部四分之一，排到它前面 / 后面 | 文件夹 ⋯ → 上移 / 下移，或移动到…指定位置 |
| 文件夹内会话排序 | 拖到会话行上半部 / 下半部，排到它前面 / 后面 | 会话 ⋯ → 上移 / 下移，或移动到文件夹指定位置 |
| 改名 / 删除 | 右键文件夹 | 文件夹 ⋯ |

任意机器、置顶、共享给自己的会话、管理员视图里他人和无主的会话都能归类。文件夹不能移入自己或自己的子树。
删除文件夹会把直属子文件夹、会话和等待启动的归属提到上一层；根级文件夹的会话变成未归类。

桌面拖放使用 dnd-kit，鼠标移动 5px 激活。按指针所在行判定目标，展开的祖先节点不会抢走内层标题或会话行。
手机使用菜单，避免拖拽抢走滚动手势。移动位置菜单可以选择某个同级项之前或最后；上移 / 下移直接调整一位。

右键菜单限制在视口内，内容超长可滚动。折叠状态保存在浏览器：整层 `projectFoldersCollapsed`，
单个文件夹 `folderCollapsed:@projects`。

### 置顶文件夹

桌面右键文件夹、手机文件夹 ⋯ 菜单提供「置顶文件夹 / 取消置顶文件夹」。任意层级都能置顶。
置顶文件夹放在侧栏最上面的置顶区，排在单独置顶的会话前面，带着子文件夹和会话，照常展开、折叠和操作。
置顶的节点不在原位置重复显示。父子同时置顶时，各自作为置顶区的一项，子节点从父树的展示中移出；其余后代仍随各自子树显示。
单独置顶的会话继续只显示在置顶区的会话部分。

置顶不改变 `parentId` 或原同级顺序；取消置顶回到原父级的原位置。移动文件夹保留置顶状态，
取消置顶后显示在移动后的父级。删除仍把直属内容提到上一层，删除节点的置顶记录一并消失，子文件夹自己的置顶状态保留。

桌面在置顶文件夹标题之间拖动排序（上部放到前面，下部放到后面）；手机置顶文件夹菜单的「上移 / 下移」调整置顶顺序。
该顺序独立于树内顺序。每个用户的文件夹记录可带 `pinnedOrder`，为用户内唯一的非负安全整数；无此字段表示未置顶。
relay 保存成功后向该用户所有连接推送 `project_folders`，桌面与手机同步。载入时也校验置顶顺序，不接受重复、负数或错误类型。

### 在这里新建会话

桌面文件夹右键、手机文件夹 ⋯ 都有「在这里新建会话…」。启动表单列出所有在线开发机，与普通新建共用同一份机器记忆。
选择机器后，工作目录预填这个文件夹在这台机器上最近活跃会话的目录（包括置顶会话）；没有会话时使用机器上报的
`defaultWorkDir`。目录可以编辑。agent 与 shell 选项沿用现有的 `CLI_CMDS` 和共享启动表单。

启动仍使用 `open_terminal`，加上 `folderId`。relay 先检查文件夹属于发起人、保存启动归属，再发送 `pty_open`。
开发机在 `active_sessions` 中确认会话存在时，relay 将待启动记录和正式归属在同一次文件写入中更新，再广播列表。
浏览器不需要等待会话出现后补发移动请求。启动目的地只保留在当前页面的待启动状态中，确认会话后清除；持久化的终端标签不保存它，刷新恢复只做附着。等待确认时 relay 重启，启动归属仍在；明确启动失败则取消等待记录。
保存启动归属失败会显示 `folder_save_failed` 并拒绝转发启动请求。确认时保存失败会提示用户，待启动记录保留，
后续开发机上报会继续完成确认。

## 项目面板：待办与飞书文档

桌面在文件夹行点击面板图标，或右键选择「项目面板」；手机通过文件夹 ⋯ 菜单打开全屏页。
桌面复用项目文档面板的外壳、拖宽与展开交互，同一时间显示一个文件夹，标题随文件夹改名同步。

每个文件夹保存独立待办：回车添加、编辑文字、勾选或取消完成、删除和排序。
桌面可拖动条目；手机用上移 / 下移按钮。创建时间与完成时间由 relay 记录，取消完成清空完成时间。
「隐藏已完成」按浏览器记忆；侧栏徽标只显示该文件夹本身的未完成数，零项时隐藏。
单条文字和条目数量没有产品级上限，HTTP 请求沿用 relay 的传输大小限制。

飞书文档支持多个 docx / wiki 链接，点击在新标签页打开，可编辑显示名、排序和删除关联。
未连接飞书或 relay 未配置应用时，仍可保存链接与自定义显示名；没有显示名就显示原链接。
已连接时使用当前用户的授权解析 wiki、获取文档标题，并提供「新建飞书文档」，在个人云空间根目录
创建以文件夹名为标题的空文档。对应已有 Markdown 同步绑定时，条目复用同步状态显示。
删除关联或文件夹不删除云端文档，也不解除 Markdown 同步绑定。

存储采用同一个 `project-folders.json`，v4 的每条文件夹记录增加 `panel: { todos, documents }`。
v1–v3 在完整校验后一次性补空清单并写入 v4；v3 置顶顺序保留。
待办记录为 `{ id, text, createdAt, completedAt }`，`completedAt: null` 表示未完成；
文档记录为 `{ id, url, name, documentId }`，未解析的 wiki 的 `documentId` 为 `null`。数组顺序即显示顺序。
清单嵌入文件夹记录使删除与内容清理共用一次原子写入：直属子文件夹和会话仍上提，删除节点自己的清单不继承到父级。

浏览器通过已认证的 `POST /api/project-folders/:folderId/items` 提交单项操作
（`collection: todos | documents`，`action: add | edit | delete | move`）；新建云文档使用
`POST /api/project-folders/:folderId/documents`。两条路径都先校验文件夹归属，管理员无例外；
异步飞书调用结束后保存时再次以当前文件夹为准。条目操作应用到服务端最新列表，不覆盖另一浏览器提交的其他条目。
成功落盘后复用 `project_folders` 向同一用户全部连接推送完整树和清单。

### 已知问题

- 同时编辑同一条目的同一个字段，按 relay 收到的顺序以后一次为准。
- 云端新建与本地落盘不能合并为一个事务。云端成功而关联保存失败时，界面明确显示错误和新文档 URL，供重新关联。
- 未授权时添加的 wiki 无法解析实际 docx 身份；只有已取得文档身份或链接与绑定一致时才能匹配同步状态。

## 存储（relay 上，按用户）

数据在 relay 的 `project-folders.json`（与 `users.db` 同一个目录，权限 0600，整文件原子替换），
读写在 `packages/server/session-folders.mts`。

文件名**不叫 `session-folders.json`**：那是开发机 daemon 在 `~/.hare` 里存旧文件夹的文件（`lib/session-metadata.js`，格式完全不同）。
relay 和 daemon 跑在同一台机器上、`DB_PATH` 又指进 `~/.hare` 时，同名就会两边读写同一个文件。
现在同目录下的那份 daemon 文件 relay 不读、不碰（`session-folders-startup.test.mts` 验过）。

```json
{
  "version": 4,
  "folders":     [ { "id": "<uuid>", "owner": "alice", "name": "机械臂", "parentId": null, "createdAt": 0, "order": 0, "pinnedOrder": 0, "panel": { "todos": [], "documents": [] } } ],
  "assignments": [ { "owner": "alice", "machineId": "gpubox1", "sessionId": "train", "folderId": "<uuid>", "order": 0 } ],
  "launches":    [],
  "organized":   [ { "owner": "alice", "machineId": "workbox", "sessionId": "api" } ],
  "imported": {
    "folders":  [ { "machineId": "workbox", "folderId": "<开发机上的旧 id>", "to": "<uuid>" } ],
    "sessions": [ { "machineId": "workbox", "sessionId": "api" } ]
  }
}
```

- `folders`：平铺，`parentId` 表达嵌套（根级为 `null`），父子一定是同一个人的。名字最长 80 字。
  每人**手动新建**最多 500 个（已经有这么多时不能再建）；从开发机导入的旧文件夹不受这个限制，存量全部保留。
- `assignments`：`(用户, machineId, sessionId) → folderId`。没归类的会话没有记录。
- `order`：非负安全整数。文件夹记录全局唯一，会话归属在同一个用户内唯一。读取时按此字段恢复顺序；
  文件夹视图通过数组顺序传递，会话通过 `folderOrder` 传递。改名保留顺序。
- `launches`：等待开发机确认的 `{ owner, machineId, sessionId, folderId }`，文件夹必须属于 owner。
- v1 数据启动时完整校验后，一次性迁移排序：文件夹名称顺序、会话机器顺序（同机保留已有归属次序）。
  v2 数据保留原顺序与待启动归属。两种旧版本都在整份校验后迁移到 v4，写入成功后才暴露新状态，以后只写 v4。
- `organized`：这个人亲手整理过（放进过、拿出过文件夹）的会话。旧归属的导入以它为准，见下文。
- `imported`：旧数据的导入台账，见下文。
- **载入前整份校验**：版本不认识、文件夹 id 重复、父级不存在 / 不是同一个人的 / 成环、归属指向不存在或别人的文件夹、
  归属重复、排序缺失 / 类型不对 / 重复、待启动记录无效、任何一个字段的类型不对 —— 有一处不对 relay 就拒绝启动（日志里写明是哪个文件、哪一处），
  不会当成空数据继续跑、再把空数据写回去，也不会静默丢掉重复的那一条、下次保存把丢失固化。
- **先落盘、后生效**：每次改动先写文件，写失败（磁盘满、目录权限被改）时内存退回改动之前，
  发起的页面收到 `folder_error`（「保存失败，改动没有生效」）和权威的树与会话；重试同一个操作照常生效。
  开发机上报触发的导入写失败时同样退回，下一轮上报原样重来。

为什么不放开发机：开发机上的一份是所有用户共用的，而且只认得自己这台机器的会话。
为什么不放浏览器：要在桌面版与手机版、几台电脑之间同步。

## 权限

文件夹是**每个人自己的整理方式，不是权限**，和置顶同一种性质：

- 各人只有自己的树。别人的文件夹看不到、改不了、也不能往里放会话，**管理员也一样** ——
  管理员仍然看得到所有会话，但别人把它们归在哪儿与他无关，他可以把它们放进自己的文件夹。
- 能不能看到一个会话只由会话归属（`session-owners`）决定。往文件夹里放会话要求对这个会话有访问权。
- **共享会话**：两个人都看得到的会话，各人归各人的类，互不影响。
- 归属记录还在而会话看不见了（共享被撤回、管理员开了「隐藏他人会话」）：它不出现在任何列表里，
  重新看得见时还在原来的文件夹。

## 会话的生命周期

| 发生了什么 | 归属记录 |
|---|---|
| 会话改名（`session_renamed`，sessionId 变了） | 所有人的记录都跟到新名字上。新名字上以前残留的记录（同名会话退出后留下的）被替换掉，旧名没归类时同样清空 |
| 在 dashboard 里停止会话（`stop_terminal`） | 开发机确认它没了（之后的 `active_sessions` 里不再有它）才清；停止没发出去（机器已下线）或确认之前机器断线，记录留着 |
| 删除一段历史记录（`session_deleted`） | 同一个 id 的会话已经不在运行时清掉；还在跑（从历史页恢复出来的 Claude 会话用的就是对话 UUID）时不动 |
| 开发机下线 | 留着。它的会话从列表里消失，文件夹还在；机器回来后原样归位 |
| 会话自己退出（tmux / zmx 会话没了） | 留着（relay 分不清是退出还是机器暂时没报上来）。同名会话再出现时会落回原文件夹 |
| 跨机迁移到另一台开发机 | 目标验证成功后，按每个人的源端状态替换目标完整身份上的归属并保留源位置；源未归类时清除目标旧归属；失败回滚保留源归属 |

## 消息契约

浏览器 → relay（**relay 自己处理，不转给开发机**）：

| type | 字段 | relay 动作 |
|---|---|---|
| `move_session` | machineId, sessionId, folderId（`null` = 移出），position（可选） | 记 / 清归属和排序，并取消置顶。须对该会话有访问权，文件夹须是本人的 |
| `create_folder` | name, parentId（`null` = 根级） | 新建。父文件夹须是本人的 |
| `rename_folder` | folderId, newName | 改名 |
| `move_folder` | folderId, parentId, position（可选） | 改父级、同级顺序（不能挪进自己的子孙里） |
| `pin_folder` | folderId, pinned（布尔值）, position（可选） | 设置置顶状态、置顶区插入位置，不改原父级和同级顺序 |
| `delete_folder` | folderId | 删除，内容提到上一层 |

`pin_folder.position` 是移除拖动项后的置顶文件夹列表中的零基插入位置；省略则保留已有置顶位置，新置顶放最后。
`move_folder.position` 是移除拖动项后的目标同级列表中的零基插入位置；省略则放最后。
`move_session.position` 是移除拖动项后，该用户完整归属序列中的零基插入位置；客户端根据目标行的 `folderOrder`
计算，保留离线 / 不可见会话的相对位置。手机上移 / 下移以文件夹中实际可见的会话为相邻行，跳过置顶组中的会话。省略则追加。负数、非整数或非安全整数返回 `folder_invalid_position`。

`open_terminal` 仍转发为 `pty_open`，但它的可选 `folderId` 只由 relay 校验和保存，不转给 daemon。

relay → 浏览器：

- `project_folders`：`{ folders: [{ id, name, parentId, pinnedOrder? }] }`，只含收信人自己的树（全量）。连接建立时推一次（排在 `whoami` 之后、
  `session_list` 之前），之后每次改动推给这个人的所有连接。改动被拒、落盘失败时只给发起的页面重推树，
  归类请求再加上那台机器的 `active_sessions`，页面上先改的显示因此会被纠正。
- `active_sessions` / `session_list`：每个会话的 `folderId` 是**看的人自己的归类**（没归类为 `null`），`folderOrder` 是该用户完整归属序列中的位置（未归类为 `null`）。
  归类与排序变化后 relay 把在线机器的列表重推给这个人。
- `folder_error`：`{ action, folderId, error, code, params? }`，操作被拒（文件夹不存在或不是本人的、数量到上限、落盘失败、旧页面）。

前端按**每条连接**认这项能力：一条连接上 `whoami` 之后先到的是 `project_folders` 就显示文件夹这一层，
先到的是 `session_list`（还没升级、或回退了的 relay）就不显示，会话全部平铺显示、拖不起来。
页面断线时发不出去的归类、改名、挪动，本地一律不改。

项目文件夹上线之前的**旧页面**只认按机器下发的旧树（`folders`），新 relay 不再发它。旧页面发来的文件夹请求带着 `machineId`，
relay 不替它建（建了它也看不见，用户每点一次就多一个看不见的文件夹），回一条 `folder_error`：「页面是旧版本……请刷新页面后再整理文件夹」，
旧页面把它显示成「文件夹操作失败：…」。

`rename_session` 不变，仍然转给开发机，见下一节。

## 开发机上的旧文件夹怎么搬过来

以前文件夹存在各开发机的 `~/.hare/session-folders.json`（`lib/session-metadata.js`），一台机器一棵树。
开发机的 daemon **不用升级**：它照旧在 `active_sessions` 里带本机的 `folderId`、照旧上报 `folders`，
relay 把这两样当作导入的来源，不再下发给浏览器。

1. **文件夹**（每次收到 `folders`）：对每个没导过的旧文件夹，先定它归谁 ——
   旧文件夹归属台账（`folder_owners`，首次上报时按里面会话的归属反推）→ 这台机器的默认主人。
   定得出来就在那个人的树里建一个新文件夹（新 id），并在导入台账里记下 `(machineId, 旧 id) → 新 id`；
   定不出来的先不导，以后台账有了主人或给机器配了默认主人，下一次上报时再导。
   - 父子关系照搬；父文件夹不在同一个人的树里时落到根级。
   - **同名的根级文件夹不合并**：两台机器上各有一个「机械臂」，导进来是「机械臂」和「机械臂（<机器短名>）」，
     要并成一个自己拖一下。原名太长时先截原名、给后缀留位置，加了后缀的名字仍然不超过 80 字。
   - 不受手动新建的 500 个上限限制。
2. **会话归属**（每次收到 `active_sessions`）：对每个没处理过的会话，按它的旧 `folderId` 找到导入后的文件夹，
   记到那个文件夹主人的名下，然后给这个会话打上「处理过」的标记。旧文件夹还没导进来的会话不打标记，下次再试。
   文件夹主人已经亲手整理过这个会话的（`organized`：放进了别的文件夹，或者明确移出了文件夹），以他的为准 ——
   旧文件夹晚导入（先无主、后来才给机器配默认主人）时，不会把用户早先明确移出的会话塞回去。

导入**只做一次、可以重入**：导入台账与「处理过」标记都落盘，开发机重连、relay 重启、同一份数据报多少遍都不会重复。
导入之后用户把会话拖出文件夹、把导进来的文件夹删掉，旧数据都不会再把它们塞回来。
会话改名时「处理过」标记跟着走。

**开发机上的旧文件原样保留**，relay 不往回写。回退到旧版 relay 时旧文件夹照常工作（搬家之后新建的文件夹与归类不会倒流回去）。
旧文件夹的折叠状态不迁移（文件夹换了 id）。

## 重命名 = 真改会话名（重要取舍）

「重命名」改的是会话名本身，**不是显示别名**：tmux 会话执行 `tmux rename-session`；zmx 没有改名命令，
zmx 会话的 socket 名不变、新名字写进标签 `hare.name`（[terminal-backends.md](terminal-backends.md) 第 5 节），
之后的流程与 tmux 相同。下面的约束两种会话都适用（名字清洗规则、查重名都按两种后端一起算）：

- **会话名受 tmux 命名规则限制**：名字不能含 `.`、`:`、空白（tmux 的分隔符），这些字符会被清洗成 `-`（`sanitizeTmuxName`）；中文保留。与现存 tmux 会话**重名**会被拒绝，前端弹 `重命名失败` 提示。
- **不能改成 `cc-` 开头的名字**（按清洗之后的名字判，`cc.x`、` cc-x` 一样）：`cc-` 是 Dashboard 新建会话的 tmux 名格式，扫描时前缀会被去掉当 sessionId，
  改名回执里的新名与之后扫描出来的 sessionId 对不上，归属、共享、归类全挂到一个不存在的 id 上。relay 在转给开发机之前直接回 `rename_error`，旧 daemon 不用升级。
- **sessionId 会改变**：扫描时非 `cc-` 前缀的 tmux 名直接作为 sessionId。重命名后该会话的 sessionId = 新名字。relay 收到 `session_renamed` 后把归属、置顶、文件夹归类都迁到新 id。
- **claude（`cc-`）会话重命名后与 `.jsonl` 历史脱钩**：tmux 名不再是 `cc-` 开头 → 扫描时当普通会话，cwd/工具图标退回从 tmux pane 读取，不再匹配 `~/.claude/projects` 的历史元数据。
- **已打开的终端 tab 跟着换名**：relay 把 `session_renamed` 推给看得见它的人，桌面版与手机版收到后把开着的 tab 换成新 sessionId（会话里的进程不受影响）。

| type | 字段 | 开发机动作 |
|---|---|---|
| `rename_session` | machineId, sessionId, newName | tmux 会话 `tmux rename-session`，zmx 会话改标签 `hare.name`；成功回 `session_renamed`，失败回 `rename_error`（`{ sessionId, error }`）。新名是 `cc-` 开头时 relay 不转，自己回 `rename_error` |

## 置顶

把任意几台机器上的会话聚到列表最上面的一组。

- 存储：relay 的 `users.db`（`session_pins` 表，`username + machine_id + session_id → pinned_at`），每个用户自己的。
- 下发：relay 按浏览器投影 `active_sessions` 时，给该用户置顶的会话带上 `pinnedAt`（毫秒时间戳），没置顶的不带这个字段。
- 改名（`session_renamed`）时置顶跟到新名字上（新名字上残留的旧置顶清掉）；停止（`stop_terminal`）、删除（`session_deleted`）时按上面「会话的生命周期」那张表清掉。

| type | 字段 | relay 动作 |
|---|---|---|
| `pin_session` | machineId, sessionId, pinned(bool) | 记 / 清置顶（须对该会话有访问权），并把这台机器的列表重推给该用户的所有连接 |

## 像素小镇

小镇仍是一台开发机一个标签页、一间房对应一个文件夹。跨机器的文件夹在每台**有它的会话**的机器上各出现一间房
（`folder-tree.js` 的 `foldersByMachine`）；一台机器上没有会话的文件夹不在那台机器的镇上占房间。

## 相关文件

- relay：`packages/server/session-folders.mts`（存储 + 导入）、`packages/server/relay.js`（鉴权、投影、推送）、
  `packages/server/session-pins.js`（置顶）、`packages/server/session-owners.js`（旧文件夹的归属台账）
- 开发机：`lib/pty-manager.js`（`renameTmuxSession` / `sanitizeTmuxName`）、`lib/ws-client.js`；
  `lib/session-metadata.js` 是搬家前的存储，只作为导入来源还在上报
- 前端：`packages/server/frontend/src/` 下的 `useProjectFolders.ts`（树的状态与五个操作，桌面与手机共用）、
  `folder-tree.js`（建树 / 排序 / 按行命中 / 拖放解析，纯函数）、`useFolderCollapse.js`、`SessionTabs.jsx`、`FolderLaunch.tsx`、`NewSessionPanel.tsx`、
  `mobile/MobileSessionList.jsx`、`machine-name.js`、`session-pins.js`
- 测试：`packages/server/tests/session-folders.test.mts`（存储、校验、落盘失败、导入、鉴权、投影）、
  `packages/server/tests/session-folders-relay.test.mts`（真 relay：多人、重启、机器上下线、导入）、
  `packages/server/tests/session-folders-startup.test.mts`（生产启动入口 `node index.js`：重启后数据还在、坏文件拒绝启动、同目录的 daemon 文件不动）、
  `packages/server/tests/relay-security-sharing.test.mts`（共享的人停不掉会话、改名不继承旧名上的共享与归属）、
  `tests/session-folders-e2e.test.mts`（真 relay + 真 daemon + 真 tmux + 真的旧数据文件）、
  `packages/server/frontend/tests/` 下的 `folder-tree.test.js`、`project-folders.test.tsx`（含真 dnd-kit 拖放）、
  `project-folders-dashboard.test.tsx`（整页接线）、`mobile-session-list.test.jsx`、`mobile-shell.test.jsx`
