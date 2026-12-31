# 安装、加机器与升级

> 目标：「第一次把 Hare 跑起来」「再加一台开发机」「升级」各是**一条命令 + 一份看得懂的自检**；哪一步失败，都要说清楚是什么问题、下一步怎么做。
> 本文先列痛点和调研，再写每一项的做法、不做的事和原因。用户侧的命令以 README 的 Quick start / Deployment 两节为准。

## 1. 现在有多难

照着旧 README，一台开发机要走这些步骤：装 Node ≥ 22.18 → 装 zmx 1.0.2（版本固定，不能用会自动升级的装法）→ `git clone` → `npm install`
（node-pty 是原生模块）→ `npm link` → 管理员签发邀请码 → `hare join` → `hare service install` → `hare --install-status-hooks` →
`hare --install-messaging`。relay 另要 `npm install` 两次、建管理员、手写 systemd 单元、自己配 HTTPS。升级是手工 `git pull` 再重启。

给六台机器部署时真正卡住的地方：

| 痛点 | 后果 | 根因 |
|---|---|---|
| PATH 里的 `node` 是 20.x（Node 20 已停止维护） | relay / daemon 起不来；hook 里的 `node status.js` 用的是 PATH 里那份旧 Node，状态灯一直不动 | 「用哪个 Node」由每个入口自己去 PATH 里找，daemon、hook、MCP 各找各的 |
| launchd / systemd 托管的 daemon 找不到 zmx | daemon 被反复拉起、反复报错退出 | 托管单元的 PATH 是 `hare service install` 那一刻抓的，zmx 装在 `~/.local/bin`，那个 shell 里正好没有 |
| 先更新代码、后装 zmx | 同上 | 顺序靠人记 |
| systemd 单元缺 `KillMode=process` | 重启服务把所有 zmx 会话一起杀掉 | 早期的单元是手写的 |
| macOS 的 LaunchAgent 没写 `ProcessType` | 机器被别的活占满 CPU 时（跑一轮测试就够）daemon 和 relay 十秒内回不了心跳，被 relay 踢下线，这台机器的终端全断 | launchd 给没声明类型的 job 限速（调度优先级 20，终端里起的进程是 31），daemon 起的会话和 agent 一并继承 |
| 没有 ssh 的容器 | 只能经网页终端分块传文件、手写一份「切换 + 60 秒内没连上就恢复」的脚本 | 没有内建的升级与回滚 |
| relay 机上系统 Node 太旧 | 要手写 systemd drop-in 覆盖 ExecStart | 同第一条 |
| 国内网络下 GitHub / zmx.sh / nodejs.org 慢或不通 | 下载半截、卡住不动 | 下载地址写死，没有镜像入口，失败时也不提示 |
| `npm install` 要能连 npm registry，node-pty 可能现场编译 | 共用机器磁盘满、内网机器装不上 | 依赖在目标机现装 |
| `users.db` 默认在代码树里 | `rsync --delete` 一次就丢全部账号（真丢过） | 状态与代码没分开 |
| 升级完不知道哪台机器还是旧代码 | 「某台机器没有某个功能」只能登上去 grep | daemon 不上报版本 |

## 2. 调研：同类工具怎么做

