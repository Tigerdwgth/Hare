# 多入口 relay

几台机器各跑一个 relay，组成一个集群。浏览器打开其中任意一台都能用，看到的是同一套账号、开发机、会话和文件夹；
其中一台挂了，换一台打开就行。开发机的 daemon 记得集群里的每一台，当前那台连不上会自己换下一台。

不配集群（数据目录里没有 `cluster.json`）时就是原来的单机 relay，行为不变。

## 1. 怎么工作

同一时间只有一台 relay 是**主**，其余是**入口**（跟随者）：

```
浏览器 ──▶ 入口 b ──转发──▶ 主 a ◀── 开发机 daemon
浏览器 ──────────────────▶ 主 a
                 a ──数据文件──▶ b、c（每秒对一次）
```

- **主**是完整的 relay：登录、会话列表、终端、消息、通知都在它这里，数据也只在它这里写。
- **入口**把浏览器和开发机的请求原样转给主：HTTP 逐个转，WebSocket 在握手时直接和主接通、之后只对拷字节。
  所以经入口用和直接用主没有区别（登录凭据、权限、终端直连都一样），只是多走一跳。
  例外是页面资源：带内容哈希的 `/assets/*` 入口自己的 `frontend/dist` 里有就本机出（响应带 `x-hare-asset-node: <本节点 id>`），没有才转给主。
  同名即同内容，所以和主出的入口页对得上；入口页（`index.html`、`mobile.html`）和 `/api/build` 仍由主答，版本以主为准。
- **入口**每秒把主的数据文件同步到自己的数据目录，平时不载入。
- **主失联**：排在最前、手里有数据的入口接任，用同步来的数据起一个完整的 relay。daemon 和浏览器断开后会自己重连上来。
  从主失联到能用大约 10–15 秒，开发机上的会话不受影响。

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
| `failoverMs` | 多久看不到主就换主，默认 8000 |
| `startupMs` | 刚启动时先等多久收集其他节点的状态，默认 3000 |

改了 `cluster.json` 要重启那台 relay。relay 的日志里会有「本节点 x，共 n 台」「跟随 a」「本节点当主」这几种行。

### 加一台入口

1. 在新机器上装好 Hare，起 relay 之前在它的数据目录里放好 `cluster.json`。**数据目录必须是空的**：
   不要先 `hare server init` 建管理员——有 `users.db` 的节点会被当作「有数据」，可能拿它接任。
2. 把新节点加进**每一台**的 `cluster.json` 的 `nodes`，各台依次重启（先重启入口，最后重启主）。
3. 新节点起来后跟随现在的主，第一次同步完数据（日志「已从 a 同步：users.db, …」）后才有资格接任。

原来的单机 relay 加 `cluster.json` 后数据照旧，它是集群里第一个有数据的节点。

## 3. 谁当主

- 已经有主就跟它，**不抢主**：排在前面的节点重启回来也只是跟随，主不会来回换。
- 刚启动先等 `startupMs` 收集状态；看不到主，就由活着、有数据的节点里排最前的那台当主。
- 跟随中主失联，先等 `failoverMs`（主重启一次不该换主），之后照上一条接任。没同步过数据的节点永远不接任。
- 网络隔开后两边各自当了主，连通时排在后面的那台让位：先把自己的数据文件备份到 `<数据目录>/cluster-backup/<时间>/`，
  退出进程，由 systemd / launchd 重新拉起后以入口身份加入。隔开期间在它上面做的改动以备份的形式留着，不会自动合并。

每次换主，届数（term）加一，记在各台数据目录的 `cluster-state.json` 里。

## 4. 同步哪些数据

主数据目录里的这些文件整份同步：`users.db`（账号、开发机令牌、会话归属与共享、置顶、通知设置）、
`migrations.jsonl`、`project-folders.json`、`session-shows.json`、`doc-annotations.json`、
`spawned-workers.json`、`account-quota.json`、`session-status.json`、`cluster-members.json`（可接任的开发机名单，第 8 节），以及主当前用的 JWT 密钥（写成入口的 `jwt-secret`）。
JWT 密钥一致，所以接任后已经登录的浏览器不用重新登录。

跟随者每 `pollMs`（默认 1 秒）问一轮主的状态。主在状态里带上当前清单的哈希（`manifestHash`），和跟随者上次对齐过的清单一样时，
跟随者不再取清单，只拿上次那份在本地核一遍（只有 stat，本地文件被删改照样补回）；不一样才取清单、取回变了的文件。
主这边每个文件的哈希按（大小, 修改时间）缓存，文件没变不重算。旧版主的状态里没有这个字段，新跟随者每轮照旧取清单；旧版跟随者不看这个字段。

取回的文件内容是 gzip，主按文件缓存最新一份压缩结果，几台跟随者取同一份内容只压一次。
`migrations.jsonl` 是只追加的日志（清单里标 `appendOnly`）：跟随者本地比主短时带上本地的大小和哈希去取，
主那边前面这一段对得上就只回新增的几行，对不上（日志压实过、截掉过残行）或本地比主还长时回整份。旧版主不认这两个参数，照旧回整份，跟随者整份替换。

