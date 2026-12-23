const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { loadConfig } = require('./config');
const { getBaseDir, getPidPath, getLogPath, cliPath } = require('./paths');

// pid 文件里写的标记。老版本写的是一个裸 PID，读的时候两种都要认。
const PID_MARKER = 'hare-daemon';
// 启动时日志超过这个大小就先转存一份。只在启动那一刻做 ——
// 进程运行中改名没用：launchd/systemd 握着的是旧 inode，会继续往那个已改名的文件里写。
const LOG_ROTATE_BYTES = 8 * 1024 * 1024;

/** pid 文件内容：新格式是 JSON，老格式是裸数字。 */
function readPidFile() {
  const pidPath = getPidPath();
  if (!fs.existsSync(pidPath)) return null;
  const raw = fs.readFileSync(pidPath, 'utf-8').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Number.isInteger(parsed?.pid)) return parsed;
  } catch { /* 老格式 */ }
  const pid = parseInt(raw, 10);
  return Number.isInteger(pid) ? { pid, cmd: null, startedAt: null } : null;
}

/**
 * 这个 PID 是不是真的 daemon。
 *
 * 光 `process.kill(pid, 0)` 不够：2026-07-30 那次事故就是手动跑的前台进程占住了
 * pid 文件，launchd 每次拉起新实例都判「已在运行」直接退出，真正的 ws-client 从没启动。
 * PID 会被系统复用，所以要看这个进程的命令行到底是不是我们。
 */
function processLooksLikeDaemon(pid) {
  try {
    const cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    if (!cmd) return false;
    return cmd.includes('cli.js') && cmd.includes('--daemon');
  } catch {
    // 拿不到命令行（ps 不可用 / 不是自己的进程）时不下「不是 daemon」的结论，
    // 退回「PID 活着就算在跑」—— 误判成没在跑会导致同机起两个 ws-client。
    return true;
  }
}

function isRunning() {
  const entry = readPidFile();
  if (!entry) return false;
  try {
    process.kill(entry.pid, 0);
  } catch {
    try { fs.unlinkSync(getPidPath()); } catch {}
    return false;
  }
  if (processLooksLikeDaemon(entry.pid)) return true;
  // PID 活着但不是 daemon（被复用/被别的进程占住）：清掉陈旧的 pid 文件，让托管者能拉起来
  try { fs.unlinkSync(getPidPath()); } catch {}
  return false;
}

function writePid() {
  fs.mkdirSync(getBaseDir(), { recursive: true });
  fs.writeFileSync(
    getPidPath(),
    JSON.stringify({ pid: process.pid, cmd: PID_MARKER, startedAt: Date.now() }),
    'utf-8'
  );
}

/** 日志太大就转存成 .1（只留一份备份）。返回是否真的转存了。 */
function rotateLogIfBig(limit = LOG_ROTATE_BYTES) {
  const logPath = getLogPath();
  try {
    if (fs.statSync(logPath).size < limit) return false;
    fs.renameSync(logPath, `${logPath}.1`);
    return true;
  } catch {
    return false;   // 没有日志文件 / 改不动都不该影响启动
  }
}

/**
 * 这次启动该不该留在前台。
 *
 * 显式 `--foreground` 当然算；但**还要**认出「我是被进程管理器拉起来的」这件事 ——
 * 否则会出现这种局面：机器上装的还是老的 unit（里面写的是不带 --foreground 的
 * `--daemon start`），而代码已经是新版、默认脱离到后台 → 主进程 fork 完就退出 →
 * launchd/systemd 以为它崩了 → KeepAlive/Restart 原地刷屏重启。
 * 2026-07-30 那次「假运行中」就是同形态的坑，所以这里按环境判，不只按参数判。
 *
 * 判据看的是**父进程是不是进程管理器**，不能只看环境变量：
 *   - launchd 的 job（含用户级 LaunchAgent）、system 级 systemd 单元的父进程都是 PID 1；
 *   - systemd --user 单元的父进程是用户级的 systemd（不是 PID 1）：systemd 给单元设 INVOCATION_ID，且父进程名是 systemd。
 * XPC_SERVICE_NAME / INVOCATION_ID / JOURNAL_STREAM 会被子孙进程**继承**：托管的 daemon 开出的终端会话、
 * 跑在 systemd 服务里的 CI（GitHub Actions 的 runner 就是）里敲的 `hare join --no-service` / `--daemon start`
 * 都带着它们。只凭环境变量判，这些地方的 `--daemon start` 会留在前台永不返回，等它退出的 `hare join` 一起挂住
 * （2026-11-30 CI 的根目录测试挂了一个半小时就是这个）。
 *
 * @param {{foreground?: boolean, env?: object, ppid?: number, parentName?: (ppid: number) => string | null}} opts
 */
