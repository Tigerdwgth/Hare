import fs from 'node:fs';
import path from 'node:path';
import docs from './project-docs.js';
import access from './file-access.js';
import { DaemonError } from './daemon-errors.mts';
import { siteFileLimit } from './site-files.mts';

/** Same filesystem boundary as read_file; association does not read the whole document. */
/** path：按调用方给的写法规范化（批注按它存）；real：解析过软链接的真实位置（relay 拿它和会话目录比，判批注权限）。 */
export function validateLocalDocument(file: string, policy = {}): { path: string; real: string } {
  if (!path.isAbsolute(file)) throw new DaemonError('path_not_absolute', 'Expected an absolute path');
  if (!/\.(md|markdown|html|htm)$/i.test(file))
    throw new DaemonError('unsupported_asset_type', 'Expected Markdown or HTML', { ext: path.extname(file) });
  try {
    const real = fs.realpathSync(file);
    if (access.isBlockedRequest(file, policy)) throw new DaemonError('access_denied', 'Access denied');
    const stat = fs.statSync(real);
    if (!stat.isFile()) throw new DaemonError('not_regular_file', 'Not a regular file');
    const limit = /\.html?$/i.test(file) ? siteFileLimit(policy) : docs.readLimitFor(real, policy);
    if (stat.size > limit.bytes)
      throw new DaemonError('file_too_large', 'File too large', {
        size: Math.ceil(stat.size / 1024), limit: limit.bytes / 1024,
      });
    fs.accessSync(real, fs.constants.R_OK);
    return { path: path.resolve(file), real };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new DaemonError('file_not_found', 'File not found');
    if (code === 'EACCES' || code === 'EPERM') throw new DaemonError('access_denied', 'Access denied');
    throw error;
  }
}
