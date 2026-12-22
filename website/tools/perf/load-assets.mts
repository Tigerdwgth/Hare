// npm --prefix packages/server/frontend run build
// node website/tools/perf/load-assets.mts [--dist DIR] [--budget FILE] [--output FILE]
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const frontend = fileURLToPath(new URL('../../../packages/server/frontend/', import.meta.url));
const require = createRequire(path.join(frontend, 'package.json'));
const { JSDOM } = require('jsdom');
const ts: typeof import('../../../packages/server/frontend/node_modules/typescript') = require('typescript');
const { values } = parseArgs({ options: {
  dist: { type: 'string', default: path.join(frontend, 'dist') },
  budget: { type: 'string', default: fileURLToPath(new URL('load-budget.json', import.meta.url)) },
  output: { type: 'string' },
} });
const buildOrigin = 'https://relay.example.com';

function localPath(specifier: string, importer: string) {
  const url = new URL(specifier, buildOrigin + importer);
  assert.equal(url.origin, buildOrigin, `Unmeasurable third-party entry resource: ${specifier}`);
  return url.pathname;
}

// The entry imports the current language's catalog (assets/locale-<lang>-*.js, named in vite.config.js)
// before its first render, so that chunk is part of the first screen even though it is a dynamic import.
const localeChunks = readdirSync(path.join(values.dist, 'assets')).filter(file => /^locale-.+\.js$/.test(file)).map(file => `/assets/${file}`);
function entry(html: string) {
  let assets = new Map<string, number>();
  function add(url: string) {
    if (assets.has(url)) return;
    const file = path.join(values.dist, url);
    const stat = statSync(file);
    assert(stat.isFile(), `Missing production asset: ${url}`);
    const br = file + '.br';
    assets.set(url, existsSync(br) ? statSync(br).size : stat.size);
    if (!/\.m?js$/.test(url)) return;
    // Follow static imports/re-exports even when Vite's preload hints change.
    // Dynamic imports and their dependency maps belong to the panel that opens them.
    const module = ts.createSourceFile(url, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    for (const statement of module.statements) {
      if ((ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier) {
        assert(ts.isStringLiteral(statement.moduleSpecifier));
        add(localPath(statement.moduleSpecifier.text, url));
      }
    }
  }
  const document = JSDOM.fragment(readFileSync(path.join(values.dist, html), 'utf8'));
  const base = '/' + html;
  add(base);
  const entries = document.querySelectorAll('script[type="module"][src]');
  assert.equal(entries.length, 1, `Expected one Vite entry in ${html}`);
  const main = localPath(entries[0].getAttribute('src'), base);
  for (const el of document.querySelectorAll('script[src]')) add(localPath(el.getAttribute('src'), base));
  for (const el of document.querySelectorAll('link[rel~="modulepreload"], link[rel~="stylesheet"], link[rel~="preload"]')) {
    add(localPath(el.getAttribute('href'), base));
  }
  // Count the heavier language: whichever one a visitor uses, the first screen is no larger than that.
  const withoutCatalog = assets;
  let heaviest = withoutCatalog;
  for (const chunk of localeChunks) {
    assets = new Map(withoutCatalog);
    add(chunk);
    if (total(assets) > total(heaviest)) heaviest = assets;
  }
  assets = heaviest;
  const eagerTerminalAssets = [...assets.keys()].filter(file => /\/vendor-xterm-/.test(file));
  const metrics = {
    mainBrBytes: assets.get(main)!, eagerBytes: total(assets),
    eagerRequests: assets.size, eagerTerminalAssets: eagerTerminalAssets.length,
  };
  return { metrics, assets: Object.fromEntries(assets) };
}

function total(assets: Map<string, number>) {
  return [...assets.values()].reduce((sum, bytes) => sum + bytes, 0);
}
const entries = { desktop: entry('index.html'), mobile: entry('mobile.html') };
const budget = JSON.parse(readFileSync(values.budget, 'utf8'));
const exceeded = [];
for (const [device, { metrics }] of Object.entries(entries)) {
  for (const [metric, actual] of Object.entries(metrics)) {
    const limit = budget[device][metric];
    assert(Number.isSafeInteger(limit) && limit >= 0, `Invalid or missing budget: ${device}.${metric}`);
    if (actual > limit) exceeded.push({ device, metric, actual, limit });
  }
}
const report = JSON.stringify({ entries, exceeded }, null, 2) + '\n';
if (values.output) writeFileSync(values.output, report);
process.stdout.write(report);
if (exceeded.length) process.exitCode = 1;
