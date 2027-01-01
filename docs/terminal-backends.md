# zmx 终端与会话恢复

Hare 在各开发机的 zmx 会话中运行 agent 和 shell。面板列出 Hare 的 zmx socket 目录中的会话，包括在这个目录中手动创建的会话。每个会话有自己的 zmx 守护进程，Hare daemon 重启后可以重新附着。

## 安装与目录

开发机需要 zmx ≥ 1.0.0。安装脚本使用经过测试的 1.0.2。升级 zmx 可能结束运行中的会话，请先收尾。安装或修改 PATH 后运行 `hare doctor`。托管单元使用安装时的 PATH，在能找到 zmx 的 shell 里执行 `hare service install` 可更新它。

默认 socket 目录为 `<HARE_HOME>/zmx`，通常是 `~/.hare/zmx`。路径太长时在 `config.json` 设置 `terminal.zmx.socketDir`，让 daemon 与 CLI 使用同一目录。目录属于当前系统账号，权限为 0700。

## 在自己的终端里附着

```sh
hare zmx list
hare zmx attach workbox
```

面板名称保存在 `hare.name` 标签里。面板改名后，原生 zmx socket 名保持不变，执行 `attach` 时使用 `list` 列出的原生名字。浏览器打开终端时会回放历史，可以在本地滚动。

## 终端里的链接与复制

**链接。** 点一下就在新标签页打开（飞书文档在右侧面板打开）。认两种：程序自带的超链接（OSC 8，Claude Code 和 Codex 都用），悬停时提示真实地址；
直接印出来的 `https://…`，被折成几行的会接成完整地址。程序开着鼠标上报时同样能点，在网址上拖着选字不会打开它。
同一行里有文件路径时，网址不等开发机查文件，马上能点。代码在 `terminal-web-links.ts` 和 `terminal-show-links.ts`。

**鼠标。** 按住拖过去就是选字，松手已经复制好了，程序自己要收鼠标（Claude Code、vim、htop）时也一样，不用按住 Option / Shift。
选着的字一直在，到下一次点击、打字或发出一行为止；选着字时程序收不到鼠标的挪动和右键，不然 xterm 会把选区清掉。
不拖、只点一下才归程序；程序不收鼠标时，点在光标那一行就把光标挪过去。报给程序用它要的那种编码：没要 SGR 的老程序（vim 8 一类）用老编码，
第 95 列以外老编码写不出来，那里点了没有反应。代码在 `terminal-pointer.js` 和 `terminal-mouse-click.js`。

**发给 Codex。** Codex 把来得太快的字当成粘贴，紧跟着的回车只换行、不提交。所以输入框里的话、「继续」和 `/clear`、`/compact` 都按粘贴发给它，再按回车。
打断它用 Esc：空闲的 Codex 收到 Ctrl+C 会退出。

**复制。** Claude Code 和 Codex 按屏幕宽度自己折行、加两格缩进，屏幕上看到的换行不都是原文的换行。拖选、⌘C / Ctrl+C、
「复制」按钮和手机上长按，得到的都是还原过的文本：去掉统一的缩进，被折开的行拼回去，原文的换行保留。
判断的依据是「下一行的第一个词放不放得进上一行剩下的位置」（`terminal-command-copy.js`）。

