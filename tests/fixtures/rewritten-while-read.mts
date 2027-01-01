// Documents that an agent rewrites while they are being read: in the section that is on the screen, not far above it.
// Used in Chrome (docs-reading-place-browser) and in WebKit (docs-reading-webkit).
const steps = Array.from({ length: 14 }, (_, i) => `Step ${i + 1}: ${'some words that wrap over a few lines '.repeat(i % 2 ? 12 : 3)}`);
const around = (name: string) => Array.from({ length: 12 }, (_, i) => `${name} ${i + 1}. ${'Some words that wrap over a few lines. '.repeat(6)}\n\n`).join('');
const list = (version: number, items: string[], above = '') => `# Steps\n\n${around('Before')}## List\n\n${above}${items.map(item => `- ${item}\n`).join('')}\n## Later\n\n${around('After')}Version ${version}.\n`;
const longer = steps.with(9, steps[9] + 'and it goes on '.repeat(40));
const step = (n: number) => offsetOf(`[...document.querySelectorAll('.md-body li')].find(item => item.textContent.startsWith('Step ${n}:'))`);

// Every feature has the same three things to do
const feature = (n: number, above = '', done = ' ') => `## Feature ${n}\n\n${above}What feature ${n} is for. ${'Some words that wrap over a few lines. '.repeat(8)}\n\n- [ ] Write the code\n- [ ] Write the tests\n- [${done}] Update the documents\n\n`;
const features = (version: number, fifth: string) => `# Features\n\n${[1, 2, 3, 4].map(n => feature(n)).join('')}${fifth}${[6, 7, 8, 9, 10, 11, 12].map(n => feature(n)).join('')}Version ${version}.\n`;
const title = (words: string) => `[...document.querySelectorAll('.md-body h2')].find(title => title.textContent === '${words}')`;
const lastOfFifth = offsetOf(`[...${title('Feature 5')}.parentElement.querySelectorAll('li')].at(-1)`);

// Every task has the same small table
const task = (n: number) => `## Task ${n}\n\nWhat task ${n} is for. ${'Some words that wrap over a few lines. '.repeat(4)}\n\n| Check | State |\n| --- | --- |\n| Tests | open |\n| Documents | open |\n\n`;
const tasks = (version: number, ...left: number[]) => `# Tasks\n\n${left.map(task).join('')}Version ${version}.\n`;
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

// What is open stands above what is done
const open = upTo(12).map(n => `Task ${n}: ${'some words that wrap over a few lines '.repeat(n % 3 + 2)}`);
const status = (version: number, todo: string[], done: string[] = []) => `# Status\n\n${around('Before')}## Open\n\n${todo.map(item => `- ${item}\n`).join('')}\n## Notes\n\n${around('Note')}${around('More')}## Done\n\n${['Done long ago.', ...done].map(item => `- ${item}\n`).join('')}\n${around('After')}Version ${version}.\n`;
const item = (n: number) => offsetOf(`[...document.querySelectorAll('.md-body li')].find(item => item.textContent.startsWith('Task ${n}:'))`);

// An item with a list of its own
const inner = ['Inner a.', 'Inner b.', 'Inner c.'];
const nested = (version: number, second: string, items = inner) => `# Plan\n\n${around('Before')}## Steps\n\n- First: ${'some words '.repeat(20)}\n- Second: ${second}\n${items.map(item => `  - ${item}\n`).join('')}- Third: ${'some words '.repeat(20)}\n\n## Later\n\n${around('After')}Version ${version}.\n`;
const second = 'some words that wrap over a few lines '.repeat(14);
const secondItem = offsetOf("[...document.querySelectorAll('.md-body li')].find(item => item.textContent.startsWith('Second:'))");

// One section, gone over from its beginning to its end
const words = (name: string, count: number) => `${name}: ${'some words that wrap over a few lines '.repeat(count)}\n\n`;
const report = (version: number, section: string) => `# Report\n\n${around('Before')}## Result\n\n${section}## Later\n\n${around('After')}Version ${version}.\n`;
const paragraph = (name: string) => offsetOf(`[...document.querySelectorAll('.md-body p')].find(text => text.textContent.startsWith('${name}:'))`);

const picture = (version: number, above = '') => `# Report\n\n${around('Before')}## Result\n\n${above}![Plan](plan.svg)\n\nWhat the picture shows.\n\n## Later\n\n${around('After')}Version ${version}.\n`;
const plan = offsetOf("document.querySelector('.md-body img, .md-body .md-img-note').closest('p')");

