// packages/server/tests/append-log.test.js
// 追加式日志（append-log.js）：真文件上的追加、重放、截断末行、压实。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAppendLog } = require('../append-log.js');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-append-log-')));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('追加后重放：按写入顺序逐条读回；文件不存在视为空日志', () => {
  const file = path.join(TMP, 'a', 'log.jsonl');
  const log = createAppendLog({ file });
  assert.deepEqual(log.replay(), { records: [], skipped: 0, truncatedBytes: 0 });
  log.append({ n: 1 });
  log.append({ n: 2, s: '中文\n换行' });
  log.close();
  const again = createAppendLog({ file });
  const r = again.replay();
  assert.deepEqual(r.records, [{ n: 1 }, { n: 2, s: '中文\n换行' }]);
  assert.equal(again.lineCount(), 2);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  again.close();
});

test('末行写了一半（断电）：丢弃并把文件截回最后一个完整行，之后的追加不会拼进坏行', () => {
  const file = path.join(TMP, 'torn.jsonl');
  const log = createAppendLog({ file });
  log.replay();
  log.append({ n: 1 });
  log.append({ n: 2, pad: 'x'.repeat(40) });
  log.close();
  const size = fs.statSync(file).size;
  fs.truncateSync(file, size - 10);                   // 截掉最后 10 字节（含换行）
  const log2 = createAppendLog({ file });
  const r = log2.replay();
  assert.deepEqual(r.records, [{ n: 1 }]);
  assert.ok(r.truncatedBytes > 0);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"n":1}\n', '残行被截掉');
  log2.append({ n: 3 });
  log2.close();
  assert.deepEqual(createAppendLog({ file }).replay().records, [{ n: 1 }, { n: 3 }]);
});

test('文件大小限制引发短写时回滚残行，进程可继续追加和重放', { skip: process.platform === 'win32' }, () => {
  const { spawnSync } = require('node:child_process');
  const file = path.join(TMP, 'short-write.jsonl');
  const script = `
    const assert = require('node:assert/strict');
    const log = require(process.argv[1]).createAppendLog({ file: process.argv[2] });
    log.append({ n: 1 });
    assert.throws(() => log.append({ s: 'x'.repeat(8192) }), { code: 'EFBIG' });
    log.append({ n: 2 });
    log.close();
  `;
  const child = spawnSync('sh', ['-c', 'trap "" XFSZ && ulimit -f 1 && exec "$@"', 'sh',
    process.execPath, '-e', script, require.resolve('../append-log.js'), file], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const log = createAppendLog({ file });
  assert.deepEqual(log.replay().records, [{ n: 1 }, { n: 2 }]);
  log.close();
});

test('中间坏行只跳过那一行并计数', () => {
  const file = path.join(TMP, 'bad.jsonl');
  fs.writeFileSync(file, '{"n":1}\n{坏的\n{"n":2}\n');
  const r = createAppendLog({ file }).replay();
  assert.deepEqual(r.records, [{ n: 1 }, { n: 2 }]);
  assert.equal(r.skipped, 1);
});

test('压实：快照原子替换整个日志，之后继续追加在新文件上；不留临时文件', () => {
  const file = path.join(TMP, 'compact.jsonl');
  const log = createAppendLog({ file });
  log.replay();
  for (let i = 0; i < 50; i++) log.append({ i });
  assert.equal(log.lineCount(), 50);
  log.compact([{ snap: true }]);
  assert.equal(log.lineCount(), 1);
  log.append({ after: 1 });
  log.close();
  assert.deepEqual(createAppendLog({ file }).replay().records, [{ snap: true }, { after: 1 }]);
  assert.deepEqual(fs.readdirSync(TMP).filter((f) => f.includes('.tmp')), []);
});
