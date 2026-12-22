import { createContext } from 'react';
import type { FolderDocsContext } from './FolderDocsProvider';

// Terminals read the docs context only when a link is hovered or clicked. A getter with a
// stable identity keeps session-list and load updates from re-rendering every terminal.
export const LatestDocs = createContext<() => FolderDocsContext | null>(() => null);
