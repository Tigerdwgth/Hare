import { needsYouSessions } from '../folder-tree';
import type { AgentPhase } from '../pixel-office/types';
import { sessionKey } from '../session-key';

// What waits for the user, per project. The number on the folder row and the block 「要你处理」 of the project page
// both come from here, so they cannot disagree. Part of the first load of both pages: keep it small.

export interface SessionRef { machineId: string; sessionId: string }
export interface Session extends SessionRef {
  folderId?: string | null; statusPhase?: AgentPhase; statusAt?: number; mtime?: number | string | null; cwd?: string;
  title?: string; owner?: string; sharedBy?: string; hideFromNeedsYou?: boolean; completionUnread?: boolean; autoSpawned?: boolean;
}
/** Where a document is: a file of a machine, or a page with an address. */
export type DocumentPlace = { machineId: string; path: string; name: string } | { url: string; name: string };

export const PROJECT_PAGE = 'project-page/1';
/** Stands for 未归类 wherever a folder id is asked for; relay ids are UUIDs. */
export const UNFILED = 'unfiled';
/** The panel of 未归类: nothing can be kept there, the page only shows. */
export const UNFILED_FOLDER = { id: UNFILED, name: '', panel: { todos: [], documents: [] } };
export const DAY = 86_400_000;

export const keyOf = (ref: SessionRef) => sessionKey(ref.machineId, ref.sessionId);
/** Whether a session is known to have ended: its machine has reported its sessions and this one is not among them. */
export type IsGone = (ref: SessionRef) => boolean;
export function goneFrom(sessions: Session[], reported: ReadonlySet<string>): IsGone {
  const live = new Set(sessions.map(keyOf));
  return ref => reported.has(ref.machineId) && !live.has(keyOf(ref));
}

/** The sessions of the user that ask, want permission or have finished unseen. */
export const waitingSessions = (sessions: Session[], username: string) => needsYouSessions(sessions, username) as Session[];

/** Folder id (null = 未归类) → how many sessions wait there. */
export function waitingCounts(waiting: Session[], folders: { id: string }[]): Map<string | null, number> {
  const known = new Set(folders.map(f => f.id)), counts = new Map<string | null, number>();
  for (const { folderId } of waiting) {
    const place = known.has(folderId!) ? folderId! : null;
    counts.set(place, (counts.get(place) ?? 0) + 1);
  }
  return counts;
}