不同步的：`cluster.json`、`cluster-state.json`、`traffic.jsonl`（每台自己的流量统计）。
只在内存里的东西（排队的会话间消息、进行中的迁移步骤）换主后从头开始，和重启一次 relay 一样。

relay 新增数据文件时要加进 `packages/server/cluster-sync.mts` 的 `SYNCED_FILES`；`packages/server/tests/cluster-e2e.test.mts`
会核对主的数据目录里没有漏登记的文件。

## 5. 浏览器

每个入口是不同的网址，浏览器的登录按网址分开记，第一次打开某个入口要登录一次。
主切换时页面会断开几秒再自己连上；切换期间入口对请求回 503（`relay_switching`）。

**认出同一个服务器。** 页面连上后收到的第一条消息 `whoami` 里有两个字段，手机 App 据此认出几个网址是同一个服务器，问过用户再合成一个：

- `serverId`：16 个字符的编号，例如 `Zm9vYmFyYmF6cXV4`。取自 Web Push 的公钥（在 `users.db` 里，随第 4 节同步），所以各入口相同，换主、重启、从备份恢复都不变。
  公钥在 relay 第一次启动时生成；唯一会变的情况是全新的集群刚生成它、还没同步出去（一两秒内）主就挂了，接任的会另生成一个。
  它只是编号，谁都可以照抄，不能当作身份证明。
- `entries`：能打开这个服务器的地址，例如 `["http://100.64.0.10:3000", "http://100.64.0.11:3000"]`。集群时管理员收到节点表里的每一台
  （含第 8 节加入的开发机），按接任的先后排；其他用户和单机时只有 `HARE_PUBLIC_HTTPS_ORIGIN`，没配就是空的。节点增减后，已经开着的页面要重连才拿到新的。

**你开着的页面在哪些网址上。** 菜单栏状态灯（`packages/menubar-macos`）要找到浏览器里已经开着的页面，而页面可能从任何一个入口打开，
`entries` 里也没有 https 地址和本机转发的端口。连接时带 `capability=own-pages/1` 的客户端收到
`{ "type": "open_pages", "origins": ["https://workbox.example.ts.net:3443", "http://100.64.0.10:7383"] }`：同一个用户现在连着的页面的网址，
去重，最近连上的在前，最多 16 个。连上时发一份，之后变了才再发（攒半秒，页面成批重连只发最后的结果）。
网址取自浏览器建 WebSocket 时带的 `Origin`，跟随者和第 7 节的开发机入口都原样转给主；别人的网址不会发给你，管理员也一样。
代码在 `packages/server/open-pages.mts`，测试在 `packages/server/tests/open-pages.test.mts` 和 `open-pages-entries.test.mts`（真的跟随者进程和开发机入口）。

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
- 从入口打开的页面，网址是这台开发机，不是 relay。照它写配置的开发机都要绕道这台，这台自己照它写就会连自己。所以入口转发时带上
  `x-hare-relay`（它连 relay 用的地址；集群里不是主的节点转给主时也带），签发邀请码的接口原样回给页面，命令里就写这个地址。
  这台开发机上的 Hare 还没升级到带这一项的版本时，命令里写的是它自己：用 relay 的地址打开面板，再签发一次。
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

## 9. 节点之间的接口

都要带 `x-hare-cluster: <节点 id>.<毫秒时间戳>.<HMAC>` 头，HMAC 覆盖节点 id、时间、方法和路径，60 秒内有效。

| 接口 | 谁答 | 内容 |
|---|---|---|
| `GET /api/cluster/status` | 每台 | `{ id, role, leader, term, hasData }`；主多带 `manifestHash`（与清单的 `hash` 相同） |
| `GET /api/cluster/manifest` | 主 | `{ term, files: [{ name, size, sha256, appendOnly? }], hash }` |
| `GET /api/cluster/file?name=[&from=<字节数>&prefix=<sha256>]` | 主 | 文件内容（gzip），`x-sha256` 头是整份原文的哈希；只回了 `from` 之后的部分时带 `x-hare-from: <from>` |

## 10. 代码位置

| 位置 | 作用 |
|---|---|
| `packages/server/cluster-config.mts` | `cluster.json` 校验、节点之间的签名 |
| `packages/server/cluster-election.mts` | 谁当主（纯函数） |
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

测试：`packages/server/tests/cluster.test.mts`（各部件）、`packages/server/tests/cluster-e2e.test.mts`（两个真 relay 进程：
经入口用、手机 App 的通知连接经各种入口都通、主被杀后接任且同一张票和 `serverId` 仍有效、旧主回来不抢主，全程另挂一个开发机入口）、`tests/relay-list.test.mts`（真 daemon 连接换台）、
`tests/relay-entry.test.mts`（开发机入口：开不开、没有目标 / 目标连不上时怎么回）；可接任：`cluster-e2e.test.mts` 第四个用例
（标了的开发机拿到配置、起第三个真 relay 进程、两台都认它、同步到数据、固定节点全挂后它接任；没标的拿不到密钥）、`tests/relay-node.test.mts`（自检、配置落盘）。
