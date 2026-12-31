// lib/file-access.js
// 开发机上「哪些路径不让远端碰」的唯一判据：浏览器读文件 / 列目录（ws-client），
// 以及 agent 读别的会话的输出（messaging/capture.js：会话 cwd 落在黑名单目录下时拒读）共用这一份。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getBaseDir, getConfigPath, repoRoot } = require('./paths');

/**
 * 解析软链接后的真实路径（`~/proj/keys → ~/.ssh` 这类绕过靠它堵）。
 * 路径还不存在时（黑名单里的 /etc/shadow 在 macOS 上就没有）解析到最深一层存在的祖先为止。
 */
function realPathDeep(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch { /* 有一层解析不了，下面从根往下找是哪一层 */ }
  // 从叶子往上逐层试的话，一个几千层、一层都不存在的地址要试几千次，每次都从头走一遍
  let real = path.parse(abs).root;
  const names = abs.slice(real.length).split(path.sep);
  for (const [i, name] of names.entries()) {
    try { real = fs.realpathSync(path.join(real, name)); } catch { return path.join(real, ...names.slice(i)); }
  }
  return real;   // 刚才还没有，这会儿有了
}

/**
 * target 是 dir 本身或在它下面。按路径分隔符判（`.sshx` 不算 `.ssh` 里面），
 * 项目边界比较已解析的路径，保留区分大小写卷上的目录身份。
 */
function isWithin(target, dir) {
  return target === dir || target.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
}

const DEFAULT_BLOCKED_DIRS = [
  '.ssh', '.gnupg', '.aws', '.config/gcloud', '.env',
  '.claude/.credentials.json', '.codex/auth.json', '.local/share/opencode/auth.json', '.grok/auth.json',
];
const DEFAULT_BLOCKED_SYSTEM_PATHS = ['/etc/shadow', '/etc/passwd', '/proc', '/sys'];
// relay 的数据目录（登录票密钥 jwt-secret、账号库 users.db、集群密钥 cluster.json）：开发机兼跑 relay 节点时它们就在本机。
// 与 config.json 一样无条件拦，不受 fileAccess.blockedDirs 覆盖：
//   <HARE_HOME>/relay（hare server init 的默认）、relay-node（可接任的开发机节点）、relay-cluster（多入口 relay 的惯例目录），
//   HARE_HOME 不是 ~/.hare 时 ~/.hare 下的同名目录也拦；
//   没配 DB_PATH 的 relay 把数据放在代码旁的 packages/server/（含原子写的临时文件 users.db.<pid>.tmp）。
const RELAY_DATA_DIRS = ['relay', 'relay-node', 'relay-cluster'];
const RELAY_DATA_FILES = ['users.db', 'jwt-secret', 'cluster.json', 'cluster-members.json'];

function isRelayDataPath(resolved) {
  const target = resolved.toLowerCase();
  const bases = new Set([getBaseDir(), path.join(os.homedir(), '.hare')].map(realPathDeep));
  for (const base of bases) {
    if (RELAY_DATA_DIRS.some(d => isWithin(target, realPathDeep(path.join(base, d)).toLowerCase()))) return true;
  }
  const serverDir = realPathDeep(path.join(repoRoot(), 'packages', 'server')).toLowerCase();
  if (path.dirname(target) !== serverDir) return false;
  const name = path.basename(target);
  return RELAY_DATA_FILES.some(f => name === f || name.startsWith(`${f}.`));
}
// 任意层级目录下的常见敏感文件：.env*（排除样例模板）、私钥/密钥库、.git/config 与 .git/credentials
const ENV_FILE = /^\.env(?:\..+)?$/i;
const SAFE_ENV_SUFFIX = /\.(example|sample|template|dist)$/i;
// 私钥 / 证书 / 密码库一类的文件（project-docs.js 的直接浏览规则也用这两条）
const PRIVATE_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx', '.ppk']);
const PRIVATE_NAMES = /^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/i;

function isSensitivePath(resolved) {
  const parts = resolved.split(/[/\\]/).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const lower = part.toLowerCase();
    if (ENV_FILE.test(part) && !SAFE_ENV_SUFFIX.test(part)) return true;
    if (PRIVATE_NAMES.test(part) || PRIVATE_EXTENSIONS.has(path.extname(lower))) return true;
    if (lower === '.git' && i + 1 < parts.length) {
      const next = parts[i + 1].toLowerCase();
      if (next === 'config' || next === 'credentials') return true;
    }
  }
  return false;
}

/**
 * 解析过软链接的路径是否落在黑名单里（home 下的敏感目录 + 系统关键路径 + 任意层级敏感文件）。
 * 读文件和列目录共用这一份判据：从前只有读文件查黑名单，列目录不查，
 * 浏览器直接发 list_dir ~/.ssh 就能拿到私钥文件名清单。
 * 黑名单这一侧同样要解析：~/.claude、~/.codex/auth.json 常被搬到数据盘或由账号切换器做成软链接。
 * 每次现算、不缓存：这些链接会在 daemon 运行期间改指向。
 * @param {string} resolved realPathDeep 之后的绝对路径
 * @param {object} access   config.fileAccess
 */
function isBlockedPath(resolved, access = {}) {
  const home = realPathDeep(os.homedir());
  const blockedDirs = access.blockedDirs || DEFAULT_BLOCKED_DIRS;
  const blockedSystem = access.blockedSystemPaths || DEFAULT_BLOCKED_SYSTEM_PATHS;
  const blocked = dir => isWithin(resolved.toLowerCase(), dir.toLowerCase());
  return blockedDirs.some(b => blocked(realPathDeep(path.join(home, b))))
    || blockedSystem.some(s => blocked(realPathDeep(s)))
    || blocked(realPathDeep(getConfigPath()))
    || isRelayDataPath(resolved)
    || isSensitivePath(resolved);
}

/**
 * 浏览器 / agent 给的路径能不能碰：除了最终落点，途中经过的每个软链接所在的位置也要过黑名单。
 * dotfiles 管理器常常只链接单个文件（真的 ~/.aws 里 credentials → ~/dotfiles/aws/credentials），只看落点认不出它是 ~/.aws 里的东西。
 * @param {string} requested 没解析过的路径
 * @param {object} access    config.fileAccess
 */
function isBlockedRequest(requested, access = {}) {
  const split = p => p.split(path.sep).filter(Boolean);
  const { root } = path.parse(path.resolve(requested));
  const rest = split(path.resolve(requested));
  let real = root;
  let links = 0;
  while (rest.length) {
    const at = path.join(real, rest.shift());
    let target;
    try { target = fs.readlinkSync(at); } catch (error) {
      real = at;
      if (error.code === 'EINVAL') continue;   // 在，不是软链接
      real = [at, ...rest].join(path.sep);     // 不存在、进不去：下面不会再有读得到的软链接。逐层试的话，几万层的路径要算好几秒，终端全停着
      break;
    }
    if (++links > 40 || isBlockedPath(at, access)) return true;
    rest.unshift(...split(path.resolve(real, target)));
    real = root;
  }
  return isBlockedPath(real, access);
}

module.exports = { realPathDeep, isWithin, isBlockedPath, isBlockedRequest, DEFAULT_BLOCKED_DIRS, DEFAULT_BLOCKED_SYSTEM_PATHS, PRIVATE_EXTENSIONS, PRIVATE_NAMES };
