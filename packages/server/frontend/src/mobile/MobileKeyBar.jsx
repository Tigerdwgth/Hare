import { useId, useLayoutEffect, useRef, useState } from 'react';
import { KEY_SEQUENCES } from './key-sequences';
import { KEY_PRESS } from './key-press';
import { useKeyRepeat } from './useKeyRepeat';
import { SLASH_COMMANDS } from '../slash-commands';
import { continueLine } from '../agent-line';
import { useT } from '../i18n/react';
import { Icon } from '../icons';
import TerminalMoreKeys from '../TerminalMoreKeys';
import './terminal-controls.css';

/** 按键条上的键。按钮一格挨一格、一直到屏幕底边，好按；看得见的键帽是里面的 .mobile-key-cap */
function BarKey({ label, icon, title, className = '', ...rest }) {
  return <button type="button" {...KEY_PRESS} title={title} aria-label={title} className={`mobile-key ${className}`} {...rest}>
    <span className="mobile-key-cap">{icon ? <Icon name={icon} size={20} /> : label}</span>
  </button>;
}

function ArrowKey({ icon, title, onSend, enabled }) {
  return <BarKey icon={icon} title={title} {...useKeyRepeat(onSend, enabled)} />;
}

/** Where the nine keys have room for /clear and /compact beside them, every key at its least width, and where for Model too. Half of an 8.8" tablet (960 x 640) is 474px */
const SLASH_BAR = 468, MODEL_BAR = 556;

const SLASH_ICONS = { '/clear': 'eraser', '/compact': 'compress' };

/** 「更多」里的一格：图标在上，字在下 */
function PanelKey({ icon, label, title = label, disabled, onClick, ...rest }) {
  return <button type="button" {...KEY_PRESS} title={title} aria-label={title} disabled={disabled} className="mobile-key" onClick={onClick} {...rest}>
    <Icon name={icon} size={20} /><span>{label}</span>
  </button>;
}

function PanelGroup({ label, disabled, children }) {
  const id = useId();
  return <fieldset role="group" disabled={disabled} aria-labelledby={id}>
    <div id={id} className="mobile-more-label">{label}</div>
    <div className="mobile-more-grid">{children}</div>
  </fieldset>;
}

/** 「更多」里的内容。点了「模型」就换成选择面板，收起后再打开又是这些键 */
function MorePanel({ open, picker, children }) {
  const [picking, setPicking] = useState(false);
  if (picking && !open) setPicking(false);
  return picking ? picker : children(() => setPicking(true));
}

/** 输入框右端的发送键；AGY 的会话左边多一个 Alt M（不排队，立刻发）。有没有字或附件决定它的样子，点了都是同一件事 */
export function MobileSendKeys({ hasText, harness, disabled, onSend, onSendNow }) {
  const t = useT();
  return <div className="mobile-send-keys">
    {harness === 'agy' && <button type="button" {...KEY_PRESS} title={t('terminal.sendNowTitle')} aria-label={t('terminal.sendNowTitle')}
      disabled={disabled} className="mobile-key mobile-send-now" onClick={onSendNow}><span>Alt M</span></button>}
    <button type="button" {...KEY_PRESS} title={t('terminal.enterTitle')} aria-label={t('terminal.enterTitle')}
      disabled={disabled} className={'mobile-key mobile-send' + (hasText ? ' has-text' : '')} onClick={onSend}>
      <span><Icon name={hasText ? 'arrow-up' : 'corner-down-left'} size={20} /></span>
    </button>
  </div>;
}

