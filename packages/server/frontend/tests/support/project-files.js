// 文档渲染测试用的真实文件：在临时目录里真建一个项目，图片 / 样式 / 脚本经开发机那份真代码
//（lib/project-docs.js 的 readProjectAsset：项目根限制、黑名单、类型与大小上限都在里面）读出来，
// 拼成浏览器端 doc-client 给渲染器的同一种 data: URL。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const projectDocs = createRequire(import.meta.url)('../../../../../lib/project-docs.js');

// 1x1 的真 PNG（红点）
export const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * @param {Record<string, string | Buffer>} files 相对路径 → 内容
 * @returns {{ root: string, outside: string, abs: (rel: string) => string, write: (rel: string, content: string | Buffer) => string,
 *   loadAsset: (absPath: string) => Promise<string>, requested: string[], cleanup: () => void }}
 *   outside 是项目根旁边的另一个目录（放「根外的文件」）；requested 记下 loadAsset 被要过哪些路径
 */
export function createProject(files = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-docs-fe-')));
  const root = path.join(base, 'proj');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  const abs = (rel) => path.join(root, rel);
  const write = (rel, content) => {
    const file = path.resolve(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  for (const [rel, content] of Object.entries(files)) write(rel, content);
  const requested = [];
  const loadAsset = async (absPath) => {
    requested.push(absPath);
    const asset = projectDocs.readProjectAsset({ root, path: absPath });
    return `data:${asset.mime};base64,${asset.data}`;
  };
  return { root, outside, abs, write, loadAsset, requested, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}
