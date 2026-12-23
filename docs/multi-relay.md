# 多入口 relay

几台机器各跑一个 relay，组成一个集群。浏览器打开其中任意一台都能用，看到的是同一套账号、开发机、会话、文件夹和任务；
其中一台挂了，换一台打开就行。开发机的 daemon 记得集群里的每一台，当前那台连不上会自己换下一台。

不配集群（数据目录里没有 `cluster.json`）时就是原来的单机 relay，行为不变。

## 1. 怎么工作

同一时间只有一台 relay 是**主**，其余是**入口**（跟随者）：

```
浏览器 ──▶ 入口 b ──转发──▶ 主 a ◀── 开发机 daemon
浏览器 ──────────────────▶ 主 a
                 a ──数据文件──▶ b、c（每秒对一次）
```

- **主**是完整的 relay：登录、会话列表、终端、消息、任务、通知都在它这里，数据也只在它这里写。
- **入口**把浏览器和开发机的请求原样转给主：HTTP 逐个转，WebSocket 在握手时直接和主接通、之后只对拷字节。
  所以经入口用和直接用主没有区别（登录凭据、权限、终端直连都一样），只是多走一跳。
  例外是页面资源：带内容哈希的 `/assets/*` 入口自己的 `frontend/dist` 里有就本机出（响应带 `x-hare-asset-node: <本节点 id>`），没有才转给主。
  同名即同内容，所以和主出的入口页对得上；入口页（`index.html`、`mobile.html`）和 `/api/build` 仍由主答，版本以主为准。
- **入口**每秒把主的数据文件同步到自己的数据目录，平时不载入。
- **主失联**：手里数据最新的入口里排在最前的那台接任，用同步来的数据起一个完整的 relay。daemon 和浏览器断开后会自己重连上来。
  从主失联到能用大约 15 秒（2 × `failoverMs`，再加起 relay 的时间），开发机上的会话不受影响。

因为数据只有一处在写，不存在两边各改一份再合并的问题。代价是主失联前最后一秒内的改动可能没同步到。

## 2. 配置

每台 relay 的数据目录（`users.db` 所在目录，`hare server init` 装的是 `~/.hare/relay/`）里放一份 `cluster.json`，
除 `self` 外各台内容相同：

```json
{
  "self": "workbox",
  "secret": "<至少 32 个字符的随机串，各台相同>",
  "nodes": [
    { "id": "relay-a", "url": "http://100.64.0.10:3000" },
    { "id": "workbox", "url": "http://100.64.0.11:3000" },
    { "id": "gpubox1", "url": "http://100.64.0.12:3000" }
  ]
}
```

| 键 | 说明 |
|---|---|
| `self` | 本机在 `nodes` 里的 id |
| `secret` | 各台之间请求的签名密钥（HMAC-SHA256），各台相同。生成：`openssl rand -hex 32` |
| `nodes` | 集群里的每一台：`id` 与 `http(s)://主机:端口`（不带路径）。各台之间、开发机到各台都要能连上，推荐 Tailscale 地址。**顺序就是接任的先后** |
| `pollMs` | 问一轮状态、跟一轮数据的间隔，默认 1000 |
| `failoverMs` | 一台节点多久不答话算失联，默认 8000。**换主要两倍的时间**：主最后一次答话之后先过一个 `failoverMs` 才算失联，再等一个 `failoverMs` 看它是不是只是重启，所以默认约 15 秒后才接任。改这个值，停机时间按两倍变；调到主重启一次所需时间（systemd 崩溃后隔 10 秒才拉起）的一半以下，主一崩就会换主 |
| `startupMs` | 刚启动、每台都答过话但没有主时，等多久再接任，默认 3000 |
| `isolatedMs` | 刚启动、还有节点没答过话时，等多久再接任，默认 2 × `failoverMs` + `startupMs`（19000） |

改了 `cluster.json` 要重启那台 relay。relay 的日志里会有「本节点 x，共 n 台」「跟随 a」「本节点当主」这几种行。

### 加一台入口

1. 在新机器上装好 Hare，起 relay 之前在它的数据目录里放好 `cluster.json`。**数据目录必须是空的**：
   不要先 `hare server init` 建管理员——有 `users.db` 的节点会被当作「有数据」，可能拿它接任。
2. 把新节点加进**每一台**的 `cluster.json` 的 `nodes`，各台依次重启（先重启入口，最后重启主）。
3. 新节点起来后跟随现在的主，第一次同步完数据（日志「已从 a 同步：users.db, …」）后才有资格接任。

