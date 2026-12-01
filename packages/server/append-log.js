// packages/server/append-log.js
// 追加式日志：每条记录一行 JSON，写时同步追加，启动时整文件重放，过大时压实成一份快照
// （docs/agent-tasks.md 2.3 节）。任务台账（task-store.js）用它，1b 的迁移记录（migrations.jsonl）也用它。
//
// 为什么不进 users.db：sql.js 每次写入都是全库导出 + 整文件重写，任务的进度备注比归属变更频繁得多；
// 追加一行是常数开销，崩溃时最多丢最后半行。
//
// 崩溃语义：
//   - 进程在写一行的中途被杀 / 断电，文件末尾留下一段没有换行的残行。重放时丢弃它，并把文件**截回**到最后一个
//     完整行 —— 不截的话，下一次追加会接在残行后面，拼成一行坏 JSON，把新写的那条也一起毁掉。
//   - 中间某行解析失败（磁盘坏块之类）只跳过那一行，计入 skipped，其余照常重放。
//   - 压实：写临时文件 → fsync → rename 覆盖。rename 是原子的，任何时刻文件要么是旧的完整日志、要么是新快照。
const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('../../lib/atomic-file');

/**
 * @param {{ file: string, mode?: number }} opts
 */
function createAppendLog({ file, mode = 0o600 }) {
  let fd = null;
  let lines = 0;

  function open() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fd = fs.openSync(file, 'a', mode);
  }

  return {
    file,

    /**
     * 读出全部完整记录。不完整的末行丢弃并截掉；返回 { records, skipped, truncatedBytes }。
     * 文件不存在视为空日志。
     */
    replay() {
      let buf;
      try {
        buf = fs.readFileSync(file);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        buf = Buffer.alloc(0);
      }
      const end = buf.lastIndexOf(0x0a) + 1;          // 最后一个换行之后的都是残行
      const truncatedBytes = buf.length - end;
      if (truncatedBytes > 0) fs.truncateSync(file, end);
      const records = [];
      let skipped = 0;
      lines = 0;
      for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
        if (!line) continue;
        lines++;
        try {
          records.push(JSON.parse(line));
        } catch {
          skipped++;
        }
      }
      if (fd === null) open();
      return { records, skipped, truncatedBytes };
    },

    /** 追加一条记录（同步写完才返回）。 */
    append(record) {
      if (fd === null) open();
      const line = `${JSON.stringify(record)}\n`;
      const size = fs.fstatSync(fd).size;
      try {
        fs.writeFileSync(fd, line);
      } catch (error) {
        if (fs.fstatSync(fd).size !== size) {
          fs.ftruncateSync(fd, size);
          // 截断不移动 fd 的偏移；Darwin 检查下次写入的大小限制时仍会用这个旧位置。
          fs.closeSync(fd);
          fd = null;
        }
        throw error;
      }
      lines++;
    },

    /** 当前文件里的记录行数（压实的判据）。 */
    lineCount: () => lines,

    /** 用一份快照替换整个日志：临时文件写完并 fsync 后 rename 覆盖。 */
    compact(records) {
      const body = records.map(r => `${JSON.stringify(r)}\n`).join('');
      writeFileAtomic(file, body, { mode });
      if (fd !== null) { fs.closeSync(fd); fd = null; }
      open();
      lines = records.length;
    },

    close() {
      if (fd !== null) fs.closeSync(fd);
      fd = null;
    },
  };
}

module.exports = { createAppendLog };
