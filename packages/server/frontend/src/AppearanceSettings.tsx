import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { getTheme, useTheme } from './theme';
import { useT } from './i18n/react';
import type { PlainMessageKey } from './i18n';
import { Icon } from './icons';
import { normalizeHex } from './accent/color';
import {
  ACCENT_PRESETS, DEFAULT_ACCENT, accentBase, isAccentChoice, isAccentPresetId,
  type AccentChoice, type AccentPresetId,
} from './accent/presets';
import { applyAccountAccent, chooseAccent, getAccentState, markAccentPushed } from './accent/store';
import { useAccentState } from './accent/react';
import { accountSupports, patchProfile, resolveAccountPreference } from './account-preference';
import type { Profile } from './profile';

// 外观设置（docs/appearance.md）：
//   ThemeModeSetting —— 深色 / 浅色（桌面版设置的「外观」页签；手机版在顶栏有自己的切换按钮）；
//   AccentSetting —— 强调色：预设、取色器 + 十六进制、恢复默认。选了立即生效（整个界面当场换），不用点保存；
//   AccountAccentSync —— 登录后把账号里的强调色与本机对一遍（同界面语言的 AccountLanguageSync）。

const PRESET_NAMES: Readonly<Record<AccentPresetId, PlainMessageKey>> = {
  brand: 'appearance.presetBrand',
  indigo: 'appearance.presetIndigo',
  sky: 'appearance.presetSky',
  teal: 'appearance.presetTeal',
  green: 'appearance.presetGreen',
  rose: 'appearance.presetRose',
  amber: 'appearance.presetAmber',
  graphite: 'appearance.presetGraphite',
};

/** 拖取色器时一路都在换色，只在停下来一会儿后才写账号 */
const DRAG_SAVE_DELAY_MS = 400;
const HEX6_INPUT = /^#?[0-9a-f]{6}$/i;

interface AccountProps {
  token: string;
  /** /api/me 的结果；还没回来时为 null（或只有用户名的占位） */
  profile: Profile | null;
  onProfileSaved: (profile: Profile) => void;
}

/** 写进账号；成功后先 markAccentPushed 再交出新资料（新资料会触发 AccountAccentSync 再对一遍）。 */
async function pushAccent(token: string, choice: AccentChoice, onProfileSaved: (profile: Profile) => void): Promise<void> {
  const saved = await patchProfile<Profile>(token, { accent: choice });
  if (getAccentState().value === choice) markAccentPushed();
  onProfileSaved(saved);
}

/**
 * 登录后对一遍强调色（Dashboard 与手机版 MobileShell 各挂一个）：
 * 账号里有 → 用账号的；本机选过而账号没有 → 回填进账号；都没有 → 默认，什么也不写。旧 relay（没有 accent 字段）只按本机来。
 */
export function AccountAccentSync({ token, profile, onProfileSaved }: AccountProps) {
  const latest = useRef(onProfileSaved);
  useEffect(() => { latest.current = onProfileSaved; }, [onProfileSaved]);
  // 同一个值已经在往上写了：资料先回来一份旧的（别的字段的保存）时不重复写
  const inFlight = useRef<AccentChoice | null>(null);
  const serverAccent = accountSupports(profile, 'accent') ? profile?.accent : undefined;

  useEffect(() => {
    if (!profile) return;
    const decision = resolveAccountPreference(serverAccent, getAccentState(), isAccentChoice);
    if (decision.apply) applyAccountAccent(decision.apply);
    const push = decision.push;
    if (push && inFlight.current !== push) {
      inFlight.current = push;
      pushAccent(token, push, latest.current)
        .catch(() => { /* 下次打开再回填；本机照常用 */ })
        .finally(() => { if (inFlight.current === push) inFlight.current = null; });
    }
  }, [token, profile, serverAccent]);

  return null;
}

const rowLabel = (T: ReturnType<typeof useTheme>): CSSProperties => ({ flex: 1, minWidth: 0, fontSize: '0.8rem', color: T.textSecondary });

