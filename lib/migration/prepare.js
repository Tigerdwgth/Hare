// lib/migration/prepare.js
// 迁移的源机一侧（docs/agent-tasks.md 5.2 节 ①④⑤⑨ 与 5.7 回滚）：规划（只读）、冻结、打包、发文件块、收尾、重新拉起。
//
// 冻结：只结束窗格里的 agent（SIGTERM 它的进程组，10 秒内等它退出、文件写完；不强杀），窗格留在 shell，
// 往窗格的 tty 直接写一行说明（不往 shell 里打字）。agent 本身就是窗格的初始进程时（没有外层 shell），
// 先给窗格开 remain-on-exit，退出后 respawn 成 shell，回滚时才有地方重新拉起。
// 收尾：绑定台账标 migratedTo（agents restore 跳过）→ 对话文件移入 migrated/<迁移id>/ 归档 → 关掉源 tmux 会话。
// OpenCode 的会话在 SQLite 里，不动它，只在源窗格打印提示（设计 5.6 的已知缺口）。
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('./proc');
const agents = require('./agents');
const gitSync = require('./git-sync');
const journal = require('./journal');
const { writeFileAtomic } = require('../atomic-file');
const { runTmux } = require('../pty-manager');
// 终端后端分派（docs/terminal-backends.md）：会话在 tmux 还是 zmx 里、按窗格 id 查进程 / 写提示 / 送回车
const terminal = require('../terminal/index.mts');
const { isShellCommand } = require('../messaging/delivery');
const { snapshotPanes, waitUntilReady, sendLine, liveConversations, shellIsForeground } = require('../agent-restore');

const MAX_TOTAL_BYTES = 500 * 1024 * 1024;
// zmx 会话的初始进程退出，会话就没了（没有 tmux 的 remain-on-exit / respawn-pane），冻结后既没地方打提示、也没地方回滚
const ZMX_PANE_MODE_BLOCKER = '这个 zmx 会话的初始进程就是 agent（agent 一退出会话即消失，冻结后无法回滚），不支持迁移；'
  + '从 Dashboard 新建的会话、或先起 shell 再在里面启动 agent 的会话可以迁移';
const FREEZE_WAIT_MS = 10_000;
const CHUNK_BYTES = 256 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 窗格的进程信息（按窗格所属的后端取；tmux 的走下面的 tmuxPaneProcess）。 */
function paneInfo(paneId) {
  return terminal.paneProcess(paneId);
}

