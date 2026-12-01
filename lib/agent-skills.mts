import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { parse as parseToml } from 'smol-toml';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { z } from 'zod';
import { builtinCommands, type AgentSkill } from './agent-skill-commands.mts';

// A missing discovery root is normal. Permission, I/O and format errors travel back to the requester.
async function present(path: string) {
  try { return await stat(path); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

async function config<T>(file: string, schema: z.ZodType<T>) {
  if (!(await present(file))?.isFile()) return undefined;
  const errors: ParseError[] = [];
  const value = parseJsonc(await readFile(file, 'utf8'), errors, { allowTrailingComma: true });
  if (errors.length) throw new Error('Invalid JSON configuration', { cause: errors });
  return schema.parse(value);
}

async function projectDirs(cwd: string) {
  const dirs = [];
  for (let dir = resolve(cwd);; dir = dirname(dir)) {
    dirs.unshift(dir);
    if (await present(join(dir, '.git'))) return dirs;
    if (dir === dirname(dir)) return [cwd];
  }
}

async function* files(root: string, extension: string, recursive = true, visited = new Set<string>()): AsyncGenerator<string> {
  if (!(await present(root))?.isDirectory()) return;
  const target = await realpath(root);
  if (visited.has(target)) return;
  visited.add(target);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const path = join(root, entry.name);
    const kind = entry.isSymbolicLink() ? await present(path) : entry;
    if (kind?.isFile() && extname(entry.name).toLowerCase() === extension) yield path;
    if (recursive && kind?.isDirectory()) yield* files(path, extension, true, visited);
  }
}

const frontmatter = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  'user-invocable': z.boolean().optional(),
});

async function metadata(path: string) {
  const source = await readFile(path, 'utf8');
  const match = /^\uFEFF?---[^\S\r\n]*\r?\n([\s\S]*?)^---[^\S\r\n]*(?:\r?\n|$)/m.exec(source);
  return match && match.index === 0 ? frontmatter.parse(parseYaml(match[1]) ?? {}) : {};
}

type Items = Map<string, AgentSkill>;
function add(items: Items, item: AgentSkill) {
  items.set(`${item.invocation || '/'}:${item.name}`, item);
}

async function markdownCommands(items: Items, root: string, prefix: string, separator: string, recursive = true) {
  for await (const file of files(root, '.md', recursive)) {
    const meta = await metadata(file);
    if (meta['user-invocable'] === false) continue;
    const name = prefix + relative(root, file).slice(0, -3).split(sep).join(separator);
    add(items, { name, description: meta.description?.trim() || '' });
  }
}

type SkillLocation = {
  prefix?: string;
  nestedPrefix?: string;
  invocation?: AgentSkill['invocation'];
  recursive?: boolean;
  claude?: boolean;
  disabled?: Set<string>;
  disabledPaths?: Set<string>;
};

async function readSkill(items: Items, file: string, location: SkillLocation) {
  if (location.disabledPaths?.has(file) || (location.disabledPaths?.size && location.disabledPaths.has(await realpath(file)))) return;
  const meta = await metadata(file);
  if (location.claude && meta['user-invocable'] === false) return;
  if (!location.claude && (!meta.name || !meta.description)) return;
  const name = meta.name || basename(dirname(file));
  if (location.disabled?.has(name)) return;
  let prefix = location.prefix || '';
  if (prefix && name.startsWith(prefix)) prefix = '';
  if (location.nestedPrefix && items.has('/:' + name)) prefix = location.nestedPrefix;
  const item: AgentSkill = { name: prefix + name, description: meta.description?.trim() || '' };
  if (location.invocation) item.invocation = location.invocation;
  add(items, item);
}

async function skillDirs(items: Items, root: string, location: SkillLocation, visited = new Set<string>()) {
  if (!(await present(root))?.isDirectory()) return;
  const target = await realpath(root);
  if (visited.has(target)) return;
  visited.add(target);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || (location.claude && entry.name.toLowerCase() === 'synced')) continue;
    const dir = join(root, entry.name);
    const kind = entry.isSymbolicLink() ? await present(dir) : entry;
    if (!kind?.isDirectory()) continue;
    const file = join(dir, 'SKILL.md');
    if ((await present(file))?.isFile()) await readSkill(items, file, location);
    else if (location.recursive) await skillDirs(items, dir, location, visited);
  }
}

