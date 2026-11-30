// lib/transcript-cwds.js
// claude 对话记录（~/.claude/projects/<目录>/<对话 ID>.jsonl）尾部出现过的工作目录，从新到旧。
//
// 为什么要它（2026-11-29 上线后真机核对）：会话行的 git 标记最初只看启动目录，而本机 34 个会话全是在主目录里
// 启动、再 cd 进各个项目干活的，结果一个标记都没有。claude 的每条记录都带当时的 cwd，会跟着会话 cd / 进工作树变，
// 所以「这个会话现在在哪个仓库」要从记录尾部找（lib/ws-client.js 的 _refreshGitInfo，docs/git-worktree-display.md）。
//
// 开销：只读尾部 256KB（对话文件能到几十 MB）；按文件的 mtime + 大小缓存结果，文件没变只 stat 一次、不重读。
// 一律异步读，不卡 daemon 的事件循环。只在全量扫描时调用，2.5 秒的状态轮询不碰文件。
const fs = require('node:fs');
const path = require('node:path');

const TAIL_BYTES = 256 * 1024;
const MAX_CWDS = 8;        // 候选目录上限：每个候选最多起一次 git，不能让一个到处 cd 的会话拖出一长串
const MAX_ENTRIES = 512;   // 缓存条目上限，满了丢最早的

// file → { mtimeMs, size, cwds }
const cache = new Map();

/**
 * 从记录尾部的文本里取出不重复的 cwd，最新的在前。
 * @param {string} text
 * @param {boolean} startsMidLine 文本是从文件中间截的：第一行是半截（还可能从一个多字节字符中间开始），丢掉
 */
function cwdsFromTail(text, startsMidLine) {
  const lines = text.split('\n');
  if (startsMidLine) lines.shift();
  const cwds = [];
  for (let i = lines.length - 1; i >= 0 && cwds.length < MAX_CWDS; i--) {
    if (!lines[i].includes('"cwd"')) continue;
    let record;
    // 整行按 JSON 解（路径里的引号、反斜杠、\uXXXX 由它还原）；最后一行可能正在写、只有半截，解不出就跳过
    try { record = JSON.parse(lines[i]); } catch { continue; }
    const cwd = record?.cwd;
    if (typeof cwd === 'string' && path.isAbsolute(cwd) && !cwds.includes(cwd)) cwds.push(cwd);
  }
  return cwds;
}

/**
 * 这个对话最近用过的工作目录，最新的在前、不重复、最多 8 个。
 * 尾部 256KB 里没有带 cwd 的完整记录（比如最后一条记录本身就超过 256KB）、或文件读不了（对话刚被清理）时为空数组。
 * @param {string} file 对话记录的绝对路径
 * @returns {Promise<readonly string[]>}
 */
async function recentCwds(file) {
  let handle;
  try {
    const st = await fs.promises.stat(file);
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.cwds;
    const length = Math.min(st.size, TAIL_BYTES);
    handle = await fs.promises.open(file, 'r');
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(length), 0, length, st.size - length);
    const cwds = Object.freeze(cwdsFromTail(buffer.toString('utf8', 0, bytesRead), st.size > length));
    if (!cache.has(file) && cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
    cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, cwds });
    return cwds;
  } catch {
    return [];
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

module.exports = { recentCwds, TAIL_BYTES, MAX_CWDS };
