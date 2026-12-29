import type { FolderDocument } from '../FolderProjectPanel';
import { shortMachineId } from '../machine-name';
import { basename } from '../path-utils';
import type { MenuItem } from './parts';
import { usePage, type Layer } from './page-context';
import { documentKey, type ProjectWork, type SessionDocument } from './project-work';
import { directoryDocumentId, sessionDocumentId } from './session-documents';
import type { PageText } from './text';
import type { DocumentPlace } from './waiting';

// Work done from a document (docs/project-page.md): a session is sent a line that says which one.

const NAME_MAX = 200;
const named = (name: string) => name.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
export const fileToWorkFrom = (machineId: string, path: string, name = basename(path)): DocumentPlace => ({ machineId, path, name: named(name) });

export function savedDocument(row: FolderDocument): DocumentPlace {
  return row.kind === 'local' ? fileToWorkFrom(row.machineId, row.path, row.name || undefined) : { url: row.url, name: named(row.name || row.url) };
}
export function shownDocument({ item, from }: SessionDocument): DocumentPlace {
  return item.kind === 'html' || item.kind === 'md' ? fileToWorkFrom(from.machineId, item.target, item.title || undefined) : { url: item.target, name: named(item.title || item.target) };
}

/** Asks what is to be done from the document, and by whom. */
export const workFromLayer = (p: PageText, document: DocumentPlace): Layer & { kind: 'tell' } => ({
  kind: 'tell', title: p('workFromTitle', { name: document.name }),
  text: 'url' in document ? p('workFromPage', { name: document.name, url: document.url }) : p('workFromFile', { path: document.path, machine: shortMachineId(document.machineId) }),
});
/** In the menu of a document. */
export function useWorkFrom() {
  const { p, show } = usePage();
  return (document: DocumentPlace): MenuItem => ({ label: p('workFrom'), icon: 'arrow-right', onClick: () => show(workFromLayer(p, document)) });
}

/** Where the page opens a document; null for a page with an address that is no longer among the documents of the project. */
export function documentIdOf({ documents, sessionDocuments }: ProjectWork, document: DocumentPlace): string | null {
  const key = documentKey(document);
  const saved = documents.find(row => documentKey(savedDocument(row)) === key), shown = sessionDocuments.find(row => documentKey(shownDocument(row)) === key);
  return saved ? saved.id : shown ? sessionDocumentId(shown) : 'path' in document ? directoryDocumentId(document.machineId, document.path) : null;
}