const settings = z.object({ enabledPlugins: z.record(z.string(), z.boolean()).optional() });
const install = z.object({
  scope: z.enum(['user', 'project', 'local', 'managed']),
  installPath: z.string(), projectPath: z.string().optional(),
});
const registry = z.object({ version: z.literal(2), plugins: z.record(z.string(), z.array(install)) });
const componentPaths = z.union([z.string(), z.array(z.string())]);
const pluginManifest = z.object({
  name: z.string().optional(), skills: componentPaths.optional(), defaultEnabled: z.boolean().optional(),
});

async function claudePlugins(items: Items, userDir: string, projects: string[]) {
  const installed = await config(join(userDir, 'plugins/installed_plugins.json'), registry);
  if (!installed) return;
  const enabled: Record<string, boolean> = {};
  const sources = [join(userDir, 'settings.json'), ...projects.flatMap(dir =>
    ['settings.json', 'settings.local.json'].map(file => join(dir, '.claude', file)))];
  for (const source of sources) Object.assign(enabled, (await config(source, settings))?.enabledPlugins);
  for (const [id, records] of Object.entries(installed.plugins)) {
    if (enabled[id] === false) continue;
    const matching = records.filter(record => record.scope === 'user' || record.scope === 'managed' ||
      (record.projectPath && projects.includes(resolve(record.projectPath))));
    const record = matching.find(r => r.scope === 'local') ?? matching.find(r => r.scope === 'project') ?? matching[0];
    if (!record) continue;
    const manifest = await config(join(record.installPath, '.claude-plugin/plugin.json'), pluginManifest);
    if (enabled[id] !== true && manifest?.defaultEnabled === false) continue;
    const prefix = (manifest?.name || id.split('@')[0]) + ':';
    const location = { claude: true, prefix };
    const extra = manifest?.skills;
    const roots = ['skills', ...typeof extra === 'string' ? [extra] : (extra ?? [])];
    if (!extra && !(await present(join(record.installPath, 'skills')))) roots.push('.');
    for (const root of roots) {
      const dir = resolve(record.installPath, root);
      const offset = relative(record.installPath, dir);
      if (isAbsolute(offset) || offset.split(sep).includes('..')) throw new Error('Invalid plugin skill directory');
      if ((await present(join(dir, 'SKILL.md')))?.isFile()) await readSkill(items, join(dir, 'SKILL.md'), location);
      else if (root !== '.') await skillDirs(items, dir, location);
    }
  }
}

async function claude(items: Items, home: string, projects: string[], env: NodeJS.ProcessEnv) {
  const user = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  for (const project of projects) {
    const dir = join(project, '.claude');
    await markdownCommands(items, join(dir, 'commands'), '', ':');
    const nested = relative(projects[0], project);
    await skillDirs(items, join(dir, 'skills'), { claude: true, nestedPrefix: nested && nested + ':' });
  }
  await markdownCommands(items, join(user, 'commands'), '', ':');
  await skillDirs(items, join(user, 'skills'), { claude: true });
  await claudePlugins(items, user, projects);
}

const codexConfig = z.object({ skills: z.object({ config: z.array(z.object({
  path: z.string(), enabled: z.boolean().optional(),
})).optional() }).optional() });
async function codex(items: Items, home: string, projects: string[], env: NodeJS.ProcessEnv) {
  const user = env.CODEX_HOME || join(home, '.codex');
  await markdownCommands(items, join(user, 'prompts'), 'prompts:', ':', false);
  const policyFiles = [join(user, 'config.toml'), ...projects.map(dir => join(dir, '.codex/config.toml'))];
  const enabled = new Map<string, boolean>();
  for (const file of policyFiles) {
    if (!(await present(file))?.isFile()) continue;
    const policy = codexConfig.parse(parseToml(await readFile(file, 'utf8')));
    for (const entry of policy.skills?.config ?? []) enabled.set(entry.path, entry.enabled !== false);
  }
  const disabledPaths = new Set([...enabled].filter(([, active]) => !active).map(([path]) => path));
  const location = { invocation: 'codex-skill' as const, recursive: true, disabledPaths };
  const roots = [join(user, 'skills/.system'), join(user, 'skills'), join(home, '.agents/skills'),
    ...projects.flatMap(dir => [join(dir, '.codex/skills'), join(dir, '.agents/skills')])];
  for (const dir of roots) {
    await skillDirs(items, dir, location);
  }
}

