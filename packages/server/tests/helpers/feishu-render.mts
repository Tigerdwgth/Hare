import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { exportBody } from '../../feishu-api.mts';
const frontend = createRequire(new URL('../../frontend/package.json', import.meta.url));
export async function renderMarkdown(markdown: string): Promise<{ text: string; html: string; tables: number }> {
  const React = frontend('react'), { renderToStaticMarkup } = frontend('react-dom/server');
  const Markdown = (await import(frontend.resolve('react-markdown'))).default;
  const gfm = (await import(frontend.resolve('remark-gfm'))).default;
  const { JSDOM } = frontend('jsdom');
  const html = renderToStaticMarkup(React.createElement(Markdown, { children: markdown, remarkPlugins: [gfm] }));
  const document = new JSDOM(html).window.document;
  return { text: document.body.textContent, html, tables: document.querySelectorAll('table').length };
}

function semantics(html: string, officialIframe?: string) {
  const { JSDOM } = frontend('jsdom');
  const document = new JSDOM(html).window.document;
  // Feishu exports the iframe as an empty-target link. The local representation
  // makes the fixture's actual URL visible and navigable.
  if (officialIframe) {
    const empty = document.querySelectorAll('a[href=""]');
    assert.equal(empty.length, 1, 'expected the iframe placeholder from the official export');
    assert.ok(!empty[0].textContent || empty[0].textContent === officialIframe);
    empty[0].textContent = officialIframe;
    empty[0].setAttribute('href', officialIframe);
  }
  const links: string[] = [];
  for (const anchor of document.querySelectorAll('a')) links.push(anchor.getAttribute('href'));
  for (const node of document.querySelectorAll('p, div, li, blockquote, pre, h1, h2, h3, h4, h5, h6, td, th, br')) {
    node.before(' '); node.after(' ');
  }
  const space = (s: string) => s.replace(/\s+/g, ' ').trim();
  const tables: string[][][] = [];
  for (const table of document.querySelectorAll('table')) {
    const grid: string[][] = Array.from(table.rows, () => []);
    for (const row of table.rows) {
      let col = 0;
      for (const cell of row.cells) {
        while (grid[row.rowIndex][col] !== undefined) col++;
        for (let r = 0; r < cell.rowSpan; r++) {
          for (let c = 0; c < cell.colSpan; c++) grid[row.rowIndex + r][col + c] = '';
        }
        grid[row.rowIndex][col] = space(cell.textContent);
        col += cell.colSpan;
      }
    }
    tables.push(grid);
  }
  return { text: space(document.body.textContent), links, tables };
}

export async function compareOfficialExport(markdown: string, exported: string, title: string, officialIframe?: string) {
  // The official export embeds HTML tables and layout containers. Parse that
  // trusted reference in the test only; the document viewer still uses GFM.
  const { marked } = await import(frontend.resolve('marked'));
  const officialHtml = await marked.parse(exportBody(exported, title));
  const rendered = await renderMarkdown(markdown);
  assert.deepEqual(semantics(rendered.html), semantics(officialHtml, officialIframe));
  return rendered;
}
