import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTheme } from '../theme';
import { useT } from '../i18n/react';
import { useDialogFocus } from '../useDialogFocus';
import { Icon } from '../icons';
import { OVERLAY } from '../layers';
import { onTablet } from './tablet-halves';

// 手机版的底部动作面板（bottom sheet），替代桌面版的右键菜单。
//
// 为什么不用右键菜单那一套：触屏没有右键，桌面版 ContextMenu 是按鼠标坐标定位的弹层，
// 在手机上会飘到屏幕外、还会被软键盘顶掉。底部面板是触屏的通用解法——从下边缘升起、
// 手指够得到、每行都是大目标。
//
// 为什么不用拖拽做「把会话拖进文件夹」：拖拽库的 sensor 会和列表的滚动手势抢同一串
// touch 事件（2026-08-23 的「会话列表滑不动」就是这么来的）。手机上把「移动到哪」
// 做成显式的选择面板，既不抢手势，也比拖一段距离更准。

const BACKDROP_Z = 60;

/**
 * hanging：挂在这个按钮下面、与它右边对齐，不从底边升起。平板上顶栏的 ⋯ 和底边隔着整个屏幕。
 * @param {{ title?: string | null, subtitle?: string | null, onClose: () => void, children?: import('react').ReactNode, closeButton?: boolean,
 *   hanging?: import('react').RefObject<HTMLElement | null> }} props
 */
