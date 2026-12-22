// docs.mts 用的示例项目：100 篇互相链接的短文、一篇长设计文档、一个带数据文件的大 HTML 报告。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const prose = 'The relay keeps one connection to every workbox and forwards messages in order, so a reader always sees the latest state. ';

function guide(i: number, count: number) {
  const next = String(i % count + 1).padStart(3, '0');
  return `# Guide ${i}\n\nSee [the next guide](guide-${next}.md).\n\n` + Array.from({ length: 12 }, (_, s) =>
    `## Step ${s + 1}\n\n${prose.repeat(3)}\n\n- first item\n- second item\n\n\`\`\`js\nconst step = ${s};\nconsole.log(step);\n\`\`\`\n`).join('\n');
}

function section(i: number) {
  const parts = [`## Section ${i}\n`, `Section ${i} opens with a summary. ${prose.repeat(4)}\n`, `### Details ${i}\n`, prose.repeat(3) + '\n'];
  if (i % 2) parts.push('```ts\n' + Array.from({ length: 14 }, (_, n) =>
    `export async function step${n}(input: Map<string, number>) { return input.get('key-${i}-${n}') ?? ${n}; } // note ${n}`).join('\n') + '\n```\n');
  if (i % 3 === 0) parts.push('| Name | Owner | State | Note |\n|---|---|---|---|\n'
    + Array.from({ length: 10 }, (_, n) => `| item ${i}.${n} | alice | \`ready\` | ${prose.slice(0, 60)} |`).join('\n') + '\n');
  if (i % 40 === 1) parts.push(`\`\`\`mermaid\ngraph LR\n  A${i}[Browser] --> B${i}[Relay]\n  B${i} --> C${i}[Workbox]\n  C${i} --> D${i}[Session]\n\`\`\`\n`);
  if (i % 30 === 2) parts.push(`![Chart ${i}](img/chart-${i}.png)\n`);
  return parts.join('\n');
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
/** 真 PNG（纯噪声，压不小，约 90KB）。 */
function png(seed: number) {
  const width = 200, height = 150;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let x = seed + 1;
  for (let i = 0; i < raw.length; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; raw[i] = i % (width * 3 + 1) ? x >> 16 & 255 : 0; }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    let crc = 0xffffffff;
    for (const b of body) crc = crcTable[(crc ^ b) & 255] ^ (crc >>> 8);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

export function writeProject(root: string) {
  const write = (rel: string, body: string | Buffer) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
  };
  write('README.md', '# Project\n\n[Design](docs/long.md)\n');
  for (let i = 1; i <= 96; i++) write(`docs/guide-${String(i).padStart(3, '0')}.md`, guide(i, 96));
  const long = write('docs/long.md', '# Long design\n\n' + Array.from({ length: 240 }, (_, i) => section(i + 1)).join('\n'));
  for (let i = 1; i <= 240; i++) if (i % 30 === 2) write(`docs/img/chart-${i}.png`, png(i));
  const report = write('reports/large.html', `<!doctype html><meta charset="utf-8"><title>Report</title>
<style>body{font:14px system-ui;margin:24px;background:#fff;color:#223}td{border:1px solid #ccd;padding:4px 10px}</style>
<h1>Report</h1><p id="step"></p><table>${Array.from({ length: 9000 }, (_, i) =>
  `<tr><td>row ${i}</td><td>alice</td><td>${(i * 37) % 101}</td><td>${prose.slice(0, 80)}</td></tr>`).join('')}</table>
<script>fetch('data.json').then(r=>r.json()).then(d=>{document.querySelector('#step').textContent='step '+d.step;
requestAnimationFrame(()=>parent.postMessage({docsBenchReport:d.step,scrollY},'*'));});</script>`);
  const data = write('reports/data.json', JSON.stringify({ step: 1 }));
  return { long, report, data };
}