function shouldRunForeground({ foreground = false, env = process.env, ppid = process.ppid, parentName = processName } = {}) {
  if (foreground) return true;
  if (ppid === 1) return true;
  return Boolean(env.INVOCATION_ID) && parentName(ppid) === 'systemd';
}

/** Linux 上某个进程的程序名（/proc/<pid>/comm）。别的系统没有 /proc，父进程恰好已经退出时也读不到：都是 null。 */
function processName(pid) {
  if (process.platform !== 'linux') return null;
  try {
    return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
  } catch {
    return null;
  }
}

/**
 * 在后台起一个 daemon（自己退出，不挂住调用方的 shell）。
 *
 * `--daemon start` 以前是**前台**常驻，于是每台机器都自己发明一套
 * `nohup ... &` / `setsid ... & disown` 的咒语，ssh 一断 daemon 可能跟着走
 * （见 LESSONS_LEARNED 2026-09-25 第 4 条）。现在默认行为就是脱离，
 * 真正的前台模式留给 launchd/systemd 用 `--foreground`。
 */
function spawnDetached() {
  fs.mkdirSync(getBaseDir(), { recursive: true });
  const out = fs.openSync(getLogPath(), 'a');
  const child = spawn(process.execPath, [cliPath(), '--daemon', 'start', '--foreground'], {
    detached: true,
    stdio: ['ignore', out, out],
  });
  child.unref();
  fs.closeSync(out);
  return child.pid;
}

/** 删掉 pid 文件，但只在里面还是这个进程时：停下来的旧 daemon 退得慢，这时文件里可能已经是新起的那个。 */
function removePid(expectedPid = process.pid) {
  try {
    if (readPidFile()?.pid === expectedPid) fs.unlinkSync(getPidPath());
  } catch { /* stop 的那一侧和退出的 daemon 会同时来删：另一边先删掉了 */ }
}

/** config.json 的 accountQuota.crs（自建中转上的 Codex 号，docs/usage.md）。写错了只是不读中转，daemon 照常起 */
function crsQuotaSources(cfg, log) {
  const { z } = require('zod');
  const { crsSource } = require('./account-quota/crs.mts');
  const parsed = z.array(crsSource).safeParse(cfg.accountQuota?.crs ?? []);
  if (parsed.success) return parsed.data;
  log(`config.json 的 accountQuota.crs 格式不对，不读中转额度：${parsed.error.issues.map(i => `${i.path.join('.')} ${i.message}`).join('；')}`);
  return [];
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(getLogPath(), line);
  } catch {}
}

// 台账里的活动时间（seenAt）只用来给重启后的恢复排先后，没必要每次工具心跳都写盘；绑定本身变了是立刻写的
const SEEN_FLUSH_MS = 30_000;
// 半秒一轮的定时器里会反复出现的同一种失败，一分钟只记一次
const REPEAT_LOG_MS = 60_000;
const loggedAt = new Map();   // what → 上次记下的时刻
function logFailure(what, error) {
  const now = Date.now();
  if (now - (loggedAt.get(what) ?? -Infinity) < REPEAT_LOG_MS) return;
  loggedAt.set(what, now);
  log(`${what}: ${error.message}`);
}

/** 定时器与退出处理里的一步：失败（盘满、目录一时不可写）只记日志，既不带走 daemon，也不耽误后面的步骤。 */
function attempt(what, step) {
  try { step(); } catch (e) { logFailure(what, e); }
}

/**
 * 启动守护进程：连接中央 Web Dashboard（ws-client 转发 PTY 数据），
 * 并轮询 IPC 目录里的 evt-*.json，把 hook 事件转发给浏览器（小人状态 + 声音提醒 + 红绿灯）。
 */
