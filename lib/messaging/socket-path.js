// lib/messaging/socket-path.js
// 本机 socket 的路径：入口（命令行 / MCP 服务）连它，daemon 在它上面监听。两边都调这一个函数，不各算各的。
//
// 默认 `<HARE_HOME>/msg.sock`。unix socket 路径有长度上限（sockaddr_un.sun_path：
// macOS 104 字节、Linux 108 字节，含结尾的 \0），HARE_HOME 放得深一点就塞不进去，
// listen 报的错只有一个 EINVAL / ENAMETOOLONG。超长时退到
// `$TMPDIR/hare-<uid>/<home 路径哈希前 12 位>.sock`：哈希区分同一账号下的多个 HARE_HOME，
// 目录 0700，同机其他 Unix 账号连不上。
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getBaseDir } = require('../paths');

const SOCKET_NAME = 'msg.sock';

function maxSocketPathBytes(platform = process.platform) {
  // 减去结尾的 \0
  return (platform === 'darwin' ? 104 : 108) - 1;
}

function fallbackDir(tmpdir = os.tmpdir()) {
  return path.join(tmpdir, `hare-${process.getuid()}`);
}

/**
 * @param {{ baseDir?: string, tmpdir?: string, platform?: string }} opts 测试注入用
 * @returns {string} socket 的绝对路径
 */
function getMessagingSocketPath({ baseDir = getBaseDir(), tmpdir = os.tmpdir(), platform = process.platform } = {}) {
  const preferred = path.join(baseDir, SOCKET_NAME);
  if (Buffer.byteLength(preferred) <= maxSocketPathBytes(platform)) return preferred;
  const hash = crypto.createHash('sha256').update(path.resolve(baseDir)).digest('hex').slice(0, 12);
  return path.join(fallbackDir(tmpdir), `${hash}.sock`);
}

/**
 * daemon 监听前调用：建好 socket 所在目录（新建时 0700），并确认目录是自己的。
 * 退路目录在公共的 $TMPDIR 下，已存在时还要收紧成 0700 —— 别人预先建好一个 0777 的同名目录，
 * 就能在里面换掉我们的 socket。配置根目录本身不改权限（socket 文件自己是 0600）。
 */
function ensureSocketDir(socketPath, { tmpdir = os.tmpdir() } = {}) {
  const dir = path.dirname(socketPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.statSync(dir);
  if (st.uid !== process.getuid()) throw new Error(`socket 目录不属于当前用户: ${dir}`);
  if (dir === fallbackDir(tmpdir) && (st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  return dir;
}

module.exports = { getMessagingSocketPath, ensureSocketDir, maxSocketPathBytes, SOCKET_NAME };
