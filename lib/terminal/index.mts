import { createRequire } from 'node:module';
import { launchDirectory } from '../launch-directory.mts';
import { DaemonError } from '../daemon-errors.mts';
import * as zmx from './zmx-backend.mts';
import * as zx from './zmx-exec.mts';
import { bootId } from './proc.mts';
import type { ShellSessionOptions, SessionTarget, Outcome } from './types.mts';

export { zmx };
export { assertUsable } from './zmx-exec.mts';
export { capturePane, cursorLine, hasSession, isPane as isZmxPane, killSession, listPanes,
  notify as notifyPane, paneLocation, paneProcess, paste, sendEnter, sendLine, snapshotPanes } from './zmx-backend.mts';

const require = createRequire(import.meta.url);
let boot: string | undefined;
export function currentBootId(): string {
  return boot ??= bootId();
}

// Unit test processes without a private socket directory cannot enumerate terminals.
export const zmxActive = (): boolean => zx.socketDirOrNull() !== null;
export const listSessions = () => zmxActive() ? zmx.listSessions() : [];
export const zmxAliveSessions = () => zmxActive() ? zmx.aliveRealNames() : null;
/** 状态轮询用：异步一次 `zmx list` 拿到会话名与还活着的 zmx 名（正在建会话时为 null，跳过这一轮；没有 zmx 后端时 alive 为 null，与 zmxAliveSessions 一样不对账）。 */
export const zmxListSnapshot = async (): Promise<{ names: string[]; alive: Set<string> | null } | null> =>
  zmxActive() ? zmx.listSnapshot() : { names: [], alive: null };
export const zmxActivity = (names?: readonly string[]) => zmxActive() ? zmx.activity(names) : new Map<string, number>();

/** 现在的会话清单（一次 `zmx list`）。一轮要看好几个会话时取一次，传给 locate / resolvePane。 */
export const sessionEntries = (): zmx.ZmxEntry[] => zmxActive() ? zmx.list() : [];

export function locate(sessionId: string, entries = sessionEntries()): SessionTarget {
  const dashboard = require('../pty-manager.js').dashboardTmuxName(sessionId);
  const hit = zmx.findByName(sessionId, entries) || zmx.findBySessionId(sessionId, entries) || zmx.findByName(dashboard, entries);
  return hit ? { backend: 'zmx', name: hit.name, real: hit.real, exists: true,
    ...(hit.workerLaunchId && { workerLaunchId: hit.workerLaunchId }) }
    : { backend: 'zmx', name: dashboard, exists: false };
}

export const locateExisting = locate;
export const resolvePane = (target: SessionTarget, entries?: zmx.ZmxEntry[]) => zmx.resolvePane(target.name,
  target.workerLaunchId ? { real: target.real!, launchId: target.workerLaunchId } : undefined, entries);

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
