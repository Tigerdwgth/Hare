// lib/migration/cli.js
// `hare agents migrate …` / `agents unarchive`：agent 对话跨机迁移的命令行入口（docs/machine-load-and-migration.md 第 5 节）。
// 与 MCP 工具 hare_migrate 同一组本机 socket 方法（migrate），判权、租约、编排全在 relay；这里只解析参数、轮询、打印。
// 调用方身份 = 运行命令的 zmx 会话的主人（与 `hare msg` / `task` 相同），只能迁自己的会话，目标必须是自己的机器。
const fs = require('node:fs');
const path = require('node:path');
const { request } = require('../messaging/client');
const P = require('../messaging/protocol');
const { parseArgs } = require('../messaging/cli');
const journal = require('./journal');
const { writeFileAtomic } = require('../atomic-file');

const USAGE = `用法: hare agents migrate <机器/会话 | 本机会话名> [--to <机器>] [--dry-run] [--json]
       hare agents migrate status [<迁移id>] [--json]
       hare agents migrate retry <迁移id>
       hare agents migrate cancel <迁移id>
       hare agents unarchive <迁移id>

  migrate   把一个空闲的 agent 对话（claude / codex / opencode）连同未推送提交、未提交改动、未跟踪文件搬到另一台机器，
            在目标机新开 worktree（分支 hare/migrate/<对话ID前8位>）里用官方恢复命令接着跑；源对话文件移入
            ~/.hare/migrated/<迁移id>/ 归档 30 天，源 zmx 会话关掉。不给 --to 时用推荐第一的机器。
            先打印计划；--dry-run 只看计划不执行。任何失败都回滚到「两边都不跑」或源机恢复原样。
  status    列出我的迁移（给 id 时等它的状态变化，最多 50 秒）
  retry     失败的迁移重试回滚；收尾没完成的重试收尾
  cancel    取消还没执行的迁移（规划中 / 待确认）
  unarchive 本机操作：把归档的对话文件放回原位（不经 relay；放回之前先确认目标机上那份不再使用，否则两边会分叉）
`;

const STATE_TEXT = {
  planning: '规划中', planned: '待确认', blocked: '不能迁移', canceled: '已取消', freezing: '冻结源 agent', copying: '传输',
  starting: '启动', verifying: '验证', finishing: '收尾', done: '已完成', rolling_back: '回滚中', rolled_back: '已回滚', failed: '失败',
};
const TERMINAL = new Set(['blocked', 'canceled', 'done', 'rolled_back', 'failed']);
const mb = (n) => `${((n || 0) / 1048576).toFixed(1)}MB`;

function renderPlan(m) {
  const p = m.plan || {};
  const lines = [`迁移 ${m.id}：${m.source.machineId}/${m.source.sessionId} → ${m.target.machineId}（${m.agent} 对话 ${m.conversationId}）`];
  if (p.sourceCwd) lines.push(`  源目录   ${p.sourceCwd}`);
  if (p.targetCwd) lines.push(`  目标目录 ${p.targetCwd}`);
  if (p.git) {
    const g = p.git;
    lines.push(`  代码     ${g.mode === 'reuse' ? '直接用目标机已有仓库' : g.mode === 'clone' ? `clone 后新开 worktree（分支 ${g.branch}）` : `新开 worktree（分支 ${g.branch}）`}；`
      + `未推送提交 ${g.unpushed}、未提交改动 ${g.dirty} 个文件、未跟踪文件 ${g.untracked} 个（${mb(g.untrackedBytes)}）`);
    for (const s of g.skipped || []) lines.push(`    不带：${s.path}（${s.reason}）`);
  }
  lines.push(`  要传     ${(p.files || []).length} 个文件，共 ${mb(p.totalBytes)}`);
  for (const f of (p.files || []).slice(0, 20)) lines.push(`    ${f.kind.padEnd(12)} ${String(f.size).padStart(10)}  ${f.path}`);
  if ((p.files || []).length > 20) lines.push(`    …还有 ${p.files.length - 20} 个`);
  if (p.resumeCommand) lines.push(`  恢复命令 ${p.resumeCommand}`);
  for (const w of p.warnings || []) lines.push(`  注意：${w}`);
  for (const b of p.blockers || []) lines.push(`  不能迁：${b}`);
  return lines.join('\n');
}

