// 不开终端也要往会话里放字时用到的（文档面板的「把路径给 agent」）：首屏带着它，
// 终端自己的那些（terminal-io.js、terminal-upload.js）随终端的分块加载。

const ENCODE_CHUNK_BYTES = 0x8000;

// 页面上别处（文档面板的「把路径给 agent」）往会话里放了字之后，请对应的终端面板拿回键盘焦点。
// detail: { machineId, sessionId, key }。key：已经按下的那个字，平板接着键盘时才有（mobile/TabletKeys.tsx）
export const FOCUS_TERMINAL_EVENT = 'va:focus-terminal';

/**
 * 要发给 PTY 的文本 → relay 协议里的 base64。
 * 终端是字节管道，中文必须先按 UTF-8 编码再 base64，直接 btoa 会抛 InvalidCharacterError。
 */
export function encodeInput(text) {
  const bytes = new TextEncoder().encode(text);
  // 分块：一次把十几万个字节展开成参数会爆栈，长文字就发不出去了
  let binary = '';
  for (let i = 0; i < bytes.length; i += ENCODE_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(i, i + ENCODE_CHUNK_BYTES));
  }
  return btoa(binary);
}

/**
 * 敲进终端前给路径加引号。
 * 落盘路径由开发机生成（时间戳 + 清洗过的文件名），正常不会有空格，但用户原名里可能有；
 * 不加引号的话 claude 只会看到路径的前半截。单引号包裹 + 内部单引号做 '\'' 转义，
 * 这是 POSIX shell 唯一不需要考虑其它元字符的写法。
 */
export function quotePath(p) {
  const s = String(p ?? '');
  if (!s) return '';
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
