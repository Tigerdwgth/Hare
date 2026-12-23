import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTheme } from './theme';
import { placeContextMenu, placeSubmenu } from './menu-placement';
import { Icon } from './icons';
import { ignoreKey } from './useDialogFocus';

// 轻量受控浮层菜单（不引第三方）。固定定位在 (x, y)。
// items: 数组，元素为 { label, onClick, danger, icon?, checked? } 或 null（渲染为分隔线）。
// checked（布尔）= 开关项：role 是 menuitemcheckbox、带 aria-checked，开着时行尾一个勾（如会话菜单的「接活」）。
// icon 是 src/icons 的图标名：只要有一项带图标，整个菜单就排成「图标 | 文字」两栏，没图标的项留空位，文字仍对齐同一列；
// 一项都没带时和原来一模一样（只有文字）。
// 任意 mousedown / 菜单外的滚动 / Esc / 选中项后关闭（onClose）。
//
// 子菜单：一项带 submenu = { items, searchPlaceholder?, emptyText? } 时，指到它、点它、或按 → / 回车就在它旁边展开一层。
// 子菜单的项是 { label, onClick, icon?, indent?, searchText? }：indent 是缩进层级（文件夹树），
// searchPlaceholder 给了就在顶上放一个搜索框，按 searchText（没有就按 label）过滤，搜索时显示 searchText、不缩进
// （文件夹搜出来显示完整路径，重名的分得清）。Esc / ← 先收起子菜单回到那一项，再按 Esc 才关整个菜单。
//
// 落点按菜单**实际显示出来**的尺寸算（见 menu-placement.js 的 placeContextMenu）：项目文件夹多时菜单有几十项，
// 被 maxHeight 截住后在菜单里自己滚 —— 原来按「条数 × 30px」往上扣、没有下限，整个菜单会被推出视口上方。
// 所以菜单内部的滚动不能算「页面滚动了」去关菜单。

function popStyle(T, pos) {
  return {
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
    transformOrigin: 'top left',
  };
}

/** 收起子菜单后焦点回到展开它的那一项：items 下标换成第几个可聚焦行（分隔线不算）。 */
function focusMenuRow(menu, items, index) {
  menu?.querySelectorAll('[role^=menuitem]')[items.slice(0, index).filter(Boolean).length]?.focus({ preventScroll: true });
}

