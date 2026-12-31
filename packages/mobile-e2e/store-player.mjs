// 商店截图里会话的内容：把 store-samples.mts 里的一段照着打印出来（store.mts 起它）。有 busy 的，最后一行一直走着秒：
// 屏幕在动，会话才算在工作；停下来 15 秒 relay 就当它做完了。
import fs from 'node:fs';

const { lines, busy } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const colours = { dim: 2, b: 1, g: 32, y: 33, r: 31, c: 36 };
/** `{g:文字}` 是绿色的「文字」。 */
const paint = (line) => line.replace(/\{(\w+):([^}]*)\}/g, (_, name, text) => `\x1b[${colours[name]}m${text}\x1b[0m`);

process.stdout.write(lines.map(paint).join('\r\n'));
let seconds = 0;
setInterval(() => {
  seconds += 1;
  if (busy) process.stdout.write(`\r${paint(`${busy}  {dim:${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}}`)}`);
}, 1000);
