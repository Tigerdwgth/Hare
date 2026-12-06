import { useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { useTheme } from './theme';
import { useT, type TFunction } from './i18n/react';
import { getHareSkills } from './composer-hare-skills';
import { useMenuData, type AgentSkill, type MenuToken, type SkillContext } from './composer-menu-data';
import { quotePath } from './terminal-upload';

const GROUP_KEYS = {
  a2a: 'terminal.skillsA2a', orchestration: 'terminal.skillsOrchestration',
  agent: 'terminal.skillsAgent', sessions: 'terminal.skillsSessions', machines: 'terminal.skillsMachines',
} as const;
type Group = keyof typeof GROUP_KEYS;
type Row = { id: string; group: Group; name: string; description: string; template: string; search: string };
export type MenuKeys = { handleKey: (key: string) => boolean };

function agentRow(skill: AgentSkill, t: TFunction): Row {
  const { name, description, invocation } = skill;
  const label = invocation === 'codex-skill' ? '$' + name : invocation === 'gemini-skill' ? name : '/' + name;
  return {
    id: 'agent:' + (invocation ?? 'slash') + ':' + name, group: 'agent', name: label,
    description: t.locale === 'zh-CN' && skill.descriptionZh ? skill.descriptionZh : description,
    template: (invocation === 'gemini-skill' ? t('terminal.skillsActivate', { name }) : label) + ' ',
    search: [name, description, skill.descriptionZh].join(' '),
  };
}

type Props = {
  context: SkillContext; token: MenuToken; id: string; ref: Ref<MenuKeys>;
  onInsert: (text: string, hareTemplate: boolean) => void;
  onClose: () => void;
};

export default function ComposerSkillMenu(props: Props) {
  const reply = useMenuData(props.context, props.token.trigger);
  return <SkillMenuList {...props} reply={reply} />;
}

export function SkillMenuList({ context, token, id, ref, onInsert, onClose, reply }: Props & { reply: ReturnType<typeof useMenuData> }) {
  const t = useT();
  const T = useTheme();
  const list = useRef<HTMLDivElement>(null);
  const [choice, setChoice] = useState<{ query: string; id: string } | null>(null);
  const shell = context.harness === 'shell';
  const slash = token.trigger === '/';
  const group: Group = token.trigger === '@' ? 'sessions' : 'machines';
  const hareSkills = useMemo(() => slash ? getHareSkills(t.locale) : [], [slash, t.locale]);
  const rows = useMemo<Row[]>(() => {
    let options: Row[];
    if (slash) {
      options = [...hareSkills];
      if (!shell && context.supportsSkills && reply && 'skills' in reply) {
        options.push(...reply.skills.map(s => agentRow(s, t)));
      }
    } else {
      const targets = reply && 'sessions' in reply
        ? group === 'sessions' ? reply.sessions.map(s => s.machineId + '/' + s.sessionId) : reply.machines
        : [];
      options = targets.map(name => ({ id: name, group, name, search: name, description: '', template: quotePath(name) }));
    }
    const q = token.query.toLowerCase();
    return options.filter(r => r.search.toLowerCase().includes(q));
  }, [reply, slash, group, token.query, shell, context.supportsSkills, t, hareSkills]);
  const groups: Group[] = slash ? (shell ? ['a2a', 'orchestration'] : ['a2a', 'orchestration', 'agent']) : [group];
  const selected = !(slash && shell) && ((choice?.query === token.query && rows.find(r => r.id === choice.id)) || rows[0]);
  function pick(row: Row) {
    onInsert(row.template, row.group === 'a2a' || row.group === 'orchestration');
  }
  function select(row: Row) { setChoice({ query: token.query, id: row.id }); }
  useLayoutEffect(() => {
    const item = list.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (item && list.current) {
      const view = list.current.getBoundingClientRect(), bounds = item.getBoundingClientRect();
      if (bounds.top < view.top) list.current.scrollTop += bounds.top - view.top;
      else if (bounds.bottom > view.bottom) list.current.scrollTop += bounds.bottom - view.bottom;
    }
    const input = list.current?.parentElement?.parentElement?.querySelector('textarea');
    if (item) input?.setAttribute('aria-activedescendant', item.id);
    else input?.removeAttribute('aria-activedescendant');
    return () => input?.removeAttribute('aria-activedescendant');
  }, [id, selected && selected.id, token.query]);
  useImperativeHandle(ref, () => ({
    handleKey(key) {
      if (key === 'Escape') { onClose(); return true; }
      // Only Tab picks: Enter always sends the draft as typed, so `/model` reaches the agent unchanged
      if (!selected) return !slash && !reply && key === 'Tab';
      if (key === 'Tab') { pick(selected); return true; }
      if (key !== 'ArrowUp' && key !== 'ArrowDown') return false;
      const next = rows.indexOf(selected) + (key === 'ArrowDown' ? 1 : -1);
      select(rows[(next + rows.length) % rows.length]);
      return true;
    },
  }));
  function message(g: Group) {
    if (g === 'agent' && !context.supportsSkills) return t('terminal.skillsOldDaemon');
    if (g === 'agent' || !slash) {
      if (!reply) return t('terminal.skillsLoading');
      if ('error' in reply) return reply.error;
    }
    return '';
  }
  const note = { fontSize: T.fontCaption, color: T.textMuted, padding: '4px 8px' };
  return <div className="hare-pop" style={{
    position: 'absolute', left: 0, bottom: 'calc(var(--composer-h, 38px) + 4px)', width: 'min(100%, 490px)',
    background: T.material, backdropFilter: 'blur(16px)', border: '1px solid ' + T.border, borderRadius: T.radiusMd, boxShadow: T.shadow,
    display: 'flex', flexDirection: 'column', maxHeight: 'min(380px, calc(var(--app-height, 100dvh) * 0.52))',
    overflow: 'hidden', color: T.textPrimary, fontSize: '0.8rem',
  }} onMouseDown={e => e.preventDefault()}>
    {slash && <div style={{ display: 'flex', gap: 2, borderBottom: '1px solid ' + T.border, padding: 4 }}>
      {groups.map(g => <button key={g} type="button" tabIndex={-1}
        style={{ flex: 1, background: selected && selected.group === g ? T.bgHover : 'transparent', color: T.textSecondary,
          border: 0, borderRadius: T.radiusSm, padding: '6px 2px', cursor: 'pointer', fontSize: '0.76rem' }}
        onClick={() => {
          const first = rows.find(r => r.group === g);
          if (first && !shell) select(first);
          const heading = list.current!.querySelector<HTMLElement>('[data-skill-group="' + g + '"]');
          if (heading) list.current!.scrollTop += heading.getBoundingClientRect().top - list.current!.getBoundingClientRect().top;
        }}>{t(GROUP_KEYS[g])}</button>)}
    </div>}
    {slash && shell && <div style={note}>{t('terminal.skillsShell')}</div>}
    <div id={id} role="listbox" aria-label={t('terminal.skillsLabel')} ref={list}
      style={{ padding: 4, overflowY: 'auto', overscrollBehavior: 'contain' }}>
      {groups.map(g => {
        const items = rows.filter(r => r.group === g);
        const info = message(g);
        if (!items.length && !info) return null;
        return <div role="group" aria-label={t(GROUP_KEYS[g])} key={g} data-skill-group={g}>
          <div style={{ ...note, fontWeight: 600 }}>{t(GROUP_KEYS[g])}</div>
          {info && <div style={note} role="status">{info}</div>}
          {items.map(row => <button key={row.id} type="button" role="option" tabIndex={-1}
            id={id + '-' + row.id} aria-selected={!!selected && selected.id === row.id}
            aria-disabled={shell} disabled={shell} onClick={() => pick(row)}
            style={{ display: 'block', textAlign: 'start', width: '100%', border: 0, borderRadius: T.radiusSm,
              background: selected && selected.id === row.id ? T.bgHover : 'transparent', padding: '6px 8px',
              color: shell ? T.textMuted : T.textPrimary, cursor: shell ? 'default' : 'pointer', overflowWrap: 'anywhere' }}>
            <span style={{ fontWeight: 600 }}>{row.name}</span>
            {row.description && <span style={{ display: 'block', color: shell ? T.textMuted : T.textSecondary, fontSize: '0.75rem' }}>{row.description}</span>}
          </button>)}
        </div>;
      })}
      {!rows.length && !groups.some(g => message(g)) && <div style={note}>{t('terminal.skillsNoMatches')}</div>}
    </div>
  </div>;
}
