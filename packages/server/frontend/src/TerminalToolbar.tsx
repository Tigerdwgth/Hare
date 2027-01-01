import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useT } from './i18n/react';
import { useTheme } from './theme';
import { KEEP_FOCUS } from './mobile/key-press';
import { KEY_SEQUENCES } from './mobile/key-sequences';
import { SLASH_COMMANDS } from './slash-commands';
import TerminalMoreKeys from './TerminalMoreKeys';

type Props = {
  shell: boolean; disabled: boolean;
  sendKey: (key: string) => void; sendLine: () => void; sendNow?: () => void; insertNewline: () => void;
  scrollToBottom: () => void; resume: () => void; slash: (cmd: string) => void;
  /** What the Model key opens; none for an agent that cannot be switched */
  picker?: ReactNode;
  copy: () => void; copyCommand: () => void; paste: () => void;
};

/** After the up and down arrows, which the lists it opens are used with. In a pane too narrow for the key the choices are in More themselves. */
const MODEL_RANK = 7.5;

export default function TerminalToolbar(props: Props) {
  const t = useT();
  const T = useTheme();
  const row = useRef<HTMLFieldSetElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const [priority, setPriority] = useState(Infinity);
  const groups = [t('terminal.keyDirections'), t('terminal.keyControl'), t('terminal.keyAgent'), t('terminal.keyClipboard')];
  const { up, down, left, right, esc, tab, ctrlC } = KEY_SEQUENCES;
  const action = (group: number, rank: number, label: string, title: string, run: () => void) => ({ group, rank, label, title, run });
  const keys = [
    action(0, 6, '↑', t('mobile.keyUp'), () => props.sendKey(up)),
    action(0, 7, '↓', t('mobile.keyDown'), () => props.sendKey(down)),
    action(0, 9, '←', t('mobile.keyLeft'), () => props.sendKey(left)),
    action(0, 10, '→', t('mobile.keyRight'), () => props.sendKey(right)),
    action(0, 8, t('terminal.scrollLatest'), t('terminal.scrollLatestTitle'), props.scrollToBottom),
    action(1, 3, 'Esc', 'Escape', () => props.sendKey(esc)),
    action(1, 4, '^C', t('mobile.ctrlCTitle'), () => props.sendKey(ctrlC)),
    action(1, 5, '⏎', t('terminal.enterTitle'), props.sendLine),
    ...(props.sendNow ? [action(1, 5.5, 'Alt M', t('terminal.sendNowTitle'), props.sendNow)] : []),
    action(1, 12, '⇥', 'Tab', () => props.sendKey(tab)),
    action(1, 13, t('terminal.newline'), t('terminal.newlineTitle'), props.insertNewline),
    ...(props.shell ? [] : [
      action(2, 14, t('terminal.continue'), t('mobile.resumeTitle'), props.resume),
      // In sight in half a tablet screen too: only the keys an answer needs come before them
      ...SLASH_COMMANDS.map((cmd, i) => action(2, 5.6 + i / 10, cmd, t('terminal.slashTitle', { cmd }), () => props.slash(cmd))),
    ]),
    ...(props.picker ? [action(2, MODEL_RANK, t('terminal.model'), t('terminal.modelTitle'), () => {})] : []),
    action(3, 1, t('common.copy'), t('mobile.copyTitle'), props.copy),
    action(3, 2, t('terminal.paste'), t('mobile.pasteTitle'), props.paste),
    action(3, 11, t('terminal.copyCommand'), t('terminal.copyCommandTitle'), props.copyCommand),
  ];

  // The labels vary with language and font preferences. Measure their intrinsic
  // widths off-layout so opening the overflow menu never changes the result.
  useLayoutEffect(() => {
    const fit = () => {
      const width = row.current!.clientWidth;
      if (!width) return;
      const sizes = [...measure.current!.children].map(el => ({
        width: el.getBoundingClientRect().width, group: el.getAttribute('data-group')!,
        rank: Number(el.getAttribute('data-rank')),
      })).sort((a, b) => a.rank - b.rank);
      const seen = new Set<string>();
      let used = 16;
      let max = 0;
      for (const [index, key] of sizes.entries()) {
        used += key.width + (seen.has(key.group) ? 4 : seen.size ? 9 : 0);
        seen.add(key.group);
        // Reserve the overflow button only when some keys will be in the menu.
        if (used + (index < sizes.length - 1 ? 40 : 0) <= width) max = key.rank;
      }
      setPriority(max);
    };
    const observer = new ResizeObserver(fit);
    observer.observe(row.current!);
    observer.observe(measure.current!);
    fit();
    return () => observer.disconnect();
  }, [t, props.shell, !props.picker]);   // eslint-disable-line react-hooks/exhaustive-deps

  const keyStyle: CSSProperties = { display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    minWidth: 'max(36px, var(--hare-control-size))', minHeight: 'max(36px, var(--hare-control-size))',
    padding: '0 7px', flexShrink: 0, whiteSpace: 'nowrap', fontVariantEmoji: 'text',
    fontFamily: T.fontMono, fontSize: T.fontCaption, border: `1px solid ${T.termBorder}`,
    borderRadius: T.radiusSm, background: T.termPanel, color: T.termText };
  const button = (key: typeof keys[number]) => <button key={key.rank} type="button" title={key.title}
    style={{ ...keyStyle, cursor: props.disabled ? 'default' : 'pointer' }} {...KEEP_FOCUS} onClick={key.run}>{key.label}</button>;
  const inRow = (key: typeof keys[number]) => key.rank === MODEL_RANK
    ? <TerminalMoreKeys key={key.rank} label={key.label} title={key.title}>{open => open && props.picker}</TerminalMoreKeys> : button(key);
  const overflow = keys.filter(key => key.rank > priority);
  return <fieldset disabled={props.disabled} ref={row} className="terminal-toolbar"
    style={{ position: 'relative', flexShrink: 0, border: 0, minWidth: 0, margin: 0, padding: '4px 8px',
      display: 'flex', columnGap: 4, alignItems: 'stretch', background: T.termBase, opacity: props.disabled ? 0.45 : 1 }}>
    <div aria-hidden="true" style={{ position: 'absolute', width: 0, height: 0, overflow: 'hidden', visibility: 'hidden' }}>
      <div ref={measure} style={{ display: 'flex', width: 'max-content' }}>{keys.map(key =>
        <span key={key.rank} data-group={key.group} data-rank={key.rank} style={keyStyle}>{key.label}</span>)}</div>
    </div>
    {groups.map((name, group) => {
      const visible = keys.filter(key => key.group === group && key.rank <= priority);
      const separator = keys.some(key => key.group < group && key.rank <= priority);
      return visible.length > 0 && <div role="group" aria-label={name} key={group}
        style={{ display: 'flex', gap: 4, paddingLeft: separator ? 4 : 0,
          borderLeft: separator ? `1px solid ${T.termBorder}` : undefined }}>{visible.map(inRow)}</div>;
    })}
    {overflow.length > 0 && <TerminalMoreKeys>{open => <>
      {overflow.filter(key => key.rank !== MODEL_RANK).map(button)}
      {open && overflow.some(key => key.rank === MODEL_RANK) && props.picker}
    </>}</TerminalMoreKeys>}
  </fieldset>;
}
