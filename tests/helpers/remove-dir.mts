import fs from 'node:fs';

/**
 * Removes a directory that processes on their way out may still write to: a status hook outlives its session, and every start of zmx
 * creates its logs directory. rmSync's own maxRetries tries only the last rmdir again, not the entries that appeared meanwhile.
 */
export function removeDir(dir: string): void {
  for (const deadline = Date.now() + 5000; ;) {
    try { return fs.rmSync(dir, { recursive: true, force: true }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY' || Date.now() > deadline) throw error;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}
