// Feishu links as both pages read them on every load. The embedded editor (feishu-embed.ts) is downloaded when a document opens.

export function feishuDocumentUrl(value: string): URL | null {
  if (!URL.canParse(value, location.href)) return null;
  const url = new URL(value, location.href);
  return url.protocol === 'https:' && !url.username && !url.password && /(^|\.)feishu\.cn$/.test(url.hostname)
    && /^\/(?:drive\/)?(docx|wiki)\/[a-zA-Z0-9]+\/?$/.test(url.pathname) ? url : null;
}

// A change of origin starts with fresh browser storage. Restore the panel into
// this history entry before login or either dashboard reads its initial state.
export function restoreLinkedProject() {
  const url = new URL(location.href);
  const folderId = url.searchParams.get('panelFolder');
  const documentId = url.searchParams.get('panelDocument');
  if (!folderId || !documentId) return;
  const linked = url.searchParams.get('panelDocumentUrl');
  if (linked !== null && !feishuDocumentUrl(linked)) return;
  const visit = linked === null ? { documentId } : { documentId, url: linked };
  for (const key of ['panelFolder', 'panelDocument', 'panelDocumentUrl']) url.searchParams.delete(key);
  history.replaceState({ ...history.state, folderDocument: { folderId, visit } }, '', url);
}
