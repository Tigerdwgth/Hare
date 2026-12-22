// 「复制为命令」的测试。三层：
//  1. 纯函数：真实输入输出，覆盖用户报告的那条 `mkdir … >>` 命令；
//  2. 真 xterm（jsdom）：真选区 → selectionAsCommand，验列/行坐标换算与向外扩展；

import { describe, it, expect, afterEach } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { write } from './setup-jsdom.js';
import {
  continuationEdges, joinCommandRows, expandToCommand, selectionAsCommand, selectionText, MAX_EXPAND_ROWS,
} from '../src/terminal-command-copy.js';

// 用户报告的原始命令（公钥按真实长度级别写，结尾 `>>` 之后被 ink 折行）
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDummyKeyDummyKeyDummyKeyDummyKey kai@workstation';
const COMMAND = `mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${KEY}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`;

/** 行描述的简写：硬换行、非软换行续行、没写满。 */
const row = (text, extra = {}) => ({ text, wrapped: false, full: false, ...extra });

describe('joinCommandRows：纯函数', () => {
  it('ink 硬换行 + 2 空格缩进：在 `>>` 处断开的命令拼回一行（用户报告的原样输入）', () => {
    const rows = [
      row(`  mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${KEY}' >>`),
      row('  ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys'),
    ];
    expect(joinCommandRows(rows)).toBe(COMMAND);
  });

  it('尾部续行符：去掉反斜杠，拼成一个空格', () => {
    expect(joinCommandRows([
      row('  docker run --rm \\'),
      row('    -v $PWD:/w \\'),
      row('    alpine ls'),
    ])).toBe('docker run --rm -v $PWD:/w alpine ls');
  });

  it('尾部管道 / && / || 与头部 && / || / |：都拼回', () => {
    expect(joinCommandRows([row('  cat a.log |'), row('  grep ERR')])).toBe('cat a.log | grep ERR');
    expect(joinCommandRows([row('  make build &&'), row('  make test')])).toBe('make build && make test');
    expect(joinCommandRows([row('  make build'), row('  && make test')])).toBe('make build && make test');
    expect(joinCommandRows([row('  make build'), row('  || echo failed')])).toBe('make build || echo failed');
    expect(joinCommandRows([row('  cat a.log'), row('  | grep ERR')])).toBe('cat a.log | grep ERR');
  });

  it('引号内被折行：ink 在词边界折行吃掉了一个空格，闭合后补回一个空格', () => {
    const rows = [
      row(`  echo 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDummyKey`),
      row(`  kai@workstation' >> ~/.ssh/authorized_keys`),
    ];
    expect(joinCommandRows(rows)).toBe(`echo 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDummyKey kai@workstation' >> ~/.ssh/authorized_keys`);
  });

  it('软换行（xterm isWrapped）原样首尾相接，行尾空格保留', () => {
    expect(joinCommandRows([
      row('echo hello wor', { full: true }),
      row('ld again ', { wrapped: true, full: true }),
      row('and more', { wrapped: true }),
    ])).toBe('echo hello world again and more');
  });

  it('preserves a hard break after a full row when the shell command is complete', () => {
    expect(joinCommandRows([row('echo workbox'), row('pwd')])).toBe('echo workbox\npwd');
  });

  it('写满的行后面接缩进行：拿不准是不是同一条，不拼', () => {
    expect(joinCommandRows([
      row('ls /very/long/path/that/fills/the/whole/line/width', { full: true }),
      row('  next-command'),
    ])).toBe('ls /very/long/path/that/fills/the/whole/line/width\n  next-command');
  });

  it('互不相干的两行保留换行，只去公共缩进，相对缩进保留', () => {
    expect(joinCommandRows([
      row('    cd /tmp'),
      row('    ls -la'),
      row('      tail -f log'),
    ])).toBe('cd /tmp\nls -la\n  tail -f log');
  });

  it('空行是分隔：不跨空行拼接，首尾空行去掉', () => {
    expect(joinCommandRows([
      row(''),
      row('  make build &&'),
      row(''),
      row('  make test'),
      row('   '),
    ])).toBe('make build &&\n\nmake test');
  });

  it('不是命令延续的形状不乱拼：<div>、markdown 表格行、散文里的撇号', () => {
    expect(joinCommandRows([row('  <div>'), row('  <span>hi</span>')])).toBe('<div>\n<span>hi</span>');
    expect(joinCommandRows([row('  | a | b |'), row('  | 1 | 2 |')])).toBe('| a | b |\n| 1 | 2 |');
    // 撇号开了引号，但 6 行内没有闭合处 → 不拼
    const prose = [row("  it's the first line"), ...Array.from({ length: 7 }, (_, i) => row(`  line ${i}`))];
    expect(continuationEdges(prose).every((e) => e === null)).toBe(true);
  });

  it('宽字符（中文）行：根据 xterm 的软换行标记拼接', () => {
    expect(joinCommandRows([
      row('echo 你好世界你好世界你好世界', { full: true }),
      row('再见', { wrapped: true }),
    ])).toBe('echo 你好世界你好世界你好世界再见');
  });
});

