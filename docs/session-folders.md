# 会话重命名 + 项目文件夹（跨开发机）+ 置顶

Dashboard「会话」页签支持给会话重命名、用任意层级嵌套的文件夹组织会话、把常用会话置顶。
文件夹**不挂在哪台开发机下面**：一个项目的会话散在几台机器上（本机写代码、GPU 机跑训练），
它们可以放进同一个文件夹。

## 界面

侧栏从上到下三层：

1. **置顶**（跨开发机，见文末）。
2. **🗂 项目文件夹**：登录用户自己的一棵文件夹树。文件夹里的每一行会话都标出它在哪台开发机上
   （短名，完整名在悬停提示里；与置顶组用同一个 `machine-name.js`）。文件夹按名字排，
   文件夹里先子文件夹、后会话，会话按开发机排。
3. **按开发机分组**（管理员看全部会话时是按人 → 按开发机）：只放**没归进文件夹**的会话。
   一台机器的会话全进了文件夹，它就不留空分组。

置顶的会话只在置顶组里显示；它归在哪个文件夹的记录留着，取消置顶就回到那个文件夹。

### 操作

| 做什么 | 桌面版 | 手机版 |
|---|---|---|
| 新建文件夹 | 「项目文件夹」标题右边的「新建文件夹」图标按钮；右键文件夹 →「新建子文件夹」 | 顶部「文件夹」按钮；文件夹 ⋯ →「在里面新建子文件夹」 |
| 把会话放进文件夹 | 拖到文件夹上；右键会话 → 选文件夹（列出整棵树的层级路径，当前所在的打 ✓） | 会话 ⋯ →「移动到文件夹…」 |
| 把会话拿出来 | 拖到下面任意一个开发机分组上，或拖到拖动时出现的「拖到这里移出文件夹」条上；右键 →「移出文件夹」 | 「移动到文件夹…」→「不放进文件夹」 |
| 文件夹改层级 | 把文件夹拖进另一个文件夹（落在它的标题行或展开的内容上都算）；拖动嵌套的文件夹时最下面出现「拖到这里移到最外层」条，放上去回到最外层 | 文件夹 ⋯ →「移动到…」 |
| 改名 / 删除文件夹 | 右键文件夹 | 文件夹 ⋯ |

- 任意开发机上的会话、置顶组里的会话、（管理员视图里）别人的和无主的会话，都能放进自己的文件夹。
- 删除文件夹时，里面的子文件夹与会话提到上一层（根级文件夹里的会话变回没归类），不丢。
- 拖拽用 dnd-kit，5px 激活距离，不影响点一下打开会话。手机上不用拖拽（会和列表滚动抢手势）。
  文件夹的放置区是整个节点（标题行 + 展开的内容），嵌套时外层包住内层；默认的矩形相交判定取重叠比例最大的，
  落在哪一行就是哪一层（`project-folders.test.tsx` 按真实布局的三级矩形验过）。正因为外层包住了全部内容，
  「这一层的空白处」实际上不存在，回到最外层只能用拖动时出现的那一条。
- 连着的 relay 不支持项目文件夹（旧版本）时会话拖不起来：旧 relay 下发的 `folderId` 是开发机上的旧归类，
  拖到开发机分组上会发出 `move_session(folderId:null)`，旧 daemon 随即删掉磁盘上的旧归类。
- 右键菜单按实际高度定位并限制在窗口里，文件夹多时在菜单里面滚动。
- 折叠状态存浏览器 `localStorage`：整层 `projectFoldersCollapsed`，各文件夹 `folderCollapsed:@projects`。

### 选了某台开发机时

桌面版侧栏顶部的「选择开发机」选中某台时，文件夹里**只显示那台机器上的会话**：

- 文件夹一个不少，空的也照样显示（否则「这台机器上还没有这个项目的会话」时没处拖）；
- 标题上标出「仅 <机器短名>」，下面写明「另有 N 个会话在其他开发机上」；
- 选回「所有开发机」全部显示；
- 下面按开发机的分组不受这个筛选影响。

从没选过开发机的人，下拉默认落在第一台上，所以文件夹默认就是筛过的。

手机版没有「所有开发机」这个选项，机器胶囊只切换下面「没归进文件夹的会话」那一段；
文件夹段**不跟着切**，始终显示所有开发机上的会话。

## 存储（relay 上，按用户）

