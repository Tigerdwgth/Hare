// The page the browser tests open, built from this checkout by Vite. A build costs several seconds of every core, so `npm test`
// (tests/run.mts) makes one and hands it to all test files; a test file started on its own makes its own.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const frontend = path.resolve(import.meta.dirname, '../../packages/server/frontend');

/** Builds the page of the frontend in `root` into `dist` and returns every file it read. */
export async function buildPage(dist: string, root = frontend): Promise<string[]> {
  const files = new Set<string>();
  const record = {
    name: 'record-inputs',
    buildEnd(this: { getWatchFiles(): string[] }) { for (const id of this.getWatchFiles()) files.add(id.split('?', 1)[0]); },
  };
  // Vite sets NODE_ENV for its own use; the caller's relay and daemons must not inherit it.
  const { NODE_ENV } = process.env;
  try {
    await createRequire(path.join(frontend, 'package.json'))('vite')
      .build({ root, configLoader: 'native', logLevel: 'error', plugins: [record], build: { outDir: dist } });
  } finally {
    if (NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = NODE_ENV;
  }
  return [...files].filter(file => path.isAbsolute(file) && fs.existsSync(file));
}

const listFiles = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? listFiles(path.join(dir, entry.name)) : path.join(dir, entry.name));

/** What the page can be built from: the frontend with its installed packages, and what it takes from the rest of the checkout. */
function inputs(root: string, read: string[]): string[] {
  const own = fs.readdirSync(root).filter(name => !['node_modules', 'dist', 'tests'].includes(name)).map(name => path.join(root, name))
    .flatMap(entry => fs.statSync(entry).isDirectory() ? listFiles(entry) : entry);
  const packages = path.join(root, 'node_modules/.package-lock.json');
  return [...new Set([...own, packages, ...read.filter(file => !file.includes('/node_modules/'))])].sort();
}

function fingerprint(files: string[]): string {
  const hash = createHash('sha256');
  for (const file of files) hash.update(`${file}\0${fs.existsSync(file) ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'missing'}\0`);
  return hash.digest('hex');
}

/** One build for everybody who asks, made on the first request and made again once the sources differ from what it was built from. */
export class SharedPage {
  private dir: string;
  private root: string;
  private count = 0;
  private latest?: Promise<{ dist: string; read: string[]; sources: string }>;
  constructor(dir: string, root = frontend) { this.dir = dir; this.root = root; }

  async dist(): Promise<string> {
    for (;;) {
      const asked = this.latest ??= this.build();
      const page = await asked;
      if (fingerprint(inputs(this.root, page.read)) === page.sources) return page.dist;
      if (this.latest === asked) this.latest = undefined;
    }
  }

  private async build() {
    const dist = path.join(this.dir, String(this.count++)), started = Date.now();
    const read = await buildPage(dist, this.root), files = inputs(this.root, read);
    const sources = fingerprint(files);
    // A file saved while Vite was reading may or may not be in this build: matching nothing makes dist() build again.
    const changed = files.some(file => fs.statSync(file).ctimeMs >= started);
    return { dist, read, sources: changed ? 'changed during the build' : sources };
  }
}
