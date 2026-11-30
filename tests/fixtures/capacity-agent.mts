#!/usr/bin/env node
// tests/fixtures/capacity-agent.mts —— 抽鞭子（lib/codex-whip.js）用例里放在会话里的程序：起来先打印一行 codex 的
// 容量错误，之后逐行读输入，每行原样追加进 $CAPACITY_AGENT_LOG；收到 `again` 再打印一次错误（造一个「新错误」）。
// 测试经一个名叫 codex 的启动脚本起它（PtyManager 只给 codex 会话挂抽鞭子）。
import fs from 'node:fs';
import readline from 'node:readline';

const LOG = process.env.CAPACITY_AGENT_LOG as string;
const ERROR_LINE = '■ stream error: model at capacity; please retry';

process.stdout.write(`${ERROR_LINE}\r\n`);
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line: string) => {
  fs.appendFileSync(LOG, `${line}\n`);
  if (line === 'again') process.stdout.write(`${ERROR_LINE}\r\n`);
});
