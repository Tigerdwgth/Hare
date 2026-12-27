import type { FolderDocument } from '../FolderProjectPanel';
import type { ShowItem } from '../docs/useSessionShow';
import type { SessionDocument } from './project-work';
import { docKindOf } from '../docs/doc-paths';
import { basename } from '../path-utils';
import type { SessionRef } from './waiting';

// Documents opened in a project's sessions open inside the project page like its own ones. They have no id on the
// relay, so the page addresses one by all that is needed to open it: it stays open while the connection comes back
// and nothing is known of the sessions' documents, and also when its session ends.
// A document of a directory of the project is addressed in the same way, only that no session is behind it.

export const sessionDocumentId = ({ item, from }: SessionDocument) => JSON.stringify([from.machineId, from.sessionId, item.target, item.kind, item.title]);

export const directoryDocumentId = (machineId: string, path: string) => JSON.stringify([machineId, null, path, docKindOf(path), basename(path)]);

export function sessionDocumentRow(id: string): { row: FolderDocument; from?: SessionRef } | undefined {
  if (!id.startsWith('[')) return undefined;
  const [machineId, sessionId, target, kind, name] = JSON.parse(id) as [string, string | null, string, ShowItem['kind'], string];
  return {
    ...(sessionId !== null && { from: { machineId, sessionId } }),
    row: kind === 'html' || kind === 'md' ? { kind: 'local', id, machineId, path: target, name } : { kind, id, url: target, name },
  };
}
