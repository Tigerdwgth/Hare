// packages/server/feishu-text.mts
// The text of a Feishu document for reading (docs/project-page.md): the project page shows the section on where things
// stand, hare_project hands it to a session. Read with the user's own rights, kept in memory only and for that user only.
import { SyncError } from '../../lib/doc-sync-error.mts';
import type { FeishuSync } from './feishu-sync.mts';
import { parseFeishuLink } from './feishu-api.mts';
import type { DocumentText } from './feishu-document.mts';

const FRESH_MS = 60_000, KEEP_MS = 10 * 60_000;
type Kept = DocumentText & { at: number };

export class FeishuTexts {
  sync: FeishuSync;
  kept = new Map<string, Kept>();
  reading = new Map<string, { account: AbortSignal; text: Promise<Kept> }>();
  constructor(sync: FeishuSync) { this.sync = sync; }

  prune(): void {
    for (const [key, { at }] of this.kept) if (at < Date.now() - KEEP_MS) this.kept.delete(key);
  }
  /** Signed out and in again it may be another Feishu account: nothing of the one before is used. */
  forget(username: string): void {
    for (const key of this.kept.keys()) if (JSON.parse(key)[0] === username) this.kept.delete(key);
  }

  /** Whether the address is one of a document that can be read. */
  readable(link: string): boolean {
    try { return !!parseFeishuLink(link, this.sync.config.domain, ['docx', 'wiki']); } catch { return false; }
  }

  /** At most a minute old. After that only the version is asked for, and the whole text again only when that has changed. */
  async read(username: string, link: string): Promise<DocumentText> {
    parseFeishuLink(link, this.sync.config.domain, ['docx', 'wiki']);
    if (this.sync.connectionStatus(username) !== 'connected') throw new SyncError('sync_reauthorize');
    const now = Date.now(), key = JSON.stringify([username, link]), account = this.sync.accountSignal(username);
    this.prune();
    const known = this.kept.get(key);
    if (known && known.at > now - FRESH_MS) return known;
    const running = this.reading.get(key);
    if (running && running.account === account) return running.text;
    const text = this.sync.documents.send<DocumentText | null>(username, account, { kind: 'text', link, known: known ?? null }).then(newer => {
      const kept = { ...(newer ?? known!), at: Date.now() };
      if (!account.aborted) this.kept.set(key, kept);
      return kept;
    }).finally(() => { if (this.reading.get(key)?.text === text) this.reading.delete(key); });
    this.reading.set(key, { account, text });
    return text;
  }
}
