// lib/paths.js
// 「东西放在哪」只在这里定义一次：配置目录、配置文件、hooks、pid、日志、cli 入口。
//
// 以前 getBaseDir/getConfigPath 在 config.js、getPidPath/getLogPath 在 daemon.js，
// 新加的 service.js（写 launchd/systemd unit）两边都要用 —— unit 里必须写死
// HARE_HOME 和日志路径。require('./daemon') 会把 ws-client 整条依赖链拖进来，
// 所以路径这一层单独拎出来：只依赖 os/path 和环境变量，谁都能安全 require。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sessionEnv } = require('./legacy-names');

const CONFIG_DIR_NAME = '.hare';

/**
 * 配置与运行时状态的根目录。HARE_HOME 可覆盖（容器/多用户同机时用）。
 * 经 sessionEnv 读：改名前启动的会话里只有旧名字的变量，hook / MCP 服务 / 命令行要落到同一个目录。
 */
function getBaseDir() {
  return sessionEnv('HARE_HOME') || path.join(os.homedir(), CONFIG_DIR_NAME);
}

function getConfigPath() {
  return path.join(getBaseDir(), 'config.json');
}

function getHooksDir() {
  return path.join(getBaseDir(), 'hooks');
}

function getPidPath() {
  return path.join(getBaseDir(), 'daemon.pid');
}

function getLogPath() {
  return path.join(getBaseDir(), 'daemon.log');
}

/** 这份代码真实所在的目录（Node 加载模块时已经解析过软链接）。 */
const REAL_ROOT = path.resolve(__dirname, '..');

function realpathOrNull(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}

/**
 * 安装脚本装出来的目录结构（docs/install.md 第 3 节）：
 *   <prefix>/bin/hare（启动器）、<prefix>/bin/node、<prefix>/current -> versions/<版本>
 * 启动器把 HARE_PREFIX / HARE_APP_DIR 传进来。只有 HARE_APP_DIR 与这份代码是**同一棵树**时才算数：
 * 这两个变量会随 daemon 的环境漏进它起的会话，会话里有人用另一份检出跑 `node bin/cli.js` 时不能被它带偏。
 * @returns {{ prefix: string, appDir: string, launcher: string, node: string, versionsDir: string } | null}
 */
function installLayout() {
  const prefix = process.env.HARE_PREFIX;
  const appDir = process.env.HARE_APP_DIR;
  if (!prefix || !appDir || realpathOrNull(appDir) !== realpathOrNull(REAL_ROOT)) return null;
  return {
    prefix, appDir,
    launcher: path.join(prefix, 'bin', 'hare'),
    node: path.join(prefix, 'bin', 'node'),
    versionsDir: path.dirname(REAL_ROOT),
  };
}

/**
 * 这份检出的根目录。unit 文件、hook、MCP 注册都要用绝对路径。
 * 安装脚本的目录结构下返回 <prefix>/current（经软链接的稳定路径）：升级只换 current 这个链接，
 * 已经注册进 Claude / Codex / OpenCode 的 hook 与 MCP 路径不用重写。
 */
function repoRoot() {
  return installLayout()?.appDir || REAL_ROOT;
}

/** hook / MCP / 托管单元用哪个 node：安装目录结构下是 <prefix>/bin/node，否则 null（各自按原来的规则找）。 */
function layoutNode() {
  return installLayout()?.node || null;
}

function cliPath() {
  return path.join(repoRoot(), 'bin', 'cli.js');
}

module.exports = {
  CONFIG_DIR_NAME, getBaseDir, getConfigPath, getHooksDir, getPidPath, getLogPath, repoRoot, cliPath, installLayout, layoutNode,
};
