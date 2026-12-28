// lib/cli-help.mts
// What `hare --help` prints: every command with one line. The options of a command are in its own help (`hare msg --help`,
// `hare task --help`) and in the README section on commands.
export const CLI_HELP = `用法: hare [命令] [选项]

  hare                       安装向导：配置 Claude Code 的 hook 与中央服务器地址（会重写 config.json）
  hare --help                显示这份说明

装机与维护
  hare join                  用邀请码把这台机器加入 relay，并装好托管、hook 与 MCP 工具
  hare setup                 已加入的机器重跑 join 除加入以外的各步
  hare invite                管理员签发一次性邀请码
  hare pair                  把另一台机器配对进来
  hare doctor                逐项自检并给修法
  hare upgrade               升级到新版本，没连上就回滚
  hare service               把 daemon 交给系统托管：install | uninstall | status
  hare --daemon              手动起停 daemon：start | stop | status
  hare --remove              摘掉 Hare 的 hook，删除 ~/.hare

在会话里或终端里协作
  hare msg                   会话间消息：whoami | ls | send | read | wait | inbox | reply | ask
  hare task                  任务看板
  hare annotations           文档批注
  hare show                  在 Dashboard 里显示一个文件或网址
  hare docs                  本会话的会话文档：ls | attach | detach
  hare project               本会话所在的项目：项目文档、没做完的事、谁在做什么
  hare machines              各机器的负载与推荐
  hare agents                接回或迁移 agent 对话：restore | migrate
  hare zmx                   用 Hare 的 socket 目录跑 zmx

agent 集成
  hare --install-status-hooks                      给各家 agent 装上状态上报
  hare --install-messaging | --remove-messaging    装上或卸载 hare_* MCP 工具

relay
  hare server init           建数据目录与管理员并托管
  hare --server              前台起停 relay：start | stop | status
  hare --deploy dashboard    把 relay 写成 systemd 服务

用量
  hare quota --once          查看本机各 agent 账号的额度
  hare --usage-report        立刻采集并上报一次用量
  hare --usage-schedule      macOS 每小时上报：install | remove | status
  hare --crontab             Linux 开机自启与每小时上报：install | remove | status
`;