describe('expandToCommand', () => {
  const rows = [
    row('prompt $'),
    row('  mkdir -p a &&'),
    row('  cd a &&'),
    row('  ls'),
    row('done'),
  ];

  it('选区落在中间一行，向上下扩到完整命令', () => {
    expect(expandToCommand(rows, 2, 2)).toEqual([1, 3]);
  });

  it('can 关掉的方向不扩', () => {
    expect(expandToCommand(rows, 2, 2, { up: false, down: true })).toEqual([2, 3]);
    expect(expandToCommand(rows, 2, 2, { up: true, down: false })).toEqual([1, 2]);
  });

  it('向外扩展有上限，不会把一整屏当成一条命令', () => {
    const many = Array.from({ length: MAX_EXPAND_ROWS * 3 }, (_, i) => row(`step ${i} &&`));
    const [top, bottom] = expandToCommand(many, 60, 60);
    expect(60 - top).toBe(MAX_EXPAND_ROWS);
    expect(bottom - 60).toBe(MAX_EXPAND_ROWS);
  });
});

describe('selectionAsCommand：真 xterm 选区', () => {
  let term;
  afterEach(() => { term = null; });

  async function setup(text, cols = 60, rows = 12) {
    term = new Terminal({ cols, rows, allowProposedApi: true });
    term.open(document.createElement('div'));
    await write(term, text);
    return term;
  }

  const inkText = [
    `  mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${KEY}' >>`,
    '  ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys',
  ].join('\r\n');

  it('没有选区返回空串', async () => {
    await setup(inkText);
    expect(selectionAsCommand(term)).toBe('');
  });

  it('基线（bug 复现）：普通选区复制出来是两行、带缩进 —— 这是我们不动它的原因', async () => {
    await setup(inkText, 200);
    term.selectLines(0, 1);
    expect(term.getSelection()).toContain('>>\n  ~/.ssh/authorized_keys');
  });

  it('选中两行 → 一行可执行命令', async () => {
    await setup(inkText, 200);
    term.selectLines(0, 1);
    expect(selectionAsCommand(term)).toBe(COMMAND);
  });

  it('只选了第一行 / 只选了第二行（手机长按只能选一行）→ 向外扩到完整命令', async () => {
    await setup(inkText, 200);
    term.selectLines(0, 0);
    expect(selectionAsCommand(term)).toBe(COMMAND);
    term.selectLines(1, 1);
    expect(selectionAsCommand(term)).toBe(COMMAND);
  });

  it('桌面拖选：从 `mkdir` 的 m 拖到 authorized_keys 末尾（切掉的只有缩进）→ 仍扩成完整命令', async () => {
    await setup(inkText, 200);
    // 第 0 行从列 2（m）起，第 1 行选到行尾
    term.select(2, 0, (200 - 2) + '  ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys'.length);
    expect(selectionAsCommand(term)).toBe(COMMAND);
  });

  it('桌面拖选只划了一段实质内容 → 就是那一段，不向外扩', async () => {
    await setup(inkText, 200);
    const start = inkText.indexOf('chmod 700');
    term.select(start, 0, 'chmod 700 ~/.ssh'.length);
    expect(selectionAsCommand(term)).toBe('chmod 700 ~/.ssh');
  });

  it('选区下一行是别的命令：不乱扩', async () => {
    await setup('  cd /tmp\r\n  ls -la\r\n', 60);
    term.selectLines(0, 0);
    expect(selectionAsCommand(term)).toBe('cd /tmp');
  });

  it('终端自己折行（isWrapped）的长命令，拼回一行', async () => {
    await setup(COMMAND, 50);
    term.selectLines(0, 2);
    expect(selectionAsCommand(term)).toBe(COMMAND);
  });

  it('宽字符：中文命令在最后一列折行', async () => {
    const cmd = `echo ${'你好世界'.repeat(10)} done`;
    await setup(cmd, 30);
    term.selectLines(0, 2);
    expect(selectionAsCommand(term)).toBe(cmd);
  });
});

