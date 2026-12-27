// lib/server-init.mts
// `hare server init`：在这台机器上把 relay 起起来（docs/install.md 第 9 节）。
//
//   数据目录（默认 <HARE_HOME>/relay，**不在代码树里**：升级换代码目录不会丢账号）→ 建管理员（库里还没有用户时）→
//   托管（launchd LaunchAgent com.hare.relay / systemd 用户单元 hare-relay.service，与 daemon 同一套生成代码）→
//   等 relay 真的应答 → 打印访问地址与下一步（签发邀请码）。端口被别的程序占着时一开始就停下：
//   下一步的 `hare invite` 会把管理员密码发到这个端口上。
// 可以重跑：已有用户就不建；托管单元按当前参数重写并重启。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import paths from './paths.js';
import service from './service.js';
import { promptHidden } from './prompt.mts';
import { portFree } from './relay-node.mts';
import { localHost, relayAnswers, relayUnit, waitRelayUp } from './relay-up.mts';

const require = createRequire(import.meta.url);
const MIN_PASSWORD = 8;
const START_TIMEOUT_MS = 30_000;

export interface ServerInitOptions {
  admin?: string | null;
  port?: number;
  host?: string;
  dataDir?: string | null;
  service?: boolean;
  /** 装好托管后最多等 relay 多久 */
  startTimeoutMs?: number;
  log?: (line: string) => void;
}

class InitError extends Error {}

/** 管理员密码：HARE_ADMIN_PASSWORD，或在终端里输入两次。 */
async function adminPassword(username: string): Promise<string> {
  const fromEnv = process.env.HARE_ADMIN_PASSWORD;
  if (fromEnv) return fromEnv;
  if (!process.stdin.isTTY) throw new InitError(`要给 ${username} 设密码：在终端里运行，或设环境变量 HARE_ADMIN_PASSWORD`);
  const first = await promptHidden(`${username} 的密码（至少 ${MIN_PASSWORD} 位）: `);
  const second = await promptHidden('再输一次: ');
  if (first !== second) throw new InitError('两次输入的密码不一样');
  return first;
}

/** 库里还没有用户时建管理员；已有用户就不动（relay 在跑时直接写库会被它下一次保存盖掉，所以只在空库时写）。 */
async function ensureAdmin(dbPath: string, admin: string | null | undefined, log: (s: string) => void): Promise<string | null> {
  process.env.DB_PATH = dbPath;   // auth.js 加载时读它
  let auth: { listUsers(): Promise<Array<{ username: string; role: string }>>; createUser(u: string, p: string, r: string): Promise<{ role: string }> };
  try {
    auth = require('../packages/server/auth.js');
  } catch (e) {
    throw new InitError(`加载 relay 的依赖失败（${(e as Error).message.split('\n')[0]}）。用安装脚本装的整包自带依赖；git 检出要先 npm ci --prefix packages/server`);
  }
  const users = await auth.listUsers();
  if (users.length) {
    const admins = users.filter((u) => u.role === 'admin').map((u) => u.username);
    log(`  已有 ${users.length} 个用户（管理员：${admins.join('、') || '无'}），不再新建`);
    return admins[0] || null;
  }
  if (!admin) throw new InitError('库里还没有用户：用 --admin <用户名> 指定第一个管理员');
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(admin)) throw new InitError(`用户名只能用字母、数字和 . _ -：${admin}`);
  const password = await adminPassword(admin);
  if (password.length < MIN_PASSWORD) throw new InitError(`密码太短（至少 ${MIN_PASSWORD} 位）`);
  await auth.createUser(admin, password, 'admin');
  log(`  已建管理员 ${admin}`);
  return admin;
}

/** 这台机器能被别处访问到的地址（host 是 0.0.0.0 时列出各网卡的 IPv4）。 */
function accessHosts(host: string): string[] {
  if (host !== '0.0.0.0') return [host];
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => (i as os.NetworkInterfaceInfo).address);
  return ips.length ? ips : ['127.0.0.1'];
}

/** 不装托管的原因；null = 装。 */
function noServiceReason(opts: ServerInitOptions, platform: string | null): string | null {
  if (opts.service === false) return '按 --no-service 不装托管';
  if (!platform) return `这个平台（${process.platform}）没有现成的托管`;
  if (platform === 'systemd-user' && !service.userSystemdUsable()) return '这台机器上用不了用户级 systemd（systemctl --user 连不上）';
  return null;
}