/** 菜单里的一行（主菜单和子菜单共用）。 */
function MenuRow({ it, withIcons, T, indent = 0, onActivate, onHover, ...aria }) {
  return (
    <div
      tabIndex={-1}
      role={it.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
      aria-checked={it.checked === undefined ? undefined : it.checked}
      {...aria}
      onClick={onActivate}
      style={{
        padding: '6px 10px', paddingLeft: `${10 + indent * 14}px`, minHeight: T.controlSize, borderRadius: T.radiusSm, cursor: 'pointer',
        color: it.danger ? T.danger : T.textSecondary,
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
        ...(withIcons ? { display: 'flex', alignItems: 'center', gap: '8px' } : {}),
      }}
      onMouseEnter={e => { e.currentTarget.style.background = T.bgHover; onHover?.(e.currentTarget); }}
      onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
    >{withIcons ? (
      <>
        <span data-menu-icon style={{ width: '15px', height: '15px', flexShrink: 0, display: 'inline-flex' }}>
          {it.icon && <Icon name={it.icon} size={15} />}
        </span>
        <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>{it.label}</span>
        {it.checked && <Icon name="check" size={14} style={{ color: T.accent, marginLeft: '6px' }} />}
        {it.submenu && <Icon name="chevron-right" size={14} style={{ color: T.textMuted, marginLeft: '6px' }} />}
      </>
    ) : it.label}</div>
  );
}

/**
 * 子菜单：一层，带可选的搜索框。focusOnOpen：键盘 / 点击打开的要把焦点放进来（有搜索框就放搜索框），
 * 指针扫过展开的不抢焦点。
 */
function Submenu({ anchor, spec, focusOnOpen, popRef, onPick, onBack }) {
  const T = useTheme();
  const [query, setQuery] = useState('');
  const [pos, setPos] = useState({ left: anchor.right, top: anchor.top });
  const q = query.trim().toLowerCase();
  const shown = q ? spec.items.filter(it => (it.searchText ?? it.label).toLowerCase().includes(q)) : spec.items;
  const withIcons = spec.items.some(it => it.icon);

  useLayoutEffect(() => {
    const { width, height } = popRef.current.getBoundingClientRect();
    setPos(placeSubmenu(anchor, { width, height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [anchor, shown.length, popRef]);
  useLayoutEffect(() => {
    if (focusOnOpen) popRef.current.querySelector('input, [role^=menuitem]')?.focus({ preventScroll: true });
  }, [focusOnOpen, popRef]);

  const onKeyDown = (e) => {
    const rows = [...popRef.current.querySelectorAll('input, [role^=menuitem]')];
    const current = rows.indexOf(document.activeElement);
    const inInput = e.target.tagName === 'INPUT';
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      rows[(current + step + rows.length) % rows.length]?.focus();
    } else if (e.key === 'Enter') {
      // 中文输入法选词的回车不算
      if (e.nativeEvent.isComposing) return;
      e.preventDefault();
      if (inInput) { if (shown[0]) onPick(shown[0]); } else rows[current]?.click();
    } else if (e.key === ' ' && !inInput) {
      e.preventDefault();
      rows[current]?.click();
    } else if (e.key === 'ArrowLeft' && (!inInput || !query)) {
      e.preventDefault();
      onBack();
    }
  };

  return createPortal(
    <div ref={popRef} role="menu" className="hare-pop hare-submenu" onKeyDown={onKeyDown} onMouseDown={e => e.stopPropagation()} style={popStyle(T, pos)}>
      {spec.searchPlaceholder && (
        <div style={{ padding: '2px 2px 4px' }}>
          <input
            type="search" value={query} placeholder={spec.searchPlaceholder} aria-label={spec.searchPlaceholder}
            onChange={e => setQuery(e.target.value)}
            style={{ width: '100%', boxSizing: 'border-box', padding: '5px 8px', border: `1px solid ${T.border}`, borderRadius: T.radiusSm,
              background: T.bgInput, color: T.textPrimary, font: 'inherit' }}
          />
        </div>
      )}
      {shown.map((it, i) => (
        <MenuRow key={i} it={q ? { ...it, label: it.searchText ?? it.label } : it} indent={q ? 0 : it.indent || 0}
          withIcons={withIcons} T={T} onActivate={() => onPick(it)} />
      ))}
      {shown.length === 0 && spec.emptyText && (
        <div role="status" style={{ padding: '6px 10px', color: T.textMuted }}>{spec.emptyText}</div>
      )}
    </div>, document.body
  );
}

export default function ContextMenu({ x, y, items, onClose }) {
  const T = useTheme();
  const withIcons = items.some(it => it?.icon);
  const ref = useRef(null);
  const subRef = useRef(null);
  const [pos, setPos] = useState({ left: x, top: y });
  // 展开着的子菜单：{ index: 主菜单里第几项, anchor: 那一项的矩形, focus: 要不要把焦点放进去 }
  const [sub, setSub] = useState(null);
  // 窗口上的 Esc 监听读最新的子菜单状态
  const subNow = useRef(null);
  useLayoutEffect(() => { subNow.current = sub; }, [sub]);

  // 先按点击处画出来量尺寸，再在浏览器绘制之前挪到放得下的地方（layout effect 里改状态不会闪一下）。
  // 依赖只用条数：items 每次渲染都是新数组，用它当依赖会量个不停。
  useLayoutEffect(() => {
    const { width, height } = ref.current.getBoundingClientRect();
    setPos(placeContextMenu({ x, y }, { width, height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [x, y, items.length]);

  const opener = useRef(document.activeElement);
  useLayoutEffect(() => { ref.current.querySelector('[role^=menuitem]').focus({ preventScroll: true }); }, []);

  // 焦点先还给打开菜单的地方，再执行：菜单一关这一项就没了，接着打开的对话框要记住的是它，关掉后才回得去。
  // 反过来就会从刚打开的改名框、对话框里把焦点抢走。
  const activate = (it) => {
    opener.current.focus({ preventScroll: true });
    it.onClick();
    onClose();
  };
  const openSub = (index, row, focus) => setSub(prev => (prev?.index === index && !focus ? prev : { index, anchor: row.getBoundingClientRect(), focus }));
  const closeSub = () => {
    if (sub) focusMenuRow(ref.current, items, sub.index);
    setSub(null);
  };

  const navigate = (e) => {
    const rows = [...ref.current.querySelectorAll('[role^=menuitem]')];
    const current = rows.indexOf(document.activeElement);
    const next = { ArrowDown: (current + 1) % rows.length, ArrowUp: (current - 1 + rows.length) % rows.length,
      Home: 0, End: rows.length - 1 }[e.key];
    if (next !== undefined) { e.preventDefault(); rows[next].focus(); }
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); rows[current].click(); }
    if (e.key === 'ArrowRight' && rows[current]?.getAttribute('aria-haspopup')) { e.preventDefault(); rows[current].click(); }
  };

  useEffect(() => {
    const close = () => onClose();
    const inside = (target) => ref.current?.contains(target) || subRef.current?.contains(target);
    const onScroll = (e) => { if (!inside(e.target)) onClose(); };
    const onKey = (e) => {
      if (ignoreKey(e)) return;
      if (e.key === 'Escape') e.preventDefault();
      if (e.key === 'Escape' && subNow.current) {
        // 先收起子菜单，再按一次才关整个菜单
        focusMenuRow(ref.current, items, subNow.current.index);
        setSub(null);
        return;
      }
      if (e.key === 'Escape' || e.key === 'Tab') {
        onClose();
        opener.current.focus({ preventScroll: true });
      }
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('scroll', onScroll, true);
    // 捕获阶段：菜单下面开着的抽屉也在 window 上听 Esc，要赶在它前面标成已处理，一次只关一层
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [onClose, items]);

  const subItem = sub && items[sub.index];
  return <>
    {createPortal(
      <div ref={ref} role="menu" className="hare-pop" onKeyDown={navigate} onMouseDown={e => e.stopPropagation()}
        // 子菜单按展开时那一项的位置摆；主菜单自己滚了，那一项挪走了，子菜单收起
        onScroll={() => setSub(null)} style={popStyle(T, pos)}>
        {items.map((it, i) => it === null ? (
          <div key={`sep-${i}`} role="separator" style={{ height: 1, background: T.border, margin: '4px 2px' }} />
        ) : it.submenu ? (
          <MenuRow key={i} it={it} withIcons={withIcons} T={T} aria-haspopup="menu" aria-expanded={sub?.index === i}
            onActivate={e => openSub(i, e.currentTarget, true)} onHover={row => openSub(i, row, false)} />
        ) : (
          <MenuRow key={i} it={it} withIcons={withIcons} T={T}
            onActivate={() => activate(it)} onHover={() => setSub(null)} />
        ))}
      </div>, document.body
    )}
    {subItem && <Submenu key={sub.index} anchor={sub.anchor} spec={subItem.submenu} focusOnOpen={sub.focus} popRef={subRef}
      onPick={activate} onBack={closeSub} />}
  </>;
}