// 屏幕内容照真的 Claude Code 2.1.355 / Codex 0.179 在 60 列下画出来的样子写（同一段代码在两边各重放过一次）。
describe('selectionText：普通复制还原被屏宽折开的代码', () => {
  async function copy(rows, { cols = 60, harness = 'claude', from = 2 } = {}) {
    const term = new Terminal({ cols, rows: 24, allowProposedApi: true });
    term.open(document.createElement('div'));
    await write(term, rows.join('\r\n'));
    const last = rows.at(-1).length;
    term.select(from, 0, (rows.length - 1) * cols - from + last);
    return selectionText(term, harness);
  }

  it('几条命令：只去掉程序加的缩进，一行还是一行', async () => {
    expect(await copy(['  cd /srv/app', '  npm ci', '  npm run build'])).toBe('cd /srv/app\nnpm ci\nnpm run build');
  });

  it('在空格处折开的命令拼回一行，后面另一条命令不拼进来', async () => {
    expect(await copy([
      '  docker run --rm -v /srv/data:/data --name workbox',
      '  registry.example.com/team/image:latest',
      '  docker logs workbox',
    ])).toBe('docker run --rm -v /srv/data:/data --name workbox registry.example.com/team/image:latest\ndocker logs workbox');
  });

  it('下一行放得进上一行剩下的位置：是原文的换行', async () => {
    expect(await copy(['  first', '  second'])).toBe('first\nsecond');
  });

  it('比一整行还长的词从中间切开，拼回去不多空格', async () => {
    const line = `SSH=['ssh','-T','-o','BatchMode=yes','-o','ServerAliveInterval=30','kai@workbox']`;
    expect(await copy(['  ' + line.slice(0, 58), '  ' + line.slice(58), '  def run():', '      return SSH']))
      .toBe(`${line}\ndef run():\n    return SSH`);
  });

  it('选项的值、一串环境变量折到下一行：不当成新的赋值语句', async () => {
    expect(await copy(['  docker run --rm --name workbox --publish 8080:80 --env', '  APP_MODE=production image']))
      .toBe('docker run --rm --name workbox --publish 8080:80 --env APP_MODE=production image');
    expect(await copy(['  APP_MODE=production APP_REGION=example APP_LOG_LEVEL=info', '  APP_WORKERS=4 node server.js']))
      .toBe('APP_MODE=production APP_REGION=example APP_LOG_LEVEL=info APP_WORKERS=4 node server.js');
  });

  it('正好写到边上的完整命令，下一行是新命令：不拼', async () => {
    const first = 'rsync -a --delete /srv/app/build/ kai@workbox:/srv/www/ap';
    expect(first.length).toBe(57);
    expect(await copy(['  ' + first, '  sudo systemctl restart app'])).toBe(`${first}\nsudo systemctl restart app`);
  });

  it('续行符和 here-doc 后面是原文的换行', async () => {
    const long = '  docker run --rm --volume /srv/data:/data --name workbox \\';
    expect(await copy([long, '  registry.example.com/image'])).toBe(`${long.trim()}\nregistry.example.com/image`);
  });

  it('Codex 的续行保留原来的缩进，还会在 / 后面断开', async () => {
    const rows = ['  if ready:', '      open("/srv/data/reports/training/checkpoints/', '      weekly/summary.json")'];
    expect(await copy(rows, { harness: 'codex' }))
      .toBe('if ready:\n    open("/srv/data/reports/training/checkpoints/weekly/summary.json")');
  });

  it('zmx 恢复历史后软换行变成真换行：写满一整行、下一行顶格的接回去', async () => {
    const line = 'curl -fsSL https://example.com/releases/download/v1.2.3/install-workbox.sh | bash -s -- --yes';
    expect(await copy([line.slice(0, 60), line.slice(60)], { from: 0 })).toBe(line);
  });

  it('程序直接打印的顶格行（ls、日志）原样', async () => {
    const rows = ['total 24 drwxr-xr-x  5 kai staff  160 Dec 21 20:00 build', 'drwxr-xr-x-long-name-here  5 kai staff'];
    expect(await copy(rows, { from: 0 })).toBe(rows.join('\n'));
  });

  it('表格和边框原样', async () => {
    const rows = ['  │ workbox │ online  │ 12 sessions and some more text  │', '  │ laptop-a │ offline │'];
    expect(await copy(rows)).toBe('│ workbox │ online  │ 12 sessions and some more text  │\n│ laptop-a │ offline │');
  });

  it('只选了一行里的一段：一个字不改', async () => {
    const term = new Terminal({ cols: 60, rows: 5, allowProposedApi: true });
    term.open(document.createElement('div'));
    await write(term, '  a   b  ');
    term.select(1, 0, 6);
    expect(selectionText(term, 'claude')).toBe(' a   b');
  });
});
