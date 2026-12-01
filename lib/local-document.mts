import fs from 'node:fs';
import path from 'node:path';
import access from './file-access.js';
import { DaemonError } from './daemon-errors.mts';

/** Same filesystem boundary as read_file; association does not read the whole document. */
export function validateLocalDocument(file: string, policy = {}): { path: string } {
  if (!path.isAbsolute(file)) throw new DaemonError('path_not_absolute', 'Expected an absolute path');
  if (!/\.(md|markdown|html|htm)$/i.test(file))
    throw new DaemonError('unsupported_asset_type', 'Expected Markdown or HTML', { ext: path.extname(file) });
  try {
    const real = fs.realpathSync(file);
    if (access.isBlockedPath(real, policy)) throw new DaemonError('access_denied', 'Access denied');
    if (!fs.statSync(real).isFile()) throw new DaemonError('not_regular_file', 'Not a regular file');
    fs.accessSync(real, fs.constants.R_OK);
    return { path: path.resolve(file) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new DaemonError('file_not_found', 'File not found');
    if (code === 'EACCES' || code === 'EPERM') throw new DaemonError('access_denied', 'Access denied');
    throw error;
  }
}
