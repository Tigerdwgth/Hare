// packages/server/task-project.mts
// What the project page needs to know about a task (docs/agent-tasks.md 2.10): its project folder, and the names of the sessions
// that made it, handed it over and took it. The names outlive those sessions.
// These fields go to browsers only, through browserTask. summary() and full() in task-store.js leave them out, so agents never get them.
import { folderOf, ownsFolder } from './session-folders.mts';
import sessionPhase from './session-phase.js';

/** In the features of whoami: tasks carry the fields of ProjectFields, and create_task / fanout_tasks / update_task take a folderId. */
export const PROJECT_PAGE_FEATURE = 'project-page/1';
/** Stored as folderId when the owner said that the task is in no project; null only means that nobody has said anything. */
export const NO_PROJECT = 'none';

type Ref = { machineId: string, sessionId: string };
/** Who handed a task over: a session (ref and title) or a person (user only). */
export type Handover = { user: string, ref?: Ref, title?: string | null };
/** The fields of a stored task (tasks.jsonl) used here. Tasks from before this version lack the optional ones. */
export type TaskRecord = {
  id: string, owner: string, parentId: string | null, assignee: Ref | null, createdBy: { user: string, ref?: Ref },
  folderId?: string | null, assigneeTitle?: string | null, creatorTitle?: string | null, handedBy?: Handover | null,
};
type ProjectFields = {
  assigneeTitle: string | null, creatorTitle: string | null, handedBy: Handover | null,
  /** Only for the owner of the task */
  folderId?: string | null,
};

const sameRef = (a?: Ref | null, b?: Ref | null) => !!a && !!b && a.machineId === b.machineId && a.sessionId === b.sessionId;

/** The name a session has in the lists: its title, else its own name, else its directory. */
export function sessionName(entry: { sessionId?: string, cwd?: string, title?: unknown }): string {
  return typeof entry.title === 'string' && entry.title ? entry.title : sessionPhase.runningSessionTitle(entry);
}

/** The folder chosen for the task, else that of the session which has it, of the one which made it, of the parent task. */
export function folderOfTask(task: TaskRecord, get: (id: string) => TaskRecord | null): string | null {
  const { owner, folderId, assignee, createdBy } = task;
  if (folderId === NO_PROJECT) return null;
  if (folderId && ownsFolder(owner, folderId)) return folderId;
  for (const ref of [assignee, createdBy.ref]) {
    const filed = ref && folderOf(owner, ref.machineId, ref.sessionId);
    if (filed) return filed;
  }
  const parent = task.parentId === null ? null : get(task.parentId);
  return parent && folderOfTask(parent, get);
}

/** The folder to store with a change that takes away the session the project came from, so that the task stays where it is. */
export function folderToKeep(task: TaskRecord, change: Partial<TaskRecord>, get: (id: string) => TaskRecord | null): { folderId?: string } {
  const folderId = folderOfTask(task, get);
  return folderId && !change.folderId && folderOfTask({ ...task, ...change }, get) !== folderId ? { folderId } : {};
}

/** New names of the sessions a task mentions: `titles` has the ones of a machine that show a title now. */
export function freshNames({ assignee, assigneeTitle, createdBy, creatorTitle, handedBy }: TaskRecord, machineId: string, titles: Map<string, string>): Partial<TaskRecord> {
  const titleOf = (ref: Ref | null | undefined, kept: string | null | undefined) => {
    const title = ref?.machineId === machineId ? titles.get(ref.sessionId) : undefined;
    return title === kept ? undefined : title;
  };
  const worker = titleOf(assignee, assigneeTitle), creator = titleOf(createdBy.ref, creatorTitle), giver = titleOf(handedBy?.ref, handedBy?.title);
  return {
    ...(worker && { assigneeTitle: worker }), ...(creator && { creatorTitle: creator }), ...(giver && { handedBy: { ...handedBy!, title: giver } }),
  };
}

/** The last hand-over, else the creator. Null when a session works on a task it made itself. */
function handedBy({ handedBy: last, createdBy, creatorTitle, assignee }: TaskRecord): Handover | null {
  const by = last ?? { ...createdBy, ...(createdBy.ref && { title: creatorTitle ?? null }) };
  return sameRef(by.ref, assignee) ? null : by;
}

/** A task as one user's browser gets it. A folder is private to its owner, so nobody else is told that there is one. */
export function browserTask<T extends object>(sent: T, stored: TaskRecord, folderId: string | null, username: string): T & ProjectFields {
  return {
    ...sent, assigneeTitle: stored.assigneeTitle ?? null, creatorTitle: stored.creatorTitle ?? null, handedBy: handedBy(stored),
    ...(stored.owner === username && { folderId }),
  };
}
