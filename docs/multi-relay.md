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
`tasks.jsonl`、`migrations.jsonl`、`project-folders.json`、`session-shows.json`、`doc-annotations.json`、
`spawned-workers.json`、`account-quota.json`、`session-status.json`，以及主当前用的 JWT 密钥（写成入口的 `jwt-secret`）。
JWT 密钥一致，所以接任后已经登录的浏览器不用重新登录。

不同步的：`cluster.json`、`cluster-state.json`、`traffic.jsonl`（每台自己的流量统计）。
只在内存里的东西（会话间消息的收件箱、进行中的迁移步骤）换主后从头开始，和重启一次 relay 一样。

relay 新增数据文件时要加进 `packages/server/cluster-sync.mts` 的 `SYNCED_FILES`；`packages/server/tests/cluster-e2e.test.mts`
会核对主的数据目录里没有漏登记的文件。

## 5. 浏览器

每个入口是不同的网址，浏览器的登录按网址分开记，第一次打开某个入口要登录一次。
主切换时页面会断开几秒再自己连上；切换期间入口对请求回 503（`relay_switching`）。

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
- 入口转去的是 daemon 连着的那台，所以所有 relay 都挂了时入口也打不开（回 502，等 relay 回来自己恢复）。

## 8. 节点之间的接口

都要带 `x-hare-cluster: <节点 id>.<毫秒时间戳>.<HMAC>` 头，HMAC 覆盖节点 id、时间、方法和路径，60 秒内有效。

| 接口 | 谁答 | 内容 |
|---|---|---|
| `GET /api/cluster/status` | 每台 | `{ id, role, leader, term, hasData }` |
| `GET /api/cluster/manifest` | 主 | `{ term, files: [{ name, size, sha256 }] }` |
| `GET /api/cluster/file?name=` | 主 | 文件内容（gzip），`x-sha256` 头是原文的哈希 |

## 9. 代码位置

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

测试：`packages/server/tests/cluster.test.mts`（各部件）、`packages/server/tests/cluster-e2e.test.mts`（两个真 relay 进程：
经入口用、主被杀后接任、旧主回来不抢主，全程另挂一个开发机入口）、`tests/relay-list.test.mts`（真 daemon 连接换台）、
`tests/relay-entry.test.mts`（开发机入口：开不开、没有目标 / 目标连不上时怎么回）。
