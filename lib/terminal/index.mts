import { createRequire } from 'node:module';
import { launchDirectory } from '../launch-directory.mts';
import { DaemonError } from '../daemon-errors.mts';
import * as zmx from './zmx-backend.mts';
import * as zx from './zmx-exec.mts';
import { bootId } from './proc.mts';
import type { ListedSession, ShellSessionOptions, Outcome } from './types.mts';

/** 一个 sessionId 说的是哪个会话。没有 entry 就是还没有这个会话，name 是新建时用的名字。 */
export interface SessionTarget {
  name: string;
  entry?: zmx.ZmxEntry;
}

export { zmx };
export { assertUsable } from './zmx-exec.mts';
export { capturePane, cursorLine, killSession,
  notify as notifyPane, paneProcess, paste, sendEnter, sendLine, snapshotPanes } from './zmx-backend.mts';

const require = createRequire(import.meta.url);
let boot: Promise<string> | undefined;
/** 这次开机的标识，一个进程里只查一次。 */
export const currentBootId = (): Promise<string> => boot ??= bootId();

// Unit test processes without a private socket directory cannot enumerate terminals.
export const zmxActive = (): boolean => zx.socketDirOrNull() !== null;
export const listSessions = async (): Promise<ListedSession[]> => zmxActive() ? zmx.listSessions() : [];

/** 现在的会话清单（一次 `zmx list`）。一轮要看好几个会话时取一次，传给 locate。 */
export const sessionEntries = async (): Promise<zmx.ZmxEntry[]> => zmxActive() ? zmx.list() : [];

export function locate(sessionId: string, entries: readonly zmx.ZmxEntry[]): SessionTarget {
  const dashboard = require('../pty-manager.js').dashboardTmuxName(sessionId);
  const entry = zmx.findByName(sessionId, entries) || zmx.findBySessionId(sessionId, entries) || zmx.findByName(dashboard, entries);
  return entry ? { name: entry.name, entry } : { name: dashboard };
}

export async function createShellSession(name: string, opts: ShellSessionOptions = {}): Promise<Outcome & {backend: 'zmx'}> {
  let cwd;
  try {
    cwd = launchDirectory(opts.cwd || process.env.HOME || '/');
  } catch (error) {
    if (error instanceof DaemonError) return { backend: 'zmx', ok: false, error: error.message };
    throw error;
  }
  return { backend: 'zmx', ...(await zmx.createShellSession(name, { ...opts, cwd, env: opts.env ?? require('../pty-manager.js').getCleanEnv() })) };
}
