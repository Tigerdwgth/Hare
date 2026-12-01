import { createRequire } from 'node:module';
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
