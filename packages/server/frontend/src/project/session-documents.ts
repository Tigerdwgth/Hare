import type { FolderDocument } from '../FolderProjectPanel';
import type { ShowItem } from '../docs/useSessionShow';
import type { SessionDocument } from './project-work';
import type { SessionRef } from './waiting';

// Documents opened in a project's sessions open inside the project page like its own ones. They have no id on the
// relay, so the page addresses one by all that is needed to open it: it stays open while the connection comes back
// and nothing is known of the sessions' documents, and also when its session ends.

export const sessionDocumentId = ({ item, from }: SessionDocument) => JSON.stringify([from.machineId, from.sessionId, item.target, item.kind, item.title]);

export function sessionDocumentRow(id: string): { row: FolderDocument; from: SessionRef } | undefined {
  if (!id.startsWith('[')) return undefined;
  const [machineId, sessionId, target, kind, name] = JSON.parse(id) as [string, string, string, ShowItem['kind'], string];
  return {
    from: { machineId, sessionId },
    row: kind === 'html' || kind === 'md' ? { kind: 'local', id, machineId, path: target, name } : { kind, id, url: target, name },
  };
}