function renderResult(m) {
  const head = `${m.id} ${STATE_TEXT[m.state] || m.state}`;
  if (m.state === 'done') {
    return `${head}：对话已在 ${m.target.machineId}/${m.target.sessionId} 接着跑${m.finishPending?.length ? `；收尾未完成：${m.finishPending.join('；')}（hare agents migrate retry ${m.id}）` : ''}`;
  }
  if (m.state === 'rolled_back' || m.state === 'failed') {
    const rb = m.rollback || {};
    return `${head}：「${m.error?.step || '?'}」失败：${m.error?.message || ''}\n  目标机已清理：${rb.targetCleaned ? '是' : '否'}；源会话已恢复：${rb.sourceRelaunched ? '是' : '否'}`
      + `${rb.manual ? `\n  手工处理：${rb.manual}` : ''}${m.state === 'failed' ? `\n  修好后重试：hare agents migrate retry ${m.id}` : ''}`;
  }
  return `${head}${m.error ? `：${m.error.message}` : ''}`;
}

const progressText = (m) => (m.state === 'copying' && m.progress?.totalBytes ? ` ${Math.floor((m.progress.bytes / m.progress.totalBytes) * 100)}%` : '');

/** 等迁移离开 state（每次最多 50 秒，循环），直到终态或 until 返回真。 */
async function waitFor(send, m, until, onChange) {
  let cur = m;
  while (!TERMINAL.has(cur.state) && !until(cur)) {
    const r = await send('migrate', { action: 'wait', id: cur.id, state: cur.state, timeout: P.LIMITS.waitMcp.max }, { timeoutMs: (P.LIMITS.waitMcp.max + 20) * 1000 });
    if (!r.migration) throw new P.MessagingError('not_found', `迁移 ${cur.id} 不见了`);
    if (r.migration.state !== cur.state || progressText(r.migration) !== progressText(cur)) onChange(r.migration);
    cur = r.migration;
  }
  return cur;
}

const VALUE_FLAGS = new Set(['to']);
const KNOWN_FLAGS = new Set(['to', 'dry-run', 'json', 'help', 'h']);
const SUBCOMMANDS = new Set(['status', 'retry', 'cancel']);

/** 迁移会冻结 agent、归档对话、关会话：选项或参数不对就在发出任何请求之前拒绝。 */
function parse(sub, argv) {
  const parsed = parseArgs(argv, VALUE_FLAGS, KNOWN_FLAGS);
  const { opts, positional } = parsed;
  const action = sub === 'unarchive' ? sub : SUBCOMMANDS.has(positional[0]) ? positional[0] : null;
  const wrong = action && ['to', 'dry-run'].find(name => opts[name] !== undefined);
  if (wrong) throw new P.MessagingError('bad_request', `${action} 没有选项 --${wrong}`);
  const max = SUBCOMMANDS.has(action) ? 2 : 1;
  if (positional.length > max) throw new P.MessagingError('bad_request', `多余的参数：${positional.slice(max).join(' ')}`);
  return parsed;
}

