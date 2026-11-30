// lib/file-access.js
// 开发机上「哪些路径不让远端碰」的唯一判据：浏览器读文件 / 列目录（ws-client），
// 以及 agent 读别的会话的输出（messaging/capture.js：会话 cwd 落在黑名单目录下时拒读）共用这一份。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * 解析软链接后的真实路径（`~/proj/keys → ~/.ssh` 这类绕过靠它堵）。
 * 路径还不存在时（黑名单里的 /etc/shadow 在 macOS 上就没有）解析到最深一层存在的祖先为止。
 */
function realPathDeep(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(realPathDeep(parent), path.basename(abs));
  }
}

/**
 * target 是 dir 本身或在它下面。按路径分隔符判（`.sshx` 不算 `.ssh` 里面），
 * 不区分大小写（macOS 默认卷上 `~/.SSH/id_rsa` 读到的就是 `~/.ssh/id_rsa`）。
 */
function isWithin(target, dir) {
  const t = target.toLowerCase();
  const d = dir.toLowerCase();
  return t === d || t.startsWith(d.endsWith(path.sep) ? d : d + path.sep);
}

const DEFAULT_BLOCKED_DIRS = ['.ssh', '.gnupg', '.aws', '.config/gcloud', '.env'];
const DEFAULT_BLOCKED_SYSTEM_PATHS = ['/etc/shadow', '/etc/passwd', '/proc', '/sys'];

/**
 * 解析过软链接的路径是否落在黑名单里（home 下的敏感目录 + 系统关键路径）。
 * 读文件和列目录共用这一份判据：从前只有读文件查黑名单，列目录不查，
 * 浏览器直接发 list_dir ~/.ssh 就能拿到私钥文件名清单。
 * @param {string} resolved realPathDeep 之后的绝对路径
 * @param {object} access   config.fileAccess
 */
function isBlockedPath(resolved, access = {}) {
  const home = realPathDeep(os.homedir());
  const blockedDirs = access.blockedDirs || DEFAULT_BLOCKED_DIRS;
  const blockedSystem = access.blockedSystemPaths || DEFAULT_BLOCKED_SYSTEM_PATHS;
  return blockedDirs.some(b => isWithin(resolved, path.join(home, b)))
    || blockedSystem.some(s => isWithin(resolved, realPathDeep(s)));
}

module.exports = { realPathDeep, isWithin, isBlockedPath, DEFAULT_BLOCKED_DIRS, DEFAULT_BLOCKED_SYSTEM_PATHS };