/** disabled：发不出去（断线、开发机不在线）。换行只改框里的字，这时照样能用；会话结束了（ended）就全都不能用 */
export default function MobileKeyBar({
  onSendText, onSendToProgram, onInsertNewline, onPickFiles, onCopyAll, onCopyCommand,
  onPaste, onSlashCommand, onScrollToBottom, scrolledUp = false, directKeyboard, onToggleDirectKeyboard,
  permissionPending, options, picker, disabled = false, ended = false, visible = true, harness,
}) {
  const t = useT();
  const bar = useRef(null);
  const keys = useRef(null);
  // Room for keys with words on them: a tablet, half of its screen too. On a phone they are in More
  const [slashInBar, setSlashInBar] = useState(false);
  const [modelInBar, setModelInBar] = useState(false);
  const [canScroll, setCanScroll] = useState(false);
  const syncScroll = () => {
    const el = keys.current;
    setCanScroll(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  };
  useLayoutEffect(() => {
    const sync = () => {
      setSlashInBar(bar.current.clientWidth >= SLASH_BAR);
      setModelInBar(bar.current.clientWidth >= MODEL_BAR);
      syncScroll();
    };
    const observer = new ResizeObserver(sync);
    observer.observe(bar.current);
    observer.observe(keys.current);
    sync();
    return () => observer.disconnect();
  }, []);
  const send = seq => () => onSendText(seq);
  const arrow = { enabled: visible && !disabled };
  const slash = cmd => ({ title: t('terminal.slashTitle', { cmd }), onClick: () => onSlashCommand(cmd) });
  return <>
    {permissionPending && <fieldset role="group" disabled={disabled} aria-label={t('terminal.permissionAnswers')}
      className={'terminal-permission-answers' + (options.length ? ' numbered' : '')}>
      {(options.length ? options : ['1', '2', '3', 'y', 'n']).map(label =>
        <button type="button" {...KEY_PRESS} key={label} title={label} className="mobile-key" onClick={() => onSendToProgram(label[0])}><span>{label}</span></button>)}
    </fieldset>}
    <fieldset ref={bar} disabled={ended} className="mobile-terminal-keys">
      <fieldset disabled={disabled} className={'mobile-key-scroll-wrap' + (canScroll ? ' can-scroll' : '')}>
        <div ref={keys} className="mobile-key-scroll" onScroll={syncScroll}>
          <BarKey label="Esc" title="Escape" onClick={send(KEY_SEQUENCES.esc)} />
          <BarKey label="^C" title={t('mobile.ctrlCTitle')} onClick={send(KEY_SEQUENCES.ctrlC)} />
          <BarKey icon="arrow-right-to-line" title="Tab" onClick={send(KEY_SEQUENCES.tab)} />
          <div role="group" aria-label={t('terminal.keyDirections')} className="mobile-arrow-keys">
            <ArrowKey {...arrow} icon="arrow-left" title={t('mobile.keyLeft')} onSend={send(KEY_SEQUENCES.left)} />
            <ArrowKey {...arrow} icon="arrow-down" title={t('mobile.keyDown')} onSend={send(KEY_SEQUENCES.down)} />
            <ArrowKey {...arrow} icon="arrow-up" title={t('mobile.keyUp')} onSend={send(KEY_SEQUENCES.up)} />
            <ArrowKey {...arrow} icon="arrow-right" title={t('mobile.keyRight')} onSend={send(KEY_SEQUENCES.right)} />
          </div>
          <BarKey icon="arrow-down-to-line" title={t('terminal.scrollLatestTitle')} onClick={onScrollToBottom} className={scrolledUp ? 'on' : ''} />
          {slashInBar && harness !== 'shell' && SLASH_COMMANDS.map(cmd => <BarKey key={cmd} label={cmd} {...slash(cmd)} className="mobile-key-wide" />)}
        </div>
      </fieldset>
      {modelInBar && picker && <TerminalMoreKeys mobile visible={visible} label={t('terminal.model')} title={t('terminal.modelTitle')}>{open => open && picker}</TerminalMoreKeys>}
      <TerminalMoreKeys mobile visible={visible}>{open => <MorePanel open={open} picker={picker}>{pick => <>
        <PanelGroup label={t('terminal.keyControl')}>
          <PanelKey icon="shift" label="Shift ←" title={t('mobile.keyShiftLeft')} disabled={disabled} onClick={send(KEY_SEQUENCES.shiftLeft)} />
          <PanelKey icon="text-wrap" label={t('terminal.newline')} title={t('terminal.newlineTitle')} onClick={onInsertNewline} />
        </PanelGroup>
        {harness !== 'shell' && <PanelGroup label={t('terminal.keyAgent')} disabled={disabled}>
          <PanelKey icon="play" label={t('terminal.continue')} title={t('mobile.resumeTitle')} onClick={() => onSendToProgram(continueLine(harness))} />
          {!slashInBar && SLASH_COMMANDS.map(cmd => <PanelKey key={cmd} icon={SLASH_ICONS[cmd]} label={cmd} {...slash(cmd)} />)}
          {!modelInBar && picker && <PanelKey icon="settings" label={t('terminal.model')} title={t('terminal.modelTitle')} data-keep-open onClick={pick} />}
        </PanelGroup>}
        <PanelGroup label={t('mobile.keyClipboardFiles')} disabled={disabled}>
          <PanelKey icon="copy" label={t('common.copy')} title={t('mobile.copyTitle')} onClick={onCopyAll} />
          <PanelKey icon="terminal" label={t('terminal.copyCommand')} title={t('mobile.copyCommandTitle')} onClick={onCopyCommand} />
          <PanelKey icon="clipboard" label={t('terminal.paste')} title={t('mobile.pasteTitle')} onClick={onPaste} />
          <PanelKey icon="image" label={t('mobile.filesKey')} title={t('terminal.attachTitle')} onClick={onPickFiles} />
        </PanelGroup>
        <button type="button" {...KEY_PRESS} role="switch" aria-checked={directKeyboard} disabled={disabled} className="mobile-key mobile-direct"
          title={directKeyboard ? t('mobile.directOnTitle') : t('mobile.directOffTitle')} onClick={onToggleDirectKeyboard}>
          <Icon name="keyboard" size={20} />
          <span className="mobile-direct-text">{t('mobile.directKey')}<small>{t('mobile.directHint')}</small></span>
          <span className="mobile-switch" />
        </button>
      </>}</MorePanel>}</TerminalMoreKeys>
    </fieldset>
  </>;
}
