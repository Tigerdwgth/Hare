# 用 Tailcat 配对两台电脑

已有任意一台开发机能连到 Hare relay，就可以从新电脑访问同一个 Dashboard。账号、机器、会话、文件夹和权限仍由原来的 relay 管理。新电脑无需登录 Tailscale，也无需预先知道 relay 地址。

## 一次性收发文件

两边装好带文件传输命令的 Hare 就能收发，无需启动 daemon、登录账号或登记开发机。任一端都可以发起。传文件时使用独立的临时隧道，原有的 Dashboard 配对记录保持不变。

发送方在终端选择一个或多个文件，保持命令运行，私下把显示的 `harefile_` 接收码发给对方。

```sh
hare pair send "实验 数据.bin" notes.txt
```

接收方执行下面的命令，按提示粘贴接收码。省略目录时保存到当前目录，指定的目录不存在时会自动创建。

```sh
hare pair recv ~/Downloads
```

接收码只能使用一次。五分钟内开始接收即可，已开始的传输可以超过五分钟。文件在同一条加密连接中逐个传送，接收方保存后才会向发送方确认。链路慢时发送方会一直等，接收方 30 秒没有收到新数据才算断开（对端是旧版本时最多等五分钟）。重名时保留原文件，新文件自动加上 `-1`、`-2` 等后缀。

### 文件传输限制

支持普通文件，目录请先打包。目标目录所在的文件系统需要支持硬链接。传输中断时已经保存的文件保留，未完成的文件需要重新发送。接收码持有者可领取这一批文件，请只发给收件人。

## 第一次访问

两端使用带 `hare pair` 的 Hare。旧机的 daemon 也要更新并重启。Release 整包自带 macOS 和 Linux 的 arm64、x86_64 程序。源码安装在第一次配对时用 Go 编译，工具链版本见 [go.mod](../lib/tailcat/go.mod)。只在新机浏览 Dashboard 时，安装脚本可加 `--no-zmx`。

1. 在旧机运行 `hare pair host`，直接回车生成临时 Key，私下发给新机。保持这个窗口开着，直到提示已经交付地址。
2. 在新机运行 `hare pair connect`，输入 Key。打开 <http://127.0.0.1:7383/>，用原来的 Hare 账号登录。
3. 新机按 Ctrl+C 断开。以后在新机运行 `hare pair open` 即可重连。端口被占时给 connect 或 open 加 `--port 17383`。

如果需要从新机发起，在任一端运行 `hare pair key` 就能离线生成 Key。在旧机的 host 和新机的 connect 提示下粘贴同一串。旧机等候五分钟，新机查找九十秒。超时后重新配对。

## 向已配对的新机发送文件或 Codex 任务

两端更新 Hare，入口机重启 daemon。原有配对地址继续有效。新机不需要启动 daemon、安装 zmx 或登录 Tailscale。普通的 `connect` 和 `open` 只提供 Dashboard，入口机看不到对方的终端。

### 一次授权，自动收件和执行任务

只对你信任的入口机开启。新机在项目目录运行以下命令，输入配对 Key 后，入口机就能直接发文件、启动本机 Codex。Hare 不再逐次询问。入口机上的本地用户可以使用这些权限，Codex 仍遵循新机的账号、项目和系统权限。

```sh
hare pair connect laptop-a --trust --codex codex
```

**已经配对**的电脑在项目目录执行下面这一条即可，无需新 Key。

```sh
hare pair share laptop-a --trust --codex codex
```

省略名称时使用本机主机名。只收文件时去掉 `--codex codex`。文件默认保存到 `~/Downloads`，可用 `--dir` 更改。macOS 使用 LaunchAgent，Linux 使用 systemd 用户服务。登录后自动共享，断网后自动重连。关闭 Dashboard 窗口或按 Ctrl+C 不会结束常驻共享。

授权固定给设置时的配对入口。后来用普通 `connect` 切换浏览入口不会转移授权。用 `hare pair unshare` 撤销常驻共享，保留浏览配对。重新运行 `share` 带 `--trust` 或 `--always` 会替换常驻设置。

### 逐次确认

常驻共享时用 `hare pair share laptop-a --always --codex codex`，每次请求都要点击「允许一次」。Linux 桌面需要 zenity。

临时共享时用下面的命令，保持窗口打开。省略 `--dir` 时保存到当前目录。

```sh
hare pair share laptop-a --dir ~/Downloads
```

要同时接收 Codex 任务，在希望 Codex 工作的项目目录中改用以下命令。`--codex` 后面是新机上的 Codex 命令或启动器路径，需要支持 `exec -`。请先在新机配置好 Codex 账号和项目权限。

```sh
hare pair share laptop-a --dir ~/Downloads --codex codex
```

在入口机可以直接按名称发送。若同时有多台同名机器，运行 `hare pair peers`，与对方核对本次共享 ID，再以 ID 代替名称。

```sh
hare pair send --to laptop-a test.txt
hare pair task laptop-a "运行这个项目的测试，查看失败原因"
```

需要逐次确认时，新机显示文件清单或完整任务。使用终端时，输入 `y` 确认，直接回车拒绝。文件接收码通过配对连接自动交换，五分钟内确认即可。任务在新机启动一次新的 Codex 执行，使用本机启动器的权限，任务文本通过标准输入交给它。入口机只收到执行状态。临时共享时，输出显示在新机终端。

