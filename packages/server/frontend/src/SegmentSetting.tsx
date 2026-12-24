import { useId } from 'react';
import { useTheme } from './theme';
import { Icon, type IconName } from './icons';

export interface SegmentOption<V> {
  value: V;
  label: string;
  icon: IconName;
}

/** 设置里的一行：左边是名字（下面可以跟一句说明），右边几选一，点了立即生效。 */
export default function SegmentSetting<V extends string | boolean>({ name, label, hint, options, value, onChange }: {
  /** 这一行的 data-setting，选项的 data-value 是它的值 */
  name: string;
  label: string;
  hint?: string;
  options: ReadonlyArray<SegmentOption<V>>;
  value: V;
  onChange: (value: V) => void;
}) {
  const T = useTheme();
  const id = useId();
  return (
    <div data-setting={name} className="setting-row">
      <div style={{ flex: '1 1 9rem', minWidth: 0 }}>
        <span id={id} style={{ fontSize: '0.8rem', color: T.textSecondary }}>{label}</span>
        {hint && <div id={id + 'hint'} style={{ marginTop: 2, fontSize: T.fontCaption, color: T.textMuted }}>{hint}</div>}
      </div>
      <div role="radiogroup" aria-labelledby={id} aria-describedby={hint && id + 'hint'} className="hare-segment">
        {options.map(option => (
          <button key={String(option.value)} type="button" role="radio" aria-checked={option.value === value} data-value={String(option.value)}
            onClick={() => { if (option.value !== value) onChange(option.value); }}
          ><Icon name={option.icon} size={14} />{option.label}</button>
        ))}
      </div>
    </div>
  );
}
