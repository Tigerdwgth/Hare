// lib/prompt.mts
// 读一行不回显的输入（密码）：`hare invite` 与 `hare server init` 共用（原来写在 bin/cli.js 里）。
// 拿不到 TTY 时退回普通可见输入，而不是直接失败。
import readline from 'node:readline';
import { StringDecoder } from 'node:string_decoder';

export function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      const r = readline.createInterface({ input: process.stdin, output: process.stdout });
      r.question(question, (a) => { r.close(); resolve(a.trim()); });
      return;
    }
    process.stdin.setRawMode(true);   // 先关回显再印提示：看到提示就输入的人，密码不能露在屏幕上
    process.stdout.write(question);
    process.stdin.resume();
    let value = '';
    // 一个汉字的几个字节可能分在两个输入块里
    const decoder = new StringDecoder('utf8');
    const finish = (): void => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener('data', onData);
      process.stdout.write('\n');
      resolve(value.trim());
    };
    // 逐个字符处理：粘贴、按住退格、卡顿的 ssh 都会让好几个按键合在同一个输入块里
    const onData = (chunk: Buffer): void => {
      for (const c of decoder.write(chunk)) {
        if (c === '\r' || c === '\n' || c === '\u0004') { finish(); return; }
        if (c === '\u0003') { process.stdout.write('\n'); process.exit(130); }
        if (c === '\u007f' || c === '\b') value = Array.from(value).slice(0, -1).join('');
        else value += c;
      }
    };
    process.stdin.on('data', onData);
  });
}
