// A full-screen program that shows one picture the way the Codex TUI does: Kitty graphics placed by cursor position,
// drawn again only when the window size changes. `m` moves it without sending the pixels again, `d` deletes it for good:
// a later size change then draws the text alone and sends no second delete, so a leftover picture stays visible.
// Everything read from the terminal is appended to $IMAGE_TUI_LOG.
import fs from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';

export const ROWS = 6;
const COLS = 20;

function png(width: number, height: number, [r, g, b]: number[]): Buffer {
  const row = Buffer.concat([Buffer.of(0), ...Array.from({ length: width }, () => Buffer.of(r, g, b, 255))]);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header.set([8, 6], 8);
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}

if (process.argv[1] === import.meta.filename) {
  const pixels = png(160, 96, [255, 0, 0]).toString('base64'), half = Math.floor(pixels.length / 8) * 4;
  let top = 4, deleted = false;
  const command = (keys: string, data = '') => `\x1b_G${keys};${data}\x1b\\`;
  const at = (text: string) => process.stdout.write(`\x1b7\x1b[${top};3H${text}\x1b8`);
  const draw = () => {
    if (deleted) return process.stdout.write('\x1b[1;1HPICTURE');
    process.stdout.write(command('a=d,d=I,i=49408,q=2') + '\x1b[2J\x1b[1;1HPICTURE');
    at(command(`a=T,t=d,f=100,c=${COLS},r=${ROWS},q=2,i=49408,m=1,C=1`, pixels.slice(0, half)) + command('m=0', pixels.slice(half)));
  };
  process.stdin.setRawMode(true);
  process.stdout.write('\x1b[?1049h\x1b[?1000h\x1b[?1006h');
  draw();
  process.stdout.on('resize', draw);
  process.stdin.on('data', chunk => {
    fs.appendFileSync(process.env.IMAGE_TUI_LOG!, chunk);
    if (chunk.toString() === 'm') {
      top += 8;
      at(command('a=d,d=i,i=49408,q=2') + command(`a=p,i=49408,c=${COLS},r=${ROWS},C=1,q=2`));
    }
    if (chunk.toString() === 'd') {
      deleted = true;
      process.stdout.write(command('a=d,d=I,i=49408,q=2'));
    }
  });
}
