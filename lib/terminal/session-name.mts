// lib/terminal/session-name.mts
// zmx 会话的「Hare 会话名」存在标签 hare.name 里（zmx 没有改名命令，见 docs/terminal-backends.md「改名」）。
//
// zmx 的标签值只允许 [A-Za-z0-9-_.]（实测 1.0.2：`zmx set s k=中文` 报 "can only contain [a-z, A-Z, 0-9, -_.]"），
// 会话名却可以是中文。编码规则：字母、数字、连字符原样；其余每个码点写成 `_<十六进制码点>_`。
// ASCII 名字编码前后一样（`zmx list` 里肉眼可读），`_` 自己也转义，所以解码没有歧义。
export const NAME_LABEL = 'hare.name';
// 新建会话时记下起的是哪个程序（claude / codex / …）：zmx list 的 cmd 字段最多 256 字节，外层又包着 bash -l -c
export const TOOL_LABEL = 'hare.tool';

const PLAIN = /^[A-Za-z0-9-]$/;
const ENCODED = /^(?:[A-Za-z0-9-]|_(?:[0-9a-f]{1,5}|10[0-9a-f]{4})_)*$/;
const LABEL_VALUE = /^[A-Za-z0-9._-]*$/;

/** 会话名 → 标签值。 */
export function encodeNameLabel(name: string): string {
  return Array.from(name).map((ch) => (PLAIN.test(ch) ? ch : `_${(ch.codePointAt(0) as number).toString(16)}_`)).join('');
}

/** 标签值 → 会话名；不是本模块编出来的值（别人手写的 hare.name）返回 null。 */
export function decodeNameLabel(value: string | undefined): string | null {
  if (typeof value !== 'string' || !value || !ENCODED.test(value)) return null;
  return value.replace(/_([0-9a-f]{1,6})_/g, (_match, hex: string) => String.fromCodePoint(parseInt(hex, 16)));
}

/** 值能不能原样当标签用（hare.tool 这类只在合规时才写）。 */
export function isLabelValue(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && LABEL_VALUE.test(value);
}