/** 设置里的一行：主题 [深色][浅色]。主题只记在这台设备上（localStorage 'theme'，和原来顶栏的切换按钮同一份）。 */
export function ThemeModeSetting({ isDark, onToggleTheme }: { isDark: boolean; onToggleTheme: () => void }) {
  const T = useTheme();
  const t = useT();
  const modes = [[true, 'appearance.themeDark', 'moon'], [false, 'appearance.themeLight', 'sun']] as const;
  return (
    <div data-testid="theme-setting" style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
      <span id="hare-theme-label" style={rowLabel(T)}>{t('appearance.themeLabel')}</span>
      <div role="radiogroup" aria-labelledby="hare-theme-label" style={{ display: 'flex', border: `1px solid ${T.border}`, borderRadius: T.radiusSm, overflow: 'hidden' }}>
        {modes.map(([dark, label, icon]) => {
          const on = dark === isDark;
          return (
            <button
              key={label} type="button" role="radio" aria-checked={on} data-theme-mode={dark ? 'dark' : 'light'}
              onClick={() => { if (!on) onToggleTheme(); }}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: '6px',
                padding: '5px 12px', minHeight: '30px', border: 'none', cursor: 'pointer',
                background: on ? T.accentFill : 'transparent', color: on ? T.onAccent : T.textSecondary,
                fontSize: '0.78rem', fontWeight: on ? 600 : 500, fontFamily: T.fontSans,
              }}
            ><Icon name={icon} size={14} />{t(label)}</button>
          );
        })}
      </div>
    </div>
  );
}

type Note = { kind: 'saved' } | { kind: 'deviceOnly' } | { kind: 'error'; message: string };

/** 预设的一格：圆形色块（当前深浅主题下真正会用到的按钮色）+ 名字 + 备注 */
function PresetSwatch({ id, checked, onPick }: { id: AccentPresetId; checked: boolean; onPick: () => void }) {
  const T = useTheme();
  const t = useT();
  const shown = getTheme(T.mode === 'dark', id);
  const name = t(PRESET_NAMES[id]);
  const note = id === 'brand' ? t('appearance.brandNote') : id === DEFAULT_ACCENT ? t('appearance.defaultNote') : null;
  return (
    <button
      type="button" role="radio" aria-checked={checked} data-accent={id}
      aria-label={note ? `${name} · ${note}` : name} title={note ? `${name} · ${note}` : name}
      onClick={onPick}
      style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px', minWidth: 0,
        padding: '6px 2px', borderRadius: T.radiusSm, cursor: 'pointer', fontFamily: T.fontSans,
        background: checked ? T.accentDim : 'transparent',
        border: `1px solid ${checked ? T.borderAccent : 'transparent'}`,
      }}
    >
      <span aria-hidden="true" style={{
        width: '26px', height: '26px', borderRadius: '50%', background: shown.accentFill, color: shown.onAccent,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        boxShadow: checked ? `0 0 0 2px ${T.bgPanel}, 0 0 0 4px ${shown.accent}` : 'none',
      }}>{checked && <Icon name="check" size={14} strokeWidth={2.25} />}</span>
      <span style={{ fontSize: '0.72rem', color: checked ? T.textPrimary : T.textSecondary, fontWeight: checked ? 600 : 500, whiteSpace: 'nowrap' }}>{name}</span>
      <span style={{ fontSize: '0.62rem', color: T.textMuted, minHeight: '0.8rem', whiteSpace: 'nowrap' }}>{note}</span>
    </button>
  );
}

const Code = ({ color, children }: { color: string; children: ReactNode }) => (
  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontFamily: '"JetBrains Mono", monospace' }}>
    <span aria-hidden="true" style={{ width: '10px', height: '10px', borderRadius: '2px', background: color, display: 'inline-block' }} />
    {children}
  </span>
);

