// lib/migration/probe.js
// 迁移的目标机一侧 ②探测（docs/agent-tasks.md 5.2、5.4 节）：只读，不 fetch、不 clone、不写任何东西（除本次迁移的 journal）。
//   agent CLI 版本（低于源机 → blocker，大版本不同 → warning）、登录态（官方命令）、Hare 状态 hooks（没装 → blocker）
//   与消息 MCP（没装 → warning）、磁盘余量、目标机上是否已有这段对话（有且内容不同 → blocker：两边已经分叉）、
//   仓库怎么落地（git-sync.probeTarget）、Claude 项目目录名会不会超长。
const fs = require('node:fs');
const os = require('node:os');
const agents = require('./agents');
const gitSync = require('./git-sync');
const journal = require('./journal');
// 与 relay 推荐目标机用同一个版本比较（纯函数；packages/server/placement.js 随 npm 包一起发布）
const { compareVersions } = require('../version-compare');

const MIN_FREE_BYTES = 2 * 1024 ** 3;

async function freeBytes(dir) {
  try {
    const st = await fs.promises.statfs(dir);
    return st.bavail * st.bsize;
  } catch { return null; }
}

/**
 * @param {{ migrationId, agent, conversationId, short, sourceVersion, transcriptSha, totalBytes,
 *           repo: { root, relCwd, origin, branch, head, hasLocalChanges } }} args
 * @param {{ workspaceRoots: string[] }} ctx
 */
async function probe(args, ctx) {
  const blockers = [];
  const warnings = [];
  const version = await agents.versionOf(args.agent);
  if (!version) blockers.push(`目标机没装 ${args.agent}（或 ${args.agent} --version 读不出版本）`);
  else if (args.sourceVersion) {
    if (compareVersions(version, args.sourceVersion) < 0) blockers.push(`目标机 ${args.agent} ${version} 低于源机的 ${args.sourceVersion}（新版写的对话旧版不一定读得懂）`);
    else if (version.split('.')[0] !== args.sourceVersion.split('.')[0]) warnings.push(`${args.agent} 大版本不同：源 ${args.sourceVersion}，目标 ${version}`);
  }
  if (version) {
    const login = await agents.loginState(args.agent);
    if (login.state === 'logged_out') blockers.push(`目标机 ${login.detail}，先在目标机上登录（凭据不随迁移搬）`);
    else if (login.state === 'unknown' && login.detail) warnings.push(login.detail);
  }
  const integ = agents.integrationState(args.agent);
  if (!integ.hooks) blockers.push(`目标机没给 ${args.agent} 装 Hare 状态上报（hare --install-status-hooks），迁过去看不到状态、也无法验证`);
  if (!integ.mcp) warnings.push(`目标机没给 ${args.agent} 注册 Hare 消息工具（hare --install-messaging），迁过去的 agent 用不了 hare_* 工具`);

  const existing = await agents.existingOnTarget(args.agent, args.conversationId);
  if (existing.exists) {
    const same = existing.sha256 && args.transcriptSha && existing.sha256 === args.transcriptSha;
    if (args.agent === 'opencode' || !same) blockers.push('目标机上已经有这段对话且内容不同（两边已经分叉），先人工处理');
    else blockers.push(`目标机上已经有一份相同的对话记录（${existing.paths[0]}），先删掉它再迁（官方只在恰好一处有这个 ID 时才恢复）`);
  }

  const roots = (ctx.workspaceRoots || []).filter(Boolean);
  const git = await gitSync.probeTarget({
    origin: args.repo.origin, sourceRoot: args.repo.root, relCwd: args.repo.relCwd, branch: args.repo.branch,
    head: args.repo.head, hasLocalChanges: args.repo.hasLocalChanges, workspaceRoots: roots.length ? roots : [os.homedir()],
    short: args.short,
  });
  blockers.push(...git.blockers);
  warnings.push(...git.warnings);
  if (git.targetCwd && args.agent === 'claude' && !agents.encodeClaudeProject(git.targetCwd)) {
    blockers.push(`目标目录太长（Claude 项目目录名超过 200 字符会被截断加哈希，算法未公开）：${git.targetCwd}`);
  }
  const free = await freeBytes(roots.find(r => fs.existsSync(r)) || os.homedir());
  if (free != null && free < MIN_FREE_BYTES + (args.totalBytes || 0)) {
    blockers.push(`目标机磁盘可用 ${(free / 1024 ** 3).toFixed(1)}GB，不足（至少 2GB + 本次 ${((args.totalBytes || 0) / 1048576).toFixed(1)}MB）`);
  }
  journal.update(args.migrationId, { role: 'target', agent: args.agent, conversationId: args.conversationId, probe: git, srcRepo: args.repo });
  return {
    blockers, warnings, agentVersion: version,
    git: git.mode ? { mode: git.mode, how: git.how, targetRepo: git.repo, worktree: git.worktree || null, branch: git.branchName || null, targetCwd: git.targetCwd } : null,
    targetCwd: git.targetCwd || null,
  };
}

module.exports = { probe };
