#!/usr/bin/env node
// tests/fixtures/raw-input.mts —— 放在测试会话里的「只收不回」程序：终端原始模式读输入，把收到的每一块字节
// 原样（base64）追加写进 $RAW_INPUT_LOG（一行一块）。用来断言送进会话的字节一个不差。
// RAW_INPUT_BRACKETED=1 时像 TUI 那样开括号粘贴模式（\e[?2004h），否则不开（普通行程序）。
import fs from 'node:fs';

const LOG = process.env.RAW_INPUT_LOG as string;
const bracketed = process.env.RAW_INPUT_BRACKETED === '1';
process.stdin.setRawMode(true);
if (bracketed) process.stdout.write('\x1b[?2004h');
process.stdout.write('raw-input ready\r\n');
process.stdin.on('data', (chunk: Buffer) => {
  fs.appendFileSync(LOG, `${chunk.toString('base64')}\n`);
  if (chunk.includes(0x04)) {   // Ctrl-D：退出
    if (bracketed) process.stdout.write('\x1b[?2004l');
    process.exit(0);
  }
});