/** 设置里的强调色：预设 + 自定义 + 恢复默认。账号支持时同时写进账号，并说明存在了哪里。 */
export function AccentSetting({ token, profile, onProfileSaved }: AccountProps) {
  const T = useTheme();
  const t = useT();
  const { value } = useAccentState();
  const mode = T.mode === 'dark' ? 'dark' : 'light';
  const custom = !isAccentPresetId(value);
  const supported = accountSupports(profile, 'accent');
  // 正在输入的十六进制（没在改时是 null，输入框显示当前的自定义色）
  const [draft, setDraft] = useState<string | null>(null);
  const shownHex = draft ?? (custom ? value : '');
  const [invalid, setInvalid] = useState<string | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const saveTimer = useRef<number | undefined>(undefined);
  const pendingSave = useRef<(() => void) | null>(null);
  const flushSave = () => {
    window.clearTimeout(saveTimer.current);
    const save = pendingSave.current;
    pendingSave.current = null;
    save?.();
  };
  useEffect(() => flushSave, []);

  function pick(choice: AccentChoice, saveDelay = 0) {
    setInvalid(null);
    if (choice === getAccentState().value) return;
    chooseAccent(choice);
    if (!supported) { setNote({ kind: 'deviceOnly' }); return; }
    window.clearTimeout(saveTimer.current);
    pendingSave.current = () => {
      pushAccent(token, choice, onProfileSaved)
        .then(() => setNote({ kind: 'saved' }))
        .catch((e: Error) => setNote({ kind: 'error', message: e.message }));
    };
    if (saveDelay) saveTimer.current = window.setTimeout(flushSave, saveDelay);
    else flushSave();
  }

  function pickPreset(id: AccentPresetId) {
    setDraft(null);
    pick(id);
  }

  function typeHex(raw: string) {
    setDraft(raw);
    // 输够 6 位就当场预览；3 位简写等回车 / 离开输入框再认
    if (HEX6_INPUT.test(raw.trim())) pick(normalizeHex(raw) as string, DRAG_SAVE_DELAY_MS);
  }

  function commitHex() {
    if (draft === null) return;
    if (!draft.trim()) { setDraft(null); setInvalid(null); return; }
    const hex = normalizeHex(draft);
    if (!hex) { setInvalid(draft.trim()); return; }
    setDraft(null);
    pick(hex);
    flushSave();
  }

  const noteText = note === null ? null
    : note.kind === 'saved' ? t('appearance.savedToAccount')
      : note.kind === 'deviceOnly' ? t('appearance.deviceOnly')
        : t('appearance.saveFailed', { error: note.message });
  const base = accentBase(value, mode);

  return (
    <div data-testid="accent-setting">
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
        <span id="hare-accent-label" style={rowLabel(T)}>{t('appearance.accentLabel')}</span>
        <button
          type="button" onClick={() => pickPreset(DEFAULT_ACCENT)} disabled={value === DEFAULT_ACCENT}
          style={{
            display: 'inline-flex', alignItems: 'center', gap: '5px',
            minHeight: '28px', padding: '3px 10px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`,
            background: 'transparent', color: T.textSecondary, fontSize: '0.74rem', fontFamily: T.fontSans,
            cursor: value === DEFAULT_ACCENT ? 'default' : 'pointer', opacity: value === DEFAULT_ACCENT ? 0.5 : 1,
          }}
        ><Icon name="restore" size={13} />{t('appearance.reset')}</button>
      </div>
      <div style={{ margin: '0.25rem 0 0.6rem', fontSize: '0.72rem', color: T.textMuted }}>{t('appearance.accentHint')}</div>

      <div
        role="radiogroup" aria-label={t('appearance.presets')}
        style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '4px' }}
      >
        {ACCENT_PRESETS.map((p) => <PresetSwatch key={p.id} id={p.id} checked={value === p.id} onPick={() => pickPreset(p.id)} />)}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '0.6rem', flexWrap: 'wrap' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '0.76rem', color: custom ? T.accent : T.textSecondary, fontWeight: custom ? 600 : 500 }}>
          {custom && <Icon name="check" size={13} />}{t('appearance.custom')}
        </span>
        <input
          type="color" aria-label={t('appearance.customPicker')} title={t('appearance.customPicker')}
          value={base}
          onChange={(e) => { setDraft(null); pick(e.target.value.toLowerCase(), DRAG_SAVE_DELAY_MS); }}
          style={{ width: '34px', height: '28px', padding: '2px', border: `1px solid ${T.border}`, borderRadius: T.radiusSm, background: T.bgInput, cursor: 'pointer' }}
        />
        <input
          type="text" inputMode="text" spellCheck={false} autoComplete="off" maxLength={9}
          aria-label={t('appearance.customHex')} aria-invalid={invalid !== null}
          placeholder={base} value={shownHex}
          onChange={(e) => typeHex(e.target.value)}
          onBlur={commitHex}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commitHex(); } }}
          style={{
            width: '96px', minHeight: '28px', padding: '3px 8px', borderRadius: T.radiusSm,
            border: `1px solid ${invalid !== null ? T.danger : T.border}`, background: T.bgInput, color: T.textPrimary,
            fontSize: '0.78rem', fontFamily: T.fontMono, outline: 'none', boxSizing: 'border-box',
          }}
        />
      </div>
      {invalid !== null && (
        <div role="alert" style={{ marginTop: '0.35rem', fontSize: '0.72rem', color: T.danger }}>{t('appearance.invalidHex', { value: invalid })}</div>
      )}
      {T.accentAdjusted && (
        <div data-testid="accent-adjusted" style={{ marginTop: '0.35rem', fontSize: '0.72rem', color: T.textMuted }}>
          {t.rich(mode === 'dark' ? 'appearance.adjustedDark' : 'appearance.adjustedLight', {
            fg: <Code color={T.accent}>{T.accent}</Code>,
            fill: <Code color={T.accentFill}>{T.accentFill}</Code>,
          })}
        </div>
      )}
      {noteText && <div role="status" style={{ marginTop: '0.35rem', fontSize: '0.72rem', color: T.textMuted }}>{noteText}</div>}
    </div>
  );
}
