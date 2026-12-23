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
        await new Promise((r) => { setTimeout(r, 100); });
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

test('提示一出现就输入：机器再忙也不回显', async () => {
  // 提示写出去之后让进程停住半秒，等于机器忙时正好在这里被挂起
  const script = `import { promptHidden } from ${JSON.stringify(PROMPT)};
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (text) => {
      const done = write(text);
      if (text === '? ') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      return done;
    };
    const value = await promptHidden('? ');
    console.log('length ' + value.length);`;
  const child = pty.spawn(process.execPath, ['--input-type=module', '-e', script], { cols: 200, rows: 10 });
  let out = '';
  let sent = false;
  child.onData((data) => {
    out += data;
    if (!sent && out.includes('? ')) { sent = true; child.write('sekret\r'); }
  });
  await new Promise((resolve) => { child.onExit(resolve); });
  assert.match(out, /length 6/);
  assert.doesNotMatch(out, /sekret/);
});
