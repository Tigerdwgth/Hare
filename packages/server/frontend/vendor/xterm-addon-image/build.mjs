// Rebuild addon-image.mjs from the published sources and orca.patch. See README.md.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { build } = createRequire(import.meta.url)('esbuild');
const here = import.meta.dirname;
const xterm = path.join(here, '../../node_modules/@xterm/xterm/src');
const temp = mkdtempSync(path.join(tmpdir(), 'addon-image-'));
try {
  execFileSync('npm', ['install', '--ignore-scripts', '--no-save', '--legacy-peer-deps', '--prefix', temp,
    '@xterm/addon-image@0.10.0-beta.335', 'sixel@0.16.0', 'xterm-wasm-parts@0.4.1'], { stdio: 'inherit' });
  const addon = path.join(temp, 'node_modules/@xterm/addon-image');
  execFileSync('patch', ['-p1', '-i', path.join(here, 'orca.patch')], { cwd: addon, stdio: 'inherit' });
  await build({
    entryPoints: [path.join(addon, 'src/ImageAddon.ts')],
    outfile: path.join(here, 'addon-image.mjs'),
    bundle: true, minify: true, format: 'esm', target: 'es2022',
    alias: { common: path.join(xterm, 'common'), browser: path.join(xterm, 'browser') },
    tsconfigRaw: { compilerOptions: { experimentalDecorators: true, useDefineForClassFields: false } },
  });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
