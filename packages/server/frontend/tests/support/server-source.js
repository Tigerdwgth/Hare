// 读 relay（packages/server）的源码与 CommonJS 模块，给前端里和服务端对拍的 TS 用例用。
// 写成 JS 是因为前端的类型检查不带 Node 的类型（同 real-docs-backend.js 的做法）。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(import.meta.url);

/** @param {string} name packages/server 下的文件名 @returns {string} */
export function readServerSource(name) {
  return readFileSync(path.join(SERVER_DIR, name), 'utf8');
}

/** @param {string} name packages/server 下的 CommonJS 模块 @returns {any} */
export function requireServer(name) {
  return require(path.join(SERVER_DIR, name));
}
