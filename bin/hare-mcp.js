#!/usr/bin/env node
// 会话间消息的 stdio MCP 服务（hare_* 工具）。由 `hare --install-messaging` 注册到
// Claude Code / Codex / OpenCode；也可以手动注册：node <仓库>/bin/hare-mcp.js
// stdout 是 MCP 协议通道，这里不打印任何别的东西。
require('../lib/messaging/mcp-server').main().catch((e) => {
  process.stderr.write(`[hare-mcp] 启动失败: ${e.message}\n`);
  process.exit(1);
});