async function startDaemon({ foreground = false } = {}) {
  if (isRunning()) {
    console.log('守护进程已在运行');
    return;
  }

  // Check zmx on the daemon's PATH before detaching.
  // 放在脱离到后台之前：敲 `--daemon start` 的人当场看得到原因；由 launchd / systemd 拉起时错误进它们的日志。
  require('./config').migrateTerminalConfig();
  require('./terminal/index.mts').assertUsable();

  // 默认脱离到后台：调用方（人、ssh、安装脚本）不必自己 nohup。
  // 被 launchd / systemd 拉起来时留在前台（哪怕 unit 里没写 --foreground），
  // 让托管者看得住这个进程 —— 判据见 shouldRunForeground。
  if (!shouldRunForeground({ foreground })) {
    const pid = spawnDetached();
    console.log(`守护进程已在后台启动 (子进程 PID: ${pid})，日志: ${getLogPath()}`);
    return;
  }

  rotateLogIfBig();
  writePid();
  log(`Daemon started, PID: ${process.pid}`);
  console.log(`守护进程已启动 (PID: ${process.pid})`);

  // 启动 Web Dashboard 连接（如已配置）
  const cfg = loadConfig();
  let startupRecovery;
  if (cfg.centralServer?.enabled && cfg.centralServer?.url) {
    const { hostTunnel, forward } = require('./tailcat.mts');
    const address = cfg.centralServer.tailcatAddress;
    let tunnel;
    if (address) {
      // 先确认本机端口已由 Tailcat 绑定，再让 ws-client 发机器令牌。
      const url = new URL(cfg.centralServer.url);
      tunnel = forward(address, Number(url.port), log);
      await tunnel.ready;
      tunnel.done.catch((e) => {
        log('Tailcat 隧道退出：' + e.message);
        process.exit(1);
      });
      process.env.TAILSCALE_SOCKS5 = 'disabled';
    }
    // 支持通过 config 配置 SOCKS5 代理（用于 Tailscale userspace-networking 容器环境）
    if (cfg.centralServer.socks5Proxy && !process.env.TAILSCALE_SOCKS5) {
      process.env.TAILSCALE_SOCKS5 = cfg.centralServer.socks5Proxy;
    }
    const { WsClient } = require('./ws-client');
    // wss:// 的证书规则（centralServer.caFile / insecureSkipTlsVerify）；caFile 读不出来时这里就报错退出，不悄悄退回系统 CA
    const tls = require('./relay-http.mts').relayTlsOptions(cfg.centralServer);
    if (!tls.rejectUnauthorized && /^wss:/i.test(cfg.centralServer.url)) {
      log('⚠️  centralServer.insecureSkipTlsVerify = true：不校验 relay 的证书，能劫持网络的人可以冒充 relay（hare doctor 会标红）');
    }
    const { PtyManager } = require('./pty-manager');
    const ptyMgr = new PtyManager({ codexWhip: cfg.codexWhip });
    // 对话绑定台账：zmx 会话 → agent 对话 ID（`hare agents restore` 崩溃后据此接回对话）
    const { openDaemonBindingLedger } = require('./agent-bindings');
    const agentBindings = openDaemonBindingLedger(log);
    const wsClientDash = new WsClient({
      agentBindings,
      deferSessionReports: true,
      url: cfg.centralServer.url,
      machineToken: cfg.centralServer.machineToken,
      machineId: cfg.centralServer.machineId || undefined,
      defaultWorkDir: cfg.defaultWorkDir || '',
      ptyManager: ptyMgr,
      tls,
      // hook 状态落盘：daemon 重启后空闲的 agent 会话仍然认得出是空闲的，消息 / 派活照常能投
      hookStateFile: path.join(getBaseDir(), 'hook-states.json'),
      // 多入口 relay（docs/multi-relay.md）：记下集群里的几台 relay，配置里那台连不上时换别的
      relayListFile: address ? null : path.join(getBaseDir(), 'relays.json'),
      quotaCrs: crsQuotaSources(cfg, log),
    });
    // 会话间消息：本机 socket 先监听好再连 relay —— register 里声明的 messaging 能力要名副其实。
    // 起不来（socket 目录被占用等）只是这台机器没有消息功能，终端转发照常工作。
    const messaging = await startMessaging(wsClientDash);
    // agent 对话跨机迁移（docs/agent-tasks.md 第 5 节）：同样要在连 relay 之前挂上（register 里声明 migrate/2）
    const migration = startMigration(wsClientDash);
    // 终端直连（docs/direct-terminal.md）：同样在连 relay 之前开好端口，register 里报出地址
    await startDirectTerminal(wsClientDash, cfg);
    // 开发机自带的 Dashboard 入口（docs/multi-relay.md 第 7 节）与可接任的 relay 节点（第 8 节）：每次连上 relay 再决定
    const relayEntry = createRelayEntry(wsClientDash, cfg, tls);
    const relayNode = createRelayNode(wsClientDash, relayEntry);
    wsClientDash.attachRelayNode(relayNode);
    wsClientDash.onRelayHello(() => {
      relayNode.onConnected();
      if (relayNode.installed) relayEntry.close();
      else relayEntry.refresh();
    });
    // 升级靠 register 确认版本；relay 靠首份完整列表给重启前的终端重新附着。
    wsClientDash.connect();
    log('Web Dashboard ws-client started');
    // 用量上报（docs/usage.md）：每小时用 ccusage 统计本机用量报给 relay，「用量」视图的数据来源。
    // config.usage.autoReport 写 false 可关掉
    if (cfg.usage?.autoReport !== false) {
      const { UsageReporter } = require('./usage-reporter.mts');
      new UsageReporter({ config: cfg, relayUrl: () => wsClientDash.relayUrl, log }).start();
    }
    const zmxRecovery = require('./terminal/zmx-restore.mts');
    const enableReports = () => wsClientDash.enableSessionReports();
    startupRecovery = zmxRecovery.recreateLostSessions(agentBindings, cfg.agentRestore?.commands || {}, log, enableReports)
      .catch((error) => {
        log(`zmx 会话的重启恢复失败：${error.message}`);
      })
      .finally(() => wsClientDash.finishSessionRecovery());

    // 轮询 IPC 目录的 evt-*.json，转发 hook 事件给浏览器（小人状态 + 声音提醒）
    // 旧默认目录也要收：旧版复制到 ~/.hare/hooks 的 hook 在重跑向导前仍写那里
    const { getIpcDir, getLegacyIpcDir } = require('./ipc');
    const pairHost = hostTunnel(() => wsClientDash.relayUrl, tls, log);
    let nextSeenFlushAt = 0;
    const hookEventPoller = setInterval(() => {
      attempt('配对状态检查失败', () => pairHost.poll());
      for (const dir of [getIpcDir(), getLegacyIpcDir()]) {
        if (dir) attempt('读取 hook 事件目录失败', () => drainHookEvents(dir, wsClientDash));
      }
      attempt('agent 活动时间写盘失败', () => {
        const now = Date.now();
        if (now < nextSeenFlushAt) return;
        nextSeenFlushAt = now + SEEN_FLUSH_MS;
        if (!agentBindings.flushSeenAt()) nextSeenFlushAt = 0;
      });
    }, 500);

    const shutdown = () => {
      clearInterval(hookEventPoller);
      for (const step of [
        () => pairHost.stop(),
        () => tunnel?.stop(),
        () => relayEntry.shutdown(),
        () => wsClientDash.disconnect(),
        () => ptyMgr.destroyAll(),
        () => messaging?.close(),
        () => migration?.close(),
        () => agentBindings.flushSeenAt(),
      ]) attempt('退出时收尾失败', step);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  }

  process.on('SIGTERM', () => {
    log('Received SIGTERM, shutting down');
    removePid();
    process.exit(0);
  });
  process.on('SIGINT', () => {
    log('Received SIGINT, shutting down');
    removePid();
    process.exit(0);
  });
  await startupRecovery;

  // 双向交互已移除后，daemon 仅由 ws-client 的定时器与 evt 轮询保活；
  // 若未配置 centralServer，则本进程无常驻任务，退出后由 crontab 看门狗按需重启。
}

/** 挂上会话间消息（lib/messaging/）并开始监听本机 socket；失败时记日志、返回 null。 */
async function startMessaging(wsClient) {
  const { attachMessaging } = require('./messaging');
  const hub = attachMessaging(wsClient);
  try {
    await hub.listen();
    log(`messaging socket listening: ${hub.socketPath}`);
    return hub;
  } catch (e) {
    wsClient.attachMessaging(null);
    log(`messaging socket 启动失败，本机不提供会话间消息: ${e.message}`);
    console.error('[messaging] socket 启动失败:', e.message);
    return null;
  }
}

/**
 * 开发机自带的 Dashboard 入口（docs/multi-relay.md 第 7 节）：在本机 tailnet 地址的 7383 端口把 Dashboard 原样转给
 * daemon 此刻连着的 relay，浏览器打开 http://<这台机器>:7383 就能用。不存数据、不要集群密钥。
 * 每次收到 relay_hello（知道了集群里有哪几台）重新判断：本机自己就是 relay 节点（固定节点，或可接任的开发机在跑节点）不开。
 * 配置 relayEntry: false（或 { enabled: false }）关掉；端口被占、本机不在 tailnet 里只是不开，别的照常。
 * 返回的控制器也给 lib/relay-node.mts 用：节点起来前 close() 让出端口，退出后 open()。
 */
function createRelayEntry(wsClient, cfg, tls) {
  const opts = cfg.relayEntry;
  const settings = opts && typeof opts === 'object' ? opts : {};
  const disabled = opts === false || settings.enabled === false;
  const { RelayEntry, httpOrigin, runsRelayLocally, DEFAULT_ENTRY_PORT } = require('./relay-entry.mts');
  const { tailnetAddress } = require('./direct-terminal.mts');
  const httpsPage = require('./https-entry.mts').httpsEntry(cfg.server);
  const port = settings.port ?? DEFAULT_ENTRY_PORT;
  const host = settings.host || tailnetAddress();
  let entry = null;
  let opening = false;
  let held = false;      // 让给了本机的 relay 节点
  let stopped = false;
  let lastNote = '';
  const note = (line) => { if (line !== lastNote) log(line); lastNote = line; };
  const ensure = async () => {
    if (disabled || stopped || held || entry || opening) return;
    if (!host) { note('Dashboard 入口没开：本机没有 tailnet 地址（可在 config.json 的 relayEntry.host 指定监听地址）'); return; }
    if (runsRelayLocally(wsClient.relayCandidates())) { note('Dashboard 入口没开：本机就跑着 relay，直接用它'); return; }
    opening = true;
    const candidate = new RelayEntry({ target: () => httpOrigin(wsClient.relayUrl), tls, httpsPage });
    try {
      const url = await candidate.listen({ host, port });
      if (stopped || held) candidate.close();
      else { entry = candidate; note(`Dashboard 入口 ${url}（转给此刻连着的 relay）`); }
    } catch (e) {
      note(`Dashboard 入口没开：${e.message}`);
    } finally {
      opening = false;
    }
  };
  return {
    host, port,
    /** 每次连上 relay 调一次 */
    refresh: () => { void ensure(); },
    holds: (p) => !!entry && p === port,
    close() { held = true; entry?.close(); entry = null; },
    open() { held = false; void ensure(); },
    shutdown() { stopped = true; entry?.close(); entry = null; },
  };
}

/**
 * 可接任的开发机（docs/multi-relay.md 第 8 节）：relay 让它自检 / 加入 / 退出集群（lib/relay-node.mts）。
 * 节点用入口的端口与地址；托管用 relay 服务（lib/service.js），不是 daemon 的子进程。
 */
function createRelayNode(wsClient, entry) {
  const { RelayNode } = require('./relay-node.mts');
  const service = require('./service');
  const paths = require('./paths');
  const platform = service.detectPlatform();
  return new RelayNode({
    setup: () => ({
      dir: path.join(getBaseDir(), 'relay-node'),
      serverDir: path.join(paths.repoRoot(), 'packages', 'server'),
      platform, host: entry.host, port: entry.port,
      serviceFile: platform ? service.serviceFilePath(platform, 'relay') : null,
    }),
    send: (msg) => wsClient._send(msg),
    entry,
    service: { install: (o) => service.installRelayService(o), uninstall: (o) => service.uninstallService(o) },
    log,
  });
}

/** 挂上 agent 对话迁移（lib/migration/）；失败只是这台机器不能参与迁移，记日志返回 null。 */
/**
 * 终端直连（docs/direct-terminal.md）：在本机的 tailnet 地址上开端口，让同网的浏览器不绕 relay 收发终端字节。
 * 配置 directTerminal: false（或 { enabled: false }）关掉；本机不在 tailnet 里就不开。
 * 起不来（端口被占、证书读不出）只是这台机器不走直连，终端照常经 relay 工作。
 */
async function startDirectTerminal(wsClient, cfg) {
  const opts = cfg.directTerminal;
  if (opts === false || opts?.enabled === false) return null;
  try {
    const { DirectTerminalServer } = require('./direct-terminal.mts');
    const server = new DirectTerminalServer({
      machineId: wsClient.machineId,
      write: (sessionId, base64) => wsClient.writeHumanInput(sessionId, base64),
    });
    const urls = await server.listen(opts && typeof opts === 'object' ? opts : {});
    if (!urls.length) {
      log('终端直连没开：本机没有 tailnet 地址（可在 config.json 的 directTerminal.host 指定监听地址）');
      return null;
    }
    wsClient.attachDirect(server);
    log(`终端直连监听 ${urls.join(' ')}`);
    return server;
  } catch (e) {
    log(`终端直连没开（终端照常经 relay）：${e.message}`);
    return null;
  }
}

function startMigration(wsClient) {
  try {
    const { attachMigration } = require('./migration');
    return attachMigration(wsClient);
  } catch (e) {
    log(`migration 模块启动失败，本机不参与对话迁移: ${e.message}`);
    return null;
  }
}

/**
 * 把 IPC 目录里 hook 写下的 evt-*.json 逐个读出、删掉、交给 ws-client。
 *
 * 跑在 daemon 的定时器里：这里抛出的异常没人接，会直接带走整个进程，
 * 而 evt 文件还没删，托管者拉起后下一轮又撞上同一个文件 —— 2026-10-09 就是这样
 * 让 workbox 每 10 秒掉线重连一次。
 */
function drainHookEvents(ipcDir, wsClient) {
  if (!fs.existsSync(ipcDir)) return;
  const files = fs.readdirSync(ipcDir).filter(f => f.startsWith('evt-') && f.endsWith('.json'));
  for (const f of files) {
    const fp = path.join(ipcDir, f);
    try {
      const evt = wsClient.currentHookSession(readHookEvent(fp));
      fs.unlinkSync(fp);
      // 先更新 WsClient 内存里的 hook 状态 Map（红绿灯 hook 优先、PTY 兜底），
      // 再转发给浏览器。从前复制到 ~/.hare/hooks 的 notify.js 写的 evt 没有 hookState，只转发。
      // 同时传 tmuxSession：手动建的会话在列表里按会话名标识，用它才能匹配上。
      if (evt.hookState) {
        wsClient.updateHookState(evt.sessionId, evt.hookState, evt.tmuxSession, evt.timestamp, {
          hookEvent: evt.hookEvent, notificationType: evt.notificationType, pane: evt.tmuxPane, agent: evt.agent, transcript: evt.transcriptPath,
          heartbeat: evt.heartbeat,
        });
      }
      // 对话绑定台账（崩溃恢复用）。写盘失败（盘满等）只记日志，不能挡住下面的状态转发
      try { wsClient.recordAgentBinding(evt); } catch (e) { log(`agent binding 记录失败: ${e.message}`); }
      if (evt.hookEvent === 'SessionStart') continue;
      // 会话间消息：投递门控看 phase（上面刚更新过）、自动回复要本轮的 last_assistant_message。
      // 它不随 hook_event 转发 —— 平时的回答不离开机器。
      wsClient.onHookEvent(evt);
      // 工具调用心跳只更新状态，不转发给浏览器：一轮对话可能有上百次，浏览器也用不到。
      if (evt.heartbeat) continue;
      wsClient.forwardHookEvent(evt);
    } catch (e) {
      logFailure('hook 事件处理失败', e);
    }
  }
}

/** 读一份事件文件。写入是先写临时文件再改名，读到坏 JSON 说明文件本身坏了：删掉，免得每半秒再读一次。 */
function readHookEvent(file) {
  const raw = fs.readFileSync(file, 'utf-8');
  try {
    return JSON.parse(raw);
  } catch (e) {
    fs.unlinkSync(file);
    throw e;
  }
}

function stopDaemon() {
  const entry = readPidFile();
  if (!entry) {
    console.log('守护进程未运行');
    return false;
  }
  const pid = entry.pid;
  // 发信号前先确认这个 PID 还是 daemon：daemon 崩溃时 pid 文件留在原地，
  // PID 被系统复用给别的进程后，直接 SIGTERM 会杀掉不相干的进程（判据同 isRunning）。
  if (!isRunning()) {
    console.log('守护进程已停止（进程不存在或 PID 已被别的进程复用）');
    return false;
  }
  process.kill(pid, 'SIGTERM');
  removePid(pid);
  console.log(`守护进程已停止 (PID: ${pid})`);
  return true;
}

module.exports = {
  startDaemon,
  stopDaemon,
  drainHookEvents,
  startMessaging,
  startMigration,
  isRunning,
  readPidFile,
  processLooksLikeDaemon,
  shouldRunForeground,
  rotateLogIfBig,
  getPidPath,
  getLogPath,
  writePid,
  removePid,
  log
};
