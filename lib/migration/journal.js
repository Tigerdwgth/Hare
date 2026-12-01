// lib/migration/journal.js
// 每次迁移在本机的工作目录与日志：<HARE_HOME>/migrations/<迁移id>/
//   journal.json  这台机器在这次迁移里做过什么（源：会话 / 窗格 / 冻结方式 / 打包清单；目标：探测结果 /
//                 新建的 worktree、分支、clone 目录、放进去的对话文件、新 tmux 会话）。每做一步先落盘再动手，
//                 relay 重启或本机 daemon 重启之后，回滚只按这里记下的删 —— 只删本次新建的，不碰别的。
//   out/          源机打包产物（bundle、补丁、opencode 导出）
//   in/           目标机收到的文件（全部校验 sha256 通过后才落到正式位置）
// 归档：<HARE_HOME>/migrated/<迁移id>/（源机迁走的对话文件，保留 30 天，第 11 节已拍板第 4 条）。
const fs = require('node:fs');
const path = require('node:path');
const { getBaseDir } = require('../paths');
const { writeFileAtomic } = require('../atomic-file');

const ID_RE = /^mg-[a-z0-9]{6,32}$/;
const ARCHIVE_KEEP_MS = 30 * 24 * 3600_000;

function checkId(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error(`非法的迁移 id：${id}`);
  return id;
}

const migrationsDir = () => path.join(getBaseDir(), 'migrations');
const archiveRoot = () => path.join(getBaseDir(), 'migrated');
const dirOf = (id) => path.join(migrationsDir(), checkId(id));
const archiveDirOf = (id) => path.join(archiveRoot(), checkId(id));

function load(id) {
  try { return JSON.parse(fs.readFileSync(path.join(dirOf(id), 'journal.json'), 'utf8')); } catch { return null; }
}

/** 合并写入（原子写，0600：里面有路径与对话 ID）。返回合并后的内容。 */
function update(id, patch) {
  const next = { ...(load(id) || { id, createdAt: Date.now() }), ...patch, updatedAt: Date.now() };
  fs.mkdirSync(dirOf(id), { recursive: true, mode: 0o700 });
  writeFileAtomic(path.join(dirOf(id), 'journal.json'), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}

function subdir(id, name) {
  const d = path.join(dirOf(id), name);
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

// Hard-link before unlinking so a concurrent writer's destination is never replaced.
// Both names can point to the same inode after interruption between the two operations.
function moveArchivedFile(from, to) {
  const source = fs.lstatSync(from, { bigint: true, throwIfNoEntry: false });
  if (!source) {
    if (fs.lstatSync(to).isFile()) return;
    throw new Error(`归档映射的目标不是文件：${to}`);
  }
  try {
    fs.linkSync(from, to);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const dest = fs.lstatSync(to, { bigint: true });
    if (source.dev !== dest.dev || source.ino !== dest.ino) throw new Error(`目标路径已有文件，不覆盖：${to}`);
  }
  fs.unlinkSync(from);
}

function archiveMapping(manifest) {
  return manifest.filter(file => file.kind === 'conversation' && file.base !== 'export')
    .map(({ abs }, index) => ({ from: abs, to: path.join('files', `${index}-${path.basename(abs)}`) }));
}

/** 删掉暂存的 out/ in/（journal 留着，排障用；随归档清理一起过期）。 */
function clearStaging(id) {
  for (const name of ['out', 'in']) fs.rmSync(path.join(dirOf(id), name), { recursive: true, force: true });
}

/** 超过 30 天的归档与迁移工作目录删掉（daemon 启动时与每天跑一次）。返回删掉的 id。 */
function purgeOld({ now = Date.now(), keepMs = ARCHIVE_KEEP_MS } = {}) {
  const removed = [];
  for (const root of [archiveRoot(), migrationsDir()]) {
    let names = [];
    try { names = fs.readdirSync(root); } catch { continue; }
    for (const name of names) {
      if (!ID_RE.test(name)) continue;
      const dir = path.join(root, name);
      let at = 0;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, root === archiveRoot() ? 'manifest.json' : 'journal.json'), 'utf8'));
        at = meta.archivedAt || meta.updatedAt || meta.createdAt || 0;
      } catch { at = fs.statSync(dir).mtimeMs; }
      if (now - at > keepMs) { fs.rmSync(dir, { recursive: true, force: true }); removed.push(name); }
    }
  }
  return removed;
}

module.exports = { checkId, load, update, subdir, dirOf, archiveDirOf, archiveRoot, clearStaging, purgeOld, moveArchivedFile, archiveMapping, ID_RE, ARCHIVE_KEEP_MS };