async function migrate(positional, opts, io) {
  const out = (s) => { if (!opts.json) io.stdout.write(`${s}\n`); };
  const send = io.request || request;
  const [sub, arg] = positional;
  if (sub === 'status') {
    if (!arg) {
      const r = await send('migrate', { action: 'list' });
      if (opts.json) io.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      else out(r.migrations.length ? r.migrations.map(m => `${m.id}  ${(STATE_TEXT[m.state] || m.state).padEnd(6)}  ${m.source.machineId}/${m.source.sessionId} → ${m.target.machineId}${m.target.sessionId ? `/${m.target.sessionId}` : ''}`).join('\n') : '（没有迁移记录）');
      return 0;
    }
    const r = await send('migrate', { action: 'wait', id: arg, timeout: P.LIMITS.waitMcp.max }, { timeoutMs: (P.LIMITS.waitMcp.max + 20) * 1000 });
    if (opts.json) io.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    else out(`${renderPlan(r.migration)}\n${renderResult(r.migration)}`);
    return 0;
  }
  if (sub === 'retry' || sub === 'cancel') {
    if (!arg) throw new P.MessagingError('bad_request', `${sub} 需要迁移 id`);
    let { migration: m } = await send('migrate', { action: sub, id: arg });
    if (sub === 'retry') m = await waitFor(send, m, () => false, (x) => out(`… ${STATE_TEXT[x.state] || x.state}${progressText(x)}`));
    if (opts.json) io.stdout.write(`${JSON.stringify({ migration: m }, null, 2)}\n`);
    else out(renderResult(m));
    return m.state === 'done' || m.state === 'rolled_back' || m.state === 'canceled' ? 0 : 1;
  }
  if (!sub) throw new P.MessagingError('bad_request', '缺少要迁移的会话');
  let { migration: m } = await send('migrate', { action: 'plan', session: sub, to: opts.to, timeout: P.LIMITS.waitMcp.max },
    { timeoutMs: (P.LIMITS.waitMcp.max + 20) * 1000 });
  m = await waitFor(send, m, (x) => x.state !== 'planning', () => {});
  out(renderPlan(m));
  if (m.state !== 'planned') {
    if (opts.json) io.stdout.write(`${JSON.stringify({ migration: m }, null, 2)}\n`);
    else out(renderResult(m));
    return 1;
  }
  if (opts['dry-run']) {
    ({ migration: m } = await send('migrate', { action: 'cancel', id: m.id }));
    if (opts.json) io.stdout.write(`${JSON.stringify({ migration: m, dryRun: true }, null, 2)}\n`);
    else out('（--dry-run：只看计划，已取消）');
    return 0;
  }
  ({ migration: m } = await send('migrate', { action: 'confirm', id: m.id }));
  out(`… ${STATE_TEXT[m.state]}`);
  m = await waitFor(send, m, () => false, (x) => out(`… ${STATE_TEXT[x.state] || x.state}${progressText(x)}`));
  if (opts.json) io.stdout.write(`${JSON.stringify({ migration: m }, null, 2)}\n`);
  else out(renderResult(m));
  return m.state === 'done' ? 0 : 1;
}

/** 本机：把归档的对话文件放回原位（原路径已有文件时拒绝，不覆盖）。 */
function unarchive(id, io) {
  const dir = journal.archiveDirOf(id);
  const file = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (manifest.version === undefined) {
    // Old archives written after a retry may list only the last batch of moved files.
    const source = journal.load(id);
    if (source?.role === 'source' && Array.isArray(source.manifest)) manifest.items = journal.archiveMapping(source.manifest);
    manifest.version = 2;
    writeFileAtomic(file, JSON.stringify(manifest, null, 2));
  }
  for (const it of manifest.items) {
    fs.mkdirSync(path.dirname(it.from), { recursive: true });
    journal.moveArchivedFile(path.join(dir, it.to), it.from);
  }
  // An incomplete manifest from an older version can leave extra transcripts here.
  // Removing only an empty directory preserves them and reports the conflict.
  const files = path.join(dir, 'files');
  if (fs.existsSync(files)) fs.rmdirSync(files);
  fs.unlinkSync(file);
  fs.rmdirSync(dir);
  io.stdout.write(`已放回 ${manifest.items.length} 个文件（${manifest.agent} 对话 ${manifest.conversationId}）。注意：台账里的 migratedTo 标记要等这个会话重新答一轮才会被新绑定覆盖。\n`);
  return 0;
}

/** @returns {Promise<number>} 退出码 */
async function run(sub, argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  let opts = {};
  try {
    opts = { json: argv.includes('--json') };
    const parsed = parse(sub, argv);
    opts = parsed.opts;
    if (opts.help || opts.h) { stdout.write(USAGE); return 0; }
    if (sub === 'unarchive') {
      if (!parsed.positional[0]) throw new P.MessagingError('bad_request', 'unarchive 需要迁移 id');
      return unarchive(parsed.positional[0], { stdout });
    }
    return await migrate(parsed.positional, opts, { stdout, request: io.request });
  } catch (e) {
    const err = e instanceof P.MessagingError ? e : new P.MessagingError('internal', e.message);
    if (opts.json) stdout.write(`${JSON.stringify({ error: err.toJSON() }, null, 2)}\n`);
    else stderr.write(`错误[${err.code}]: ${err.message}${err.hint ? `\n提示: ${err.hint}` : ''}\n`);
    return 1;
  }
}

module.exports = { run, USAGE, renderPlan, renderResult };
