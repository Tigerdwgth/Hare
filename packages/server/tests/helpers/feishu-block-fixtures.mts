import type { Block } from '../../feishu-api.mts';
export const textBlock = (id: string, type: number, key: string, content: string, extra: object = {}): Block => ({
  block_id: id, block_type: type, [key]: { elements: [{ text_run: { content } }], ...extra },
});
export function formatBlocks(): Block[] {
  return [
    textBlock('paragraph', 2, 'text', 'Plain * [ ] ( ) . ! _ ` # ~ \\ < & > |\nsoft break'),
    ...Array.from({ length: 9 }, (_, i) => textBlock('h' + i, i + 3, 'heading' + (i + 1), 'Heading ' + (i + 1))),
    { ...textBlock('bullet', 12, 'bullet', 'Bullet'), children: ['nested'] }, textBlock('nested', 12, 'bullet', 'Nested bullet'),
    textBlock('ordered', 13, 'ordered', 'Ordered', { style: { sequence: '3' } }),
    textBlock('continued', 13, 'ordered', 'Continued', { style: { sequence: 'auto' } }),
    textBlock('unchecked', 17, 'todo', 'Unchecked', { style: { done: false } }),
    textBlock('todo', 17, 'todo', 'Task', { style: { done: true } }),
    textBlock('quote', 15, 'quote', 'Quote'), textBlock('code', 14, 'code', 'let x = 1;\nprint(x)', { style: { language: 30 } }),
    textBlock('rich', 2, 'text', '', { elements: [
      { text_run: { content: 'Punctuation : ; , / = % + $ @ " \' {} ' } },
      { text_run: { content: 'Bold', text_element_style: { bold: true } } },
      { text_run: { content: 'Italic', text_element_style: { italic: true } } },
      { text_run: { content: 'Strike', text_element_style: { strikethrough: true } } },
      { text_run: { content: 'Link', text_element_style: { link: { url: encodeURIComponent('https://example.com/a?q=1') } } } },
      { text_run: { content: 'code', text_element_style: { inline_code: true } } }, { equation: { content: 'x^2' } },
    ] }),
    { block_id: 'divider', block_type: 22, divider: {} },
    { block_id: 'callout', block_type: 19, callout: {}, children: ['ct'] }, textBlock('ct', 2, 'text', 'Callout body'),
    { block_id: 'qc', block_type: 34, quote_container: {}, children: ['qt'] }, textBlock('qt', 2, 'text', 'Quoted body'),
    { block_id: 'grid', block_type: 24, grid: { column_size: 2 }, children: ['gc1', 'gc2'] },
    ...['gc1', 'gc2'].flatMap((id, i) => [
      { block_id: id, block_type: 25, grid_column: { width_ratio: 50 }, children: [id + 't'] }, textBlock(id + 't', 2, 'text', 'Column ' + i),
    ]),
    { block_id: 'table', block_type: 31, table: { property: { row_size: 2, column_size: 2 } }, children: ['c1', 'c2', 'c3', 'c4'] },
    ...['c1', 'c2', 'c3', 'c4'].flatMap(id => [
      { block_id: id, block_type: 32, table_cell: {}, children: [id + 't'] }, textBlock(id + 't', 2, 'text', id + ' | cell'),
    ]),
  ];
}
