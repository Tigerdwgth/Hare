import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Database } from 'sql.js';
import auth from './auth.js';
import { SyncError } from '../../lib/doc-sync-files.mts';
import type { Binding } from './feishu-sync-state.mts';
export interface Tokens { access: string; refresh: string; expiresAt: number; refreshExpiresAt: number }
export function sealTokens(tokens: Tokens, key: Buffer, username: string): string {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(username));
  const data = Buffer.concat([cipher.update(JSON.stringify(tokens), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map(b => b.toString('base64')).join('.');
}
export function openTokens(encrypted: string, key: Buffer, username: string): Tokens {
  const [iv, tag, data] = encrypted.split('.').map(s => Buffer.from(s, 'base64'));
  const cipher = createDecipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(username)); cipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([cipher.update(data), cipher.final()]).toString('utf8')) as Tokens;
}
export class FeishuStore {
  db: Database;
  key: Buffer;
  bindings = new Map<string, Binding>();
  dirty = false;
  constructor(db: Database, key: Buffer) {
    this.db = db; this.key = key;
    db.run('CREATE TABLE IF NOT EXISTS feishu_connections (username TEXT PRIMARY KEY, encrypted TEXT NOT NULL, reauthorize INTEGER NOT NULL DEFAULT 0)');
    db.run('CREATE TABLE IF NOT EXISTS feishu_bindings (id TEXT PRIMARY KEY, username TEXT NOT NULL, machine_id TEXT NOT NULL, root TEXT NOT NULL, path TEXT NOT NULL, document_id TEXT UNIQUE NOT NULL, data TEXT NOT NULL, UNIQUE(machine_id, root, path))');
    const stmt = db.prepare('SELECT data FROM feishu_bindings');
    try { while (stmt.step()) { const b = JSON.parse(stmt.get()[0] as string) as Binding; this.bindings.set(b.id, b); } } finally { stmt.free(); }
  }
  connection(username: string): Tokens | null {
    const s = this.db.prepare('SELECT encrypted, reauthorize FROM feishu_connections WHERE username=?');
    let row;
    try { s.bind([username]); row = s.step() ? s.get() : null; } finally { s.free(); }
    if (!row) return null;
    if (row[1]) throw new SyncError('sync_reauthorize');
    try { return openTokens(row[0] as string, this.key, username); }
    catch { this.expire(username); throw new SyncError('sync_reauthorize'); }
  }
  /** Accounts nobody has used since: their access token ran out before that moment and was not replaced. */
  unusedSince(moment: number): string[] {
    const names: string[] = [], s = this.db.prepare('SELECT username FROM feishu_connections WHERE reauthorize=0');
    try { while (s.step()) names.push(s.get()[0] as string); } finally { s.free(); }
    return names.filter(name => {
      try { return this.connection(name)!.expiresAt < moment; } catch { return false; }
    });
  }
  connect(username: string, tokens: Tokens): void {
    this.db.run('INSERT OR REPLACE INTO feishu_connections VALUES (?, ?, 0)', [username, sealTokens(tokens, this.key, username)]); auth.saveDb(this.db);
  }
  expire(username: string): void {
    this.db.run('UPDATE feishu_connections SET reauthorize=1 WHERE username=?', [username]); auth.saveDb(this.db);
  }
  expireIfCurrent(username: string, access: string): void {
    const s = this.db.prepare('SELECT encrypted FROM feishu_connections WHERE username=?');
    let encrypted: string | undefined;
    try { s.bind([username]); if (s.step()) encrypted = s.get()[0] as string; } finally { s.free(); }
    if (!encrypted) return;
    try {
      if (openTokens(encrypted, this.key, username).access === access) this.expire(username);
    } catch {
      this.expire(username);
    }
  }
  disconnect(username: string): void {
    this.db.run('DELETE FROM feishu_connections WHERE username=?', [username]);
    for (const b of this.bindings.values()) if (b.username === username) {
      b.status = 'reauthorize'; b.error = null;
      this.save(b, false);
    }
    this.dirty = true;
    this.flush();
  }
  save(b: Binding, flush = true): void {
    this.db.run('INSERT INTO feishu_bindings VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET root=excluded.root, path=excluded.path, data=excluded.data', [b.id, b.username, b.machineId, b.root, b.path, b.documentId, JSON.stringify(b)]);
    this.bindings.set(b.id, b); this.dirty = true;
    if (flush) this.flush();
  }
  flush(): void {
    if (this.dirty) { auth.saveDb(this.db); this.dirty = false; }
  }
  remove(id: string): void { this.db.run('DELETE FROM feishu_bindings WHERE id=?', [id]); auth.saveDb(this.db); this.bindings.delete(id); }
  owned(id: string, username: string): Binding {
    const b = this.bindings.get(id);
    if (!b || b.username !== username) throw new SyncError('sync_binding_missing');
    return b;
  }
  assertAvailable(machineId: string, root: string, relative: string, documentId?: string): void {
    for (const b of this.bindings.values()) if ((b.machineId === machineId && path.posix.join(b.root, b.path) === path.posix.join(root, relative)) || b.documentId === documentId) throw new SyncError('sync_already_bound');
  }
}
