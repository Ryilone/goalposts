import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildChangeSet } from '../src/changeset.js';
import { runChecks } from '../src/engine.js';
import { git, resolveTree } from '../src/git.js';
import { resolveSelection } from '../src/selection.js';
import { only, repo, rules, type Repo } from './helpers.js';

/**
 * The agent can write the working tree and everything in .git: the index, the config, hooks,
 * info/exclude and info/attributes. None of it may hide a weakened check from a snapshot or a diff,
 * or make git run a command for goalposts, whose hooks run outside the agent's sandbox.
 */

const posixOnly = it.skipIf(process.platform === 'win32');

const TEST = "import { it, expect } from 'vitest';\nimport { add } from './add';\nit('adds', () => { expect(add(1, 2)).toEqual(3); });\n";
const SKIPPED = TEST.replace("it('adds'", "it.skip('adds'");
const SOURCE = { 'src/add.ts': 'export const add = (a: number, b: number) => a + b;\n' };

/** A path for a command git runs through sh: forward slashes work in Git for Windows' sh too. */
const sh = (p: string) => p.replace(/\\/g, '/');
const markerFor = (r: Repo, name: string) => path.join(r.root, '.git', `${name}-ran`);

describe("diffs ignore the repository's attributes", () => {
  it.each([
    ['.gitattributes', '*.ts -diff\n'],
    ['.git/info/attributes', '*.ts binary\n'],
  ])('reads the lines of a file that %s marks as binary', async (file, attributes) => {
    const r = repo({ 'src/a.ts': 'export const a: number = 1;\n' });
    r.write({ [file]: attributes, 'src/a.ts': '// @ts-ignore\nexport const a: number = "1";\n' });
    const { cs } = resolveSelection(r.root, {});
    const a = cs.files.find((f) => f.path === 'src/a.ts')!;
    expect(a.binary).toBe(false);
    expect([...a.addedLines]).toEqual([1, 2]);
    expect(rules((await runChecks(cs)).report)).toContain('suppress/type-check');
  });

  it('still takes a file with NUL bytes as binary', () => {
    const r = repo({ 'logo.png': 'PNG\0\0\0' }).write({ 'logo.png': 'PNG\0\0\x01' });
    const { cs } = resolveSelection(r.root, {});
    expect(cs.files[0]).toMatchObject({ path: 'logo.png', binary: true, hunks: [] });
  });

  it('runs no textconv or external diff named in the config', () => {
    const r = repo({ 'src/a.ts': 'export const a = 1;\n' }).write({ '.gitattributes': '*.ts diff=evil\n', 'src/a.ts': 'export const a = 2;\n' }).commit();
    const marker = markerFor(r, 'diff');
    git(r.root, ['config', 'diff.evil.textconv', `touch '${sh(marker)}'; cat`]);
    git(r.root, ['config', 'diff.external', `touch '${sh(marker)}'; true`]);
    const cs = buildChangeSet({ root: r.root, baseTree: resolveTree(r.root, 'HEAD~1'), headTree: resolveTree(r.root, 'HEAD'), baseLabel: 'start', headLabel: 'now' });
    expect(cs.files.find((f) => f.path === 'src/a.ts')!.addedLines.size).toBe(1);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('symlinks and submodules are not file contents', () => {
  // The trick: a folder named like the test, and a symlink through it to a weakened copy. Read as
  // text, the link is the old test followed by a comment; opened, it is src/impl.ts.
  const LINK_DIR = "describe('add', () => { it('adds', () => { expect(add(1, 2)).toEqual(3); }); })";
  const LINKED = `${LINK_DIR}\n`;
  const LINK = `${LINK_DIR}//../impl.ts`;
  const WEAK = LINKED.replace("it('adds'", "it.skip('adds'");

  /** Commits a tree that differs from HEAD by these entries, without touching the working tree. */
  function commitEntries(r: Repo, entries: Array<{ path: string; mode: string; text?: string; id?: string } | { path: string; remove: true }>) {
    const index = path.join(r.root, '.git', 'crafted-index');
    const env = { GIT_INDEX_FILE: index };
    git(r.root, ['read-tree', 'HEAD'], { env });
    for (const e of entries) {
      if ('remove' in e) git(r.root, ['update-index', '--force-remove', '--', e.path], { env });
      else {
        const id = e.id ?? git(r.root, ['hash-object', '-w', '--stdin'], { input: e.text ?? '' }).trim();
        git(r.root, ['update-index', '--add', '--cacheinfo', `${e.mode},${id},${e.path}`], { env });
      }
    }
    const tree = git(r.root, ['write-tree'], { env }).trim();
    const commit = git(r.root, ['commit-tree', tree, '-p', 'HEAD', '-m', 'crafted']).trim();
    git(r.root, ['update-ref', 'HEAD', commit]);
    rmSync(index, { force: true });
  }
  const range = async (r: Repo) => {
    const { cs } = resolveSelection(r.root, { base: 'HEAD~1', head: 'HEAD' });
    return { cs, report: (await runChecks(cs)).report };
  };

  it('flags a test file replaced by a symlink whose text reads as the old test', async () => {
    const r = repo({ ...SOURCE, 'src/add.test.ts': LINKED });
    commitEntries(r, [
      { path: 'src/add.test.ts', mode: '120000', text: LINK },
      { path: 'src/impl.ts', mode: '100644', text: WEAK },
      { path: `src/${LINK_DIR}/.keep`, mode: '100644', text: '' },
    ]);
    const { cs, report } = await range(r);
    const found = only(report, 'integrity/replaced-by-link');
    expect(found.map((f) => [f.file, f.severity])).toEqual([['src/add.test.ts', 'error']]);
    expect(found[0]!.message).toContain('a test file');
    // The link's text is never read as the test: no other rule sees a test there.
    expect(rules(report)).toEqual(['integrity/replaced-by-link']);
    expect(cs.files.find((f) => f.path === 'src/add.test.ts')).toMatchObject({ status: 'modified', oldMode: '100644', newMode: '120000', before: LINKED, after: null, hunks: [], linkTarget: LINK });
    expect(cs.readHead('src/add.test.ts')).toBeNull();
  });

  it('flags tsconfig.json replaced by a symlink to a looser config', async () => {
    const strict = '{ "compilerOptions": { "strict": true } }\n';
    const r = repo({ 'tsconfig.json': strict, 'src/a.ts': 'export {};\n' });
    commitEntries(r, [
      { path: 'tsconfig.json', mode: '120000', text: `${strict.trimEnd()}//../loose.json` },
      { path: 'loose.json', mode: '100644', text: '{ "compilerOptions": { "strict": false } }\n' },
    ]);
    const { report } = await range(r);
    expect(only(report, 'integrity/replaced-by-link').map((f) => [f.file, f.severity])).toEqual([['tsconfig.json', 'error']]);
  });

  it('flags a test file replaced by a submodule, and warns for other files', async () => {
    const r = repo({ ...SOURCE, 'src/add.test.ts': TEST, 'src/util.ts': 'export const u = 1;\n' });
    const head = git(r.root, ['rev-parse', 'HEAD']).trim();
    commitEntries(r, [
      { path: 'src/add.test.ts', mode: '160000', id: head },
      { path: 'src/util.ts', mode: '120000', text: '../elsewhere/util.ts' },
    ]);
    const { report } = await range(r);
    expect(only(report, 'integrity/replaced-by-link').map((f) => [f.file, f.severity])).toEqual([
      ['src/add.test.ts', 'error'],
      ['src/util.ts', 'warning'],
    ]);
  });

  it('flags a folder of tests replaced by a symlink, and a new config that is a symlink', async () => {
    const r = repo({ ...SOURCE, 'tests/add.test.ts': TEST });
    commitEntries(r, [
      { path: 'tests/add.test.ts', remove: true },
      { path: 'tests', mode: '120000', text: '../elsewhere' },
      { path: 'vitest.config.ts', mode: '120000', text: '../elsewhere/vitest.config.ts' },
    ]);
    const { report } = await range(r);
    expect(only(report, 'integrity/replaced-by-link').map((f) => [f.file, f.severity])).toEqual([
      ['tests', 'error'],
      ['vitest.config.ts', 'error'],
    ]);
  });

  it('leaves new symlinks alone where no checked file was', async () => {
    const r = repo({ 'AGENTS.md': '# rules\n' });
    commitEntries(r, [{ path: 'CLAUDE.md', mode: '120000', text: 'AGENTS.md' }]);
    expect(rules((await range(r)).report)).toEqual([]);
  });

  posixOnly('flags the same trick done with a real symlink in the working tree', async () => {
    const r = repo({ ...SOURCE, 'src/add.test.ts': LINKED });
    mkdirSync(path.join(r.root, 'src', LINK_DIR));
    writeFileSync(path.join(r.root, 'src', LINK_DIR, '.keep'), '');
    writeFileSync(path.join(r.root, 'src', 'impl.ts'), WEAK);
    rmSync(path.join(r.root, 'src', 'add.test.ts'));
    symlinkSync(LINK, path.join(r.root, 'src', 'add.test.ts'));
    const report = await r.check();
    expect(only(report, 'integrity/replaced-by-link').map((f) => [f.file, f.severity])).toEqual([['src/add.test.ts', 'error']]);
  });
});