原来的单机 relay 加 `cluster.json` 后数据照旧，它是集群里第一个有数据的节点。

## 3. 谁当主

每个节点的数据带一个**印记**：这份数据累计被主服务了多久（毫秒）。主一边服务一边往上加，跟随者每次同步完抄主的。
印记是时长，不是时刻，几台机器的时钟差几分钟也不影响比较。印记和届数（term，每次换主加一）记在各台数据目录的 `cluster-state.json` 里。

### 没有主的时候

- 已经有主就跟它，**不抢主**：排在前面的节点重启回来也只是跟随，主不会来回换。
- **主重启**：只要还有跟随者认它是主，它问完一轮状态就接着当，不用等，排得更前的也不抢。
- **跟随中主失联**：先等它回来（第 2 节的 `failoverMs`），之后接任。
- **刚启动**：每台都答过话，等 `startupMs`；还有没答话的，等 `isolatedMs`——可能是自己的网络还没起来，或者主正好在重启。
- 谁接任：数据最新的先来；一样新，上一任主先来；再看 `nodes` 里的先后。没有数据的（刚加入、还没同步过）永远不接任。

所以跟随者只剩自己时约 15 秒后接任，一台机器单独开机约 20 秒后当主（比等 `startupMs` 多十几秒），都不需要人处理。

### 拿着旧数据的节点

换过主之后，原来的主手里是换主之前的旧数据。它不会盖掉新主的数据：

- 看得到主就跟随，数据被主的覆盖。
- 开机时网络没通，等满 `isolatedMs` 它会自己当主，本机打开的页面能用。联系上别的节点之后，先问清楚对方是不是主、数据是不是更新，
  再让对方看到自己是主；对方更新就备份、让位。网络晚多久才通都一样。
- 已经有节点拿着旧数据当了主、其他节点也跟了：数据更新的节点看到它不会跟，而是自己接任，然后按下面两台主的规则让它让位。

### 两台都在当主

网络隔开后两边各自当了主，连通时留下累计服务更久的那台，所以通常是原来的主留下；一样久看先后。由排在前面的那台裁定，
另一台看到裁定才让位，不会两台同时让位。排在前面的那台连不上对方、一直没有裁定时，对方等满 `isolatedMs` 后让位。

让位的那台先把自己的数据文件备份到 `<数据目录>/cluster-backup/<时间>/`，退出进程，由 systemd / launchd 重新拉起后以入口身份加入。
隔开期间在它上面做的改动以备份的形式留着，不会自动合并。
主异常退出时最后几秒服务时长可能没记下（每 `failoverMs` 记一次），所以两边差不到半分钟时，留下的可能是略短的那边。

跟随一台新主、覆盖本机数据之前，这几种情况也会先备份：本机自己当过主、本机数据比那台主的还新、上次接任失败。备份不会自动清理。

### 接任失败

接任时数据载不进来（文件是更新的版本写的、损坏、磁盘满）：

- 这台不再当主，退出进程；日志里有「接任失败」和原因。重新拉起后它不参加接任，别的节点不用等它，下一台接任。
- 它跟上另一台主、同步完一轮之后才恢复资格；覆盖之前先备份原来的数据。这个记号记在 `cluster-state.json` 里，重启不会丢。
- 起到一半进程没了（断电、内存不够）可以再试一次，连着两次没起来按失败处理。
- **看不到任何能接任的节点**（只有它一台，或每台都失败过）：每隔约 3 × `isolatedMs`（默认约 1 分钟）自己再试一次，几台都失败过的轮流试。
  单机 relay 起不来时也是退出、被重新拉起再试，这里只是隔得久一点，把机会先留给别的节点。原因排除后轮到修好的那台就恢复（只有一台时一两分钟内），不用改状态文件；这段时间打开页面是 503，日志里每次都有原因。

### 新旧版本一起跑

规则改过一次（加了印记）。旧版节点只报届数、只按 `nodes` 的先后让位，和新版混在一起时：

- 逐台升级（先入口、最后主）时主不变，每一步都有主。
- 两台主里有一台是旧版：按先后，排在后面的让位（让位前备份）。新版刚开机、单独当了主的除外：它让给旧版的主。
- `cluster-state.json` 两个版本都读得了。旧版只认届数，会丢掉其余几项；再升级回来，按「从旧版主那里来的数据」重新累计。
- **旧版节点拿着旧数据回来，新版这边挡不住**：排在前面的旧版节点开机 3 秒后没看到主就自己当主，又从不让给排在后面的，
  这时排在后面的新主只能备份、让位。关着机没升级的机器，联网之前先停掉它的 relay 服务，升级好再起；它已经盖掉了的话，数据在原来那台主的 `cluster-backup/` 里。