| 做法 | 例子（已核对原文） | 对 Hare 的取舍 |
|---|---|---|
| 一行安装脚本、整段包进函数、最后一行才调用 | Tailscale `install.sh`：`main() {…}`，文件最后一行是 `main`；rustup `sh.rustup.rs` 最后是 `main "$@" \|\| exit 1`；Coder `install.sh` 最后是 `main "$@"` | 照做：`curl \| sh` 被截断时只定义了半个函数，什么都不执行 |
| 只在需要时 sudo / 装到用户目录 | Tailscale、Coder 在需要写系统目录时用 sudo / doas；Coder 的 `--method standalone --prefix` 可以装到用户自己的目录；rustup 装到 `~/.cargo`，`--no-modify-path` 不改 shell 配置 | Hare 一律装在用户目录、从不 sudo、不改 shell 配置（只打印要加的那一行） |
| 下载物核对校验和 | Node 官方每个版本发 `SHASUMS256.txt`（另有签名）；zmx 的 GitHub Release 每个包带 `.sha256`，GitHub API 给出每个资产的 `sha256` digest；Coder 的脚本只核对 Terraform、不核对自己的包 | Node 与 zmx 的 sha256 **写死在脚本里**（取自官方 SHASUMS256.txt / GitHub Release 的 digest，并与 npmmirror 镜像的 SHASUMS256.txt 逐行比对一致），换镜像也照样核对 |
| `doctor` 自检 | Homebrew `brew doctor`、Flutter `flutter doctor`：逐项列出问题，每项带修法 | 做 `hare doctor`，并复用已有的终端后端自检 |
| 自带升级命令 | `rustup self update`、`tailscale update` | 做 `hare upgrade`，带自动回滚（Hare 的 daemon 是远程唯一通道，升挂了就够不着了） |
| 单文件二进制 | Node 的 Single Executable Applications：仍是「Stability: 1.1 - Active development」；原生插件（`.node`）不能从包里直接加载，要先写到临时文件再 `process.dlopen()` | 不做。node-pty 是原生插件；`.mts` 还要先编译；收益（省一个 Node）被私有 Node 覆盖了 |
| Docker / compose | 自托管服务常见的起法 | 本机没有 Docker，无法实测，这一期不提交 Dockerfile（见第 9 节） |

## 3. 总体方案

一个 **POSIX sh 安装脚本**（仓库根目录 `install.sh`）+ CLI 里的四条新命令（`hare doctor`、`hare setup`、`hare upgrade`、`hare server init`），
加上 daemon 注册时上报版本。安装后的目录：

```
~/.local/share/hare/            # HARE_PREFIX，可改
├── bin/
│   ├── hare                    # 启动器：固定用下面那份 node，PATH 最前面放 bin/
│   ├── node -> …               # 满足要求的 Node：PATH 里够新的那份，或下面的私有 Node
│   └── zmx  -> …               # PATH 里够新的 zmx，或下载的 1.0.2
├── node/node-v24.22.3-…/       # 只有 PATH 里没有够新的 Node 时才有
├── versions/4.3.0-ab238aaabe0e/   # 每个版本一个完整目录（含依赖）
├── current -> versions/…       # 当前版本；升级 = 原子地换这个链接
~/.local/bin/hare -> ~/.local/share/hare/bin/hare
~/.hare/                        # HARE_HOME：配置与运行时状态，与代码分开（不变）
```

**「用哪个 Node」只决定一次**：启动器、托管单元、hook、MCP 服务全部用 `HARE_PREFIX/bin/node`。代码引用自己的路径时用 `HARE_PREFIX/current/…`
（经启动器传入 `HARE_APP_DIR`；只有它和真实代码目录是同一棵树时才采用，见 `lib/paths.js`），所以升级只换 `current` 链接，hook 与 MCP 注册不用重写。

## 4. 安装脚本 `install.sh`

```sh
curl -fsSL https://raw.githubusercontent.com/Tigerdwgth/Hare/main/install.sh | sh -s -- --server https://relay.example.com --code ABCD-EFGH
```

按顺序（每步打印在做什么，已经做过的打印「已有，跳过」）：

1. **平台**：`uname` → darwin / linux × arm64 / x64，其它平台直接报不支持。
2. **Node**：`HARE_NODE` 指定的 → PATH 里的 `node`，版本 ≥ 22.18 就用它；否则（或 `--private-node`）下载 Node 24.22.3（LTS）官方包到
   `HARE_PREFIX/node/`，核对写死的 sha256。**不改**用户的系统 Node 和 PATH。
3. **zmx**：PATH 里有 ≥ 1.0.0 的就用它；否则下载 1.0.2 官方包（GitHub Release），核对写死的 sha256，放到 `HARE_PREFIX/bin/zmx`。
   `--no-zmx` 跳过（仅运行 relay）。
