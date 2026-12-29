import { docTitle } from '../docs/doc-paths';
import { basename } from '../path-utils';
import { documentKey } from './project-work';
import type { DocumentPlace } from './waiting';

/** The relay keeps which document says what the project is for and where it stands (packages/server/project-pages.mts). */
export const PROJECT_MAIN = 'project-main/1';
/** The same for a Feishu document, whose text the relay reads. */
export const PROJECT_FEISHU = 'project-main-feishu/1';
export const MAIN_NAME = 'PROJECT.md';

export type LocalFile = Extract<DocumentPlace, { path: string }>;
export type Candidate = DocumentPlace & { title?: string; mtime?: number };
export interface Listed { machineId: string; root: string; docs: { path: string; group: string; mtime: number; title?: string }[] }

const OFFERED = 3;
// i18n-allow: names people give such files
const PLAN_NAME = /^(?:status|progress|plan|roadmap|hand-?(?:off|over)|overview|现状|进度|进展|计划|总纲|规划|交接)(?:[-_. ]|$)/i, PLAN_TITLE = /现状|进度|总纲|规划|交接/;
/** Only the top and docs/: deeper down lie the plans of single pieces of work. */
const isNear = (path: string) => /^(?:docs?\/)?[^/]+$/i.test(path);

/** Lower comes first; undefined: not offered, but it can be chosen from the whole list. */
function rank(path: string, title = ''): number | undefined {
  const name = basename(path), stem = name.replace(/\.\w+$/, '');
  if (!isNear(path)) return undefined;
  if (/^project$/i.test(stem)) return 0;
  if (PLAN_NAME.test(stem) || PLAN_TITLE.test(title)) return 2;
  return /^readme\.(?:md|markdown|html?)$/i.test(name) && !path.includes('/') ? 3 : undefined;
}

/** Existing documents that may well be the project document: a PROJECT.md, what the user has put on the page, plans by their name, the README. */
export function mainCandidates(saved: DocumentPlace[], listed: Listed[]): Candidate[] {
  const found = [
    ...saved.map(file => ({ rank: 1, file: file as Candidate })),
    ...listed.flatMap(({ machineId, root, docs }) => docs.flatMap(doc => {
      const at = rank(doc.path, doc.title), path = `${root.replace(/\/$/, '')}/${doc.path}`;
      return at === undefined ? [] : [{ rank: at, file: { machineId, path, name: basename(path), title: docTitle(doc) ?? undefined, mtime: doc.mtime } as Candidate }];
    })),
  ].sort((a, b) => a.rank - b.rank || (b.file.mtime ?? 0) - (a.file.mtime ?? 0));
  const known = new Set<string>();
  return found.map(({ file }) => file).filter(file => !known.has(documentKey(file)) && known.add(documentKey(file))).slice(0, OFFERED);
}