/** 托管的 relay 要用的端口别人不能占着。正在跑的就是我们自己的 relay（重跑 init）时不用查，装托管会先停掉它。 */
async function ensurePortFree(platform: string, host: string, port: number): Promise<void> {
  const current = relayUnit(platform);
  if (current?.port === port && service.serviceRunning({ platform, kind: 'relay' })) return;
  for (const address of new Set([host, localHost(host)])) {
    if (!await portFree(address, port)) {
      throw new InitError(`${address}:${port} 监听不了：端口被别的程序占着，或这个地址不在本机上。停掉占用它的程序，或用 --port / --host 换一个`);
    }
  }
}

/** relay 没起来时给人看的线索：macOS 是日志最后几行，Linux 是查日志的命令。 */
function relayLogs(platform: string, dataDir: string): string {
  if (platform === 'systemd-user') return `看日志: journalctl --user -u ${service.RELAY_SYSTEMD_UNIT} -n 50`;
  const file = path.join(dataDir, 'relay.log');
  if (!fs.existsSync(file)) return `没有日志（${file}）`;
  return `日志最后几行（${file}）：\n${fs.readFileSync(file, 'utf8').trim().split('\n').slice(-15).join('\n')}`;
}

export async function runServerInit(opts: ServerInitOptions = {}): Promise<number> {
  const log = opts.log || ((s: string) => console.log(s));
  const port = opts.port ?? 3000;
  const host = opts.host || '0.0.0.0';
  const dataDir = path.resolve(opts.dataDir || path.join(paths.getBaseDir(), 'relay'));
  const dbPath = path.join(dataDir, 'users.db');
  const platform = service.detectPlatform();
  let hosts = accessHosts(host);
  try {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new InitError('--port 要在 1–65535 之间');
    const reason = noServiceReason(opts, platform);
    if (!reason) await ensurePortFree(platform!, host, port);
    log(`[1/3] 数据目录 ${dataDir}`);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    log('  users.db、jwt-secret（首次启动时生成）、各 .jsonl 与 project-folders.json 都在这里，与代码目录分开');
    log('[2/3] 管理员');
    const admin = await ensureAdmin(dbPath, opts.admin, log);

    log('[3/3] 托管');
    const foreground = `HARE_HOME=${paths.getBaseDir()} DB_PATH=${dbPath} PORT=${port} HOST=${host} ${paths.layoutNode() || process.execPath} ${path.join(paths.repoRoot(), 'packages', 'server', 'index.js')}`;
    if (reason) {
      log(`  ${reason}。前台运行（交给你自己的进程监管）：`);
      log(`    ${foreground}`);
    } else {
      const r = await service.installRelayService({ platform, dbPath, port, host });
      log(`  已安装（${r.platform}）：${r.file}`);
      for (const h of r.hints) log(`  ${h}`);
      const timeoutMs = opts.startTimeoutMs ?? START_TIMEOUT_MS;
      if (!await waitRelayUp(host, port, timeoutMs)) {
        throw new InitError(`relay ${timeoutMs / 1000} 秒内没有在 ${host}:${port} 上应答。${relayLogs(r.platform, dataDir)}`);
      }
      log('  relay 已启动');
      // macOS 上别的程序只占着某个网卡地址的这个端口时，监听 0.0.0.0 照样成功，而那个地址连到的是它：不能把密码往那里送
      const answers = await Promise.all(hosts.map((h) => relayAnswers(h, port)));
      const others = hosts.filter((_, i) => !answers[i]);
      if (others.length) log(`  ⚠️  这些地址的 ${port} 端口上应答的不是 relay，下面没有列出：${others.join('、')}`);
      hosts = hosts.filter((_, i) => answers[i]);
      if (!hosts.length) hosts = [localHost(host)];
    }

    const urls = hosts.map((h) => `http://${h}:${port}`);
    log('');
    log(`访问地址: ${urls.join('  ')}（手机版在 /m）`);
    log('系统通知（Web Push）与读剪贴板要 https：给 relay 配 SSL_CERT / SSL_KEY，或前面放一个 TLS 反代（如 tailscale serve）');
    log('下一步：签发邀请码，它会打印开发机上要执行的那一行安装命令');
    log(`  hare invite --server ${urls[0]} --user ${admin || '<管理员>'}`);
    return 0;
  } catch (e) {
    if (!(e instanceof InitError)) throw e;
    log(`❌ ${e.message}`);
    return 1;
  }
}
