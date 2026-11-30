// 构建后预压缩：给 dist 里的文本资源各生成一份 .br 与 .gz，relay 按 Accept-Encoding 直接发
// （packages/server/static-assets.js）。只用 Node 自带的 zlib —— 运行 relay 的机器上不一定能装 npm 包，
// 运行时压缩中间件也就无从谈起；构建时压一次，线上零 CPU。
//
// 用法：node scripts/precompress.mjs [dist 目录]（npm run build 之后由 postbuild 自动执行）

import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';
import { brotliCompressSync, gzipSync, constants } from 'node:zlib';
import { fileURLToPath } from 'node:url';

// 只压文本类资源；图片（png/ico）本身已压缩，再压只会更大
export const COMPRESSIBLE_EXTS = new Set(['.js', '.mjs', '.css', '.html', '.svg', '.json', '.webmanifest', '.txt', '.map']);
// 太小的文件压了也省不了几个字节，还要多一次 stat
const MIN_BYTES = 1024;

function* walk(dir) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) yield* walk(p);
    else if (ent.isFile()) yield p;
  }
}

/**
 * @param {string} dir dist 目录
 * @returns {{file: string, raw: number, br: number|null, gz: number|null}[]}
 */
export function precompressDir(dir) {
  const report = [];
  for (const file of walk(dir)) {
    if (!COMPRESSIBLE_EXTS.has(extname(file))) continue;
    const raw = readFileSync(file);
    if (raw.length < MIN_BYTES) continue;
    const br = brotliCompressSync(raw, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
        [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
      },
    });
    const gz = gzipSync(raw, { level: constants.Z_BEST_COMPRESSION });
    // 压完不比原文件小就不留：服务端找不到预压缩文件时按原样发
    const row = { file, raw: raw.length, br: null, gz: null };
    if (br.length < raw.length) { writeFileSync(`${file}.br`, br); row.br = br.length; }
    if (gz.length < raw.length) { writeFileSync(`${file}.gz`, gz); row.gz = gz.length; }
    report.push(row);
  }
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = resolve(process.argv[2] || 'dist');
  statSync(dir);   // 目录不存在直接报错退出，不静默成功
  const rows = precompressDir(dir);
  const sum = (k) => rows.reduce((s, r) => s + (r[k] ?? r.raw), 0);
  console.log(`[precompress] ${rows.length} 个文件：原始 ${(sum('raw') / 1024).toFixed(0)}KB → br ${(sum('br') / 1024).toFixed(0)}KB / gzip ${(sum('gz') / 1024).toFixed(0)}KB`);
}