临时共享时，新机按 Ctrl+C 结束共享，重新运行会得到新的 ID。入口机也可以在等待确认时按 Ctrl+C 撤回请求。已经执行的操作和保存的文件会保留。

## 双向 SSH

两端更新 Hare，重启入口机的 Hare daemon。两台机器都要有可用的系统 SSH 服务，监听本机回环地址的 22 端口。Hare 提供加密传输，登录账号、主机密钥和用户密钥由 OpenSSH 验证。无需登录 Tailscale 或在路由器上做端口转发。

在已配对的新机执行以下命令。已有共享时，把 `--ssh` 加到原来的共享命令，保留原有的名称、目录和授权选项。需要常驻时使用 `--always` 或 `--trust`。前台共享退出后 SSH 通道也会关闭。

```sh
hare pair share laptop-a --ssh
```

在入口机执行 `hare pair peers`，看到 `laptop-a` 有 SSH 标记后即可连入。若要允许这台新机反向连接入口机，再在入口机执行一次以下命令。

```sh
hare pair ssh-on laptop-a
```

在两端的 `~/.ssh/config` 各添加一次以下配置。若 SSH 找不到 hare，将命令换成 `command -v hare` 输出的绝对路径。

```sshconfig
Host *.hare
    ProxyCommand hare pair ssh-proxy %h
```

入口机用 `ssh alice@laptop-a.hare` 连新机，新机用 `ssh bob@host.hare` 连入口机。请换成对端的系统用户名。也可以给已有别名单独设置 `ProxyCommand hare pair ssh-proxy laptop-a` 或 `ProxyCommand hare pair ssh-proxy host`，继续使用原来的用户名和密钥设置。SCP 和 SFTP 可以复用这套配置。

入口机一次只允许一个共享端反向连接。授权与共享配置一起保存，自动重连时保留，重新设置共享后需重新授权。入口机用 `hare pair ssh-off` 关闭反向连接。新机用 `hare pair unshare` 关闭常驻共享，或者重新设置共享并去掉 `--ssh`。两种操作都不会修改系统 SSH 服务。

## 同时把新电脑登记为开发机

仅浏览和操作已有机器时跳过这一步。新机要运行自己的会话时需安装 zmx。先在现有 Dashboard 的「开发机」里签发邀请码，在已配对的新机运行 `hare pair join --machine-id laptop-a`，按提示输入邀请码。它会沿用保存的入口，完成标准的注册、托管、hook 和 MCP 安装。可用 `--no-service`、`--no-hooks`、`--no-messaging` 跳过相应步骤。

如果事先已经拿到邀请码，新机还没有配对记录，旧机执行 `hare pair host`，新机执行 `hare pair join`，两端都输入这张邀请码即可。只有新机向原 relay 兑换机器令牌。注册后 daemon 自动重建隧道，忽略集群广播的内网地址。用 `hare doctor` 查看在线状态。

这样登记的开发机要换令牌，或者撤销以后加回来：在「管理开发机」里对它点「换 token」，在它上面再执行一次 `hare pair join`，输入新的邀请码。它走 daemon 自己的隧道，换完重启 daemon。

## 关闭与重新配对

- `hare pair off` 在旧机停用整个入口，所有通过它保存的地址一起失效。重新开启会产生新地址。要撤销某台机器的 Hare 令牌，仍在 Dashboard 的「开发机」面板操作。
- 新机的 `hare pair connect` 会替换本地最近一次保存的浏览入口。浏览入口和注册时写入的 daemon 地址各自独立。
- 临时 Key 用于交换地址，成功后本次交换即结束。请为下一次生成新的 Key。长期入口密钥和地址保存在两端各自的 `~/.hare/pair/`，已登记的开发机还在 `~/.hare/config.json` 保存入口地址和机器令牌。不要公开这些文件。

## 网络与限制

[官方 Tailcat 库](https://github.com/tailscale/tailcat)在用户态建立 WireGuard 隧道。双方通过公共 DERP 会合（当前使用 SFO 区域 302），自动尝试 UDP 打洞。终端或 daemon 日志显示实际路径。网络不允许直连时，数据经限速的 DERP 中继。双方需要能访问 Tailcat 的 DERP 服务。访问 Dashboard 时，旧机 daemon 必须保持在线，并能访问原 relay。

Dashboard 隧道只转发 Hare 的 HTTP 和 WebSocket，浏览器入口只监听本机回环地址。旧机到 relay 沿用原来的连接和证书配置。服务器端不增加公网监听端口，不改变系统路由。

## 测试

`node --test tests/pair.test.mts` 检查 Key 和代理选择。`node --test tests/pair-network.mts` 使用临时 HOME、真实 relay、两台独立的 daemon 和公共 DERP，覆盖登录、WebSocket、共享授权与撤回、定向收件、任务派发、机器登记、重启重连、换令牌和停用入口。任务测试用本地程序记录参数与标准输入。后者需要 zmx 和网络。

在 `lib/tailcat` 下运行 `go test ./...` 覆盖文件收发、重名、截断、慢链路、与旧版本互通和确认。仓库根目录的 `node --test tests/pair-files-network.mts` 通过公共 DERP 会合，使用真实 CLI 传输二进制文件与空文件。

在本机已开启 OpenSSH 且有 `/etc/ssh/ssh_host_ed25519_key.pub` 的环境中，运行 `node --test tests/pair-ssh-network.mts` 可用两个独立 HOME 验证双向 SSH 的主机密钥和反向授权撤销。
