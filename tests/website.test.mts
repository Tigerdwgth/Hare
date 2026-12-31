// 官网（website/）的页面之间、iOS app 到官网的链接都有落点，中英文两份一一对应。只读文件，不起服务。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const SITE = path.join(import.meta.dirname, '..', 'website');
const read = (file: string) => readFileSync(path.join(SITE, file), 'utf8');
const PAGES = ['index.html', 'privacy.html', 'support.html'].flatMap(name => [name, `en/${name}`]);
const BASE = /<link rel="canonical" href="([^"]+)">/.exec(read('index.html'))![1];
/** 首页的地址不带文件名 */
const address = (page: string) => BASE + page.replace(/index\.html$/, '');

/** 页面里 href / src 指向站内的文件和锚点都在。url 相对于 page */
function assertLeadsSomewhere(page: string, url: string) {
  const { pathname, hash } = new URL(url, `file:///${page}`);
  const target = pathname.slice(1);
  assert.ok(existsSync(path.join(SITE, target)), `${page} → ${url}`);
  if (hash) assert.ok(read(target).includes(`id="${hash.slice(1)}"`), `${page} → ${url}：没有这个锚点`);
}

for (const page of PAGES) {
  test(`${page}：站内链接都有落点，另一种语言的地址写对了`, () => {
    const html = read(page), name = page.replace('en/', '');
    for (const [, url] of html.matchAll(/ (?:href|src)="([^"]+)"/g)) if (!/^[a-z]+:/.test(url)) assertLeadsSomewhere(page, url);
    assert.match(html, page.startsWith('en/') ? /<html lang="en">/ : /<html lang="zh-CN">/);
    assert.ok(html.includes(`<link rel="canonical" href="${address(page)}">`));
    assert.ok(html.includes(`hreflang="zh-CN" href="${address(name)}">`));
    assert.ok(html.includes(`hreflang="en" href="${address(`en/${name}`)}">`));
  });
}

test('隐私政策和帮助：中英文的标题、条目、锚点和命令一一对应', () => {
  const main = (page: string) => read(page).split('<main')[1].split('</main>')[0];
  const outline = (page: string) => main(page).match(/<(?:h1|h2|li|summary|p)\b|\bid="[^"]+"/g);
  const commands = (page: string) => main(page).match(/<code>[^<]+/g)!.sort();   // 一句话里的先后随语言变
  for (const name of ['privacy.html', 'support.html']) {
    assert.deepEqual(outline(name), outline(`en/${name}`), name);
    assert.deepEqual(commands(name), commands(`en/${name}`), name);
  }
});

test('sitemap 列着每一页，换站点基址的脚本改得到每一个写了基址的文件', () => {
  const sitemap = read('sitemap.xml');
  assert.deepEqual([...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]).sort(), PAGES.map(address).sort());
  const files = /for f in (.+); do/.exec(read('tools/set-base-url.sh'))![1].split(' ');
  assert.deepEqual(files.toSorted(), [...PAGES, '404.html', 'sitemap.xml', 'robots.txt', 'llms.txt', 'llms-full.txt', 'llms-full.zh.txt'].sort());
});

test('iOS app 里「怎样装服务器」「帮助与联系」「隐私政策」指到的页面都在', () => {
  const ios = path.join(import.meta.dirname, '..', 'packages', 'ios', 'Hare');
  const { strings } = JSON.parse(readFileSync(path.join(ios, 'Localizable.xcstrings'), 'utf8'));
  const home = (language: string) => strings['about.website'].localizations[language].stringUnit.value;
  assert.deepEqual([home('zh-Hans'), home('en')], [BASE, `${BASE}en/`]);
  const links = [...readFileSync(path.join(ios, 'Website.swift'), 'utf8').matchAll(/"(#[a-z]+|[a-z]+\.html)"/g)].map(m => m[1]);
  assert.deepEqual(links, ['#quickstart', 'support.html', 'privacy.html']);
  for (const page of ['index.html', 'en/index.html']) for (const link of links) assertLeadsSomewhere(page, link);
});