function Shell({ title, subtitle, onClose, children, closeButton = true, hanging }) {
  const T = useTheme();
  const t = useT();
  const panel = useDialogFocus(onClose), layer = useRef(null);
  useLayoutEffect(() => {
    if (!hanging) return undefined;
    const menu = layer.current, button = hanging.current;
    menu.showPopover();   // 顶层：左右分屏时另一半、左边的列表也盖住，点那边同样只是关掉它
    const observer = new ResizeObserver(() => {   // 转屏、分屏变了，还挂在按钮下面
      const { bottom, right } = button.getBoundingClientRect();
      Object.assign(menu.style, { paddingTop: `${bottom + 2}px`, paddingRight: `${menu.clientWidth - right}px` });
    });
    observer.observe(button.parentElement);
    return () => observer.disconnect();
  }, [hanging]);
  return (
    <div
      ref={layer} popover={hanging && 'manual'}
      className={hanging ? undefined : 'hare-fade'}   // 整层淡入时，里面的毛玻璃透得看见底下的字
      onClick={onClose}
      style={{
        ...OVERLAY, zIndex: BACKDROP_Z,
        background: T.scrim,
        display: 'flex', flexDirection: 'column', justifyContent: 'flex-end',
        // 大小照窗口给：顶层里的 100%、auto 在 Safari 里是它那一半的大小，--app-height 在有会话列表的那一列里也是
        ...hanging && { right: 'auto', width: '100vw', height: '100dvh', margin: 0, border: 0, background: 'none', justifyContent: 'flex-start', alignItems: 'flex-end', paddingBottom: 'calc(8px + var(--safe-bottom))' },
      }}
    >
      {/* 面板自身吃掉点击，否则点在面板上会穿到遮罩的 onClose */}
      <div
        className={hanging ? 'hare-fade' : 'hare-sheet-up'}
        ref={panel} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}
        onClick={e => e.stopPropagation()}
        style={{
          background: T.material, backdropFilter: 'blur(16px)', boxShadow: T.shadow,
          ...hanging ? { width: 280, maxHeight: '100%', borderRadius: T.radiusLg, border: `1px solid ${T.border}` } : {
            borderTopLeftRadius: T.radiusLg, borderTopRightRadius: T.radiusLg,
            borderTop: `1px solid ${T.border}`,
            // 底部横条区域要让位，否则最后一行按钮被系统手势条压住；横屏时摄像头那一边也一样
            padding: '0 var(--safe-right) calc(8px + var(--safe-bottom)) var(--safe-left)',
            maxHeight: 'min(84%, var(--app-height))',
          },
          display: 'flex', flexDirection: 'column', overflowY: 'auto',
          outline: 'none',
        }}
      >
        {(title || closeButton) && !hanging && <header style={{ padding: '8px 12px 8px 16px', display: 'flex', gap: T.space2, alignItems: 'center', flexShrink: 0 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{
              color: T.textPrimary, fontSize: T.fontTitle, fontWeight: 600, fontFamily: T.fontSans,
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>{title}</div>
            {subtitle && (
              <div style={{
                color: T.textSecondary, fontSize: T.fontCaption, fontFamily: T.fontSans, marginTop: 2,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>{subtitle}</div>
            )}
          </div>
          {closeButton && <button type="button" aria-label={t('common.close')} onClick={onClose} style={{
            width: 44, height: 44, padding: 0, display: 'grid', placeItems: 'center',
            background: 'none', border: 0, borderRadius: T.radiusMd, color: T.textSecondary,
          }}><Icon name="close" size={18} /></button>}
        </header>}
        {children}
      </div>
    </div>
  );
}

/**
 * 动作列表面板。
 * icon 是 src/icons 的图标名：有一项带图标，就给每行留出图标那一栏（没图标的行空着），文字对齐同一列。
 * hanging：平板上挂在这个按钮下面（见 Shell）：点旁边就关，没有标题和「取消」。
 * @param {{title?: string, subtitle?: string, onClose: () => void, hanging?: import('react').RefObject<HTMLElement | null>,
 *   items: {key:string,label:string,icon?:import('../icons').IconName,hint?:string,danger?:boolean,checked?:boolean,indent?:number,onSelect:()=>void}[]}} props
 */
export function MobileActionSheet({ title, subtitle, items, onClose, hanging: button }) {
  const T = useTheme();
  const t = useT();
  const withIcons = items.some(item => item.icon), hanging = onTablet() ? button : undefined;
  return (
    <Shell title={title} subtitle={subtitle} onClose={onClose} closeButton={false} hanging={hanging}>
      <div style={{ overflowY: 'auto', WebkitOverflowScrolling: 'touch' }}>
        {items.map((item, i) => (
          <button
            key={item.key}
            type="button"
            onClick={() => { item.onSelect(); }}
            style={{
              display: 'flex', alignItems: 'center', gap: '10px',
              width: '100%', minHeight: '50px',
              padding: `12px 16px 12px ${16 + (item.indent || 0) * 16}px`,
              background: 'none', border: 'none',
              borderTop: hanging && !i ? 0 : `1px solid ${T.border}`,
              color: item.danger ? T.danger : T.textPrimary,
              fontSize: T.fontBody, fontFamily: T.fontSans, textAlign: 'left',
            }}
          >
            {withIcons && (
              <span data-menu-icon style={{ width: '18px', height: '18px', flexShrink: 0, display: 'inline-flex' }}>
                {item.icon && <Icon name={item.icon} size={18} />}
              </span>
            )}
            <span style={{
              flex: item.hint ? '1 0 auto' : 1, minWidth: 0,
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>{item.label}</span>
            {/* 提示最多占一半多一点。放不下时先省略提示，动作名写全（英文提示普遍比中文长） */}
            {item.hint && (
              <span title={item.hint} style={{
                color: T.textMuted, fontSize: T.fontCaption, minWidth: 0, maxWidth: '60%',
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}>{item.hint}</span>
            )}
            {item.checked && <Icon name="check" size={18} style={{ color: T.accent }} />}
          </button>
        ))}
      </div>
      {!hanging && <button
        type="button"
        onClick={onClose}
        style={{
          margin: '8px 16px 0', minHeight: '46px', borderRadius: T.radiusSm,
          border: `1px solid ${T.border}`, background: 'transparent',
          color: T.textSecondary, fontSize: T.fontBody, fontFamily: T.fontSans, flexShrink: 0,
        }}
      >{t('common.cancel')}</button>}
    </Shell>
  );
}

/**
 * 输入面板（新建 / 重命名文件夹）。
 * 不用 window.prompt：iOS 上它是系统弹窗，会打断页面、样式也不受控。
 * @param {{ title: string, subtitle?: string, initial?: string, placeholder?: string, confirmLabel?: string,
 *   onConfirm: (value: string) => void, onClose: () => void }} props
 */
export function MobilePromptSheet({ title, subtitle, initial = '', placeholder, confirmLabel, onConfirm, onClose }) {
  const T = useTheme();
  const t = useT();
  const [value, setValue] = useState(initial);
  const inputRef = useRef(null);

  // 升起就聚焦并弹键盘：少让用户多点一下
  useEffect(() => { inputRef.current?.focus(); }, []);

  const submit = () => {
    const name = value.trim();
    if (!name) return;
    onConfirm(name);
  };

  return (
    <Shell title={title} subtitle={subtitle} onClose={onClose} closeButton={false}>
      <div style={{ padding: '0 16px 8px' }}>
        <input
          ref={inputRef}
          value={value}
          onChange={e => setValue(e.target.value)}
          // 输入法组合中的回车是在确认候选（iOS 拼音键盘的「确认」），不是提交：
          // 当成提交的话中文名还没上屏，建出来的就是拼音。Safari 会先发 compositionend
          // 再发这个 keydown，isComposing 已经是 false，只剩 keyCode 229 能认出来。
          onKeyDown={e => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return;
            submit();
          }}
          placeholder={placeholder}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          style={{
            width: '100%', padding: '11px 12px', minHeight: '46px',
            borderRadius: T.radiusSm, border: `1px solid ${T.border}`,
            background: T.bgInput, color: T.textPrimary,
            // 16px 以下 iOS Safari 一聚焦就整页放大
            fontSize: '16px', fontFamily: T.fontSans, outline: 'none',
          }}
        />
        <div style={{ display: 'flex', gap: '8px', marginTop: '12px' }}>
          <button
            type="button"
            onClick={onClose}
            style={{
              flex: 1, minHeight: '46px', borderRadius: T.radiusSm,
              border: `1px solid ${T.border}`, background: 'transparent',
              color: T.textSecondary, fontSize: T.fontBody, fontFamily: T.fontSans,
            }}
          >{t('common.cancel')}</button>
          <button
            type="button"
            disabled={!value.trim()}
            onClick={submit}
            style={{
              flex: 2, minHeight: '46px', borderRadius: T.radiusSm, border: 'none',
              background: value.trim() ? T.accentFill : T.bgHover,
              color: value.trim() ? T.onAccent : T.textMuted,
              fontSize: T.fontBody, fontWeight: 600, fontFamily: T.fontSans,
            }}
          >{confirmLabel ?? t('common.ok')}</button>
        </div>
      </div>
    </Shell>
  );
}

/**
 * LazySheet 按需加载的那一个：给了 items 是动作列表，否则是输入面板。
 * @param {Parameters<typeof MobileActionSheet>[0] | Parameters<typeof MobilePromptSheet>[0]} props
 */
export default function MobileSheet(props) {
  return 'items' in props ? <MobileActionSheet {...props} /> : <MobilePromptSheet {...props} />;
}

// 内容自定的底部面板（消息线程这类不是「一列按钮」的内容用，见 MobileMessages.jsx）
export { Shell as MobileSheetShell };
