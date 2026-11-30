// tests/transcript-cwds.test.js
// lib/transcript-cwds.js：从 claude 对话记录（jsonl）尾部取最近用过的工作目录。全部是磁盘上的真文件。
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { recentCwds, TAIL_BYTES, MAX_CWDS } = require('../lib/transcript-cwds');

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-tcwd-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

let seq = 0;
/** 一条与 claude 写出来同形的记录：cwd 在顶层，正文里可以带任意文字。 */
const record = (cwd, text = 'ok') => JSON.stringify({
  parentUuid: null, isSidechain: false, type: 'assistant', sessionId: 'conv-1', cwd, gitBranch: 'HEAD',
  message: { role: 'assistant', content: [{ type: 'text', text }] }, uuid: `u-${++seq}`,
});
const writeTranscript = (name, lines) => {
  const file = path.join(base, name);
  fs.writeFileSync(file, lines.map((l) => `${l}\n`).join(''));
  return file;
};

test('从新到旧、不重复：主目录 → 仓库 → 工作树 → 临时目录', async () => {
  const file = writeTranscript('order.jsonl', [
    record('/home/u'), record('/home/u'),
    record('/home/u/shop'), record('/home/u/shop'), record('/home/u/shop/packages/web'),
    record('/home/u/shop/.claude/worktrees/fix-cart'), record('/home/u/shop/.claude/worktrees/fix-cart'),
    record('/home/u/shop'),
    record('/tmp/scratch'),
  ]);
  assert.deepEqual(await recentCwds(file), [
    '/tmp/scratch', '/home/u/shop', '/home/u/shop/.claude/worktrees/fix-cart', '/home/u/shop/packages/web', '/home/u',
  ]);
});

test('路径里的引号、反斜杠、中文、空格、换行按 JSON 规则还原', async () => {
  const weird = ['/home/u/我的 项目', '/home/u/we"ird', '/home/u/back\\slash', '/home/u/tab\there', '/home/u/line\nbreak', '/home/u/emoji-\u{1F600}'];
  const file = writeTranscript('escape.jsonl', weird.map((cwd) => record(cwd)));
  assert.deepEqual(await recentCwds(file), [...weird].reverse());
  // 写成 \uXXXX 转义的也一样（JSON.stringify 不会这样写中文，手写一条）
  const escaped = writeTranscript('escape-u.jsonl', ['{"type":"user","cwd":"/home/u/\\u9879\\u76ee\\/a"}']);
  assert.deepEqual(await recentCwds(escaped), ['/home/u/项目/a']);
});

test('只认顶层的 cwd：正文、工具结果里出现的 "cwd" 字样与嵌套字段不算', async () => {
  const file = writeTranscript('nested.jsonl', [
    record('/home/u/real'),
    JSON.stringify({ type: 'user', cwd: '/home/u/real', toolUseResult: { cwd: '/nested/object', stdout: '{"cwd":"/inside/string"}' } }),
    JSON.stringify({ type: 'summary', summary: '讨论了 "cwd":"/in/summary" 的含义' }),
    JSON.stringify({ type: 'system', cwd: 'relative/path' }),
    JSON.stringify({ type: 'system', cwd: 42 }),
    JSON.stringify({ type: 'system', cwd: '' }),
  ]);
  assert.deepEqual(await recentCwds(file), ['/home/u/real']);
});

test('大文件只读尾部：开头的半截行丢掉，窗口之外的目录取不到', async () => {
  // 第 2 条记录很大，尾部窗口从它中间开始：那半截（里面还有一段转义过的、看着像记录的文字）不算记录
  const decoy = `\n${record('/decoy/inside/text')}\n`.replace(/\n/g, '\\n');
  const big = record('/home/u/old-big', `${'x'.repeat(TAIL_BYTES)}${decoy}${'多字节'.repeat(2000)}`);
  const file = writeTranscript('big.jsonl', [
    record('/home/u/only-at-head'),
    big,
    record('/home/u/repo'),
    record('/home/u/repo/wt'),
  ]);
  assert.ok(fs.statSync(file).size > TAIL_BYTES + 10_000);
  assert.deepEqual(await recentCwds(file), ['/home/u/repo/wt', '/home/u/repo']);
});

test('最后一条记录本身就超过尾部窗口：没有完整记录可读，返回空', async () => {
  const file = writeTranscript('huge-last.jsonl', [record('/home/u/a'), record('/home/u/b', 'y'.repeat(TAIL_BYTES + 5000))]);
  assert.deepEqual(await recentCwds(file), []);
});

test('最后一行正在写（半截、没有换行）：跳过它，前面的照常', async () => {
  const file = path.join(base, 'partial-last.jsonl');
  fs.writeFileSync(file, `${record('/home/u/a')}\n${record('/home/u/b')}\n${record('/home/u/c').slice(0, 60)}`);
  assert.deepEqual(await recentCwds(file), ['/home/u/b', '/home/u/a']);
});

test(`候选目录最多 ${MAX_CWDS} 个，留的是最近的`, async () => {
  assert.equal(MAX_CWDS, 8);
  const file = writeTranscript('many.jsonl', Array.from({ length: 20 }, (_, i) => record(`/home/u/dir-${i}`)));
  assert.deepEqual(await recentCwds(file), [19, 18, 17, 16, 15, 14, 13, 12].map((i) => `/home/u/dir-${i}`));
});

test('文件没变不重读（按 mtime + 大小）；追加之后读到新的', async () => {
  const file = writeTranscript('cache.jsonl', [record('/home/u/aaa')]);
  // 先把 mtime 钉在整秒上，后面才能原样设回去（utimes 存不下纳秒）
  const PINNED = 1_700_000_000;
  fs.utimesSync(file, PINNED, PINNED);
  const first = await recentCwds(file);
  assert.deepEqual(first, ['/home/u/aaa']);
  assert.ok(Object.isFrozen(first));
  assert.equal(await recentCwds(file), first, '同一份结果，没有重新解析');

  // 内容换了但大小、mtime 都没变：仍是缓存里的 —— 证明这一次没有读文件
  const before = fs.statSync(file);
  fs.writeFileSync(file, `${record('/home/u/bbb')}\n`);
  fs.utimesSync(file, PINNED, PINNED);
  const rewritten = fs.statSync(file);
  assert.deepEqual([rewritten.size, rewritten.mtimeMs], [before.size, before.mtimeMs]);
  assert.equal(await recentCwds(file), first);

  fs.appendFileSync(file, `${record('/home/u/ccc')}\n`);
  assert.deepEqual(await recentCwds(file), ['/home/u/ccc', '/home/u/bbb']);
});

test('空文件、不存在的文件：空数组', async () => {
  assert.deepEqual(await recentCwds(writeTranscript('empty.jsonl', [])), []);
  assert.deepEqual(await recentCwds(path.join(base, 'no-such.jsonl')), []);
});
