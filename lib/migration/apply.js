// lib/migration/apply.js
// 迁移的目标机一侧 ⑥落地、⑦启动、⑧验证，以及回滚（docs/agent-tasks.md 5.2、5.7 节）。
//
// 落地：代码（git-sync.applyRepo：新开 worktree，不碰已有工作区）→ 对话文件放到正式位置（claude 放进目标 cwd 的编码项目目录、
// codex 按原相对路径放进 $CODEX_HOME、opencode 在目标 cwd 里 `opencode import`）。每建一样先记 journal。
// 启动：新建 tmux 会话（沿用源会话名，撞名加 -m），等 shell 画出提示符后送一行官方恢复命令，首轮 prompt 是迁移说明。
// 验证：本机 hook 事件里出现「这个会话、这个对话 ID 的 UserPromptSubmit，之后 Stop」= 接回的是同一段对话且答完了迁移说明那一轮。
// 回滚：只删 journal 里记下的 —— 新 tmux 会话、放进去的对话文件、导入的 opencode 会话、新 worktree / 分支 / clone 目录、暂存。
const fs = require('node:fs');
const path = require('node:path');
const agents = require('./agents');
const gitSync = require('./git-sync');
const journal = require('./journal');
const { run } = require('./proc');
// 终端后端分派（docs/terminal-backends.md）：新会话建在配置选的后端里（tmux / zmx），回滚按 journal 记下的后端删
const terminal = require('../terminal/index.mts');
const { tmuxNameToSessionId } = require('../messaging/protocol');
const { snapshotPanes, waitUntilReady, sendLine, shellIsForeground } = require('../agent-restore');

const START_WAIT_MS = 10_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** ⑥ 落地：用冻结时的源仓库快照和目标仓库此刻的状态重新判断能否复用。 */
async function apply(args, workspaceRoots) {
  const j = journal.load(args.migrationId);
  if (j?.role !== 'target' || !Array.isArray(j.received)) throw new Error('本机还没收齐这次迁移的文件');
  const inDir = path.join(journal.dirOf(args.migrationId), 'in');
  const fileOf = (f) => path.join(inDir, f.id);
  const byKind = (k) => j.received.filter(f => f.kind === k);
  const src = args.repo;
  const probe = await gitSync.probeTarget({ ...src, sourceRoot: src.root, short: args.short, workspaceRoots });
  if (probe.blockers.length) throw new Error(probe.blockers.join('；'));
  journal.update(args.migrationId, { srcRepo: src });
  const git = await gitSync.applyRepo({
    probe, src,
    files: {
      bundle: byKind('bundle')[0] ? fileOf(byKind('bundle')[0]) : null,
      patch: byKind('patch')[0] ? fileOf(byKind('patch')[0]) : null,
      untracked: byKind('untracked').map(f => ({ rel: f.rel, file: fileOf(f), mode: f.mode })),
    },
    record: (patch) => journal.update(args.migrationId, patch),
  });
  journal.update(args.migrationId, { targetCwd: git.targetCwd, workdir: git.worktree || git.repo });

  const placed = [];
  const conv = byKind('conversation');
  if (j.agent === 'opencode') {
    const exp = conv.find(f => f.base === 'export');
    if (!exp) throw new Error('清单里没有 opencode 导出文件');
    journal.update(args.migrationId, { opencodeImported: j.conversationId });
    await agents.importOpencode(fileOf(exp), git.targetCwd);
  } else {
    for (const f of conv) {
      const dest = agents.placementOf(j.agent, f, git.targetCwd);
      if (fs.existsSync(dest)) {
        if (await agents.sha256File(dest) === f.sha256) continue;
        throw new Error(`目标机已有不同内容的 ${dest}（两边已经分叉）`);
      }
      // codex 会把 .jsonl.zst 就地解压成 .jsonl（实测）：两种名字都记下，回滚时都删
      placed.push(dest, ...(dest.endsWith('.jsonl.zst') ? [dest.slice(0, -4)] : []));
      journal.update(args.migrationId, { placed });
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(fileOf(f), dest);
      fs.chmodSync(dest, f.mode || 0o600);
    }
  }
  return {
    targetCwd: git.targetCwd, worktree: git.worktree, branch: git.branch, repo: git.repo, warnings: git.warnings,
    git: { mode: probe.mode, targetRepo: git.repo, branch: git.branch || src.branch, head: src.head, worktree: git.worktree },
  };
}

/** 两种后端里有没有叫这个名字的会话（会话名在两边之间也不能重）。 */
function hasSession(name) {
  return terminal.hasSession(name);
}

/** 沿用源会话名，撞名加 -m / -m2 …（tmux 会把 . : 换掉，这里的名字来自源机 tmux，本来就合法）。 */
function freeSessionName(desired) {
  if (!hasSession(desired)) return desired;
  for (let i = 1; i < 100; i++) {
    const cand = `${desired}-m${i === 1 ? '' : i}`;
    if (!hasSession(cand)) return cand;
  }
  throw new Error(`找不到可用的 tmux 会话名：${desired}`);
}

