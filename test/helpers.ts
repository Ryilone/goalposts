import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, onTestFinished } from 'vitest';
import { runChecks, type CheckOptions } from '../src/engine.js';
import { git } from '../src/git.js';
import { isWithin, tempFolders } from '../src/store.js';
import { resolveSelection } from '../src/selection.js';
import type { Finding, Report } from '../src/types.js';

const made: string[] = [];

// Trusted state goes to a folder of each test file's own, never the real one, even when the shell
// running the tests sets GOALPOSTS_STATE_HOME, and is removed when the file's tests are done.
const stateFolder = mkdtempSync(path.join(tmpdir(), 'goalposts-state-'));
process.env.GOALPOSTS_STATE_HOME = stateFolder;
afterAll(() => rmSync(stateFolder, { recursive: true, force: true }));
// Hooks fall back to these when the payload has no usable folder; a test run inside an agent must not inherit them.
delete process.env.CLAUDE_PROJECT_DIR;
delete process.env.CURSOR_PROJECT_DIR;
afterEach(() => {
  while (made.length) rmSync(made.pop()!, { recursive: true, force: true });
});

const projectRoot = path.join(import.meta.dirname, '..');

/**
 * Whether this checkout is itself in a temp folder, where no folder in it can stand in for an
 * installed program's: tests that need one are skipped there.
 */
export const PROJECT_IN_TEMP = tempFolders().some((t) => isWithin(t, realpathSync.native(projectRoot)));

/** A new folder outside the repository and every temp folder, as an installed program's would be. */
export function outsideTemp(prefix = 'goalposts-test-bin-'): string {
  const cache = path.join(projectRoot, 'node_modules', '.cache');
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(path.join(cache, prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export class Repo {
  constructor(readonly root: string) {}

  /** Writes files; null deletes one. */
  write(files: Record<string, string | null>): this {
    for (const [rel, text] of Object.entries(files)) {
      const abs = path.join(this.root, rel);
      if (text === null) rmSync(abs, { force: true });
      else {
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, text);
      }
    }
    return this;
  }

  commit(message = 'commit'): this {
    git(this.root, ['add', '-A']);
    git(this.root, ['commit', '-q', '--no-verify', '-m', message]);
    return this;
  }

  /** Checks the working tree against HEAD. */
  async check(opts: CheckOptions = {}): Promise<Report> {
    const { cs } = resolveSelection(this.root, {});
    return (await runChecks(cs, opts)).report;
  }
}

/** A repo whose first commit holds these files. */
export function repo(files: Record<string, string>): Repo {
  const root = mkdtempSync(path.join(tmpdir(), 'goalposts-test-'));
  made.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'test']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  // Newer git repacks after a commit, in the background: objects must stay where a test put them.
  git(root, ['config', 'maintenance.auto', 'false']);
  git(root, ['config', 'gc.auto', '0']);
  return new Repo(root).write(files).commit('base');
}

/** Makes a symbolic link (a junction for a folder on Windows); false where the system won't let this user. */
export function link(target: string, at: string, type: 'file' | 'dir' = 'file'): boolean {
  mkdirSync(path.dirname(at), { recursive: true });
  try {
    symlinkSync(target, at, type === 'dir' && process.platform === 'win32' ? 'junction' : type);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw e;
  }
}

/** A folder removed after the test. */
export function tempDir(prefix = 'goalposts-tmp-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/**
 * goalposts as npm installs it in a project, with a built dist/cli.js and its dependencies next to
 * it in node_modules: dep-a (which needs dep-b, and dep-c 2 nested under it) and dep-c 1. The cli
 * prints what it loaded and its arguments. Returns the package folder.
 */
export function fakeInstall(version: string): string {
  const nm = path.join(tempDir('goalposts-install-'), 'node_modules');
  const pkg = (dir: string, json: object, files: Record<string, string>) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', main: 'index.js', ...json }));
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      writeFileSync(path.join(dir, rel), text);
    }
  };
  pkg(path.join(nm, 'goalposts'), { name: 'goalposts', version, bin: { goalposts: 'dist/cli.js' }, dependencies: { 'dep-a': '^1', 'dep-c': '^1' } }, {
    'dist/cli.js': "import a from 'dep-a';\nimport c from 'dep-c';\nconsole.log(['pinned', a, c, ...process.argv.slice(2)].join(' '));\n",
    'README.md': 'not needed at run time\n',
  });
  pkg(path.join(nm, 'dep-a'), { name: 'dep-a', version: '1.0.0', dependencies: { 'dep-b': '^1', 'dep-c': '^2' } }, {
    'index.js': "import b from 'dep-b';\nimport c from 'dep-c';\nexport default `a(${b},${c})`;\n",
  });
  pkg(path.join(nm, 'dep-a', 'node_modules', 'dep-c'), { name: 'dep-c', version: '2.0.0' }, { 'index.js': "export default 'c2';\n" });
  pkg(path.join(nm, 'dep-b'), { name: 'dep-b', version: '1.0.0' }, { 'index.js': "export default 'b';\n" });
  pkg(path.join(nm, 'dep-c'), { name: 'dep-c', version: '1.0.0' }, { 'index.js': "export default 'c1';\n" });
  return path.join(nm, 'goalposts');
}

export const rules = (r: Report) => r.findings.map((f) => f.rule).sort();
export const only = (r: Report, rule: string): Finding[] => r.findings.filter((f) => f.rule === rule);

/** Writes blobs and trees straight to a repository's store: a tree can hold any name, whatever the file system allows. */
export function objects(root: string) {
  const blob = (text: string | Buffer) => spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: text, encoding: 'utf8' }).stdout.trim();
  const tree = (entries: Array<[mode: string, id: string, name: string | Buffer]>) =>
    spawnSync('git', ['mktree', '-z'], {
      cwd: root,
      input: Buffer.concat(entries.flatMap(([mode, id, name]) => [Buffer.from(`${mode} ${mode === '040000' ? 'tree' : 'blob'} ${id}\t`), Buffer.from(name), Buffer.from([0])])),
      encoding: 'utf8',
    }).stdout.trim();
  return { blob, tree };
}

/** A program named `name` in dir that does nothing, made with the folder if need be. */
export function program(dir: string, name = 'goalposts'): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
}
