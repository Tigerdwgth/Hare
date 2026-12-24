import { useEffect, useRef, useState } from 'react';
import { KEY_SEQUENCES } from './key-sequences';
import { SLASH_COMMANDS } from '../slash-commands';
import { useT } from '../i18n/react';
import { Icon } from '../icons';
import TerminalMoreKeys from '../TerminalMoreKeys';
import './terminal-controls.css';

/** 样子都在 terminal-controls.css：工具条上平铺，「更多」和确认选项里是一个个小块 */
function KeyButton({ label, title = label, onClick, className = '', icon }) {
  return <button type="button" title={title} aria-label={title} className={`mobile-key ${className}`}
    onPointerDown={event => event.preventDefault()} onClick={onClick}>
    {icon && <Icon name={icon} size={16} />}<span>{label}</span>
  </button>;
}

export default function MobileKeyBar({
  onSendText, onSendToProgram, onSendLine, onSendNow, onInsertNewline, onPickImage, onCopyAll, onCopyCommand,
  onPaste, onSlashCommand, onScrollToBottom, directKeyboard, onToggleDirectKeyboard,
  permissionPending, options, disabled = false, harness,
}) {
  const t = useT();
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
  const send = seq => () => onSendText(seq);
  return <>
    {permissionPending && !disabled && <div role="group" aria-label={t('terminal.permissionAnswers')}
      className={'terminal-permission-answers' + (options.length ? ' numbered' : '')}>
      {(options.length ? options : ['1', '2', '3', 'y', 'n']).map(label =>
        <KeyButton key={label} label={label} onClick={() => onSendToProgram(label[0])} />)}
    </div>}
    <fieldset disabled={disabled} className="mobile-terminal-keys">
      <div className={'mobile-key-scroll-wrap' + (canScroll ? ' can-scroll' : '')}>
        <div ref={keys} className="mobile-key-scroll" onScroll={syncScroll} style={{ overflowX: 'auto' }}>
          <KeyButton label="Esc" title="Escape" onClick={send(KEY_SEQUENCES.esc)} />
          <KeyButton label="^C" title={t('mobile.ctrlCTitle')} onClick={send(KEY_SEQUENCES.ctrlC)} />
          <KeyButton label="⏎" title={t('terminal.enterTitle')} onClick={onSendLine} className="sign send" />
          {harness === 'agy' && <KeyButton label="Alt M" title={t('terminal.sendNowTitle')} onClick={onSendNow} className="send-now" />}
          <KeyButton label="↑" title={t('mobile.keyUp')} onClick={send(KEY_SEQUENCES.up)} className="sign" />
          <KeyButton label="↓" title={t('mobile.keyDown')} onClick={send(KEY_SEQUENCES.down)} className="sign" />
          <KeyButton label="⤓" title={t('terminal.scrollLatestTitle')} onClick={onScrollToBottom} className="sign" />
          <KeyButton label="←" title={t('mobile.keyLeft')} onClick={send(KEY_SEQUENCES.left)} className="sign" />
          <KeyButton label="→" title={t('mobile.keyRight')} onClick={send(KEY_SEQUENCES.right)} className="sign" />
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
          onClick={onToggleDirectKeyboard} className={directKeyboard ? 'on' : undefined} />
      </TerminalMoreKeys>
    </fieldset>
  </>;
}