/** `read`: in the page, how far what is being read is from the top of the box it scrolls in; the top edge is `into` pixels further down. `stays` must not move. */
export const scenarios: { name: string; text: string; read: string; into: number; stays: string; changes: [what: string, text: string][] }[] = [
  {
    name: 'a step of a list', text: list(0, steps), read: step(10), into: 40, stays: step(10), changes: [
      ['an item is added before the others', list(1, ['New.', ...steps])],
      ['two items are taken out', list(2, steps.slice(1))],
      ['a paragraph is added above the list', list(3, steps.slice(1), 'Read this first.\n\n')],
      ['the step itself gets longer', list(4, longer.slice(1), 'Read this first.\n\n')],
      ['it is rewritten, and an item is added before the others', list(5, ['New.', ...steps])],
    ],
  },
  {
    name: 'what comes after a step that is taken out', text: list(0, steps), read: step(10), into: 40, stays: step(11), changes: [
      ['the step and three before it are gone', list(1, steps.toSpliced(6, 4))],
    ],
  },
  {
    name: 'a thing to do that every section has', text: features(0, feature(5)), read: lastOfFifth, into: 5, stays: lastOfFifth, changes: [
      ['it is ticked off', features(1, feature(5, '', 'x'))],
      ['not any more, and a paragraph is added above', features(2, feature(5, 'Read this first.\n\n'))],
      ['ticked off again, and the paragraph goes', features(3, feature(5, '', 'x'))],
    ],
  },
  {
    name: 'a thing to do in a section that is taken out, while another one gets a new title', text: features(0, feature(5)), read: lastOfFifth, into: 5, stays: offsetOf(title('Feature 6')), changes: [
      ['the section is gone', features(1, '').replace('## Feature 11\n', '## Feature 11 (in progress)\n')],
    ],
  },
  {
    name: 'a row of a table that every section has, in a section that is taken out while another one is added', text: tasks(0, ...upTo(18)), read: offsetOf(`${title('Task 6')}.parentElement.querySelectorAll('tr')[1]`), into: 5, stays: offsetOf(title('Task 7')), changes: [
      ['the section is gone', tasks(1, ...upTo(19).toSpliced(5, 1))],
    ],
  },
  {
    name: 'a list from which the item before is moved far down, while the item itself is rewritten', text: status(0, open), read: item(6), into: 5, stays: item(7), changes: [
      ['the one before it is done', status(1, open.with(5, 'Task 6: in progress, two of three.').toSpliced(4, 1), [open[4]])],
    ],
  },
  {
    name: 'a list from which the item at the edge is moved far down', text: status(0, open), read: item(6), into: 30, stays: item(7), changes: [
      ['it is done', status(1, open.toSpliced(5, 1), [open[5]])],
    ],
  },
  {
    name: 'an item that has a list of its own', text: nested(0, second), read: secondItem, into: 50, stays: secondItem, changes: [
      ['it gets longer', nested(1, second + 'and it goes on '.repeat(20))],
      ['an item is added at the beginning of its list', nested(2, second + 'and it goes on '.repeat(20), ['Inner new.', ...inner])],
      ['the first one of its list is now the last', nested(3, second + 'and it goes on '.repeat(20), [...inner, 'Inner new.'])],
    ],
  },
  {
    name: 'a paragraph of a section that is gone over, the one before it too', text: report(0, words('A', 3) + words('B', 3) + words('C', 3) + words('D', 6) + words('E', 3) + words('F', 3)), read: paragraph('D'), into: 30, stays: paragraph('D'), changes: [
      ['all but two are written anew', report(1, words('A', 9) + words('B', 3) + words('C', 12) + words('D', 7) + words('E', 3) + words('F', 8))],
    ],
  },
  {
    name: 'what comes after a long paragraph that is cut down to one line', text: report(0, words('A', 3) + words('B', 40) + words('C', 3) + words('D', 3)), read: paragraph('C'), into: -45, stays: paragraph('C'), changes: [
      ['it is one line', report(1, words('A', 3) + words('B', 1) + words('C', 3) + words('D', 3))],
      ['and the first one gets longer', report(2, words('A', 9) + words('B', 1) + words('C', 3) + words('D', 3))],
    ],
  },
  {
    name: 'a picture', text: picture(0), read: plan, into: 200, stays: plan, changes: [
      ['a paragraph is added before it', picture(1, 'Read this first.\n\n')],
      ['a title is added before it', picture(2, '### Where we are\n\nRead this first.\n\n')],
      ['both go', picture(3)],
    ],
  },
  {
    name: 'a list that is written again and again', text: list(0, steps), read: step(10), into: 40, stays: step(10), changes: upTo(8).map(n => [`${n} more`, list(n, [...upTo(n).map(i => `New ${i}.`), ...steps])]),
  },
];

function offsetOf(what: string) {
  return `(() => { const it = ${what}; return it.getBoundingClientRect().top - it.closest('[data-doc-scroll]').getBoundingClientRect().top; })()`;
}