/** 迁移说明（设计 5.4）：迁移后的第一轮 prompt。一行，免得换行在 shell 里变成续行提示。 */
function migrationNote({ sourceMachineId, sourceCwd, targetMachineId, targetCwd, worktree, branch, sourceRoot, targetRoot }) {
  const where = worktree ? `新 worktree，分支 ${branch}` : '目标机上已有的仓库';
  const map = sourceRoot && targetRoot && sourceRoot !== targetRoot
    ? `之前对话里出现的 ${sourceRoot}/… 现在对应 ${targetRoot}/…。` : '';
  return `这个对话刚从 ${sourceMachineId}:${sourceCwd} 迁移到 ${targetMachineId}:${targetCwd}（${where}）。${map}`
    + '这台机器的环境（conda / node / GPU / 已登录的服务）可能与原机器不同。先确认一下当前目录与 git 状态，然后回复「已就绪」，不要开始新工作。';
}

/**
 * ⑦ 启动 + ⑧ 验证。
 * @param {{ migrationId, sessionName, sourceMachineId, sourceCwd, targetMachineId, launchArgs?: string[], verifyTimeoutMs }} args
 * @param {{ waitHook: (pred, ms) => { promise, cancel } }} ctx
 */
async function start(args, ctx) {
  const j = journal.load(args.migrationId);
  if (j?.role !== 'target' || !j.targetCwd) throw new Error('本机还没落地这次迁移');
  const name = freeSessionName(args.sessionName);
  const made = terminal.createShellSession(name, { cwd: j.targetCwd });
  if (!made.ok) throw new Error(`建 ${made.backend} 会话失败：${made.error}`);
  journal.update(args.migrationId, { tmuxSession: name, backend: made.backend });
  const pane = (snapshotPanes().get(name) || [])[0];
  if (!pane) throw new Error(`新会话 ${name} 没有窗格`);
  const notReady = await waitUntilReady(pane, 15_000);
  if (notReady) throw new Error(`新会话的 shell 没就绪（${notReady}）`);

  const root = j.workdir || j.targetCwd;
  const extraArgs = (args.launchArgs || []).map(a => a.replace(/^\{repo\}/, root));
  const prompt = migrationNote({
    sourceMachineId: args.sourceMachineId, sourceCwd: args.sourceCwd, targetMachineId: args.targetMachineId,
    targetCwd: j.targetCwd, worktree: j.worktree, branch: j.branch, sourceRoot: j.srcRepo?.root, targetRoot: root,
  });
  const line = agents.resumeCommandLine(j.agent, j.conversationId, { cwd: j.targetCwd, prompt, extraArgs });
  let sawPrompt = false;
  const wait = ctx.waitHook((evt) => {
    if (evt.tmuxSession !== name || evt.sessionId !== j.conversationId) return false;
    if (evt.hookEvent === 'UserPromptSubmit') sawPrompt = true;
    return sawPrompt && evt.hookEvent === 'Stop';
  }, args.verifyTimeoutMs);
  try {
    const failed = sendLine(pane.id, line);
    if (failed) throw new Error(failed);
    ctx.notify?.(args.migrationId, { phase: 'verifying', tmuxSession: name });
    // agent 起来（shell 让出前台）之后，shell 连续两次（1 秒）都在前台 = agent 退出了，不必等满验证超时。
    // 连续两次：opencode 是 `run … && opencode -s …` 两段，两段之间 shell 会短暂回到前台
    const startedBy = Date.now() + START_WAIT_MS;
    let started = false;
    let fgCount = 0;
    const watch = (async () => {
      for (;;) {
        await sleep(500);
        if (wait.settled()) return;
        const fg = shellIsForeground(pane);
        fgCount = fg ? fgCount + 1 : 0;
        if (!fg) started = true;
        else if (started && fgCount >= 2) throw new Error('agent 启动后退出了（看目标机新会话里的输出）');
        else if (!started && Date.now() > startedBy) throw new Error(`送出恢复命令后 ${START_WAIT_MS / 1000} 秒内 agent 没有起来`);
      }
    })();
    await Promise.race([wait.promise, watch]);
  } finally {
    wait.cancel();
  }
  return { tmuxSession: name, sessionId: tmuxNameToSessionId(name), targetCwd: j.targetCwd, command: line };
}

/** 回滚目标机：只删 journal 里记下的。返回 { cleaned, left }。 */
async function rollback(args) {
  const j = journal.load(args.migrationId);
  if (!j || j.role !== 'target') return { cleaned: true, left: [] };
  const left = [];
  // 旧版本 journal 没有 backend 字段：那时只有 tmux
  const backend = j.backend === 'zmx' ? terminal.zmx : terminal.tmux;
  if (j.tmuxSession && backend.hasSession(j.tmuxSession)) {
    const r = backend.killSession(j.tmuxSession);
    if (!r.ok) left.push(`${backend.id} 会话 ${j.tmuxSession}：${r.error}`);
  }
  for (const f of j.placed || []) {
    try { fs.rmSync(f, { force: true }); } catch (e) { left.push(`${f}：${e.message}`); }
  }
  if (j.opencodeImported) {
    const r = await run('opencode', ['session', 'delete', j.opencodeImported], { cwd: j.targetCwd && fs.existsSync(j.targetCwd) ? j.targetCwd : undefined, timeout: 60_000, env: { ...process.env, OPENCODE_DISABLE_AUTOUPDATE: '1' } });
    if (r.code !== 0 && (await agents.existingOnTarget('opencode', j.opencodeImported)).exists) left.push(`opencode 会话 ${j.opencodeImported} 没删掉`);
  }
  left.push(...await gitSync.rollbackRepo(j));
  journal.clearStaging(args.migrationId);
  journal.update(args.migrationId, { rolledBack: left.length === 0, left });
  return { cleaned: left.length === 0, left };
}

module.exports = { apply, start, rollback, migrationNote, freeSessionName };