/** 窗格的进程信息。 */
function tmuxPaneProcess(paneId) {
  const fmt = ['#{pane_id}', '#{pane_pid}', '#{pane_tty}', '#{pane_current_command}', '#{pane_dead}', '#{session_name}'].join('\t');
  const r = runTmux(['display-message', '-p', '-t', paneId, fmt], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const [id, pid, tty, command, dead, session] = (r.stdout || '').trim().split('\t');
  return { id, pid: Number(pid), tty, command, dead: dead === '1', session };
}

/** 会话里 agent 所在的窗格：台账记的窗格还在这个会话里就用它，否则会话的活动窗格。 */
function agentPane(name, entry) {
  const panes = snapshotPanes().get(name) || [];
  return panes.find(p => p.id === entry?.tmuxPane) || panes.find(p => p.active) || panes[0] || null;
}

async function foregroundPgid(pid) {
  const r = await run('ps', ['-o', 'tpgid=', '-p', String(pid)], { timeout: 5000 });
  return Number(String(r.stdout).trim()) || 0;
}

async function processArgs(pid) {
  const r = await run('ps', ['-o', 'args=', '-p', String(pid)], { timeout: 5000 });
  return String(r.stdout).trim();
}

/** 窗格里 agent 的进程：{ pgid, mode: 'child'（shell 的子进程）| 'pane'（窗格初始进程就是 agent）, args } 或 null（没在跑）。 */
async function agentProcess(pane) {
  const fg = await foregroundPgid(pane.pid);
  if (fg && fg !== pane.pid) return { pgid: fg, mode: 'child', args: await processArgs(fg) };
  if (!isShellCommand(pane.command)) return { pgid: pane.pid, mode: 'pane', args: await processArgs(pane.pid) };
  return null;
}

/** tmux 开新窗口时用的命令：default-command 非空用它，否则 default-shell。 */
function paneShell() {
  const opt = (name) => (runTmux(['show-options', '-gv', name], { encoding: 'utf8' }).stdout || '').trim();
  return opt('default-command') || opt('default-shell') || process.env.SHELL || '/bin/sh';
}

function writeTty(tty, text) {
  try { fs.writeFileSync(tty, `\r\n\x1b[33m[hare]\x1b[0m ${text}\r\n`); } catch { /* 窗格已关 */ }
}

/** 规划用的文件清单（给人看的）：路径相对 agent 根目录 / 仓库根。 */
const displayFiles = (list) => list.map(f => ({ kind: f.kind, path: f.rel, size: f.size }));

/**
 * ① 规划（只读）：要搬什么、多大、代码怎么带、有什么不行。
 * @param {{ migrationId, sessionId, conversationId, agent, short }} args
 * @param {{ ledger }} ctx
 */
async function prepare(args, ctx) {
  const blockers = [];
  const warnings = [];
  const { name, backend } = terminal.locate(args.sessionId);
  const entry = ctx.ledger?.get(name, backend) || null;
  if (!entry || entry.conversationId !== args.conversationId || entry.agent !== args.agent) {
    return { blockers: [`对话绑定台账里会话 ${name} 当前不是 ${args.agent} 对话 ${args.conversationId}`], warnings };
  }
  if (entry.migratedTo) blockers.push(`这个对话已经迁移到 ${entry.migratedTo.machineId}`);
  const cwd = entry.cwd;
  if (!cwd || !fs.existsSync(cwd)) return { blockers: [`对话的工作目录不存在：${cwd || '（未知）'}`], warnings };
  const pane = agentPane(name, entry);
  if (!pane) return { blockers: [`tmux 里没有会话 ${name}`], warnings };
  const proc = await agentProcess(paneInfo(pane.id) || pane);
  if (!proc) blockers.push('窗格里的 agent 没在运行（第一期只迁移正在运行、空闲的 agent）');
  if (proc?.mode === 'pane' && terminal.isZmxPane(pane.id)) blockers.push(ZMX_PANE_MODE_BLOCKER);

  const conv = agents.locateConversation(args.agent, args.conversationId);
  blockers.push(...conv.blockers);
  warnings.push(...conv.warnings);
  const outDir = journal.subdir(args.migrationId, 'out');
  let exportBytes = 0;
  if (args.agent === 'opencode' && !conv.blockers.length) {
    try { exportBytes = await agents.exportOpencode(args.conversationId, path.join(outDir, 'opencode-preview.json')); }
    catch (e) { blockers.push(e.message); }
  }
  const repo = await gitSync.inspectRepo(cwd);
  blockers.push(...gitSync.repoBlockers(repo));
  const version = await agents.versionOf(args.agent);
  if (!version) warnings.push(`源机读不到 ${args.agent} 的版本`);
  const primary = conv.files[0];
  const transcriptSha = primary ? await agents.sha256File(primary.abs) : null;
  const convBytes = conv.files.reduce((s, f) => s + f.size, 0) + exportBytes;
  const totalBytes = convBytes + (repo?.untrackedBytes || 0);
  if (totalBytes > MAX_TOTAL_BYTES) blockers.push(`要传的数据 ${(totalBytes / 1048576).toFixed(1)}MB，超过单次 ${MAX_TOTAL_BYTES / 1048576}MB 上限`);
  const mapPath = (p) => (repo && (p === repo.root || p.startsWith(`${repo.root}/`)) ? { from: repo.root, rel: path.relative(repo.root, p) } : null);
  const kept = agents.keptLaunchArgs(args.agent, proc?.args || '', (p) => (mapPath(p) ? `{repo}/${mapPath(p).rel}` : null));
  if (kept.dropped.length) warnings.push(`原启动参数里这些不沿用：${kept.dropped.join(' ')}`);

  journal.update(args.migrationId, {
    role: 'source', sessionId: args.sessionId, tmuxName: name, paneId: pane.id, cwd, agent: args.agent,
    conversationId: args.conversationId, agentArgs: proc?.args || '', launchArgs: kept.args,
  });
  return {
    blockers, warnings, cwd, tmuxName: name, agentVersion: version, launchArgs: kept.args, transcriptSha, totalBytes,
    files: [
      ...displayFiles(conv.files),
      ...(args.agent === 'opencode' ? [{ kind: 'conversation', path: 'opencode export', size: exportBytes }] : []),
      ...(repo ? repo.untracked.map(u => ({ kind: 'untracked', path: u.rel, size: u.size })) : []),
    ],
    repo: repo && {
      root: repo.root, relCwd: repo.relCwd, origin: repo.origin, branch: repo.branch, head: repo.head,
      unpushed: repo.unpushed, dirty: repo.dirty, untracked: repo.untracked.length, untrackedBytes: repo.untrackedBytes,
      skipped: repo.skipped,
    },
  };
}

/**
 * ④ 冻结：结束窗格里的 agent，等它退出。不强杀：10 秒内没退出就失败（回滚时它还在跑，什么都不用做）。
 * @param {{ migrationId, targetMachineId }} args
 */
async function freeze(args) {
  const j = journal.load(args.migrationId);
  if (j?.role !== 'source') throw new Error('本机没有这次迁移的源端记录（先规划）');
  const pane = paneInfo(j.paneId);
  if (!pane || pane.dead) throw new Error(`源窗格 ${j.paneId} 已不存在`);
  const proc = await agentProcess(pane);
  if (!proc) {
    journal.update(args.migrationId, { frozen: true, freezeMode: 'not_running' });
    return { mode: 'not_running' };
  }
  // 规划时挡过一次；这里是结束 agent 之前的最后一道（规划之后会话可能换了个启动方式）
  if (proc.mode === 'pane' && terminal.isZmxPane(pane.id)) throw new Error(ZMX_PANE_MODE_BLOCKER);
  journal.update(args.migrationId, { freezeMode: proc.mode, agentArgs: proc.args || j.agentArgs });
  if (proc.mode === 'pane') runTmux(['set-option', '-p', '-t', pane.id, 'remain-on-exit', 'on'], { encoding: 'utf8' });
  try { process.kill(-proc.pgid, 'SIGTERM'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  const deadline = Date.now() + FREEZE_WAIT_MS;
  for (;;) {
    const now = paneInfo(pane.id);
    const exited = proc.mode === 'pane' ? (!now || now.dead) : (now && await foregroundPgid(now.pid) === now.pid);
    if (exited) break;
    if (Date.now() > deadline) throw new Error(`agent 在 ${FREEZE_WAIT_MS / 1000} 秒内没有退出（不强杀；迁移取消，agent 仍在原窗格）`);
    await sleep(200);
  }
  if (proc.mode === 'pane') {
    // respawn-pane 不给命令会重跑窗格原来的命令（= 又起一个 agent）：显式给 shell，与 tmux 开新窗口时取的一致
    const r = runTmux(['respawn-pane', '-t', pane.id, '-c', j.cwd, paneShell()], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`agent 已退出，但窗格换回 shell 失败：${(r.stderr || '').trim()}`);
    runTmux(['set-option', '-p', '-t', pane.id, '-u', 'remain-on-exit'], { encoding: 'utf8' });
  }
  const after = paneInfo(pane.id);
  if (after) {
    terminal.notifyPane(after, `这个对话正在迁移到 ${args.targetMachineId}（迁移 ${args.migrationId}），agent 已暂停。`);
    // 提示写在 shell 提示符之后，光标停在空行上：回滚时 waitUntilReady 认不出提示符。给空闲 shell 一个空回车让它重画提示符
    terminal.sendEnter(after.id);
  }
  journal.update(args.migrationId, { frozen: true });
  return { mode: proc.mode };
}

/**
 * ⑤ 打包（冻结之后）：重新定位对话文件、重新看仓库状态，生成带 sha256 的清单。
 * @returns {{ manifest: object[], totalBytes: number }} 清单里不含源机绝对路径（只记在本机 journal）
 */
async function pack(args) {
  const j = journal.load(args.migrationId);
  if (j?.role !== 'source' || !j.frozen) throw new Error('源端还没冻结，不能打包');
  const outDir = journal.subdir(args.migrationId, 'out');
  const conv = agents.locateConversation(j.agent, j.conversationId);
  if (conv.blockers.length) throw new Error(conv.blockers.join('；'));
  const items = [...conv.files];
  if (j.agent === 'opencode') {
    const file = path.join(outDir, 'opencode-export.json');
    const size = await agents.exportOpencode(j.conversationId, file);
    items.push({ kind: 'conversation', base: 'export', rel: 'opencode-export.json', abs: file, size, mode: 0o600 });
  }
  const repo = await gitSync.inspectRepo(j.cwd);
  const repoBlockers = gitSync.repoBlockers(repo);
  if (repoBlockers.length) throw new Error(repoBlockers.join('；'));
  items.push(...await gitSync.packRepo(repo, outDir));
  const manifest = [];
  let totalBytes = 0;
  for (const [i, f] of items.entries()) {
    const size = fs.statSync(f.abs).size;
    manifest.push({ id: `f${i}`, kind: f.kind, base: f.base || null, rel: f.rel, size, mode: f.mode || 0o644, sha256: await agents.sha256File(f.abs), abs: f.abs });
    totalBytes += size;
  }
  if (totalBytes > MAX_TOTAL_BYTES) throw new Error(`要传的数据 ${(totalBytes / 1048576).toFixed(1)}MB，超过单次上限`);
  const src = { root: repo.root, relCwd: repo.relCwd, origin: repo.origin, branch: repo.branch, head: repo.head, hasLocalChanges: repo.unpushed > 0 || repo.dirty > 0 || repo.untracked.length > 0 };
  journal.update(args.migrationId, { manifest, repo: src });
  return { manifest: manifest.map(({ abs, ...rest }) => rest), totalBytes, repo: src };
}

/** 目标机拉一块：按清单里的文件读 offset 起的一块。文件 id / offset 不对一律报错（请求来自另一台机器）。 */
function readChunk(migrationId, fileId, offset) {
  const j = journal.load(migrationId);
  const f = j?.role === 'source' && Array.isArray(j.manifest) ? j.manifest.find(x => x.id === fileId) : null;
  if (!f) throw new Error(`没有这个文件：${fileId}`);
  if (!Number.isInteger(offset) || offset < 0 || offset > f.size || offset % CHUNK_BYTES !== 0) throw new Error(`非法的 offset：${offset}`);
  const len = Math.min(CHUNK_BYTES, f.size - offset);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(f.abs, 'r');
  try { fs.readSync(fd, buf, 0, len, offset); } finally { fs.closeSync(fd); }
  return { data: buf.toString('base64'), eof: offset + len >= f.size };
}

/** 对话文件移入归档（claude / codex）；记下原路径，`hare agents unarchive <迁移id>` 可放回。 */
function archiveConversation(j, migrationId) {
  const items = (j.manifest || []).filter(f => f.kind === 'conversation' && f.base !== 'export');
  if (!items.length) return { archived: 0, dir: null };
  const dir = journal.archiveDirOf(migrationId);
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
  const mapping = items.map((f, i) => ({ from: f.abs, to: path.join('files', `${i}-${path.basename(f.abs)}`) }));
  writeFileAtomic(path.join(dir, 'manifest.json'), JSON.stringify({
    migrationId, agent: j.agent, conversationId: j.conversationId, archivedAt: Date.now(), items: mapping,
  }, null, 2));
  for (const { from, to } of mapping) {
    journal.moveArchivedFile(from, path.join(dir, to));
  }
  // 附属目录搬空后删掉空壳（claude 的 <id>/ 与 file-history/<id>/），免得官方按目录又认出它
  for (const f of items) {
    let d = path.dirname(f.abs);
    for (let k = 0; k < 4 && d.includes(j.conversationId); k++) {
      try { fs.rmdirSync(d); } catch { break; }
      d = path.dirname(d);
    }
  }
  return { archived: mapping.length, dir };
}

/**
 * ⑨ 收尾：标 migratedTo → 归档 → 关源会话。每一项单独尝试，失败的列进 pending（relay 记成 finishPending，界面可重试）。
 * @param {{ migrationId, targetMachineId, targetSessionId }} args
 * @param {{ ledger, killSession: (sessionId) => void }} ctx
 */
async function finish(args, ctx) {
  const j = journal.load(args.migrationId);
  if (j?.role !== 'source') throw new Error('本机没有这次迁移的源端记录');
  const pending = [];
  const done = j.finished || {};
  if (!done.marked) {
    try {
      ctx.ledger?.markMigrated(j.tmuxName, { machineId: args.targetMachineId, migrationId: args.migrationId }, terminal.backendOfPane(j.paneId).id);
      done.marked = true;
    } catch (e) { pending.push(`标记台账：${e.message}`); }
  }
  if (!done.archived) {
    try {
      const a = archiveConversation(j, args.migrationId);
      done.archived = true;
      done.archiveDir = a.dir;
    } catch (e) { pending.push(`归档对话文件：${e.message}`); }
  }
  if (j.agent === 'opencode' && !done.noted) {
    const pane = paneInfo(j.paneId);
    if (pane) terminal.notifyPane(pane, `OpenCode 会话 ${j.conversationId} 已迁到 ${args.targetMachineId}；本机数据库里的副本没有删除，请勿再在这里 opencode -s 它（两边会分叉）。`);
    done.noted = true;
  }
  if (!done.killed && !pending.length) {
    try {
      ctx.killSession(j.sessionId);
      done.killed = true;
    } catch (e) { pending.push(`关掉源 tmux 会话：${e.message}`); }
  }
  journal.update(args.migrationId, { finished: done });
  if (!pending.length) journal.clearStaging(args.migrationId);
  return { pending, archiveDir: done.archiveDir || null };
}

/**
 * 回滚：在原窗格用官方恢复命令把 agent 重新拉起（同一个对话，不带迁移说明）。对话已经在跑（没冻结成功）就什么都不做。
 */
async function relaunch(args, { templates = {} } = {}) {
  const j = journal.load(args.migrationId);
  if (j?.role !== 'source') return { relaunched: false, reason: '本机没有这次迁移的源端记录（规划之前就失败了）' };
  journal.clearStaging(args.migrationId);
  if (!j.freezeMode || j.freezeMode === 'not_running') return { relaunched: false, reason: '源 agent 没被冻结过' };
  const live = liveConversations(new Set([j.conversationId]));
  if (live.has(j.conversationId)) return { relaunched: true, reason: `对话已在运行（${live.get(j.conversationId)}）` };
  const panes = snapshotPanes().get(j.tmuxName) || [];
  const pane = panes.find(p => p.id === j.paneId) || panes.find(p => p.active) || panes[0];
  if (!pane) throw new Error(`源 tmux 会话 ${j.tmuxName} 已不存在，请手动在源机上恢复：${agents.resumeCommandLine(j.agent, j.conversationId, { cwd: j.cwd })}`);
  const notReady = await waitUntilReady(pane, 15_000);
  if (notReady) throw new Error(`源窗格不能送命令（${notReady}）`);
  const extraArgs = (j.launchArgs || []).map(a => a.replace(/^\{repo\}/, j.repo?.root || ''));
  const line = templates[j.agent]
    ? `cd ${agents.quoteShellArg(j.cwd)} && ${templates[j.agent].split('{id}').join(j.conversationId)}`
    : agents.resumeCommandLine(j.agent, j.conversationId, { cwd: j.cwd, extraArgs });
  const failed = sendLine(pane.id, line);
  if (failed) throw new Error(failed);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && shellIsForeground(pane)) await sleep(200);
  journal.update(args.migrationId, { relaunched: true });
  return { relaunched: true, command: line };
}

module.exports = {
  prepare, freeze, pack, readChunk, finish, relaunch, archiveConversation, CHUNK_BYTES, MAX_TOTAL_BYTES,
  // tmux 后端（lib/terminal/tmux-backend.mts）包的就是这两个
  tmuxPaneProcess, writeTty,
};