- 一整行正好写到屏幕边上时，它和折开的行在屏幕上没有区别，这时看下一行像不像另起一句，可能判错。把终端拉宽能避开。
- 从空格很多的地方折开时，程序不会把空格画出来，拼回去只有一个空格（对齐用的 ASCII 图会受影响）。
- 按住 Option / Alt 拖出的矩形选区、只选一行里的一段，都原样复制。
- 「复制命令」另外把 `&&`、`|`、`\` 和引号跨行的几行并成一行，只选中一部分也会补全整条命令。

**历史。** 打开一个会话时，它的历史和当前屏从头放一遍。同一个会话还开在一个更矮的窗口里，或者放到一半时窗口变了高度，
历史也是完整的：不少行，中间也不空出一截（`replay-seam.ts`）。
放的时候屏幕上留着原来那张画面，放完一次换上（`terminal-place.ts`；zmx 的重放总以光标的样式结尾，看到它就知道放完了）。
正往回翻着的一直停在那几行，别的设备打开同一个会话时也是。十秒还没放完就看着它放；屏幕上原来什么都没有的，等一秒。

**输入。** 直接在终端里打字时，右键选中过的文字、粘贴过的内容不会混进后面输入法打的字里。开发机断线期间敲的字先存着，
左上角写明存了几个字，连上后按顺序发出，不用重打。
终端底部的输入框断线时照样能打字、打拼音，回车和发送键只提示没连上，字留在框里。从后台回来、正在确认连接还通不通时发的一句先留在框里，
确认通了就发出，只发一次。每发一句，页面随后问一次对面在不在；没等到回话连接就断了，或者 relay 说开发机已经不在，
这一句原样放回输入框（排在后来打的字前面），页面自己不重发：对面也可能已经收到了。没得到确认之前刷新页面，它也在框里。
刚粘贴了很长一段时，回话等得更久（平时 7 秒；这时 30 秒起，文字越长越久），慢网络上不会把好好的连接当成断了。
终端刚打开、历史还没重放过来时，还不知道程序收不收整段粘贴，几行字也先留在框里，知道了再作为一段发出。
手机上同一个浏览器开着两页时共用没发出的字：一页发出去了，另一页没动过的那份跟着清掉。两页都改了同一个会话的，刷新后留下后写的那份。
终端还没打开时先到的字由开发机留住，打开后按顺序写进去（`pty-manager.js` 的 `write`）。
一次粘贴超过 128 KB 时，后面的部分按每秒约 100 KB 送进程序，1 MB 大约 9 秒，之后敲的字排在它后面（`terminal/zmx-input.mts`）。
zmx 最多替程序存 256 KB 还没读的输入，再多就丢掉，也不通知；读得比这更慢的程序仍可能收不全很长的粘贴。
同一个会话还开在自己的终端里（`hare zmx attach`）时，网页上打的字照样全部送到，窗口尺寸跟着最后敲普通按键或回车的那一边（`terminal/zmx-client.mts`）。
自己的终端那边受 zmx 的限制：网页上刚打过字时，在自己的终端里要先敲一个普通按键或回车，之后的中文、Esc、方向键和 Ctrl+C 才送得到。

## 终端里的图片

Codex 回复里的图片（`![说明](/绝对路径.png)`）直接画在网页终端里，桌面版和 `/m` 都行。Codex 按环境变量判断终端能不能画图，所以 Hare
启动、恢复 Codex 和窗格里手敲 `codex` 时，会给它加上 `TERM_PROGRAM=Orca ORCA_IMAGE_PROTOCOL=kitty`（Orca 也是 xterm.js 终端，
用的是同一套 Kitty 图片协议）。只加给 Codex，其他程序看到的环境不变。

- 已经开着的 Codex 要退出后重新 `resume` 才有图片；手敲的还要先换一个新 shell，让它读到更新过的 `codex` 函数。
- zmx 回放历史时不带图片。重新打开终端后，daemon 把窗口减一行再改回来，让全屏程序自己重画（`pty-manager.js` 的 `_redrawImages`），
  图片大约晚半秒出现。
- 同一个会话还开在别的 zmx 客户端里（比如自己终端里的 `hare zmx attach`）而且由它决定窗口尺寸时，重画不起作用，滚动一下或改一下窗口大小就会补上。
- 图片随终端数据一起传，每次重画都会重发。图片很大又经 relay 打开时，流量会明显增加。
- 只支持 Kitty 协议，不支持 Sixel 和 iTerm2 的图片。

画图的组件是打过补丁的 xterm.js 图片插件，来源和重建方法见 `packages/server/frontend/vendor/xterm-addon-image/README.md`。

## 开机恢复 agent 会话

状态 hook 将对话 ID、agent、原目录和窗格写入开发机的绑定台账。daemon 启动时按台账在 zmx 中重建丢失的会话，并使用对应 agent 的恢复命令。面板名称与 relay 归属保留。已主动退出或已迁走的对话会跳过。开机自动运行需要先用 `hare service install` 安装服务。

恢复使用对话记录中的工作目录。Claude 取对话主线最后记录的 `cwd`，Codex 取最新回合的 `turn_context.cwd`（首回合之前取 `session_meta.cwd`），OpenCode 取会话的 `directory`。daemon 据此修正台账。无法唯一定位对话、无法读取目录或目录已消失时，日志会说明跳过原因。

agy 的对话也会登记到台账（右键菜单可复制对话 ID，任务随对话迁移），但不自动恢复：agy 的 hook 没有会话结束事件，无法区分对话是否已被人退出。

对不上对话 ID 的会话，右键菜单（手机是 ⋯ 面板）改为「复制窗口编号」，复制的是 zmx 自己的会话名。这类会话包括：恢复后还没发过话的 codex、不带 `--no-daemon` 的 codex、shell。
这个名字就是 socket 文件名，建好后不变，会话改名也不变，`zmx attach <编号>` 可以直接接上这个窗口。daemon 在 `active_sessions` 的每个会话里用 `zmxName` 字段上报它。

如果原名已被 zmx 会话占用，或本机进程仍持有对话，daemon 会跳过恢复。OpenCode 服务可能同时打开同库的多个对话，只能确认数据库被占用时也会跳过。Claude 恢复时如要求信任目录，请在该会话中查看提示并作出选择。

更新开发机后，用 daemon 所用的 Node（≥ 22.18）执行 `node bin/cli.js --install-status-hooks`。Claude 在 `SessionStart` 就能登记。Hare 启动的交互式 Codex 使用 `--no-daemon`，hook 能通过进程找到原窗格。新版 Codex（0.179 已是这样）在终端里直接敲 `codex` 会连到它共享的后台服务，hook 在后台进程里跑，找不到是哪个窗格，状态灯和「需要你」都收不到。所以这条命令在机器装了 Codex 时还会往 `~/.zshrc`、`~/.bashrc`（已有的，加上登录 shell 自己的那个）写一段 `# >>> hare codex >>>` 包起来的 `codex` 函数：只在 Hare 的 zmx 会话里、而且这次是打开 Codex 界面（不是 `codex exec` 这类子命令、也没自己带 `--no-daemon` / `--remote`）时加上 `--no-daemon`，其余情况原样执行。判断由 `bin/hare-codex-args.mts` 做，用的是安装时那份 Node。老版 Codex（`codex --help` 里没有 `--no-daemon`，如 0.144）没有共享后台、也不认这个参数，这条命令就不写这一段，之前写过的会摘掉。shell 只在启动时读 rc 文件：已经开着的窗格里，先 `exec $SHELL -l` 换一个新 shell 再 `codex resume <对话 ID>`，或者直接敲 `codex --no-daemon resume <对话 ID>`。`node bin/cli.js --remove` 会把这一段摘掉。

