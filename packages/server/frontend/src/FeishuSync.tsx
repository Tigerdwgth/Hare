import { memo, useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { useDialogFocus } from './useDialogFocus';
import { createPortal } from 'react-dom';
import { makeInputBase, useTheme } from './theme';
import { useT } from './i18n/react';
import type { Binding, Conflict, Failure, FeishuState } from './feishu';
import { connectFeishu, feishuRequest, useFeishu, failureOf, diffLines } from './feishu-client';
import { translate, type Locale } from './i18n';
import { lookup } from './i18n/catalog';
const button: CSSProperties = { padding: '7px 10px', border: '1px solid currentColor', borderRadius: 6, background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit' };
export function FeishuError({ error }: { error: Failure }) {
  const t = useT();
  return <div role="alert" style={{ color: 'var(--hare-danger)', overflowWrap: 'anywhere' }}>{feishuErrorMessage(t.locale, error)} <small>{error.code} {JSON.stringify(error.params)}{error.at && ` · ${new Date(error.at).toLocaleString()}`}</small></div>;
}
export function feishuErrorMessage(locale: Locale, error: Failure) {
  const key = lookup(locale, `feishu.${error.code}`) === undefined ? 'feishu.sync_failed' : `feishu.${error.code}`;
  return translate(locale, key, error.params);
}
function Dialog({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const T = useTheme(), t = useT();
  const ref = useDialogFocus<HTMLDialogElement>(onClose);
  return createPortal(<dialog ref={ref} aria-label={title} aria-modal="true" className="feishu-dialog" onCancel={event => { event.preventDefault(); onClose(); }}
    style={{ width: 'min(calc(100% - 24px), 1000px)', maxHeight: '90dvh', overflow: 'auto', minWidth: 0, border: 0, padding: 18, borderRadius: 12, color: T.textPrimary, background: T.bgPanel, fontFamily: T.fontSans }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 16 }}><strong>{title}</strong><button style={button} onClick={onClose}>{t('common.close')}</button></div>{children}
  </dialog>, document.body);
}
const ConflictTable = memo(function ConflictTable({ local, remote }: { local: string; remote: string }) {
  const T = useTheme(), t = useT();
  return <div style={{ overflowX: 'auto', marginBottom: 16 }}><table style={{ borderCollapse: 'collapse', width: '100%', tableLayout: 'fixed' }}><thead><tr><th>{t('feishu.local')}</th><th>{t('feishu.remote')}</th></tr></thead><tbody>
    {diffLines(local, remote).map((row, i) => <tr key={i}>{(['local', 'remote'] as const).map(side => <td key={side} style={{ verticalAlign: 'top', padding: '2px 8px', border: `1px solid ${T.border}`, background: row.changed ? side === 'local' ? T.dangerDim : T.successDim : 'transparent' }}><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0, fontSize: T.fontCaption, minHeight: '1.4em' }}>{row[side]}</pre></td>)}</tr>)}
  </tbody></table></div>;
});
export function FeishuConflict({ binding, onClose, onChanged }: { binding: Binding; onClose: () => void; onChanged: () => Promise<void> }) {
  const t = useT(), [busy, setBusy] = useState(false), [error, setError] = useState<Failure | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const revision = binding.conflict?.revision, sha256 = binding.conflict?.sha256;
  useEffect(() => {
    let active = true;
    setConflict(null);
    setError(null);
    if (revision !== undefined) {
      feishuRequest<{ conflict: Conflict | null }>(`/bindings/${binding.id}/conflict`)
        .then(result => { if (active) setConflict(result.conflict); })
        .catch(error => { if (active) setError(failureOf(error)); });
    }
    return () => { active = false; };
  }, [binding.id, revision, sha256]);
  async function choose(choice: 'local' | 'remote') {
    if (!conflict) return;
    setBusy(true); setError(null);
    try { const result = await feishuRequest<Binding>(`/bindings/${binding.id}/sync`, 'POST', { choice, sha256: conflict.sha256, revision: conflict.revision }); await onChanged(); if (result.status === 'synced') onClose(); }
    catch (error) { setError(failureOf(error)); } finally { setBusy(false); }
  }
  return <Dialog title={t('feishu.conflictTitle')} onClose={onClose}>
    <p>{t('feishu.conflictHint')}</p>{error && <FeishuError error={error} />}
    {conflict ? <><ConflictTable local={conflict.local} remote={conflict.remote} /><div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}><button style={button} disabled={busy} onClick={() => void choose('local')}>{t('feishu.useLocal')}</button><button style={button} disabled={busy} onClick={() => void choose('remote')}>{t('feishu.useRemote')}</button></div></> : <p>{t('feishu.refreshConflict')}</p>}
  </Dialog>;
}
interface Target { machineId: string; root: string; path: string }
export function FeishuBindForm({ state, target, onDone }: { state: FeishuState; target?: Target; onDone: () => Promise<void> }) {
  const T = useTheme(), t = useT();
  const [mode, setMode] = useState<'create' | 'bind' | 'import'>(target ? 'create' : 'import');
  const [machineId, setMachine] = useState(target ? target.machineId : state.machines[0] || '');
  const [root, setRoot] = useState(target ? target.root : ''), [path, setPath] = useState(target ? target.path : '');
  const [link, setLink] = useState(''), [folder, setFolder] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState<Failure | null>(null);
  const input: CSSProperties = { ...makeInputBase(T), minWidth: 0, margin: '5px 0 12px' };
  return <form onSubmit={e => { e.preventDefault(); setBusy(true); setError(null); void feishuRequest('/bindings', 'POST', { mode, machineId, root, path, link, folder }).then(onDone).catch(error => setError(failureOf(error))).finally(() => setBusy(false)); }}>
    {target ? <label>{t('feishu.action')}<select style={input} value={mode} onChange={e => setMode(e.target.value as 'create' | 'bind')}><option value="create">{t('feishu.create')}</option><option value="bind">{t('feishu.bind')}</option></select></label> : <>
      <label>{t('feishu.machine')}<select required style={input} value={machineId} onChange={e => setMachine(e.target.value)}><option value="">{t('feishu.selectMachine')}</option>{state.machines.map(id => <option key={id}>{id}</option>)}</select></label>
      <label>{t('feishu.root')}<input style={input} required value={root} onChange={e => setRoot(e.target.value)} /></label>
      <label>{t('feishu.path')}<input style={input} required value={path} onChange={e => setPath(e.target.value)} /></label>
    </>}
    {mode === 'create' ? <label>{t('feishu.folder')}<input style={input} type="url" value={folder} onChange={e => setFolder(e.target.value)} /></label> : <label>{t('feishu.link')}<input style={input} type="url" required value={link} onChange={e => setLink(e.target.value)} /></label>}
    {error && <FeishuError error={error} />}<button style={button} disabled={busy || state.connection !== 'connected'}>{busy ? t('feishu.syncing') : t(mode === 'import' ? 'feishu.import' : 'feishu.submit')}</button>
  </form>;
}
export function FeishuStatus({ binding }: { binding: Binding }) {
  const t = useT();
  return <p role="status">{t(`feishu.${binding.status}`)} · {t(binding.online ? 'feishu.online' : 'feishu.machineOffline')}{binding.lastSyncAt && ` · ${new Date(binding.lastSyncAt).toLocaleString()}`}</p>;
}
export function FeishuBindingRow({ binding, onChanged }: { binding: Binding; onChanged: () => Promise<void> }) {
  const T = useTheme(), t = useT(), [conflict, setConflict] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState<Failure | null>(null);
  function act(route: string, method: string) { setBusy(true); setError(null); void feishuRequest(route, method, method === 'POST' ? {} : undefined).then(onChanged).catch(error => setError(failureOf(error))).finally(() => setBusy(false)); }
  return <article style={{ border: `1px solid ${T.border}`, borderRadius: 8, padding: 12, marginTop: 12, overflowWrap: 'anywhere' }}>
    <strong>{binding.path}</strong><div style={{ fontSize: T.fontCaption, opacity: 0.8 }}>{binding.machineId} · {binding.root}</div>
    <FeishuStatus binding={binding} />
    {binding.error && <FeishuError error={binding.error} />}{error && <FeishuError error={error} />}
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
      <a href={binding.url} target="_blank" rel="noreferrer" style={{ color: 'inherit' }}>{t('feishu.open')}</a>
      <button style={button} disabled={busy} onClick={() => act(`/bindings/${binding.id}/sync`, 'POST')}>{t('feishu.syncNow')}</button>
      {binding.status === 'conflict' && <button style={button} onClick={() => setConflict(true)}>{t('feishu.resolve')}</button>}
      <button style={button} disabled={busy} onClick={() => act(`/bindings/${binding.id}`, 'DELETE')}>{t('feishu.unbind')}</button>
    </div>{conflict && <FeishuConflict binding={binding} onClose={() => setConflict(false)} onChanged={onChanged} />}
  </article>;
}
export default function FeishuSettings({ token }: { token: string }) {
  const t = useT(), { state, error, reload, invalidate } = useFeishu(token), [actionError, setActionError] = useState<Failure | null>(null), [adding, setAdding] = useState(false), [busy, setBusy] = useState(false);
  const [callback] = useState(() => new URLSearchParams(location.search).get('feishu'));
  useEffect(() => {
    if (callback === null) return;
    const url = new URL(location.href);
    url.searchParams.delete('feishu');
    history.replaceState(history.state, '', url);
  }, [callback]);
  if (!state || !state.enabled) return error ? <FeishuError error={error} /> : null;
  function connect() { setBusy(true); void connectFeishu(token).catch(error => { setActionError(failureOf(error)); setBusy(false); }); }
  return <section aria-label={t('feishu.title')}><h3>{t('feishu.title')}</h3><p>{t(`feishu.${state.connection}`)}</p>
    {callback && callback !== 'connected' && <FeishuError error={{ code: callback === 'denied' ? 'sync_oauth_denied' : callback, params: {} }} />}
    {error && <FeishuError error={error} />}{actionError && <FeishuError error={actionError} />}
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}><button style={button} disabled={busy} onClick={connect}>{t('feishu.connect')}</button>
      {state.connection !== 'disconnected' && <button style={button} disabled={busy} onClick={() => { setBusy(true); invalidate(); void feishuRequest('/connection', 'DELETE', undefined, token).then(reload).catch(error => setActionError(failureOf(error))).finally(() => setBusy(false)); }}>{t('feishu.disconnect')}</button>}
      <button style={button} disabled={state.connection !== 'connected'} onClick={() => setAdding(v => !v)}>{t('feishu.import')}</button></div>
    {adding && <div style={{ marginTop: 16 }}><FeishuBindForm state={state} onDone={async () => { await reload(); setAdding(false); }} /></div>}
    {!state.bindings.length && <p>{t('feishu.empty')}</p>}{state.bindings.map(binding => <FeishuBindingRow key={binding.id} binding={binding} onChanged={reload} />)}
  </section>;
}
export function FeishuToolbar({ visible, machineId, path, canonicalPath, root, assetCwd, client }: { visible: boolean; machineId: string; path: string; canonicalPath?: string; root?: string; assetCwd: string; client: { listDocs(machineId: string, cwd: string): Promise<{ root: string }> } }) {
  const T = useTheme(), t = useT(), { state, error, reload } = useFeishu(undefined, visible), [open, setOpen] = useState(false), [target, setTarget] = useState<Target | null>(null), [actionError, setActionError] = useState<Failure | null>(null);
  if (!state || !state.enabled) return error ? <FeishuError error={error} /> : null;
  const binding = state.bindings.find(b => b.machineId === machineId && `${b.root}/${b.path}` === (canonicalPath || path));
  async function show() {
    setActionError(null);
    try {
      if (binding) { setTarget({ machineId, root: binding.root, path: binding.path }); setOpen(true); return; }
      const project = root || (await client.listDocs(machineId, assetCwd)).root;
      const absolute = path.startsWith(project + '/') ? path : canonicalPath;
      if (!absolute || !absolute.startsWith(project + '/')) throw { code: 'sync_bad_path', params: {} };
      setTarget({ machineId, root: project, path: absolute.slice(project.length + 1) }); setOpen(true);
    }
    catch (error) { setActionError(failureOf(error)); }
  }
  return <><button style={{ ...button, fontSize: T.fontCaption }} onClick={() => void show()}>{t('feishu.title')}{binding && ` · ${t(`feishu.${binding.status}`)}`}{binding && binding.lastSyncAt && ` · ${new Date(binding.lastSyncAt).toLocaleTimeString()}`}</button>
    {actionError && <FeishuError error={actionError} />}
    {open && target && <Dialog title={t('feishu.title')} onClose={() => setOpen(false)}>{binding ? <FeishuBindingRow binding={binding} onChanged={reload} /> : state.connection === 'connected' ? <FeishuBindForm state={state} target={target} onDone={reload} /> : <p>{t('feishu.connectFirst')}</p>}</Dialog>}
  </>;
}
