// TS 写的测试要读仓库里的真实文件（入口页、图标、源码）时用的小工具：前端的类型检查不带 Node 的类型，
// 文件系统的调用放在这个 JS 文件里，TS 那边从 JSDoc 拿到类型。路径一律相对仓库根目录。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const abs = (rel) => path.join(REPO, rel);

/** @param {string} rel @returns {string} */
export const readText = (rel) => fs.readFileSync(abs(rel), 'utf8');

/** @param {string} rel @returns {Uint8Array} */
export const readBytes = (rel) => new Uint8Array(fs.readFileSync(abs(rel)));

/** @param {string} rel @returns {boolean} */
export const exists = (rel) => fs.existsSync(abs(rel));

/** @param {string} rel @returns {string[]} */
export const listDir = (rel) => fs.readdirSync(abs(rel));

/** rel 目录下所有文件（递归，相对仓库根） @param {string} rel @returns {string[]} */
export function filesUnder(rel) {
  return fs.readdirSync(abs(rel), { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(REPO, path.join(e.parentPath, e.name)));
}

/** 进了 git 的文件（相对仓库根；工作区里已经删掉的不算） @returns {string[]} */
export function trackedFiles() {
  return execFileSync('git', ['ls-files', '-z'], { cwd: REPO, encoding: 'utf8' }).split('\0').filter(f => f && fs.existsSync(abs(f)));
}

/** 把 from 文件所在目录下的相对引用 ref 解析成相对仓库根的路径 @param {string} from @param {string} ref @returns {string} */
export const resolveFrom = (from, ref) => path.relative(REPO, path.resolve(path.dirname(abs(from)), ref));
