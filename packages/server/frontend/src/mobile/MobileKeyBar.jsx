import { useEffect, useRef, useState } from 'react';
import { KEY_SEQUENCES } from './key-sequences';
import { SLASH_COMMANDS } from '../slash-commands';
import { useT } from '../i18n/react';
import { useTheme } from '../theme';
import { Icon } from '../icons';
import TerminalMoreKeys from '../TerminalMoreKeys';
import './terminal-controls.css';

function KeyButton({ label, title = label, onClick, tone, icon }) {
  const T = useTheme();
  return <button type="button" title={title} aria-label={title}
    onPointerDown={event => event.preventDefault()} onClick={onClick}
    style={{ cursor: 'pointer', padding: '0 8px', fontSize: T.fontCaption, fontVariantEmoji: 'text',
      minHeight: 44, minWidth: 44, display: 'flex', alignItems: 'center', justifyContent: 'center',
      gap: 4, userSelect: 'none', flexShrink: 0, color: T.termText, background: T.termPanel,
      border: `1px solid ${T.termBorder}`, borderRadius: T.radiusMd, fontFamily: T.fontMono, ...tone }}>
    {icon && <Icon name={icon} size={16} />}{label}
  </button>;
}

export default function MobileKeyBar({
  onSendText, onSendToProgram, onSendLine, onInsertNewline, onPickImage, onCopyAll, onCopyCommand,
  onPaste, onSlashCommand, onScrollToBottom, directKeyboard, onToggleDirectKeyboard,
  permissionPending, options, disabled = false, harness,
}) {
  const t = useT();
  const T = useTheme();
  const keys = useRef(null);
  const [canScroll, setCanScroll] = useState(false);
  const syncScroll = () => {
    const el = keys.current;
    setCanScroll(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  };
  useEffect(() => {
    const observer = new ResizeObserver(syncScroll);
    observer.observe(keys.current);
    syncScroll();
    return () => observer.disconnect();
  }, []);
  const accent = { color: T.termAccent, borderColor: T.termBorderAccent, background: T.termAccentDim };
  const send = seq => () => onSendText(seq);
  return <>
    {permissionPending && !disabled && <div role="group" aria-label={t('terminal.permissionAnswers')}
      className={'terminal-permission-answers' + (options.length ? ' numbered' : '')}
      style={{ background: T.termBase, borderTop: `1px solid ${T.termBorder}` }}>
      {(options.length ? options : ['1', '2', '3', 'y', 'n']).map(label =>
        <KeyButton key={label} label={label} onClick={() => onSendToProgram(label[0])}
          tone={options.length ? { ...accent, width: '100%', justifyContent: 'flex-start', textAlign: 'start',
            whiteSpace: 'normal', overflowWrap: 'anywhere' } : { ...accent, flex: 1 }} />)}
    </div>}
    <fieldset disabled={disabled} className="mobile-terminal-keys"
      style={{ paddingBottom: 'calc(5px + var(--safe-bottom))', borderTop: `1px solid ${T.termBorder}`,
        background: T.termBase, '--key-fade': T.termBase }}>
      <div className={'mobile-key-scroll-wrap' + (canScroll ? ' can-scroll' : '')}>
        <div ref={keys} className="mobile-key-scroll" onScroll={syncScroll} style={{ overflowX: 'auto' }}>
          <KeyButton label="Esc" title="Escape" onClick={send(KEY_SEQUENCES.esc)} />
          <KeyButton label="^C" title={t('mobile.ctrlCTitle')} onClick={send(KEY_SEQUENCES.ctrlC)} />
          <KeyButton label="⏎" title={t('terminal.enterTitle')} onClick={onSendLine} tone={accent} />
          <KeyButton label="↑" title={t('mobile.keyUp')} onClick={send(KEY_SEQUENCES.up)} />
          <KeyButton label="↓" title={t('mobile.keyDown')} onClick={send(KEY_SEQUENCES.down)} />
          <KeyButton label="⤓" title={t('terminal.scrollLatestTitle')} onClick={onScrollToBottom} tone={accent} />
          <KeyButton label="←" title={t('mobile.keyLeft')} onClick={send(KEY_SEQUENCES.left)} />
          <KeyButton label="→" title={t('mobile.keyRight')} onClick={send(KEY_SEQUENCES.right)} />
        </div>
      </div>
      <TerminalMoreKeys mobile>
        <KeyButton label="⇥" title="Tab" onClick={send(KEY_SEQUENCES.tab)} />
        <KeyButton label="⇧←" title={t('mobile.keyShiftLeft')} onClick={send(KEY_SEQUENCES.shiftLeft)} />
        <KeyButton label={t('terminal.newline')} title={t('terminal.newlineTitle')} onClick={onInsertNewline} />
        {harness !== 'shell' && <>
          <KeyButton label={t('terminal.continue')} title={t('mobile.resumeTitle')} onClick={() => onSendToProgram(KEY_SEQUENCES.resume)} />
          {SLASH_COMMANDS.map(cmd => <KeyButton key={cmd} label={cmd} title={t('terminal.slashTitle', { cmd })} onClick={() => onSlashCommand(cmd)} />)}
        </>}
        <KeyButton icon="image" label={t('mobile.imageKey')} title={t('mobile.imageTitle')} onClick={onPickImage} />
        <KeyButton label={t('common.copy')} title={t('mobile.copyTitle')} onClick={onCopyAll} />
        <KeyButton label={t('terminal.copyCommand')} title={t('mobile.copyCommandTitle')} onClick={onCopyCommand} />
        <KeyButton label={t('terminal.paste')} title={t('mobile.pasteTitle')} onClick={onPaste} />
        <KeyButton icon="keyboard" label={t('mobile.directKey')}
          title={directKeyboard ? t('mobile.directOnTitle') : t('mobile.directOffTitle')}
          onClick={onToggleDirectKeyboard} tone={directKeyboard ? accent : undefined} />
      </TerminalMoreKeys>
    </fieldset>
  </>;
}
