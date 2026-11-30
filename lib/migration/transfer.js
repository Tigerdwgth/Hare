// lib/migration/transfer.js
// 文件传输（docs/agent-tasks.md 5.2 节 ⑤）：经已有的机器 WebSocket、由 relay 只转发不落盘。
// 目标机拉取：每个文件按 256KB 一块发 migrate_pull{fileId, offset}，同时最多 WINDOW 块在路上（流控 = 拉的节奏），
// 源机回 migrate_chunk{data(base64), eof}。块按 offset 定位写入暂存文件，整个文件到齐后校验大小与 sha256，
// 全部通过才算收完（之后 apply 才把它们放到正式位置）。任何一块超时 / 出错 / 连接断开 → 整个 receive 失败。
const fs = require('node:fs');
const path = require('node:path');
const journal = require('./journal');
const { sha256File } = require('./agents');
const { CHUNK_BYTES } = require('./prepare');

const WINDOW = 8;
const IDLE_TIMEOUT_MS = 60_000;
const PROGRESS_EVERY_MS = 500;

/** @param {{ send: (msg: object) => boolean }} deps */
function createReceiver({ send }) {
  const active = new Map();   // migrationId → { onChunk, abort }

  function receiveFile(migrationId, f, file, onBytes) {
    const fd = fs.openSync(file, 'w', 0o600);
    const offsets = [];
    for (let off = 0; off < f.size; off += CHUNK_BYTES) offsets.push(off);
    return new Promise((resolve, reject) => {
      let next = 0;
      let got = 0;
      let timer = null;
      const inflight = new Set();
      const done = (err) => {
        clearTimeout(timer);
        active.delete(migrationId);
        try { fs.closeSync(fd); } catch { /* 已关 */ }
        if (err) reject(err); else resolve();
      };
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => done(new Error(`传输 ${f.rel} 时 ${IDLE_TIMEOUT_MS / 1000} 秒没有收到数据`)), IDLE_TIMEOUT_MS);
        timer.unref?.();
      };
      const pump = () => {
        while (inflight.size < WINDOW && next < offsets.length) {
          const offset = offsets[next++];
          inflight.add(offset);
          if (!send({ type: 'migrate_pull', migrationId, fileId: f.id, offset })) return done(new Error('与 relay 的连接断开了'));
        }
      };
      active.set(migrationId, {
        abort: done,
        onChunk(msg) {
          if (msg.fileId !== f.id || !inflight.has(msg.offset)) return;
          if (msg.error) return done(new Error(`源机读取 ${f.rel} 失败：${msg.error}`));
          const buf = Buffer.from(String(msg.data || ''), 'base64');
          const want = Math.min(CHUNK_BYTES, f.size - msg.offset);
          if (buf.length !== want) return done(new Error(`${f.rel} 在 offset ${msg.offset} 的块长度 ${buf.length}，应为 ${want}`));
          fs.writeSync(fd, buf, 0, buf.length, msg.offset);
          inflight.delete(msg.offset);
          got++;
          onBytes(buf.length);
          arm();
          if (got === offsets.length) done();
          else pump();
        },
      });
      if (!offsets.length) return done();
      arm();
      pump();
    });
  }

  /**
   * 收完整个清单（逐个文件），每个文件校验大小与 sha256。
   * @param {(bytes: number, total: number) => void} onProgress 节流后的进度
   */
  async function receive(migrationId, manifest, { onProgress = () => {} } = {}) {
    const inDir = journal.subdir(migrationId, 'in');
    const total = manifest.reduce((s, f) => s + f.size, 0);
    let bytes = 0;
    let lastReport = 0;
    const onBytes = (n) => {
      bytes += n;
      const t = Date.now();
      if (t - lastReport >= PROGRESS_EVERY_MS) { lastReport = t; onProgress(bytes, total); }
    };
    for (const f of manifest) {
      if (!/^f\d+$/.test(f.id) || !Number.isInteger(f.size) || f.size < 0) throw new Error(`清单条目不合法：${f.id}`);
      const file = path.join(inDir, f.id);
      await receiveFile(migrationId, f, file, onBytes);
      const st = fs.statSync(file);
      if (st.size !== f.size) throw new Error(`${f.rel} 大小 ${st.size}，应为 ${f.size}`);
      const sha = await sha256File(file);
      if (sha !== f.sha256) throw new Error(`${f.rel} 校验失败（sha256 不一致）`);
    }
    onProgress(bytes, total);
    journal.update(migrationId, { received: manifest });
    return { bytes: total, files: manifest.length };
  }

  return {
    receive,
    onChunk: (msg) => active.get(msg.migrationId)?.onChunk(msg),
    /** 连接断开 / 迁移被回滚：正在收的一律失败。 */
    abortAll(reason) {
      for (const a of [...active.values()]) a.abort(new Error(reason));
    },
  };
}

module.exports = { createReceiver, WINDOW };
