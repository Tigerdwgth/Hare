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

## 开机恢复 agent 会话

状态 hook 将对话 ID、agent、原目录和窗格写入开发机的绑定台账。daemon 启动时按台账在 zmx 中重建丢失的会话，并使用对应 agent 的恢复命令。面板名称与 relay 归属保留。已主动退出或已迁走的对话会跳过。开机自动运行需要先用 `hare service install` 安装服务。

恢复使用对话记录中的工作目录。Claude 取对话主线最后记录的 `cwd`，Codex 取最新回合的 `turn_context.cwd`（首回合之前取 `session_meta.cwd`），OpenCode 取会话的 `directory`。daemon 据此修正台账。无法唯一定位对话、无法读取目录或目录已消失时，日志会说明跳过原因。

如果原名已被 zmx 会话占用，或本机进程仍持有对话，daemon 会跳过恢复。OpenCode 服务可能同时打开同库的多个对话，只能确认数据库被占用时也会跳过。Claude 恢复时如要求信任目录，请在该会话中查看提示并作出选择。

更新开发机后，用 daemon 所用的 Node（≥ 22.18）执行 `node bin/cli.js --install-status-hooks`。Claude 在 `SessionStart` 就能登记。Hare 启动的交互式 Codex 使用 `--no-daemon`，hook 能通过进程找到原窗格。在终端里手动启动新 Codex 对话时也可用 `codex --no-daemon`。

## 从旧版升级

先在迁移版本逐台执行 `hare sessions migrate-to-zmx --dry-run`，核对计划后执行 `hare sessions migrate-to-zmx`。等忙碌的会话空闲后重跑。保留为常驻服务的 tmux 会话继续在原系统账号下单独管理。确认所有需要保留在面板中的会话都迁好后，才升级到只使用 zmx 的版本。

曾安装 Hare 的 tmux-resurrect 集成时，以当时的系统账号执行 `hare --remove-agent-restore`。命令给每个需要改动的文件创建同目录的 `.bak-hare-<UUID>` 备份，并打印路径。它只删除 `~/.tmux.conf` 和 `~/.tmux/boot-restore.sh` 中由 `hare agent-restore` 或 `vibeanything agent-restore` 起止标记包住的段落。重复执行不会产生多余备份。磁盘配置在 tmux 下次正常启动时生效，现有服务继续运行。