4. **代码**：默认取 GitHub Release 的 `hare.tar.gz`（带全部生产依赖，见第 8 节）并核对同目录的 `hare.tar.gz.sha256`；
   `--version v4.3.0` 取指定版本；`--ref <分支|tag|提交>` 取 GitHub 的源码包、在本机 `npm ci --omit=dev`；`HARE_BUNDLE_URL` 直接给一个包的地址（可以是 `file://`，
   给没有外网的机器手搬）。解到 `versions/<版本>-<提交>`，再原子地换 `current`。
5. **启动器**：写 `HARE_PREFIX/bin/hare`，链接到 `~/.local/bin/hare`（`HARE_BIN_DIR` 可改；那里已有一个不是我们写的 `hare` 时不覆盖，提示改用绝对路径）。
   `~/.local/bin` 不在 PATH 里时打印要加的那一行，不替用户改 shell 配置。
6. **`--server` 与 `--code` 都给了**：接着执行 `hare join`（即第 6 节的一步到位流水）。

**重跑**：已经装过（`current` 存在）时不再取代码，只修 Node / zmx / 启动器并照常执行 join；升级用 `hare upgrade`。指定了 `--version` / `--ref` 时照取，取到的就是当前这一版则不换目录。
`--machine-id` / `--label` 的值不能含空白（POSIX sh 没有数组，原样转给 join 的参数是按空格拆的；带空格的备注装好后单独 `hare join`）。

**取脚本本身**：一行命令从 `raw.githubusercontent.com` 取脚本，这个域名在国内网络里常常连不上，要在地址前面加代理前缀；脚本里的下载再用 `HARE_GITHUB_PROXY`。

**镜像与网络**：`HARE_NODE_MIRROR`（如 `https://npmmirror.com/mirrors/node`）、`HARE_GITHUB_PROXY`（加在 `https://github.com/…` 前面的前缀）、
`HARE_NPM_REGISTRY`（只有 `--ref` 源码安装用得到）；`https_proxy` 等标准变量照常生效。curl 带 `--retry 3`、`--connect-timeout 20`，
低于 1KB/s 持续 60 秒判失败（不会无限挂住）；下载失败时报出地址并提示这几个变量。

**安全**：所有下载核对 sha256（Node、zmx 写死在脚本里；Hare 包核对同一 Release 的 `.sha256`，防的是截断与损坏，不防发布源本身被替换；`--ref` 源码包没有校验和，只靠 HTTPS）；
不 sudo、不写系统目录；邀请码只作为参数交给 `hare join`，脚本不写任何日志文件；`set -eu`，整段在 `main` 里、最后一行才调用。

## 5. `hare doctor`

逐项检查，每项 ✅ / ⚠️ / ❌，❌ 和 ⚠️ 都带一行「修法」；`--json` 给机器读；有 ❌ 时退出码 1。

| 检查 | 内容 |
|---|---|
| Node | 跑 doctor 的 Node、PATH 里的 `node`、托管单元里写的 Node、已注册 hook 用的 Node（hook 命令是裸 `node` 时就是 PATH 里那份） |
| node-pty | 能否加载并起一个 `/bin/sh -c true` |
| 终端后端 | 复用 `lib/terminal/report.mts`：按**托管单元里的 PATH**（装了托管时）或当前 PATH 查 zmx；socket 目录留给会话名的长度 |
| 配置 | `config.json` 在不在、是不是合法 JSON、`centralServer` 三项齐不齐、权限 |
| relay | 用机器令牌请求 `GET /api/machines/self`（经 `TAILSCALE_SOCKS5` 时走同一个 SOCKS5 代理）：连不上 / 令牌无效或已撤销 / relay 太旧（404）/ 这台机器此刻在不在线 / relay 与本机代码版本是否一致 |
| relay 传输 | 明文 `ws://` 给 ⚠️（说明什么网络下可以接受）；`wss://` 下关了证书校验（`insecureSkipTlsVerify`）给 ❌；`caFile` 读不出来给 ❌；证书没通过校验时 relay 那一项给 ❌ 并列出两种修法（第 13 节） |
| daemon | pid 文件里的进程在不在 |
| 托管 | 单元文件在不在、ExecStart 指向的文件还在不在、systemd 单元有没有 `KillMode=process`、LaunchAgent 有没有 `ProcessType=Interactive`（没有给 ⚠️）、是否在运行。服务管理用不了（没有 systemd 的容器、没有人登录桌面的 Mac）却留着单元文件，或者由系统托管的是另一个数据目录的 Hare 时给 ⚠️，Node 和 PATH 也不照它查 |
| hook 与 MCP | 本机装了的 agent（Claude Code / Codex / OpenCode）各自的状态上报 hook 与 `hare` MCP 条目是否在、指向的脚本是否存在、OpenCode 的插件有没有写明用哪份 Node |
| 磁盘 | `HARE_HOME` 与安装目录所在分区的剩余空间（< 1 GB 警告，< 200 MB 报错） |