- 旧版的主重启时，如果排在前面还有别的旧版节点，主会换成那一台。
- 旧版节点接任失败后会一直报自己是主。新版节点会确认它真的在服务，不跟它，自己选出主；但跟着它的旧版节点要等人把它重启。

## 4. 同步哪些数据

主数据目录里的这些文件整份同步：`users.db`（账号、开发机令牌、会话归属与共享、置顶、通知设置）、
`tasks.jsonl`、`migrations.jsonl`、`project-folders.json`、`session-shows.json`、`doc-annotations.json`、
`spawned-workers.json`、`account-quota.json`、`session-status.json`、`cluster-members.json`（可接任的开发机名单，第 8 节），以及主当前用的 JWT 密钥（写成入口的 `jwt-secret`）。
JWT 密钥一致，所以接任后已经登录的浏览器不用重新登录。

跟随者每 `pollMs`（默认 1 秒）问一轮主的状态。主在状态里带上当前清单的哈希（`manifestHash`），和跟随者上次对齐过的清单一样时，
跟随者不再取清单，只拿上次那份在本地核一遍（只有 stat，本地文件被删改照样补回）；不一样才取清单、取回变了的文件。
主这边每个文件的哈希按（大小, 修改时间）缓存，文件没变不重算。旧版主的状态里没有这个字段，新跟随者每轮照旧取清单；旧版跟随者不看这个字段。

取回的文件内容是 gzip，主按文件缓存最新一份压缩结果，几台跟随者取同一份内容只压一次。
`tasks.jsonl`、`migrations.jsonl` 是只追加的日志（清单里标 `appendOnly`）：跟随者本地比主短时带上本地的大小和哈希去取，
主那边前面这一段对得上就只回新增的几行，对不上（日志压实过、截掉过残行）或本地比主还长时回整份。旧版主不认这两个参数，照旧回整份，跟随者整份替换。

不同步的：`cluster.json`、`cluster-state.json`、`traffic.jsonl`（每台自己的流量统计）。
只在内存里的东西（会话间消息的收件箱、进行中的迁移步骤）换主后从头开始，和重启一次 relay 一样。

relay 新增数据文件时要加进 `packages/server/cluster-sync.mts` 的 `SYNCED_FILES`；`packages/server/tests/cluster-e2e.test.mts`
会核对主的数据目录里没有漏登记的文件。

## 5. 浏览器

每个入口是不同的网址，浏览器的登录按网址分开记，第一次打开某个入口要登录一次。
主切换时页面会断开几秒再自己连上；切换期间入口对请求回 503（`relay_switching`）。

**强制 https。** 每个入口在自己的 `~/.hare/config.json` 里配 `"server": { "httpsEntry": "https://workbox.example.ts.net:3443" }`（或环境变量
`HARE_HTTPS_ENTRY`），浏览器用 http 打开页面就会跳到这个地址，路径和查询串照带（`lib/https-entry.mts`）。https 用 Tailscale 自带的
`tailscale serve` 提供，证书自动续期：

```sh
tailscale serve --bg --https=3443 http://127.0.0.1:3443
```

配了 `httpsEntry` 的入口只监听 tailnet 地址时，会另外监听 127.0.0.1 上与 https 地址相同的端口给它转（macOS 上转不到本机自己的 tailnet 地址）；监听 0.0.0.0 的直接转到它自己的端口。Linux 上要 root，或先 `sudo tailscale set --operator=$USER`。只跳浏览器打开的页面：开发机、`hare` 命令行和集群同步仍用 http 地址。
https 页面只能连 wss，要让终端继续直连，每台开发机的直连端口也要配上（docs/direct-terminal.md 第 4 节）。
配之前确认用户的浏览器能打开这个 https 地址，否则会跳到打不开的页面；去掉配置重启就恢复。

只在主上配置的东西跟着主走：`HARE_PUBLIC_HTTPS_ORIGIN`、飞书应用（`HARE_FEISHU_*`）、HTTPS 证书。
希望换主后这些照常，就在每台 relay 上配同样的环境变量。

## 6. 开发机

不用改配置。daemon 连上 relay 后，relay 在 `relay_hello` 里告诉它集群里有哪几台（`cluster: { leader, nodes }`），
daemon 换成 WebSocket 地址（沿用 `centralServer.url` 的路径，比如 `/ws`）存到 `~/.hare/relays.json`，主排第一。
之后每次重连按这个顺序试，这一台没连上就换下一台；配置里的 `centralServer.url` 一直在名单里。连到入口时由入口转给主。
`centralServer.url` 改了，`relays.json` 里的旧名单作废。

