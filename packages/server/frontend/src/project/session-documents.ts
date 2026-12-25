import type { FolderDocument } from '../FolderProjectPanel';
import type { ShowItem } from '../docs/useSessionShow';
import type { SessionDocument } from './project-work';
import { keyOf, type SessionRef } from './waiting';

// Documents opened in a project's sessions open inside the project page like its own ones. They have no id on the
// relay, so the page addresses one by its session and target.

export const sessionDocumentId = ({ item, from }: SessionDocument) => JSON.stringify([from.machineId, from.sessionId, item.target]);

export function sessionDocumentRow(id: string, shows: Record<string, { entries: ShowItem[] } | undefined>): { row: FolderDocument; from: SessionRef } | undefined {
  if (!id.startsWith('[')) return undefined;
  const [machineId, sessionId, target] = JSON.parse(id) as string[], from = { machineId, sessionId };
  const item = shows[keyOf(from)]?.entries.find(entry => entry.target === target);
  if (!item) return undefined;
  const local = item.kind === 'html' || item.kind === 'md';
  return { from, row: local ? { kind: 'local', id, machineId, path: target, name: item.title } : { kind: item.kind as 'web' | 'feishu', id, url: target, name: item.title } };
}
