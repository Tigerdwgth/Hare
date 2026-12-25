// lib/session-title.mts
// Which session ids were made by Hare or by an agent instead of a person. The daemon, the relay and the page share these rules:
// a generated title may only replace the label of such an id (docs/session-folders.md, "Session titles").
// Plain functions without Node imports, because the page bundles this file.

export const SESSION_PREFIXES: readonly string[] = [
  'new-claude-', 'new-codex-', 'new-agy-', 'new-opencode-', 'new-bash-', 'new-zsh-', 'new-vim-',
  'codex-', 'agy-', 'bash-', 'zsh-', 'cc-',
];

/** The id without the prefix that says which tool it was made for. */
export function stripSessionPrefix(sessionId?: string | null): string {
  if (!sessionId) return '';
  const prefix = SESSION_PREFIXES.find(p => sessionId.startsWith(p));
  return prefix ? sessionId.slice(prefix.length) : sessionId;
}

/** An id with no meaning for a person: made by the dashboard (cc-, new-<tool>-) or the UUID of a conversation. */
export function isAutoSessionId(sessionId?: string | null): boolean {
  const id = String(sessionId || '');
  if (!id) return true;
  return /^(cc-|new-(claude|codex|agy|opencode|bash|zsh|vim)-)/.test(id)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}