## 7. 每台开发机都是入口

不跑 relay 的开发机，daemon 也会在本机 tailnet 地址的 7383 端口开一个 Dashboard 入口：浏览器打开 `http://<这台开发机>:7383`
就是完整的 Dashboard。入口把页面、接口、WebSocket 原样转给 daemon 此刻连着的那台 relay（连着的不是主时，那台再转给主）；
daemon 换到别的 relay，入口跟着换。入口不存任何数据、不需要集群密钥，登录和权限都在 relay；和别的入口一样，各自要登录一次。

- daemon 第一次连上 relay、知道集群里有哪几台之后才决定开不开。本机自己就跑着 relay（集群里某台的地址就在本机网卡上）不开：那台 relay 本来就是入口。
- 本机不在 tailnet 里（没有 100.64.0.0/10 的地址）不开；端口被占只是不开，daemon 照常工作。日志里有「Dashboard 入口 …」或「Dashboard 入口没开：…」。
- 不用 3000：Linux 上一个进程占着「tailnet IP:3000」，别的程序就绑不上 `0.0.0.0:3000`，agent 在这台机器上起的开发服务器会起不来。
- 配置（`~/.hare/config.json`）：`"relayEntry": false` 关掉；`"relayEntry": { "port": 3100, "host": "100.64.0.9" }` 换端口或监听地址。
- 入口转去的是 daemon 连着的那台，所以所有 relay 都挂了时入口也打不开（回 502，等 relay 回来自己恢复）；想让开发机在这种时候顶上，见第 8 节。

## 8. 可接任的开发机

自己的开发机可以标成「可接任」：它在本机跑一个 relay 节点、同步一份完整数据，所有固定节点都挂了时由它当主。
管理员在「开发机」面板勾「可接任」（只有 relay 组成了集群时才有这个开关），或者调 `PUT /api/machines/<机器>/relay-standby`，
body `{ "enabled": true }`。不用手改任何一台的 `cluster.json`。

**只给自己的机器打开**：节点上有账号库和 JWT 密钥，拿到这台机器的人能以任何账号登录。没标的开发机只当入口（第 7 节），什么数据都不存。

加入过程（主和 daemon 之间走开发机连接，协议在 `packages/server/cluster-join.mts`）：

1. 标记后（或标过的机器上线时），主让它的 daemon 自检：系统有没有 launchd / systemd --user、daemon 用的 Node ≥ 22.18、
   `packages/server` 的依赖（`npm install --omit=dev`）和前端构建产物在不在、本机有没有 tailnet 地址、入口端口能不能用、本机是不是已经装了别的 relay 服务。
   缺什么面板上写出来（「跑不了 relay 节点：…」），补齐后取消再勾一次。
2. 自检通过，主把它写进成员名单 `cluster-members.json`（随第 4 节的同步发到每台），再把加入配置（含集群密钥）发给**这一台**。没标的机器自己报「能跑」也拿不到。
3. daemon 把配置写进 `~/.hare/relay-node/`（`cluster.json` 与名单都是 0600），关掉本机入口让出端口，
   装上 relay 服务（和 `hare server init` 同一套：launchd `com.hare.relay` / systemd --user `hare-relay.service`），节点监听原来入口的地址和端口。
   节点不是 daemon 的子进程，daemon 重启不影响它。节点本身就是完整入口，浏览器还是打开 `http://<这台开发机>:7383`。
4. 节点照第 3 节的规则选主：成员排在所有固定节点后面，彼此按加入先后。固定节点有一台活着就轮不到它。
   名单里的成员各台都认它的签名；被移出名单的节点只跟随、永远不接任。

取消标记或撤销这台机器：主把它移出名单（各台随即不再认它的签名），让 daemon 停掉节点服务、删掉 `~/.hare/relay-node/`、重新打开入口。
取消时它不在线，下次上线报「我在跑节点」时主再让它退出。重新发码换装（换 token）会把「可接任」清掉，要再标一次。
成员加入或移出后，主把新的地址表重发给在线的开发机，它们在固定节点全挂时才知道能换到哪台。

**移出名单切不断它已经拿到的东西**：集群密钥是所有节点共用的，前成员手里的密钥仍能冒充固定节点的身份拉数据。
机器丢了或不再可信时，换一个集群密钥：改每台固定节点 `cluster.json` 的 `secret` 并重启，再把还要的开发机取消后重新标一次。

