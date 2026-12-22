const fs = require('node:fs');
const os = require('node:os');
// 路径定义在 paths.js（service.js 也要用，而它不能 require daemon.js —— 会把 ws-client 整条链拖进来）
const { getBaseDir, getConfigPath, getHooksDir } = require('./paths');
const { sessionEnv } = require('./legacy-names');
const { DEFAULT_BLOCKED_DIRS, DEFAULT_BLOCKED_SYSTEM_PATHS } = require('./file-access');

function defaultConfig() {
  return {
    ipcDir: '',
    machineId: '',
    defaultWorkDir: '',      // 文件浏览器默认起始路径，空则用 os.homedir()
    // 新建会话表单里这台机器专有的启动选项（lib/launch-options.mts）：[{ label, command: [argv…] }]，
    // 例如同一个 agent 换一套模型配置。daemon 每次连上 relay 时读取
    launchOptions: [],
    hooks: {
      notify: true,
      guard: true,
      formatPython: true,
      codeReview: true,
      fixWritePath: true,
      status: true   // 会话红绿灯状态上报（UserPromptSubmit/Stop → status.js）
    },
    codexWhip: {
      enabled: true,     // codex 会话遇容量/429 限流错误时自动写 continue 续跑
      cooldownMs: 30000 // 两次自动 continue 之间的最短间隔（防抖）
    },
    server: {
      port: 3000,
      host: '0.0.0.0',    // 绑定地址（设为 Tailscale IP 可限制仅内网访问）
      publicHttpsOrigin: '', // 面板的公开 HTTPS 入口，HARE_PUBLIC_HTTPS_ORIGIN 优先
      httpsEntry: '', // 本机这个入口的 https 地址：配了就把 http 打开的页面跳过去，HARE_HTTPS_ENTRY 优先（docs/multi-relay.md 第 5 节）
      machineTokens: [],  // 允许连接的机器 token 列表
      // 直接浏览 HTML 看板（docs/project-docs.md 第 11 节）：预览凭据有效期、每台开发机的并发与排队、等开发机回话的时限
      preview: {
        tokenTtlMinutes: 60,
        maxStreamsPerMachine: 16,
        maxQueuedPerMachine: 64,
        openTimeoutMs: 15000,
        chunkTimeoutMs: 30000
      }
    },
    centralServer: {
      enabled: false,
      url: '',          // e.g. "ws://your-server:3000/ws"
      machineToken: '', // UUID，在中央服务器配置的 MACHINE_TOKENS 里
      machineId: ''     // 留空则用 getMachineId()
    },
    terminal: {
      zmx: {
        socketDir: ''     // zmx 的 socket 目录，空 = <HARE_HOME|~/.hare>/zmx；HARE_HOME 很深时指到一个短路径
      }
    },
    // 负载上报（machine_stats）：磁盘余量默认报 defaultWorkDir 与 ~ 所在分区，这里追加别的分区
    // （例如 GpuRig 的 / 快满、大文件在 /home/sam/data，两个都要报）
    stats: {
      diskPaths: []
    },
    fileAccess: {
      blockedDirs: [...DEFAULT_BLOCKED_DIRS],
      blockedSystemPaths: [...DEFAULT_BLOCKED_SYSTEM_PATHS],
      maxFileSizeKB: 100,
      // 项目文档面板（docs/project-docs.md）：markdown 正文、html 正文、文档引用的单个图片 / 样式 / 脚本各自的上限
      maxDocSizeKB: 2048,
      maxHtmlSizeKB: 8192,
      maxAssetSizeKB: 5120,
      // 直接浏览 HTML 看板（docs/project-docs.md 第 11 节）：单个文件的上限，按块传、不整个进内存
      maxSiteFileMB: 512
    },
    pythonFormatter: 'black',
    dangerousPatterns: [
      'rm -r /', 'git push --force', 'git push -f',
      'git reset --hard', 'DROP TABLE', 'DROP DATABASE',
      'mkfs', 'dd if=', '> /dev/sda'
    ]
  };
}

function getMachineId() {
  // hook 在会话里调这里：改名前启动的会话只有旧名字的变量（见 lib/legacy-names.js）
  const fromEnv = sessionEnv('HARE_MACHINE_ID');
  if (fromEnv) return fromEnv;
  const cfg = loadConfig();
  if (cfg.machineId) {
    return cfg.machineId;
  }
  return os.hostname();
}

/**
 * 配置的合并规则：默认值在下、配置文件在上，**逐层**覆盖。
 *
 * 以前这里是一层展开（`{...defaultConfig(), ...fileJson}`），于是配置文件里只要写了
 * `"centralServer": { "url": ..., "machineToken": ... }`，整个 centralServer 默认值就被
 * 换掉 —— `enabled` 变 undefined，daemon 判 `cfg.centralServer?.enabled` 为假，装完机
 * 一声不响地不连服务器。这正是部署文档里那 40 行配置必须整段照抄的原因：
 * 少写一个嵌套字段不会报错，只会悄悄失效。
 *
 * 数组（黑名单、危险命令、machineTokens）按**替换**处理：这些是完整列表，
 * 合并进默认值只会让人删不掉默认项。
 */
function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override === undefined ? base : override;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    out[key] = isPlainObject(value) && isPlainObject(base[key]) ? deepMerge(base[key], value) : value;
  }
  return out;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 配置文件的原样内容（不掺默认值）。改配置时要基于它写回，否则会把整份默认值抄进文件。 */
function readRawConfig() {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) return {};
  return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
}

function loadConfig() {
  const config = deepMerge(defaultConfig(), readRawConfig());
  if (config.terminal) delete config.terminal.backend;
  return config;
}

/**
 * 把一小段改动合并进配置文件并落盘，文件里只留用户真正设过的键。
 * 装机（join）只需要写 machineId + centralServer 三个字段，剩下的一律吃默认值。
 * @param {object} patch 逐层合并进现有文件的改动
 * @returns {object} 写回文件的内容（不含默认值）
 */
function patchConfigFile(patch) {
  const merged = deepMerge(readRawConfig(), patch);
  writeConfigFile(merged);
  return merged;
}

// Older releases persisted a backend choice alongside the socket directory.
function migrateTerminalConfig() {
  const config = readRawConfig();
  if (!config.terminal || !Object.hasOwn(config.terminal, 'backend')) return;
  delete config.terminal.backend;
  const file = getConfigPath();
  const { writeFileAtomic } = require('./atomic-file');
  writeFileAtomic(fs.realpathSync(file), JSON.stringify(config, null, 2));
}

function saveConfig(config) {
  writeConfigFile(config);
}

/**
 * 配置文件里有 centralServer.machineToken（凭它就能以这台机器的身份连 relay），只给本人读写。
 * 从前按 umask 落成 0644，共用的 Linux 开发机上任何账号都能读走令牌。
 * writeFileSync 的 mode 只在新建文件时生效，已存在的老文件要再 chmod 一次才收得紧。
 */
function writeConfigFile(config) {
  if (config.terminal) delete config.terminal.backend;
  fs.mkdirSync(getBaseDir(), { recursive: true });
  const configPath = getConfigPath();
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.chmodSync(configPath, 0o600);
}

module.exports = {
  migrateTerminalConfig,
  loadConfig,
  saveConfig,
  readRawConfig,
  patchConfigFile,
  deepMerge,
  getConfigPath,
  getHooksDir,
  getBaseDir,
  defaultConfig,
  getMachineId
};