`--daemon status` 照旧只打印 daemon 状态 + 终端后端自检，末尾提示 `hare doctor`。

另外 `bin/cli.js` 开头先查 Node 版本：低于 22.18 时直接说「这是哪个 Node、要多少、怎么办」，不再抛 `ERR_UNKNOWN_FILE_EXTENSION`。

## 6. 一步到位的 `hare join` 与 `hare setup`

`hare join --server … --code …` 默认依次做（每步可跳过、可重跑，做过的识别出来不重做）：

1. **终端后端自检**：不可用时停在这里，打印两条出路。码没有用掉，也**不装托管**（装上只会反复重启）。排在最前面是因为换了令牌 daemon
   就要重启，没有 zmx 它起不来；
2. **加入 relay**：已经加入同一个 relay 的机器也先用这个码。给它签的码换一把新令牌，旧的当场失效；不指名的码 relay 不收（名字已登记，
   码没有用掉），用过、过期的码也一样，令牌照旧，接着往下走。码是给别的机器签的就停在这里，什么都不改：多半是命令贴错了终端，
   换了会把那一台顶掉。请求里带着现有令牌的 sha256，由 relay 认这是它的哪台开发机（409 `other_machine`）：同一个 relay 常有好几个地址，
   配置里的名字也可能改过，都不能拿来认；
3. **托管**（`--no-service` 跳过）：单元内容与将要写的完全一致、在运行、daemon 又是配置最后一次改动之后起的，才跳过；否则 `installService`。
   daemon 只在启动时读 relay 地址和令牌，换了令牌不重启，它就一直拿旧的去连。平台不支持、没有用户级 systemd（容器）、没有人登录桌面的 Mac
   （`launchctl print gui/<uid>` 以非零退出，常见于只经 ssh 用的 Mac mini）改为直接以后台方式起 daemon，并说明原因（在用旧配置的先停掉）。单元文件在、服务却没在跑的，按没有托管办：容器里会有装到一半留下的
   单元，等它把 daemon 拉起来就再也等不到。由系统托管的是另一个数据目录的 Hare 时也这样起，不动那个：launchd / systemd 里的名字
   一个账号只有一份，换 `HOME`、换 `HARE_HOME` 都隔不开。`hare service install` / `uninstall` 这时拒绝，并说怎么先停掉那个
   （它的数据目录里已经没有 `config.json` 就直接换掉：目录删了也不作数，还在跑的 daemon 过几秒又会建出来）；
4. **状态 hook**（`--no-hooks` 跳过）、5. **MCP 工具**（`--no-messaging` 跳过）：原有的幂等安装；
6. **确认连上**：轮询 `/api/machines/self`，20 秒内看到本机在线就报 ✅，否则提示 `hare doctor`。

`--join-only` 只做第 2 步，而且不看这台机器是不是已经加入，一定用这个码换；之后用 `hare setup` 让 daemon 用上新令牌。
已经加入过的机器先自检，没过就什么都不动：没有 zmx；systemd 单元缺 `KillMode=process`（重启 daemon 会结束所有会话，先 `hare service install` 补上）。

**机器名**：不写 `--machine-id` 时，新机器用主机名第一段，已经加入这个 relay 的照旧用 daemon 报的那个名字。要改名就带 `--join-only` 和
`--machine-id`。名字要能写进请求头（`x-machine-id`）：带中文、表情、换行的 relay 不登记，也不用掉码。

