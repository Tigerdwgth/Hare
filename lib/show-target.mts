import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DaemonError } from './daemon-errors.mts';
import { validateLocalDocument } from './local-document.mts';
import { SiteError, siteEntry } from './site-files.mts';
import fileAccess from './file-access.js';
import projectDocs from './project-docs.js';

export const SHOW_CAPABILITY = 'show/1';
type ShowRequest = { target: string; cwd: string; title?: string; probe?: boolean };
type Item = { kind: 'html' | 'md' | 'web' | 'feishu'; target: string; title: string };

export async function resolveShowTarget({ target, cwd, title, probe }: ShowRequest, access: object): Promise<Item> {
  if (!target.trim() || target.includes('\0')) throw new DaemonError('invalid_message_field', 'Invalid target', { field: 'target' });
  const typed = target.replace(/(\.(?:html?|md|markdown)):\d+$/i, '$1');
  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(typed);
  if (scheme) {
    if (!/^https?$/i.test(scheme[1])) throw new DaemonError('unsupported_asset_type', 'Expected an HTTP(S) URL or file', { ext: scheme[1] });
    if (!URL.canParse(target)) throw new DaemonError('invalid_message_field', 'Invalid URL', { field: 'target' });
    const url = new URL(target);
    if (url.username || url.password) throw new DaemonError('invalid_message_field', 'URL must not contain credentials', { field: 'target' });
    const document = /(^|\.)(?:feishu\.cn|larksuite\.com)$/.test(url.hostname)
      && /^\/(?:drive\/)?(?:docs?|docx|wiki|sheets?|base|bitable|slides|mindnotes|file|folder)\//i.test(url.pathname);
    return { kind: document ? 'feishu' : 'web', target: url.href, title: title || url.host + (url.pathname === '/' ? '' : url.pathname) };
  }
  if (!path.isAbsolute(cwd)) throw new DaemonError('path_not_absolute', 'Expected absolute working directory');
  const given = typed.startsWith('~/') ? path.join(os.homedir(), typed.slice(2)) : path.resolve(cwd, typed);
  try {
    const real = await fs.promises.realpath(given);
    if (fileAccess.isBlockedPath(real, access)) throw new DaemonError('access_denied', 'Access denied');
    const directory = (await fs.promises.stat(real)).isDirectory();
    const entry = directory ? path.join(given, 'index.html') : given;
    const file = await fs.promises.realpath(entry).catch((error: NodeJS.ErrnoException) => {
      if (directory && error.code === 'ENOENT') throw new DaemonError('show_index_missing', 'Directory has no index.html');
      throw error;
    });
    if (probe) {
      const { root } = await projectDocs.resolveProjectRoot(cwd);
      const realRoot = await fs.promises.realpath(root);
      if (!fileAccess.isWithin(file, realRoot)) throw new DaemonError('not_in_project_root', 'File is outside the project');
      if (projectDocs.privatePathReason(path.relative(root, entry)) || projectDocs.privatePathReason(path.relative(realRoot, file))) {
        throw new DaemonError('access_denied', 'Private project path');
      }
    }
    validateLocalDocument(file, access);
    const kind = /\.html?$/i.test(file) ? 'html' : 'md';
    if (kind === 'html' || directory) {
      // Keep the directory grant's original project boundary when index.html is a symlink.
      const { root } = await siteEntry(given, cwd, access);
      if (!fileAccess.isWithin(file, root)) throw new DaemonError('not_in_project_root', 'File is outside the project');
      if (directory) await siteEntry(file, cwd, access);
    }
    return { kind, target: file, title: title || path.basename(given) };
  } catch (error) {
    if (error instanceof DaemonError) throw error;
    if (error instanceof SiteError && error.code === 'forbidden') throw new DaemonError('access_denied', error.message);
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new DaemonError('file_not_found', `File not found: ${given}`);
    if (code === 'EACCES' || code === 'EPERM') throw new DaemonError('access_denied', 'Access denied');
    throw new DaemonError('show_read_failed', message, { detail: message });
  }
}
