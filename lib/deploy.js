const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { loadConfig, getBaseDir } = require('./config');

const DASHBOARD_UNIT = '/etc/systemd/system/claude-dashboard.service';
const DASHBOARD_ENV_FILE = '/etc/claude-dashboard.env';

function isRoot() {
  return process.getuid && process.getuid() === 0;
}

function getTailscaleIP() {
  try {
    const output = execSync('tailscale ip -4', { encoding: 'utf-8' }).trim();
    return output || null;
  } catch {
    return null;
  }
}

function getNodePath() {
  try {
    return execSync('which node', { encoding: 'utf-8' }).trim();
  } catch {
    return '/usr/bin/node';
  }
}

function getCurrentUser() {
  return process.env.SUDO_USER || process.env.USER || 'root';
}

function getDashboardServiceContent(config, envFile) {
  const nodePath = getNodePath();
  const projectRoot = path.resolve(__dirname, '..');
  const user = getCurrentUser();
  const port = config.server?.port || 3000;
  const host = config.server?.host || '0.0.0.0';

  return `[Unit]
Description=Claude Code Hooks - Web Dashboard Server
After=network.target

[Service]
Type=simple
User=${user}
WorkingDirectory=${projectRoot}
Environment="NODE_ENV=production"
EnvironmentFile=${envFile}
Environment="PORT=${port}"
Environment="HOST=${host}"
ExecStart=${nodePath} ${projectRoot}/packages/server/index.js --port ${port}
Restart=always
RestartSec=10
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
`;
}

/**
 * 写 unit 与令牌文件。令牌不进 unit：unit 谁都能读，`systemctl show` 还会把 Environment= 的值打印给所有用户。
 * EnvironmentFile 由 PID 1 读，所以只给 root 读（0600）就够，不用给服务的运行用户。
 */
function writeDashboardService(config, { unitFile = DASHBOARD_UNIT, envFile = DASHBOARD_ENV_FILE } = {}) {
  const tokens = config.server.machineTokens.join(',').replace(/["\\$`]/g, '\\$&');
  // 先删再建：旧文件的权限可能更宽，writeFileSync 的 mode 只在新建时生效
  fs.rmSync(envFile, { force: true });
  fs.writeFileSync(envFile, `MACHINE_TOKENS="${tokens}"\n`, { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(unitFile, getDashboardServiceContent(config, envFile), 'utf-8');
}

/** 让刚写好的 unit 生效。用 restart 不用 start：服务已经在跑时 start 什么都不做，而 relay 只在启动时读一次令牌。 */
function restartDashboardService() {
  console.log('🔄 重载 systemd...');
  execSync('systemctl daemon-reload', { stdio: 'inherit' });

  console.log('🔄 启用服务...');
  execSync('systemctl enable claude-dashboard.service', { stdio: 'inherit' });

  console.log('🔄 启动服务（已经在跑的会重启）...');
  execSync('systemctl restart claude-dashboard.service', { stdio: 'inherit' });
}

async function deployDashboard() {
  console.log('\n🚀 部署 Dashboard 服务器模式\n');

  if (!isRoot()) {
    console.error('❌ 需要 root 权限，请使用 sudo 运行');
    process.exit(1);
  }

  const config = loadConfig();

  // 检查配置
  if (!config.server?.machineTokens || config.server.machineTokens.length === 0) {
    console.error('❌ 未配置 server.machineTokens');
    console.error('请在配置文件中添加允许连接的开发机 token');
    console.error(`配置文件: ${path.join(getBaseDir(), 'config.json')}`);
    process.exit(1);
  }

  // 检测 Tailscale IP
  const tailscaleIP = getTailscaleIP();
  if (tailscaleIP) {
    console.log(`✅ 检测到 Tailscale IP: ${tailscaleIP}`);
    const useTS = await askYesNo(`是否绑定到 Tailscale IP (${tailscaleIP})? [Y/n]: `);
    if (useTS) {
      config.server.host = tailscaleIP;
      const { saveConfig } = require('./config');
      saveConfig(config);
      console.log(`✅ 已更新配置，绑定地址: ${tailscaleIP}`);
    }
  } else {
    console.log('⚠️  未检测到 Tailscale，将绑定到 0.0.0.0');
  }

  console.log(`\n📝 创建 systemd service: ${DASHBOARD_UNIT}（开发机令牌在 ${DASHBOARD_ENV_FILE}，只有 root 可读）`);
  writeDashboardService(config);

  restartDashboardService();

  // 检查状态
  console.log('\n✅ Dashboard 服务已部署并启动');
  console.log('\n查看状态:');
  console.log('  sudo systemctl status claude-dashboard');
  console.log('  sudo journalctl -u claude-dashboard -f');
  console.log(`\n访问地址: http://${config.server.host}:${config.server.port || 3000}`);
  console.log(`Machine Tokens: ${config.server.machineTokens.length} 个\n`);
}

/** 从前写系统级 unit `claude-hooks-daemon`，会和 `hare service install` 的用户级单元争同一个 daemon：不再写，告诉用户改用哪个。 */
function deployClient() {
  console.error('❌ --deploy client 已停用。开发机的 daemon 用当前用户的托管服务，不要加 sudo：');
  console.error('  hare service install');
  console.error('这台机器以前用 --deploy client 装过的，先停掉旧服务：');
  console.error('  sudo systemctl disable --now claude-hooks-daemon');
  console.error('  sudo rm /etc/systemd/system/claude-hooks-daemon.service && sudo systemctl daemon-reload');
  process.exit(1);
}

function askYesNo(question) {
  return new Promise((resolve) => {
    const readline = require('node:readline');
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() !== 'n');
    });
  });
}

module.exports = {
  deployDashboard,
  deployClient,
  writeDashboardService,
  restartDashboardService,
  isRoot,
  getTailscaleIP
};

