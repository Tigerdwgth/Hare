import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';

/** Reap a fixture process before its sockets and working directory are removed. */
export async function stopChild(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill(signal);
  const deadline = signal === 'SIGTERM' ? setTimeout(() => child.kill('SIGKILL'), 5000) : undefined;
  try {
    await exited;
  } finally {
    clearTimeout(deadline);
  }
}