**怎么连 relay**：换令牌和 `hare invite` 都和 daemon 走同一条路，配了 SOCKS5 代理（`TAILSCALE_SOCKS5` 或配置里的）就经它，加入时用的
代理写进配置：由系统托管的 daemon 看不到 shell 里的变量。没给证书参数、又是配置里那个 relay 时，用配置里的证书规则（第 13 节）。换到另一个 relay 时，原来那个的证书规则和隧道不带过去。

`hare invite` 和「设置 → 管理 → 管理开发机」给同样的两条命令（`lib/join-commands.mts`）：

- 还没装 Hare 或 zmx 的机器用安装命令；
- 两样都装了的用 `hare join --join-only … && hare --daemon stop && hare setup`。那台上的 Hare 可能比 relay 旧：旧的 `hare join` 见 relay
  地址没变、旧令牌还有效就不换，换了也不重启 daemon，所以分三步。写在一行里，前一步没成就停下；在 Hare 自己的网页终端里执行时，
  换完令牌那台就断线，另起的行也送不过去。原来用 `--no-service`、`--no-hooks`、`--no-messaging` 装的机器，最后的 `hare setup` 也带上同样的选项，
  不然跳过的那几步会补上：自己有进程监管的，会多出一个由系统托管的 daemon。

命令里的 relay 地址是打开面板用的网址（`hare invite` 是 `--server` 给的）；从开发机自己的入口打开时网址是那台开发机，
就用 relay 报的地址（签发接口回的 `server`，见 [multi-relay.md](multi-relay.md) 第 7 节）。地址是本机的（`localhost`）时，说明这些命令只能在这台电脑上用。
用 `hare pair` 连过来的电脑到不了那个地址，在它上面执行 `hare pair join`，第一次登记和以后换令牌都是（[tailcat.md](tailcat.md)）。

安装命令按签发那台机器的装法带参数：Release 整包装的不带 `--ref`，按 ref 装的带同一个 `--ref`，
git 检出上签发的带 `--ref main`（所以在第一个 Release 发布之前，打印出来的命令也能直接用）。`hare setup` 是同一条流水去掉第 2 步，给已经 join 过的机器重跑。

### 从旧版升级

