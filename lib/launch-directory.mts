import fs from 'node:fs';
import { DaemonError } from './daemon-errors.mts';

/** Validate before creating either backend. Resolve once so the login shell uses the same directory. */
export function launchDirectory(cwd: string): string {
  try {
    const real = fs.realpathSync.native(cwd);
    if (!fs.statSync(real).isDirectory()) {
      throw new DaemonError('launch_not_directory', `不是目录：${cwd}`, { path: cwd });
    }
    fs.accessSync(real, fs.constants.X_OK);
    return real;
  } catch (error) {
    if (error instanceof DaemonError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new DaemonError('launch_directory_missing', `目录不存在：${cwd}`, { path: cwd });
    if (code === 'ENOTDIR') throw new DaemonError('launch_not_directory', `不是目录：${cwd}`, { path: cwd });
    if (code === 'EACCES' || code === 'EPERM') throw new DaemonError('launch_directory_denied', `无权限进入目录：${cwd}`, { path: cwd });
    throw error;
  }
}
