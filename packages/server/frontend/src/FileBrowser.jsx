import { useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { parseWsMessage } from './ws-message';
import { useTheme } from './theme';
import { launchChoices } from './launch-config';
import { loadLastDir, saveLastDir } from './machine-prefs';
import { breadcrumbs, parentDir, basename } from './path-utils';
import { placeLaunchMenu } from './menu-placement';
import { shortMachineId } from './machine-name';
import { compareSessionActivity } from './session-list-utils';
import { expectReply } from './awaited-replies';
import { newRequestId } from './docs/doc-client';
import { docKindOf } from './docs/doc-paths';
import useMachinePreference from './useMachinePreference';
import { useT } from './i18n/react';
import { describeServerMessage } from './i18n/server-errors';
import { describeNotes } from './i18n/server-notes';
import { Icon } from './icons';

// 目录树里的小幽灵按钮（启动 / vim / 上一级 / 家目录）同款
const iconBtn = (T) => ({
  background: 'none', border: `1px solid ${T.border}`,
  color: T.textMuted, borderRadius: '4px',
  cursor: 'pointer', padding: '1px 6px', fontSize: T.fontCaption,
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  flexShrink: 0, transition: 'background-color 0.12s, border-color 0.12s, color 0.12s, opacity 0.12s, box-shadow 0.12s',
});

// 启动菜单（播放图标按钮）。原来是按钮旁的 absolute 定位、right:0 横排一行，选项一多（codex/claude/gemini/
// opencode/bash/zsh）就向左伸出侧栏，被侧栏的 overflow 裁掉，codex 那一头完全看不到。
// 现在竖排、挂到 body 上用 fixed 定位，按实测尺寸夹进视口：不受侧栏宽度、滚动容器、父级 transform 影响。
function LaunchMenu({ path, choices, onLaunch, T }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);   // null = 还没量过尺寸，先隐身渲染一帧
  const anchorRef = useRef(null);
  const menuRef = useRef(null);

  function handleOpen(e) {
    e.stopPropagation();
    setPos(null);
    setOpen(v => !v);
  }

  // 打开后量按钮与菜单的真实尺寸再定位（绘制前完成，不会闪一下）。上方的内容晚到会把按钮挤走，
  // 菜单要跟着走：停在原处会盖住按钮，想再点一次关掉它就成了启动第一项
  useLayoutEffect(() => {
    if (!open) return undefined;
    let frame = 0, last = null;
    const follow = () => {
      const anchor = anchorRef.current.getBoundingClientRect();
      if (anchor.top !== last?.top || anchor.left !== last.left) {
        last = anchor;
        const menu = menuRef.current.getBoundingClientRect();
        setPos(placeLaunchMenu(anchor, { width: menu.width, height: menu.height }, { width: window.innerWidth, height: window.innerHeight }));
      }
      frame = requestAnimationFrame(follow);
    };
    follow();
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const placed = pos !== null;
  useLayoutEffect(() => {
    if (placed) menuRef.current.querySelector('[role="menuitem"]').focus({ preventScroll: true });
  }, [placed]);

  // 点击外部关闭；fixed 定位的菜单不跟着滚动 / 缩放走，发生这两件事也直接收起
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const outside = e => { if (!anchorRef.current.contains(e.target)) close(); };
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [open]);

  return (
    <div style={{ display: 'inline-flex', alignItems: 'center' }}>
      <button
        ref={anchorRef}
        className="dir-launch"
        title={t('terminal.browserLaunchIn', { path })}
        aria-label={t('terminal.browserLaunchIn', { path })}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={handleOpen}
        style={iconBtn(T)}
      ><Icon name="play" size={11} /></button>
      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={t('terminal.browserLaunchIn', { path })}
          onPointerDown={e => e.stopPropagation()}
          onKeyDown={e => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setOpen(false);
              anchorRef.current.focus();
            }
          }}
          style={{
            position: 'fixed',
            left: pos ? `${pos.left}px` : 0, top: pos ? `${pos.top}px` : 0,
            visibility: pos ? 'visible' : 'hidden',
            display: 'flex', flexDirection: 'column', gap: '3px', zIndex: 1000,
            background: T.bgCard,
            border: `1px solid ${T.border}`,
            borderRadius: '6px',
            padding: '4px',
            boxShadow: '0 4px 12px rgba(0,0,0,0.4)',
          }}>
          {choices.map(({ label, cmd }) => (
            <button
              key={label}
              role="menuitem"
              title={cmd.join(' ')}
              onClick={e => { e.stopPropagation(); onLaunch(path, cmd); setOpen(false); }}
              style={{
                background: 'none', border: `1px solid ${T.borderAccent}`,
                color: T.accent, borderRadius: '4px',
                cursor: 'pointer', padding: '3px 10px', fontSize: T.fontCaption,
                fontFamily: 'monospace', whiteSpace: 'nowrap', textAlign: 'left',
              }}
            >{label}</button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}

// 发出 list_dir 之后等这么久还没有回执，就不再转「加载中…」：开发机处理失败时回的是 pty_error 而不是 dir_entries，
// 旧 relay 在开发机离线时也什么都不回
const LIST_DIR_TIMEOUT_MS = 15_000;

/** relay 按忙闲给新会话推荐的机器：打开这一页时问一次，换了连接再问 */
function useSuggestedMachine(ws) {
  const [suggested, setSuggested] = useState(null);
  useEffect(() => {
    if (!ws) return undefined;
    const requestId = newRequestId();
    const request = () => ws.send(JSON.stringify({ type: 'suggest_machines', requestId, purpose: 'new_session' }));
    const answered = event => {
      const msg = parseWsMessage(event);
      if (msg?.type === 'machine_suggestions' && msg.requestId === requestId) setSuggested(msg.machines.find(m => !m.blockers.length) ?? null);
    };
    ws.addEventListener('message', answered);
    if (ws.readyState === WebSocket.OPEN) request();
    else ws.addEventListener('open', request, { once: true });
    return () => {
      ws.removeEventListener('message', answered);
      ws.removeEventListener('open', request);
    };
  }, [ws]);
  return suggested;
}

function DirTree({ ws, machineId, rootPath, choices, onLaunch, onPreviewMd, onNavigate }) {
  const T = useTheme();
  const t = useT();
  const [listing, setListing] = useState(null);
  const [expanded, setExpanded] = useState({});
  const [timedOut, setTimedOut] = useState(false);
  const [attempt, setAttempt] = useState(0);   // 点「重试」加一，重新列一次

  useEffect(() => {
    if (!ws || !machineId) return;
    let timer = 0;
    const handler = (e) => {
      const msg = parseWsMessage(e);
      // machineId + path 一起认：别的机器（或别的浏览器）列同一路径的回执不能塞进这棵树
      if (msg?.type === 'dir_entries' && msg.machineId === machineId && msg.path === rootPath) {
        clearTimeout(timer);
        setTimedOut(false);
        setListing(msg);
      }
    };
    // 超时从请求真正发出时算起（握手中的连接要等它 open）；迟到的回执照样会把提示换成列表
    const request = () => {
      const requestId = newRequestId();
      expectReply(ws, requestId);
      ws.send(JSON.stringify({ type: 'list_dir', machineId, path: rootPath, requestId }));
      timer = setTimeout(() => setTimedOut(true), LIST_DIR_TIMEOUT_MS);
    };
    ws.addEventListener('message', handler);
    // 连接开着才发。断线重连时 Dashboard 的任何一次重渲染都可能把**还在握手**的新连接传进来，
    // 对 CONNECTING 的 WebSocket 调 send 会抛 InvalidStateError —— 这里是 effect，没有错误边界接，
    // 抛出去整棵 React 树被卸载，页面白屏。还在握手就等它 open；已经关掉的旧连接什么都不发，
    // 新连接 open 后 Dashboard 重渲染把它传进来，这个 effect 随之重跑。
    if (ws.readyState === WebSocket.OPEN) request();
    else ws.addEventListener('open', request, { once: true });
    return () => {
      clearTimeout(timer);
      ws.removeEventListener('message', handler);
      ws.removeEventListener('open', request);
    };
  }, [ws, machineId, rootPath, attempt]);

  const retry = () => { setListing(null); setTimedOut(false); setAttempt(n => n + 1); };
  const failed = (text) => <div role="alert" style={{ color: T.danger, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, padding: '0.25rem 0.4rem' }}>
    <span>{text}</span>
    <button type="button" onClick={retry} style={iconBtn(T)}>{t('common.retry')}</button>
  </div>;
  // 已经列出来的不因为一次刷新（重连后重列）超时就换成错误
  if (!listing && timedOut) return failed(t('terminal.browserListTimeout'));
  if (!listing) return (
    <div style={{ color: T.textMuted, fontSize: T.fontCaption, padding: '0.25rem 0.75rem' }}>{t('common.loading')}</div>
  );
  if (listing.error || listing.code) return failed(describeServerMessage(listing));

  // 能在预览里打开的文档：markdown 与 html（与文档面板同一份判据）
  const isDoc = (name) => docKindOf(name) !== null;

  return (
    <div>
      <style>{`.dir-row:hover { background: ${T.bgHover} !important; } .dir-launch:hover { background: ${T.accentDim} !important; color: ${T.accent} !important; }
        .dir-entry { flex: 1; min-width: 0; padding: 0; border: 0; background: none; font: inherit; font-size: 0.75rem; text-align: left; cursor: pointer; }
        .dir-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }`}</style>
      {listing.entries.map(entry => (
        <div key={entry.path}>
          <div
            className="dir-row"
            style={{
              display: 'flex', alignItems: 'center', padding: '0.2rem 0.4rem',
              gap: '4px', borderRadius: T.radiusSm, cursor: 'pointer',
              transition: 'background 0.1s',
            }}
          >
            {entry.type === 'dir' ? (
              <>
                <button type="button" className="dir-entry" aria-expanded={!!expanded[entry.path]}
                  style={{ display: 'flex', alignItems: 'center', gap: 4, color: T.textSecondary }}
                  onClick={() => setExpanded(p => ({ ...p, [entry.path]: !p[entry.path] }))}
                  onDoubleClick={() => onNavigate?.(entry.path)}
                  title={t('terminal.browserDirTitle')}
                >
                  <Icon name={expanded[entry.path] ? 'chevron-down' : 'chevron-right'} size={12} style={{ color: T.textMuted, flexShrink: 0 }} />
                  <Icon name={expanded[entry.path] ? 'folder-open' : 'folder'} size={14} style={{ color: T.textMuted, flexShrink: 0 }} />
                  <span className="dir-name">{entry.name}</span>
                </button>
                <LaunchMenu path={entry.path} choices={choices} onLaunch={onLaunch} T={T} />
              </>
            ) : (
              <>
                <span style={{ width: '12px', flexShrink: 0 }} />
                <Icon name={isDoc(entry.name) ? 'file-text' : 'file'} size={14} style={{ color: isDoc(entry.name) ? T.accent : T.textMuted, flexShrink: 0 }} />
                {isDoc(entry.name)
                  ? <button type="button" className="dir-entry dir-name" style={{ color: T.accent }} onClick={() => onPreviewMd(entry.path)}>{entry.name}</button>
                  : <span className="dir-name" style={{ flex: 1, fontSize: T.fontCaption, color: T.textMuted }}>{entry.name}</span>}
                <button
                  className="dir-launch"
                  title={`vim ${entry.path}`}
                  onClick={e => {
                    e.stopPropagation();
                    onLaunch(parentDir(entry.path), ['vim', entry.path]);
                  }}
                  style={iconBtn(T)}
                >vim</button>
              </>
            )}
          </div>
          {entry.type === 'dir' && expanded[entry.path] && (
            <div style={{ paddingLeft: '14px' }}>
              <DirTree ws={ws} machineId={machineId} rootPath={entry.path} choices={choices} onLaunch={onLaunch} onPreviewMd={onPreviewMd} onNavigate={onNavigate} />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

// 目录页独立记住目标机；按机器重挂内容，目录与回执不会沿用上一台。
export default function FileBrowser(props) {
  const T = useTheme();
  const t = useT();
  const { machineId, choose, storageFailed } = useMachinePreference(props.machines);
  return <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
    <div style={{ padding: '6px 8px', borderBottom: `1px solid ${T.border}` }}>
      <select aria-label={t('dashboard.pickMachine')} value={machineId} onChange={e => choose(e.target.value)}
        style={{ maxWidth: '100%', padding: '3px 6px', background: T.bgBase, border: `1px solid ${T.border}`, borderRadius: T.radiusSm, color: T.textPrimary, fontSize: T.fontCaption }}>
        {props.machines.map(m => <option key={m.machineId} value={m.machineId}>{shortMachineId(m.machineId)}</option>)}
      </select>
      {storageFailed && <p role="alert" style={{ color: T.danger }}>{t('dashboard.machinePreferenceFailed')}</p>}
    </div>
    {machineId ? <MachineFiles key={machineId} {...props} machineId={machineId} onSelectMachine={choose} />
      : <p>{t('mobile.noOnlineMachines')}</p>}
  </div>;
}

function MachineFiles({ ws, machineId, machines, activeSessions, onLaunch, onPreviewMd, onSelectMachine }) {
  const T = useTheme();
  const t = useT();
  const machine = machines.find(m => m.machineId === machineId);
  const homeDir = machine.defaultWorkDir;
  const choices = launchChoices(machine);
  const recentDirs = useMemo(() => {
    const sessions = activeSessions.filter(s => s.machineId === machineId && s.cwd).sort(compareSessionActivity);
    return [...new Set(sessions.map(s => s.cwd))].slice(0, 5);
  }, [activeSessions, machineId]);

  // 起始目录：这台机器上次浏览到哪就回哪 → 其次开发机配置的 defaultWorkDir
  // → 再次最近用过的目录 → 兜底根目录。
  // treeRoot = 当前浏览的目录；draft = 用户正在输入的草稿（null 表示没在编辑）。
  // 两个 state 各自独立，不需要每次导航都成对同步。
  const [treeRoot, setTreeRoot] = useState(() => loadLastDir(machineId) || homeDir || recentDirs[0] || '/');
  const [draft, setDraft] = useState(null);
  const [directoryStorageFailed, setDirectoryStorageFailed] = useState(false);
  useEffect(() => {
    try { saveLastDir(machineId, treeRoot); setDirectoryStorageFailed(false); }
    catch { setDirectoryStorageFailed(true); }
  }, [machineId, treeRoot]);
  const pathValue = draft ?? treeRoot;

  const goTo = (path) => {
    const p = String(path || '').trim();
    if (!p) return;
    setTreeRoot(p);
    setDraft(null);
  };

  const suggested = useSuggestedMachine(ws);

  // 把来源机器和路径交给启动表单；换目标机后使用那台机器自己的默认目录。
  const launchWithMachine = (path, cmd) => onLaunch(path, cmd, machineId);

  return (
    <div style={{
      flex: 1, overflowY: 'auto',
      padding: '0.5rem',
      fontSize: T.fontCaption,
    }}>
      {directoryStorageFailed && <p role="alert" style={{ color: T.danger }}>{t('dashboard.machinePreferenceFailed')}</p>}
      <style>{`.recent-tag:hover { background: ${T.accentDim} !important; border-color: ${T.borderAccent} !important; color: ${T.accent} !important; } .path-input:focus { border-color: ${T.borderAccent} !important; box-shadow: 0 0 0 2px ${T.accentDim}; } .crumb:hover { background: ${T.bgHover} !important; color: ${T.accent} !important; }`}</style>

      {suggested && (
        <div className="machine-suggestion" style={{ marginBottom: '0.5rem', fontSize: T.fontCaption, color: T.textMuted, lineHeight: 1.5 }}>
          {t.rich('terminal.browserSuggested', { machine: <span style={{ color: T.accent, fontWeight: 600 }}>{shortMachineId(suggested.machineId)}</span> })}
          {suggested.reasons?.length > 0 && t('terminal.browserSuggestedReasons', { reasons: describeNotes(suggested.reasons, suggested.reasonCodes).join(' · ') })}
          {suggested.machineId !== machineId && (
            <button
              type="button"
              onClick={() => onSelectMachine(suggested.machineId)}
              style={{ marginLeft: '6px', background: 'none', border: `1px solid ${T.borderAccent}`, color: T.accent, borderRadius: T.radiusPill, cursor: 'pointer', padding: '0 6px', fontSize: T.fontCaption }}
            >{t('terminal.browserUseIt')}</button>
          )}
        </div>
      )}

      {/* 最近目录 — 标签云 */}
      {recentDirs.length > 0 && (
        <div style={{ marginBottom: '0.6rem' }}>
          <div style={{ color: T.textMuted, fontSize: T.fontCaption, fontWeight: 600, letterSpacing: '0.05em', textTransform: 'uppercase', marginBottom: '0.35rem' }}>{t('terminal.browserRecent')}</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
            {recentDirs.map(dir => (
              <button
                key={dir}
                className="recent-tag"
                onClick={() => launchWithMachine(dir)}
                title={dir}
                style={{
                  background: T.bgHover, border: `1px solid ${T.border}`,
                  color: T.textSecondary, borderRadius: T.radiusPill,
                  cursor: 'pointer', padding: '2px 8px', fontSize: T.fontCaption,
                  fontFamily: T.fontSans, transition: 'background-color 0.12s, border-color 0.12s, color 0.12s, opacity 0.12s, box-shadow 0.12s',
                  maxWidth: '120px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}
              >
                {basename(dir)}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 目录树 */}
      <div style={{ borderTop: `1px solid ${T.border}`, paddingTop: '0.5rem' }}>
        {/* 面包屑：路径每一段都可点，跳上几级不用连按「上一级」 */}
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '1px', marginBottom: '0.3rem' }}>
          {breadcrumbs(treeRoot).map((seg, i) => (
            <span key={`${seg.path || 'gap'}-${i}`} style={{ display: 'inline-flex', alignItems: 'center' }}>
              {i > 0 && <span style={{ color: T.textMuted, fontSize: T.fontCaption, margin: '0 1px' }}>/</span>}
              {seg.path ? (
                <button
                  className="crumb"
                  onClick={() => goTo(seg.path)}
                  title={seg.path}
                  style={{
                    background: 'none', border: 'none', padding: '0 2px',
                    color: seg.path === treeRoot ? T.accent : T.textSecondary,
                    fontSize: T.fontCaption, fontFamily: T.fontMono,
                    cursor: 'pointer', borderRadius: '3px',
                    maxWidth: '90px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}
                >{seg.label}</button>
              ) : (
                <span style={{ color: T.textMuted, fontSize: T.fontCaption, padding: '0 2px' }}>{seg.label}</span>
              )}
            </span>
          ))}
        </div>
        {/* 路径栏：上一级 / 默认工作目录 / 可编辑路径 / 就地启动。
            启动按钮直接在输入框里的目录开终端 —— 不必先回上一级再到树里找那一行。 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginBottom: '0.4rem' }}>
          <button
            title={t('terminal.browserParent')}
            aria-label={t('terminal.browserParent')}
            onClick={() => goTo(parentDir(treeRoot))}
            style={iconBtn(T)}
          ><Icon name="arrow-up" size={13} /></button>
          {homeDir && (
            <button
              title={t('terminal.browserHome', { path: homeDir })}
              aria-label={t('terminal.browserHome', { path: homeDir })}
              onClick={() => goTo(homeDir)}
              style={iconBtn(T)}
            ><Icon name="home" size={13} /></button>
          )}
          <input
            className="path-input"
            value={pathValue}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') goTo(pathValue); }}
            placeholder={t('terminal.browserPathPlaceholder')}
            style={{
              flex: 1, minWidth: 0, background: T.bgInput, border: `1px solid ${T.border}`,
              color: T.textPrimary, borderRadius: T.radiusSm,
              padding: '2px 6px', fontSize: T.fontCaption, outline: 'none',
              fontFamily: T.fontMono, transition: 'border-color 0.15s',
            }}
          />
          <LaunchMenu path={pathValue.trim()} choices={choices} onLaunch={launchWithMachine} T={T} />
        </div>
        <DirTree
          key={treeRoot}
          ws={ws}
          machineId={machineId}
          rootPath={treeRoot}
          choices={choices}
          onLaunch={launchWithMachine}
          onPreviewMd={path => onPreviewMd(path, machineId)}
          onNavigate={goTo}
        />
      </div>
    </div>
  );
}