先用迁移版本逐台完成会话迁移，随后安装只使用 zmx 的版本并重启 daemon。[升级步骤](terminal-backends.md#从旧版升级)

## 7. `hare upgrade`

只用于安装脚本装的目录结构（`HARE_PREFIX/current`）。git 检出的机器提示「`git pull` 后重启，或用安装脚本换成可升级的目录」。

1. 取包：默认最新 Release；`--version`、`--ref`、`--bundle-url` 同安装脚本；核对 sha256，解到 `versions/` 下的临时目录。已经是这个版本时什么都不做；加 `--force` 就重装：放到带时间后缀的新目录再切过去，不改正在用的目录。
2. **兼容性检查（不通过就不切换）**：新版本 `engines.node` 与 `bin/node` 的版本；新版本要求的 zmx 最低版本与装着的 zmx（**升级从不动 zmx**：换 zmx 可能结束所有会话）。
3. 切换：原子地把 `current` 换到新目录，记下旧目录。
4. 重启：先 relay（本机装了 `hare-relay` 托管时；按单元里的 `HOST` / `PORT` 等它应答），再 daemon。托管的 daemon 用 `launchctl kickstart -k` / `systemctl --user restart`（systemd 单元缺 `KillMode=process` 时先重写单元；LaunchAgent 缺 `ProcessType=Interactive` 时原地补上这一项再 `bootout` + `bootstrap` 重新加载，relay 的 LaunchAgent 同样处理）；
   没有托管、但 daemon 在跑的，按 PID 停掉再以后台方式起；单元文件在、服务管理却用不了的（没有 systemd 的容器、没有人登录桌面的 Mac）也一样。**会话不受影响**：zmx 会话各有自己的守护进程，重启的只是 daemon（有测试）。
5. 验收：在 `--timeout`（默认 60 秒）内，relay 上看到本机在线、且上报的版本是新版本、daemon 已经是新进程。
6. 失败就回滚：`current` 换回旧目录、再重启一次、等旧版本连上，退出码 1，并打印 daemon 日志最后几行。成功后只保留当前与上一个版本。

升级进程本身不是 daemon 的子进程（在会话里、ssh 里或网页终端里敲的），重启 daemon 不会打断它；所以没有 ssh 的容器也能经网页终端 `hare upgrade`，
升挂了会自己回滚，不再需要手写切换脚本。

## 8. 发布形态

结论：**发 GitHub Release 的整包（`hare.tar.gz`），不发 npm**。

- 包里是运行需要的全部文件（`package.json` 的 `files` 白名单 + `BUILD.json`）和**两份生产依赖**（根目录与 `packages/server`），由
  `scripts/pack-release.mts` 生成。依赖从一份已经装好的检出里按 `npm ls --omit=dev` 的结果拷贝（CI 里先 `npm ci`），去掉 node-pty 的 Windows 预编译与源码。
  生产依赖里唯一的原生模块 node-pty 用 N-API，自带 macOS / Linux × arm64 / x64 的预编译，与 Node 版本无关，所以**一个包四个平台通用**，
  目标机不需要连 npm registry，也不会现场编译。
- 不发 npm 的原因：Node 不给 `node_modules` 下的 `.mts` 剥类型（`docs/typescript.md` 4.4），发 npm 就得加一步把 `.mts` 编译成 `.js`；
  而 Release 包解在 `HARE_PREFIX/versions/` 下、不在 `node_modules` 里，现有「开发时、运行时都不构建」的约定一字不改。
  npm 包还解决不了 Node 版本、zmx、托管这几件真正难的事，安装脚本都要做。
- `.github/workflows/release.yml`：推 `v*` tag 时 `npm ci` → `npm test` 之外的打包 → 上传 `hare.tar.gz` 与 `.sha256`。（只能在推送后验证，见第 10 节。）
- `BUILD.json` 记版本号与提交号；git 检出的机器没有它，版本取 `package.json` + `git rev-parse HEAD`。

## 9. relay：`hare server init`

```sh
hare server init --admin alice          # 可加 --port 3000 --host 0.0.0.0 --data-dir … --no-service
```

- 数据目录默认 `<HARE_HOME>/relay/`（`users.db`、`jwt-secret`、各 `.jsonl`、`project-folders.json` 都在这里）——**不在代码树里**，升级换目录不会丢账号。
- 建管理员：密码取 `HARE_ADMIN_PASSWORD`，没有时在终端里输入两次；已有用户时不建。
- 托管：macOS 写 LaunchAgent `com.hare.relay`，Linux 写 systemd 用户单元 `hare-relay.service`（与 daemon 同一套生成代码），ExecStart 用 `bin/node` 和 `current/` 下的
  `packages/server/index.js`，环境里写 `HARE_HOME`（relay 从它的 `config.json` 读 `server.*`）、`DB_PATH`、`PORT`、`HOST`。旧版本装的单元没有 `HARE_HOME`，`hare upgrade` 不改它：
  用了自定义 `HARE_HOME` 的机器要重跑一次 `hare server init`。Linux 提示 `loginctl enable-linger`。`--no-service` 只打印前台运行的命令。
- 端口先查再装：被别的程序占着（或 `--host` 不是本机地址）就报出来、什么都不装。装完等 relay 真的应答（30 秒）才报成功；等不到时给出 relay 日志、退出码 1。
- 打印访问地址和下一步：`hare invite --server <地址> --user alice`，它现在会把开发机上要敲的那一行安装命令（带邀请码）原样打出来。
- HTTPS：照旧是 `SSL_CERT` / `SSL_KEY` 或前置 TLS 反代（如 `tailscale serve`），init 只在提示里写明手机推送需要 https。

**不做 Dockerfile / compose**：本机没有 Docker，验证机是多人共用的生产机、不能装全局软件，写出来也无法实测；relay 用安装脚本 + `server init` 已经是两条命令。

## 10. 版本上报

daemon 的 `register` 多带一个 `daemon` 字段：`{ version, commit, node, platform, arch, backend }`。relay 存在机器表里（随连接），
`GET /api/machines` 与新的 `GET /api/machines/self` 透传；与 relay 自己的提交号不同时在 relay 日志里记一行。旧 relay 忽略这个字段，旧 daemon 不报（为 null）。
前端这一期不改（另有同时进行的前端改动），先由 `hare doctor` 与 `hare upgrade` 使用。

## 11. 不做的事

| 不做 | 原因 |
|---|---|
| 发 npm 包 | 见第 8 节 |
| 单文件二进制（Node SEA 等） | 原生插件与 `.mts` 两道坎，功能仍在开发期；私有 Node 已经解决「Node 版本」 |
| Dockerfile / compose | 无法实测（第 9 节） |
| 自动升级 zmx | 换 zmx 可能结束所有会话；升级只检查、不动 |
| 安装脚本改 shell 配置 / 用 sudo | 不静默改用户环境；需要的那一行打印出来 |
| 把已有的 git 检出就地升级 | 现有机器上有本地改动；就地 `git checkout` 回滚不干净。用安装脚本装一份新的目录结构即可迁过来 |

## 12. 验证

- `tests/install-e2e.test.mts`：临时 HOME + 本地静态服务器（代替 GitHub / nodejs.org）上，真跑 `install.sh` 从零安装 → join 到真 relay（`tests/helpers/real-relay.js`）→
  daemon 起来连上 → 新建 zmx 会话 → `hare upgrade` 到新包（会话还活着）→ 坏包升级自动回滚 → `hare doctor` 全绿。托管用 PATH 最前面的 launchctl / systemctl 替身。
- 私有 Node / zmx 下载路径：`HARE_TEST_DOWNLOADS` 指向放着官方包的目录时才跑（测试里不上外网）；Linux 验证机上用真实网络（npmmirror、GitHub）从零跑一遍。
- `release.yml` 只能在推 tag 之后验证；本地验证的是它调用的 `scripts/pack-release.mts`。
- Linux 验证机（Ubuntu x86_64，PATH 里的 node 是 20.x、外网慢）上在临时目录里真跑过一遍：安装脚本从 npmmirror 装私有 Node 24、从 GitHub 装 zmx（都核对 sha256），
  `server init` → 起 relay → `hare invite` → 带 `--server/--code` 重跑安装脚本完成 join → 新建 zmx 会话 → 升级 → 坏包自动回滚（会话一直活着、经新 daemon 照样能输入）→ `hare doctor` 没有 ❌；
  另用 `--ref main` + npmmirror 的 registry 跑过源码安装。Node 20 直接跑 `bin/cli.js` 时给出「需要 ≥ 22.18」的说明而不是 `ERR_UNKNOWN_FILE_EXTENSION`。
  托管（systemd）的真实安装没有在验证机上做（多人共用的生产机），用的是 `--no-service`；托管那一步由 `tests/setup.test.mts` 的 systemctl / launchctl 替身覆盖。

## 13. relay 证书校验

开发机连 relay 的所有请求 —— daemon 的 WebSocket、`hare join` / `hare invite`、`hare doctor` / `setup` / `upgrade` 问 relay「认不认我」、用量上报 —— 都走
`lib/relay-http.mts`，证书规则只有一份：

| 配置（`~/.hare/config.json` 的 `centralServer`） | `hare join` 参数 | 效果 |
|---|---|---|
| 都不写（默认） | — | 按系统 CA 校验 `wss://` / `https://` 的证书 |
| `caFile: "<PEM 文件>"` | `--ca-file <文件>` | 系统 CA 之外再信任这个 CA（自签证书就填证书本身）；相对路径按配置目录算，`join` 写进去的是绝对路径；文件读不出来时 daemon 启动直接报错 |
| `insecureSkipTlsVerify: true` | `--insecure-skip-tls-verify` | 不校验。能篡改网络的人可以冒充 relay、拿走机器令牌，并经 relay 让这台机器开终端、执行命令；daemon 启动日志与 `hare doctor` 标红 |

明文 `ws://` / `http://` 的 relay 不涉及证书，不受影响（`hare doctor` 会提醒明文本身的风险）。

**升级注意（行为变化）**：以前 daemon 的 WebSocket 写死了 `rejectUnauthorized: false`，`wss://` 上任何证书都接受；HTTP 请求（`join`、`doctor`、用量上报）本来就校验，
所以用自签证书的 relay，`join` 从来就过不去，只有手写配置的机器在连。升级到这一版后这些机器会**连不上**：

- daemon 日志：`relay wss://… 的 TLS 证书没通过校验（DEPTH_ZERO_SELF_SIGNED_CERT：自签证书），不会连上。二选一：…`，后面是两种修法；
  之后按「证书没过」的慢节奏重试（第 14 节），不会每几秒刷一次；
- `hare doctor`：relay 一项 ❌，修法同上；
- 修法：把 relay 的 CA 证书（自签就是证书本身）拷到开发机上，配 `centralServer.caFile`；或者明确接受风险，配 `insecureSkipTlsVerify: true`。改完重启 daemon。

`hare join` 时证书没过，邀请码不会被用掉（请求没到 relay），加上参数重跑即可。

## 14. 断线重连

daemon 与 relay 的 WebSocket 断开后多久再连，由 `lib/reconnect-backoff.mts` 决定（纯函数，单测 `tests/reconnect-backoff.test.mts`，
真 relay 重启的端到端 `tests/reconnect-e2e.test.mts`）。从前固定 5 秒：relay 一重启，所有 daemon 在同一秒断开、5 秒后又在同一秒一起回来。

| 断开原因（怎么认出来） | 第 n 次重连前等多久（n 从 0 起） |
|---|---|
| 网络故障（其余所有情况，含 1006） | 窗口 = min(30 秒, 1 秒 × 2ⁿ)，等「半个窗口 + 随机 × 半个窗口」：0.5–1 秒、1–2 秒、2–4 秒 … 15–30 秒 |
| relay 重启（关闭码 1012 / 1001） | 第一次 0–1 秒里随机（可以几乎立刻），之后同网络故障 |
| relay 拒绝（4001 令牌无效、4003 令牌被撤销、握手 HTTP 401 / 403） | 窗口 = min(10 分钟, 60 秒 × 2ⁿ)，同样等量抖动：30–60 秒、60–120 秒 … 最长 10 分钟 |
| 证书没通过校验（第 13 节） | 同上 |
| 被顶替（4000：同一个 machineId 的另一个连接顶掉了这一条） | 同上 —— 多半是两台机器用了同一个 machineId，马上连回去只会互相顶掉 |

- **抖动用等量抖动**（至少等半个窗口），不用全抖动（0 到整个窗口）：两者都能把同时断开的一批 daemon 摊开，但全抖动会抽到接近 0 的间隔，
  网络闪断时 daemon 可能连着几次几乎不等就重连 —— 每次连上 daemon 都要全量扫一遍会话、relay 要广播一次机器列表，这种重连代价不小。
  relay 主动说「我在重启」时它很快就回来，所以第一次用全抖动、窗口更小。
- **连上并稳定 30 秒后**次数才清零：握手成功、几秒后又被断开的不算「好了」。
- 被拒、证书没过的情况下仍然重试（管理员可能撤了又恢复、relay 侧的证书可能修好了），只是慢；本机配置改了要重启 daemon 才生效。日志每次都写明原因与修法。
- **relay 这一侧**：收到 SIGTERM / SIGINT（systemd / launchd 停止或重启服务）时先以 1012 关闭所有连接，半秒后退出。旧版 relay 直接退出，
  新 daemon 看到的是 1006，按网络故障处理（第一次 0.5–1 秒）；旧 daemon 连新 relay 照旧固定 5 秒。
- 等「连上」的地方不受影响：`hare upgrade` 与 `hare join` / `setup` 等的都是**新起的** daemon（换过令牌或 relay 的先重启），第一次连接不等待；
  `hare upgrade` 先确认 relay 起来了才重启 daemon。

