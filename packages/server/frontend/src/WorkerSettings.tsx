import { useState } from 'react';
import { useT } from './i18n/react';
import { useTheme } from './theme';
import { patchProfile } from './account-preference';
import type { Profile } from './profile';

export default function WorkerSettings({ token, profile, onSaved }: { token: string; profile: Profile; onSaved(profile: Profile): void }) {
  const t = useT();
  const T = useTheme();
  const [busy, setBusy] = useState(false);
  const [limit, setLimit] = useState<string | null>(null);
  const [error, setError] = useState('');
  if (profile.maxAutoWorkers === undefined || !profile.migration) return null;
  const input = { color: T.textPrimary, background: T.bgInput, borderRadius: T.radiusSm, border: `1px solid ${T.border}`, padding: 6, fontSize: 16 };
  async function save(patch: Record<string, unknown>) {
    setBusy(true);
    setError('');
    try {
      onSaved(await patchProfile<Profile>(token, patch));
      setLimit(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <fieldset disabled={busy} style={{ display: 'grid', gap: 10, border: 0, borderTop: `1px solid ${T.border}`,
    padding: '12px 0', margin: '8px 0', fontSize: '0.8rem', color: T.textSecondary }}>
    <legend>{t('tasks.workerSettings')}</legend>
    <label style={{ display: 'grid', gap: 4 }}>{t('tasks.defaultHarness')}
      <select style={input} value={profile.defaultHarness} onChange={e => void save({ defaultHarness: e.target.value })}>
        {['claude', 'codex', 'opencode'].map(agent => <option value={agent} key={agent}>{agent}</option>)}
      </select>
    </label>
    <form style={{ display: 'flex', alignItems: 'end', gap: 6 }} onSubmit={e => {
      e.preventDefault(); if (limit !== null) void save({ maxAutoWorkers: Number(limit) });
    }}>
      <label style={{ display: 'grid', gap: 4, flex: 1 }}>{t('tasks.workerLimit')}
        <input type="number" min="0" step="1" required style={input} value={limit ?? profile.maxAutoWorkers}
          onChange={e => setLimit(e.target.value)} /></label>
      <button type="submit" disabled={limit === null || limit === ''} style={input}>{t('common.save')}</button>
    </form>
    <label><input type="checkbox" checked={profile.migration.allowAgents}
      onChange={e => void save({ migration: { allowAgents: e.target.checked } })} /> {t('tasks.allowAgentMigration')}</label>
    {error && <span role="alert" style={{ color: T.danger }}>{error}</span>}
  </fieldset>;
}