## 机器很忙的时候

负载高时，平时 20 毫秒的 `ps`、`lsof`、`zmx list` 要好几秒。daemon 等它们的时候照常回 relay 的心跳、转按键和终端输出，断线重连后也马上注册，
只是会话列表和状态灯更新得慢一些。

- `zmx list` 同时只跑一个，问的人共用结果。它会删掉还没准备好的 socket，所以不和新建会话同时跑（`terminal/zmx-backend.mts`）。
- 屏幕内容、发给会话的字和标签直接走会话的 socket，不为每个会话起一个 `zmx`（`terminal/zmx-line.mts`）。
- 同一个会话的打开、关闭、改名、停止按先后一个个做（`terminal/session-lock.mts`）。
- `ps`、`zmx list` 超时说明不了会话和 agent 怎么样。`hare agents restore` 和对话迁移等它们的时候接着看，到原来的期限为止；清单里有认不出的会话时，daemon 不对 relay 说 worker 已经不在。

## 从旧版升级

先在迁移版本逐台执行 `hare sessions migrate-to-zmx --dry-run`，核对计划后执行 `hare sessions migrate-to-zmx`。等忙碌的会话空闲后重跑。保留为常驻服务的 tmux 会话继续在原系统账号下单独管理。确认所有需要保留在面板中的会话都迁好后，才升级到只使用 zmx 的版本。

升级保留原有的 `~/.tmux.conf` 和 `~/.tmux/boot-restore.sh`。若 tmux-resurrect 的旧钩子仍调用已删除的 `resurrect-layout.mts`，它会在自己的恢复进程中报错并中止当次 tmux 恢复。Hare daemon 由自己的服务启动，在 zmx 中恢复对话。