数据在 relay 的 `project-folders.json`（与 `users.db` 同一个目录，权限 0600，整文件原子替换），
读写在 `packages/server/session-folders.mts`。

文件名**不叫 `session-folders.json`**：那是开发机 daemon 在 `~/.hare` 里存旧文件夹的文件（`lib/session-metadata.js`，格式完全不同）。
relay 和 daemon 跑在同一台机器上、`DB_PATH` 又指进 `~/.hare` 时，同名就会两边读写同一个文件。
现在同目录下的那份 daemon 文件 relay 不读、不碰（`session-folders-startup.test.mts` 验过）。

```json
{
  "version": 1,
  "folders":     [ { "id": "<uuid>", "owner": "alice", "name": "机械臂", "parentId": null, "createdAt": 0 } ],
  "assignments": [ { "owner": "alice", "machineId": "gpubox1", "sessionId": "train", "folderId": "<uuid>" } ],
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
- `organized`：这个人亲手整理过（放进过、拿出过文件夹）的会话。旧归属的导入以它为准，见下文。
- `imported`：旧数据的导入台账，见下文。
- **载入前整份校验**：版本不认识、文件夹 id 重复、父级不存在 / 不是同一个人的 / 成环、归属指向不存在或别人的文件夹、
  归属重复、任何一个字段的类型不对 —— 有一处不对 relay 就拒绝启动（日志里写明是哪个文件、哪一处），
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
| 跨机迁移到另一台开发机 | 不跟随：新机器上是另一个 `machineId + sessionId` |

## 消息契约

浏览器 → relay（**relay 自己处理，不转给开发机**）：

| type | 字段 | relay 动作 |
|---|---|---|
| `move_session` | machineId, sessionId, folderId（`null` = 移出文件夹） | 记 / 清归属。须对该会话有访问权，文件夹须是本人的 |
| `create_folder` | name, parentId（`null` = 根级） | 新建。父文件夹须是本人的 |
| `rename_folder` | folderId, newName | 改名 |
| `move_folder` | folderId, parentId | 改父级（不能挪进自己的子孙里） |
| `delete_folder` | folderId | 删除，内容提到上一层 |

relay → 浏览器：

- `project_folders`：`{ folders: [{ id, name, parentId }] }`，只含收信人自己的树（全量）。连接建立时推一次（排在 `whoami` 之后、
  `session_list` 之前），之后每次改动推给这个人的所有连接。改动被拒、落盘失败时只给发起的页面重推树，
  归类请求再加上那台机器的 `active_sessions`，页面上先改的显示因此会被纠正。
- `active_sessions` / `session_list`：每个会话的 `folderId` 是**看的人自己的归类**（没归类为 `null`）。
  归类变化后 relay 把受影响机器的列表重推给这个人。
- `folder_error`：`{ action, folderId, error }`，操作被拒（文件夹不存在或不是本人的、数量到上限、落盘失败、旧页面）。

前端按**每条连接**认这项能力：一条连接上 `whoami` 之后先到的是 `project_folders` 就显示文件夹这一层，
先到的是 `session_list`（还没升级、或回退了的 relay）就不显示，会话全按开发机显示、拖不起来。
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
  `folder-tree.js`（建树 / 机器筛选 / 拖放解析，纯函数）、`useFolderCollapse.js`、`SessionTabs.jsx`、
  `mobile/MobileSessionList.jsx`、`machine-name.js`、`session-pins.js`
- 测试：`packages/server/tests/session-folders.test.mts`（存储、校验、落盘失败、导入、鉴权、投影）、
  `packages/server/tests/session-folders-relay.test.mts`（真 relay：多人、重启、机器上下线、导入）、
  `packages/server/tests/session-folders-startup.test.mts`（生产启动入口 `node index.js`：重启后数据还在、坏文件拒绝启动、同目录的 daemon 文件不动）、
  `packages/server/tests/relay-security-sharing.test.mts`（共享的人停不掉会话、改名不继承旧名上的共享与归属）、
  `tests/session-folders-e2e.test.mts`（真 relay + 真 daemon + 真 tmux + 真的旧数据文件）、
  `packages/server/frontend/tests/` 下的 `folder-tree.test.js`、`project-folders.test.tsx`（含真 dnd-kit 拖放）、
  `project-folders-dashboard.test.tsx`（整页接线）、`mobile-session-list.test.jsx`、`mobile-shell.test.jsx`