const openSettings = z.object({
  command: z.record(z.string(), z.object({ template: z.string(), description: z.string().optional() })).optional(),
  skills: z.object({ paths: z.array(z.string()).optional() }).optional(),
});
async function opencode(items: Items, home: string, projects: string[], env: NodeJS.ProcessEnv) {
  const user = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
  const commandItems: Items = new Map();
  async function settingsFile(file: string) {
    const data = await config(file, openSettings);
    for (const [name, def] of Object.entries(data?.command ?? {})) {
      add(commandItems, { name, description: def.description ?? '' });
    }
    for (const path of data?.skills?.paths ?? []) {
      const dir = path.startsWith('~/') ? join(home, path.slice(2)) : resolve(projects.at(-1)!, path);
      await skillDirs(items, dir, { recursive: true });
    }
  }
  for (const dir of [home, ...projects]) {
    for (const base of ['.agents', '.claude']) await skillDirs(items, join(dir, base, 'skills'), { recursive: true });
  }
  const names = ['opencode.json', 'opencode.jsonc'];
  for (const file of names) await settingsFile(join(user, file));
  if (env.OPENCODE_CONFIG) await settingsFile(env.OPENCODE_CONFIG);
  const local = env.OPENCODE_DISABLE_PROJECT_CONFIG === 'true' ? [] : projects;
  for (const dir of local) for (const file of names) await settingsFile(join(dir, file));
  const directories = [user, ...local.map(dir => join(dir, '.opencode'))];
  if (env.OPENCODE_CONFIG_DIR) directories.push(env.OPENCODE_CONFIG_DIR);
  for (const dir of directories) {
    if (dir !== user) for (const file of names) await settingsFile(join(dir, file));
    for (const sub of ['skill', 'skills']) await skillDirs(items, join(dir, sub), { recursive: true });
    for (const sub of ['command', 'commands']) await markdownCommands(commandItems, join(dir, sub), '', '/');
  }
  for (const item of commandItems.values()) add(items, item);
}

const geminiSettings = z.object({ skills: z.object({ disabled: z.array(z.string()).optional() }).optional() });
const geminiCommand = z.object({ prompt: z.string(), description: z.string().optional() });
async function gemini(items: Items, home: string, projects: string[]) {
  const dirs = [home, projects[0]];
  const disabled = new Set<string>();
  for (const dir of dirs) {
    const settings = await config(join(dir, '.gemini/settings.json'), geminiSettings);
    for (const name of settings?.skills?.disabled ?? []) disabled.add(name);
  }
  for (const dir of dirs) {
    const root = join(dir, '.gemini/commands');
    for await (const file of files(root, '.toml')) {
      const command = geminiCommand.parse(parseToml(await readFile(file, 'utf8')));
      add(items, { name: relative(root, file).slice(0, -5).split(sep).join(':'), description: command.description ?? '' });
    }
    for (const source of ['.gemini', '.agents']) {
      await skillDirs(items, join(dir, source, 'skills'), { invocation: 'gemini-skill', disabled });
    }
  }
}

/** Only call with session metadata obtained on this machine. No paths or prompt bodies are returned. */
export async function listAgentSkills(harness: string, cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<AgentSkill[]> {
  const home = env.HOME || homedir();
  const projects = await projectDirs(cwd);
  const items: Items = new Map();
  for (const command of builtinCommands(harness)) add(items, command);
  switch (harness) {
    case 'claude': await claude(items, home, projects, env); break;
    case 'codex': await codex(items, home, projects, env); break;
    case 'opencode': await opencode(items, home, projects, env); break;
    case 'gemini': await gemini(items, home, projects); break;
  }
  return [...items.values()].sort((a, b) => a.name.localeCompare(b.name));
}
