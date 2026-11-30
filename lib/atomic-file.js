// lib/atomic-file.js
// 原子写文件：写临时文件 + fsync + rename。写到一半进程被杀，原文件要么是旧的、要么是新的，不会只剩半截
// （packages/server/auth.js 的 saveDb 是同一个做法，那边在服务端包里，这里给开发机侧的模块共用）。
const fs = require('node:fs');
const path = require('node:path');

/**
 * @param {string} file
 * @param {string|Buffer} data
 * @param {{ mode?: number }} [opts] 新建文件的权限；文件已存在时沿用它原来的权限（改用户配置文件时不能把 0755 的脚本写成 0600）
 */
function writeFileAtomic(file, data, { mode = 0o600 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let fileMode = mode;
  try { fileMode = fs.statSync(file).mode & 0o777; } catch { /* 首次创建 */ }
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', fileMode);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(tmp, fileMode);   // umask 会削掉 open 时给的权限位，显式设一次
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 没建出来 */ }
    throw e;
  }
}

module.exports = { writeFileAtomic };