笔记本建议最后再标：成员排在固定节点后面，只有固定节点全挂时才接任；但笔记本在需要网页登录的 Wi-Fi 上和别的节点隔开时可能自己当了主，连通后会按第 3 节让位并备份。
笔记本合上盖子再打开，和刚开机一样重新看一遍其他节点，睡着的时间不算当主。

## 9. 节点之间的接口

都要带 `x-hare-cluster: <节点 id>.<毫秒时间戳>.<HMAC>` 头，HMAC 覆盖节点 id、时间、方法和路径，60 秒内有效。

| 接口 | 谁答 | 内容 |
|---|---|---|
| `GET /api/cluster/status` | 每台 | `{ id, role, leader, term, hasData, mark }`；主多带 `manifestHash`（与清单的 `hash` 相同）、`served`，裁定过别的主时带 `over`；正在接任时带 `promoting`，上次接任失败时带 `failed` |
| `GET /api/cluster/manifest` | 主 | `{ term, files: [{ name, size, sha256, appendOnly? }], hash }` |
| `GET /api/cluster/file?name=[&from=<字节数>&prefix=<sha256>]` | 主 | 文件内容（gzip），`x-sha256` 头是整份原文的哈希；只回了 `from` 之后的部分时带 `x-hare-from: <from>` |

状态里的字段：

- `role`：只有真的在服务的主才报 `leader`；正在起 relay 的、还没核对过提问那台节点的（第 3 节「拿着旧数据的节点」）报 `candidate`。
- `hasData`：旧版节点据此决定要不要等这台先接任。没有数据、上次接任失败、或正等着别的节点先接任时是 `false`。
- `mark`：数据的印记 `{ term, by, era, served }`——最后更新它的那一任主的届数和 id、经过的最后一任旧版主的届数、累计服务毫秒数。先比 `era` 再比 `served`。没有数据或上次接任失败是 `null`，旧版没有这个字段。
- `served`：主此刻的累计时长（`mark.served` 是上一次记下的）。`over`：裁定自己留下、要让位的那几台主。

## 10. 代码位置

| 位置 | 作用 |
|---|---|
| `packages/server/cluster-config.mts` | `cluster.json` 校验、节点之间的签名 |
| `packages/server/cluster-election.mts` | 谁当主（纯函数） |
| `packages/server/cluster-state.mts` | 一个节点的选主状态：印记、接任失败的记号、对外怎么报、`cluster-state.json` 的格式 |
| `packages/server/cluster-sync.mts` | 同步哪些文件、清单、跟随者落盘、让位前备份 |
| `lib/http-proxy.mts` | 转发 HTTP 与 WebSocket（relay 节点和开发机入口共用） |
| `packages/server/cluster-proxy.mts` | relay 节点转给主时加上 `x-hare-cluster-via` |
| `packages/server/cluster.mts` | 把上面几块串起来：轮询、角色切换、请求分流 |
| `packages/server/index.js` | 有 `cluster.json` 时先由集群决定角色，当主才起完整的 relay |
| `lib/relay-list.mts`、`lib/ws-client.js` | daemon 记住各台 relay、连不上换下一台 |
| `lib/relay-entry.mts`、`lib/daemon.js` | 开发机自带的 Dashboard 入口 |
| `packages/server/cluster-members.mts` | 可接任开发机的名单，并进节点表 |
| `packages/server/cluster-join.mts` | 主上的加入流程：标记、自检、发配置、退出 |
| `lib/relay-node.mts` | daemon 这一端：自检、写配置、装 / 卸 relay 服务、和入口交接端口 |

测试：`packages/server/tests/cluster.test.mts`（各部件；几个真 Cluster 掐断网络、接任失败）、`packages/server/tests/cluster-simulation.test.mts`（几千段固定种子的随机故障，
新旧规则混着跑，查第 3 节的每一条；`SIM_SEED=<模式>:<种子>` 重放一段）、`packages/server/tests/cluster-e2e.test.mts`（两个真 relay 进程：
经入口用、主被杀后接任、旧主回来不抢主、数据载不进来时退出并让给别的节点，全程另挂一个开发机入口）、`tests/relay-list.test.mts`（真 daemon 连接换台）、
`tests/relay-entry.test.mts`（开发机入口：开不开、没有目标 / 目标连不上时怎么回）；可接任：`cluster-e2e.test.mts` 第四个用例
（标了的开发机拿到配置、起第三个真 relay 进程、两台都认它、同步到数据、固定节点全挂后它接任；没标的拿不到密钥）、`tests/relay-node.test.mts`（自检、配置落盘）。
