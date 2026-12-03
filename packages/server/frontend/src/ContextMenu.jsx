import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTheme } from './theme';
import { placeContextMenu } from './menu-placement';
import { Icon } from './icons';

// 轻量受控浮层菜单（不引第三方）。固定定位在 (x, y)。
// items: 数组，元素为 { label, onClick, danger, icon?, checked? } 或 null（渲染为分隔线）。
// checked（布尔）= 开关项：role 是 menuitemcheckbox、带 aria-checked，开着时行尾一个勾（如会话菜单的「接活」）。
// icon 是 src/icons 的图标名：只要有一项带图标，整个菜单就排成「图标 | 文字」两栏，没图标的项留空位，文字仍对齐同一列；
// 一项都没带时和原来一模一样（只有文字）。
// 任意 mousedown / 菜单外的滚动 / Esc / 选中项后关闭（onClose）。
//
// 落点按菜单**实际显示出来**的尺寸算（见 menu-placement.js 的 placeContextMenu）：项目文件夹多时菜单有几十项，
// 被 maxHeight 截住后在菜单里自己滚 —— 原来按「条数 × 30px」往上扣、没有下限，整个菜单会被推出视口上方。
// 所以菜单内部的滚动不能算「页面滚动了」去关菜单。
export default function ContextMenu({ x, y, items, onClose }) {
  const T = useTheme();
  const withIcons = items.some(it => it?.icon);
  const ref = useRef(null);
  const [pos, setPos] = useState({ left: x, top: y });

  // 先按点击处画出来量尺寸，再在浏览器绘制之前挪到放得下的地方（layout effect 里改状态不会闪一下）。
  // 依赖只用条数：items 每次渲染都是新数组，用它当依赖会量个不停。
  useLayoutEffect(() => {
    const { width, height } = ref.current.getBoundingClientRect();
    setPos(placeContextMenu({ x, y }, { width, height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [x, y, items.length]);

  const opener = useRef(document.activeElement);
  useLayoutEffect(() => { ref.current.querySelector('[role^=menuitem]').focus({ preventScroll: true }); }, []);

  const navigate = (e) => {
    const rows = [...ref.current.querySelectorAll('[role^=menuitem]')];
    const current = rows.indexOf(document.activeElement);
    const next = { ArrowDown: (current + 1) % rows.length, ArrowUp: (current - 1 + rows.length) % rows.length,
      Home: 0, End: rows.length - 1 }[e.key];
    if (next !== undefined) { e.preventDefault(); rows[next].focus(); }
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); rows[current].click(); }
  };

  useEffect(() => {
    const close = () => onClose();
    const onScroll = (e) => { if (!ref.current?.contains(e.target)) onClose(); };
    const onKey = (e) => {
      if (e.key === 'Escape' || e.key === 'Tab') {
        onClose();
        opener.current.focus({ preventScroll: true });
      }
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const style = {
    position: 'fixed',
    top: pos.top,
    left: pos.left,
    zIndex: 3000,
    background: T.material, backdropFilter: 'blur(16px)',
    border: `1px solid ${T.border}`,
    borderRadius: T.radiusMd,
    padding: '4px',
    boxSizing: 'border-box',
    minWidth: '170px',
    // 长文件夹路径靠省略号收住，不把菜单撑出视口
    maxWidth: 'calc(100vw - 16px)',
    maxHeight: '60vh',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    boxShadow: T.shadow,
    fontSize: T.fontBody,
  };

  return createPortal(
    <div ref={ref} role="menu" className="hare-pop" onKeyDown={navigate} onMouseDown={e => e.stopPropagation()} style={{ ...style, transformOrigin: 'top left' }}>
      {items.map((it, i) => it === null ? (
        <div key={`sep-${i}`} role="separator" style={{ height: 1, background: T.border, margin: '4px 2px' }} />
      ) : (
        <div
          key={i}
          tabIndex={-1}
          role={it.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
          aria-checked={it.checked === undefined ? undefined : it.checked}
          onClick={() => { it.onClick(); onClose(); }}
          style={{
            padding: '6px 10px', minHeight: T.controlSize, borderRadius: T.radiusSm, cursor: 'pointer',
            color: it.danger ? T.danger : T.textSecondary,
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            ...(withIcons ? { display: 'flex', alignItems: 'center', gap: '8px' } : {}),
          }}
          onMouseEnter={e => { e.currentTarget.style.background = T.bgHover; }}
          onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
        >{withIcons ? (
          <>
            <span data-menu-icon style={{ width: '15px', height: '15px', flexShrink: 0, display: 'inline-flex' }}>
              {it.icon && <Icon name={it.icon} size={15} />}
            </span>
            <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>{it.label}</span>
            {it.checked && <Icon name="check" size={14} style={{ color: T.accent, marginLeft: '6px' }} />}
          </>
        ) : it.label}</div>
      ))}
    </div>, document.body
  );
}
