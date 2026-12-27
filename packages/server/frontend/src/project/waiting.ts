import { needsYouSessions } from '../folder-tree';
import { effectiveSessionPhase } from '../pixel-office/sessionPhase';
import type { AgentPhase } from '../pixel-office/types';
import { sessionKey } from '../session-key';

// What waits for the user, per project. The number on the folder row and the block 「要你处理」 of the project page
// both come from here, so they cannot disagree. Part of the first load of both pages: keep it small.

export interface SessionRef { machineId: string; sessionId: string }
export interface Session extends SessionRef {
  folderId?: string | null; statusPhase?: AgentPhase; statusAt?: number; mtime?: number | string | null; cwd?: string;
  title?: string; owner?: string; sharedBy?: string; hideFromNeedsYou?: boolean; completionUnread?: boolean; autoSpawned?: boolean;
}
export interface TaskEvent { at: number; actor: string; kind: string; text?: string; code?: string; params?: Record<string, unknown> }
/** The document a task is to be done from. */
export type TaskDocument = { machineId: string; path: string; name: string } | { url: string; name: string };
export interface Task {
  id: string; title: string; status: 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled'; version: number;
  /** Missing: another person's task, or a relay without project-page/1. null: in no project. */
  folderId?: string | null;
  assignee: SessionRef | null; assigneeTitle?: string | null; creatorTitle?: string | null;
  handedBy?: { user: string; ref?: SessionRef; title?: string } | null;
  createdBy: { user?: string; ref?: SessionRef | null };
  reviewer: 'human' | SessionRef | null; statusSince: number; doneAt: number | null; createdAt: number;
  lastEvent: TaskEvent; latestReport: string | null; result?: string | null; body?: string; doc?: TaskDocument | null;
  progress: { done: number; total: number }; parentId: string | null; blockedBy: string[]; auto?: boolean;
  /** The last message with the task or with what to change in it. */
  dispatch?: { kind: string; delivered: boolean } | null;
}
export interface WaitingRow { folderId: string | null; session?: Session; task?: Task }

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
/** Handed in, and only the user can say yes: no session is to look at it, or the one that was to has ended. */
export const waitsForUser = ({ status, reviewer }: Task, isGone: IsGone) => (
  status === 'in_review' && (!reviewer || reviewer === 'human' || isGone(reviewer)));
/** A review nobody looked at for a week: all of them share one line, are not counted and do not hold their session. */
export const isOldReview = (task: Task, now: number, isGone: IsGone) => waitsForUser(task, isGone) && now - task.statusSince > 7 * DAY;

const RANK: Record<string, number> = { in_progress: 0, todo: 1, in_review: 2 };
/** Session → the open task it is shown with. Of several, the one it works on, then the newest. */
export function heldTasks(tasks: Task[], now: number, isGone: IsGone): Map<string, Task> {
  const held = new Map<string, Task>();
  for (const task of tasks) {
    if (!task.assignee || task.folderId === undefined || !(task.status in RANK) || isOldReview(task, now, isGone)) continue;
    const key = keyOf(task.assignee), other = held.get(key);
    if (!other || (RANK[task.status] - RANK[other.status] || other.statusSince - task.statusSince) < 0) held.set(key, task);
  }
  return held;
}

/** One row per thing: a session that asks, wants permission or has finished unseen, and work that waits for approval. */
export function waitingRows(sessions: Session[], tasks: Task[], username: string, now: number, isGone: IsGone, held = heldTasks(tasks, now, isGone)): WaitingRow[] {
  const together = new Set<Task>();
  const rows: WaitingRow[] = (needsYouSessions(sessions, username) as Session[]).map(session => {
    const task = held.get(keyOf(session));
    const folderId = (task ? task.folderId : session.folderId) ?? null;
    if (task?.status !== 'in_review') return { folderId, session, task: task?.status === 'in_progress' ? task : undefined };
    // Finished and handed in to the user is one thing to look at; a question asked meanwhile, or work for another session's eyes, is not.
    if (effectiveSessionPhase(session) !== 'done' || !waitsForUser(task, isGone)) return { folderId, session };
    together.add(task);
    return { folderId, session, task };
  });
  for (const task of tasks) {
    if (task.folderId !== undefined && waitsForUser(task, isGone)
      && !isOldReview(task, now, isGone) && !together.has(task)) rows.push({ folderId: task.folderId, task });
  }
  return rows;
}

/** Folder id (null = 未归类) → how many things wait there. A place where there is only some task of the user has a 0. */
export function waitingCounts(rows: WaitingRow[], folders: { id: string }[], tasks: Task[] = []): Map<string | null, number> {
  const known = new Set(folders.map(f => f.id)), counts = new Map<string | null, number>();
  const add = (folderId: string | null | undefined, count: number) => {
    const place = known.has(folderId!) ? folderId! : null;
    counts.set(place, (counts.get(place) ?? 0) + count);
  };
  for (const { folderId } of rows) add(folderId, 1);
  for (const { folderId } of tasks) if (folderId !== undefined) add(folderId, 0);
  return counts;
}
