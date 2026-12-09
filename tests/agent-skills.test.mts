import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { listAgentSkills } from '../lib/agent-skills.mts';

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'hare-skills-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const project = join(home, 'project');
  const cwd = join(project, 'src');
  await mkdir(cwd, { recursive: true });
  await mkdir(join(project, '.git'));
  async function file(root: string, path: string, content: string) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  const list = (harness: string) => listAgentSkills(harness, cwd, { HOME: home });
  return { home, project, cwd, file, list };
}

const skill = (name: string, desc: string) => `---\nname: ${name}\ndescription: ${desc}\n---\nPrivate body\n`;

test('Claude discovers user and project skills, nested commands and enabled plugins in scope', async t => {
  const { home, project, cwd, file, list } = await fixture(t);
  await file(home, '.claude/skills/personal/SKILL.md', skill('personal', 'user skill'));
  await file(project, '.claude/skills/folder/SKILL.md', skill('published', '>\n  a project\n  skill'));
  await file(cwd, '.claude/commands/team/check.md', '---\ndescription: "Report: changes"\n---\nsecret command');
  await file(cwd, '.claude/skills/internal/SKILL.md', '---\nuser-invocable: false\n---\nprivate');
  await file(home, '.claude/settings.json', JSON.stringify({ enabledPlugins: {
    'garden@tools': true, 'dormant@tools': true, 'elsewhere@tools': true,
  } }));
  await file(project, '.claude/settings.local.json', JSON.stringify({ enabledPlugins: { 'dormant@tools': false } }));
  const plugins = Object.fromEntries(['garden', 'dormant', 'elsewhere'].map(name => [name + '@tools', [{
    scope: 'project', installPath: join(home, 'cache', name),
    projectPath: name === 'elsewhere' ? join(home, 'other') : project,
  }]]));
  await file(home, '.claude/plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins }));
  for (const name of ['garden', 'dormant', 'elsewhere']) {
    await file(home, `cache/${name}/.claude-plugin/plugin.json`, JSON.stringify({ name, skills: ['./extras'] }));
    await file(home, `cache/${name}/extras/dig/SKILL.md`, skill('dig', 'plugin skill'));
  }
  const rows = await list('claude');
  assert.ok(rows.some(r => r.name === 'personal'));
  assert.equal(rows.find(r => r.name === 'published')?.description, 'a project skill');
  assert.equal(rows.find(r => r.name === 'team:check')?.description, 'Report: changes');
  assert.ok(rows.some(r => r.name === 'garden:dig'));
  assert.ok(rows.some(r => r.name === 'compact' && r.descriptionZh));
  assert.ok(!JSON.stringify(rows).match(/private body|secret command|dormant:|elsewhere:|"internal"/i));
});

test('Codex lists namespaced top-level prompts and user, system, and repo skill mentions', async t => {
  const { home, project, file, list } = await fixture(t);
  await file(home, '.codex/prompts/audit.md', '---\ndescription: Check changes\n---\nBody');
  await file(home, '.codex/prompts/nested/other.md', 'Body');
  await file(home, '.codex/skills/.system/helper/SKILL.md', skill('helper', 'system'));
  await file(home, '.agents/skills/ideas/SKILL.md', skill('ideas', 'user'));
  await file(project, '.agents/skills/review-code/SKILL.md', skill('review-code', 'project'));
  await file(project, '.codex/skills/project-only/SKILL.md', skill('project-only', 'project config'));
  await file(project, '.agents/skills/shadow/SKILL.md', skill('ideas', 'disabled project copy'));
  await file(home, '.codex/config.toml', `[[skills.config]]\npath = ${JSON.stringify(join(project, '.agents/skills/shadow/SKILL.md'))}\nenabled = false\n`);
  await symlink(join(project, '.agents/skills'), join(project, '.agents/skills/loop'));
  const rows = await list('codex');
  assert.ok(rows.some(r => r.name === 'prompts:audit' && !r.invocation));
  assert.ok(!rows.some(r => r.name.includes('other')));
  for (const name of ['helper', 'ideas', 'review-code', 'project-only']) {
    assert.ok(rows.some(r => r.name === name && r.invocation === 'codex-skill'));
  }
  assert.equal(rows.filter(r => r.name === 'review-code').length, 1);
  assert.equal(rows.find(r => r.name === 'ideas')?.description, 'user');
  assert.ok(rows.some(r => r.name === 'clear'));
});

test('OpenCode reads user and project Markdown commands and configured JSONC commands', async t => {
  const { home, project, file, list } = await fixture(t);
  await file(home, '.config/opencode/commands/lint.md', '---\ndescription: Global lint\n---\nBody');
  await file(project, '.opencode/commands/lint.md', '---\ndescription: Project lint\n---\nBody');
  await file(project, 'opencode.jsonc', '{ // project settings\n "command": { "check": { "description":"Run checks","template":"Secret template", }, "lint": {"template":"Configuration lint"}, }, }');
  const rows = await list('opencode');
  assert.deepEqual(rows.filter(r => r.name === 'lint'), [{ name: 'lint', description: 'Project lint' }]);
  assert.ok(rows.some(r => r.name === 'check' && r.description === 'Run checks'));
  assert.ok(rows.some(r => r.name === 'new'));
  assert.ok(!JSON.stringify(rows).includes('Secret template'));
});

test('agy lists its built-in slash commands and skills from the user, ~/.gemini and workspace roots as /name', async t => {
  const { home, project, file, list } = await fixture(t);
  await file(home, '.agents/skills/shared/SKILL.md', skill('shared', 'Cross-tool'));
  await file(home, '.agents/skills/review/SKILL.md', skill('review', 'From .agents'));
  await file(home, '.gemini/config/skills/review/SKILL.md', skill('review', 'From .gemini'));
  await file(project, '_agents/skills/legacy/SKILL.md', skill('legacy', 'Legacy folder'));
  await file(project, '.agents/skills/explain/SKILL.md', skill('explain', 'Describe the code'));
  const rows = await list('agy');
  for (const name of ['shared', 'legacy', 'explain']) assert.ok(rows.some(r => r.name === name && r.invocation === undefined), name);
  assert.deepEqual(rows.filter(r => r.name === 'review').map(r => r.description), ['From .gemini']);
  for (const name of ['codesearch', 'goal', 'compact', 'usage']) assert.ok(rows.some(r => r.name === name), name);
  assert.ok(!rows.some(r => r.name === 'compress'));
});
