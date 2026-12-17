// lib/prompt.mts
// 读一行不回显的输入（密码）：`hare invite` 与 `hare server init` 共用（原来写在 bin/cli.js 里）。
// 拿不到 TTY 时退回普通可见输入，而不是直接失败。
import readline from 'node:readline';

export function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      const r = readline.createInterface({ input: process.stdin, output: process.stdout });
      r.question(question, (a) => { r.close(); resolve(a.trim()); });
      return;
    }
    process.stdout.write(question);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    let value = '';
    const onData = (chunk: Buffer): void => {
      const ch = chunk.toString('utf8');
      // 一次粘贴可能把 Key 和末尾的换行合在同一个输入块里。
      const end = ch.search(/[\r\n\u0004]/);
      if (end !== -1) {
        value += ch.slice(0, end);
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(value.trim());
        return;
      }
      if (ch === '\u0003') { process.stdout.write('\n'); process.exit(130); }
      if (ch === '\u007f') { value = value.slice(0, -1); return; }
      value += ch;
    };
    process.stdin.on('data', onData);
  });
}
