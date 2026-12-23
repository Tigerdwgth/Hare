// tests/prompt.test.mts
// 不回显的输入（lib/prompt.mts）：真 pty 里跑真的 promptHidden，按输入块写字节。
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import pty from 'node-pty';

const PROMPT = path.resolve(import.meta.dirname, '..', 'lib', 'prompt.mts');

/** 依次写入各个输入块（块之间隔一会儿，免得内核合并），返回读到的值；进程按 Ctrl+C 退出时返回退出码。 */
function ask(...chunks: (string | Buffer)[]): Promise<string | number> {
  const script = `import { promptHidden } from ${JSON.stringify(PROMPT)};
    console.log('<' + JSON.stringify(await promptHidden('? ')) + '>');`;
  const child = pty.spawn(process.execPath, ['--input-type=module', '-e', script], { cols: 200, rows: 10 });
  return new Promise((resolve) => {
    let out = '';
    let sent = false;
    child.onData(async (data) => {
      out += data;
      if (sent || !out.includes('? ')) return;
      sent = true;
      for (const chunk of chunks) {
        await new Promise((r) => { setTimeout(r, 100); });   // 第一块也等：提示印出来之后才切到 raw 模式
        child.write(chunk);
      }
    });
    child.onExit(({ exitCode }) => {
      const value = /<(".*")>/.exec(out)?.[1];
      resolve(value === undefined ? exitCode : JSON.parse(value) as string);
    });
  });
}

test('几个按键合在一个输入块里：退格逐个生效，粘贴带着换行也能结束', async () => {
  assert.equal(await ask('secretXY', '\x7f\x7f', '\r'), 'secret');
  assert.equal(await ask('secretXY\x7f\x7f\r'), 'secret');
  assert.equal(await ask('secretX\b\r'), 'secret');
  assert.equal(await ask('pasted-key\n'), 'pasted-key');
  assert.equal(await ask('abc\x03'), 130);
});

test('多字节字符：分在两个输入块里也读得对，退格一次删一个字', async () => {
  const bytes = Buffer.from('密码');
  assert.equal(await ask(bytes.subarray(0, 4), bytes.subarray(4), '\r'), '密码');
  assert.equal(await ask('兔🐇\x7f\r'), '兔');
});
