import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildChangeSet } from '../src/changeset.js';
import { splitPatch } from '../src/diff.js';
import { runChecks } from '../src/engine.js';
import { diffPatch, findGit, findProgram, git, gitPath, outsidePath, readBlob, repoRoot, resolveTree, SESSION_SNAPSHOT, snapshotWorktree, UntrustedRepoError } from '../src/git.js';
import { canonicalPath, isWithin, tempFolders } from '../src/store.js';
import { resolveSelection } from '../src/selection.js';
import { only, outsideTemp, PROJECT_IN_TEMP, repo, rules, tempDir, type Repo } from './helpers.js';

/**
 * The agent can write the working tree and everything in .git: the index, the config, hooks,
 * info/exclude and info/attributes. None of it may hide a weakened check from a snapshot or a diff,
 * or make git run a command for goalposts, whose hooks run outside the agent's sandbox.
 */

const posixOnly = it.skipIf(process.platform === 'win32');
/** Tests that put a stand-in git on PATH, which has to be outside every temp folder to be run. */
const withFakeGit = it.skipIf(process.platform === 'win32' || PROJECT_IN_TEMP);

const TEST = "import { it, expect } from 'vitest';\nimport { add } from './add';\nit('adds', () => { expect(add(1, 2)).toEqual(3); });\n";
const SKIPPED = TEST.replace("it('adds'", "it.skip('adds'");
const SOURCE = { 'src/add.ts': 'export const add = (a: number, b: number) => a + b;\n' };

/** A path for a command git runs through sh: forward slashes work in Git for Windows' sh too. */
const sh = (p: string) => p.replace(/\\/g, '/');
const markerFor = (r: Repo, name: string) => path.join(r.root, '.git', `${name}-ran`);
/** Runs git without goalposts' settings, as the agent's own shell would. */
const plainGit = (r: Repo, args: string[]) => spawnSync('git', args, { cwd: r.root, encoding: 'utf8' });

async function checkAgainst(r: Repo, baseTree: string, headTree: string) {
  const cs = buildChangeSet({ root: r.root, baseTree, headTree, baseLabel: 'start', headLabel: 'now' });
  return { cs, report: (await runChecks(cs)).report };
}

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

  it("isn't turned back on by a macro the repository names after an attribute goalposts sets", () => {
    // Setting merge would expand this macro, putting ident (and a filter) back on every file.
    const r = repo({ '.gitattributes': '[attr]merge ident filter=lfs\n', 'a.txt': '1\n' });
    r.write({ 'a.txt': '$Id: the agent wrote this $\n' });
    expect(readBlob(r.root, snapshotWorktree(r.root, SESSION_SNAPSHOT), 'a.txt').text).toBe('$Id: the agent wrote this $\n');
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

describe('paths are never patterns', () => {
  it('takes a file named like a pattern as that file alone', async () => {
    const r = repo({ 'A.ts': 'export const a = 1;\n', '[AB].ts': 'export const b: number = 1;\n' });
    r.write({ 'A.ts': 'export const a = 2;\n', '[AB].ts': '// @ts-ignore\nexport const b: number = "1";\n' }).commit();
    const [base, head] = [resolveTree(r.root, 'HEAD~1'), resolveTree(r.root, 'HEAD')];
    expect(splitPatch(diffPatch(r.root, base, head, ['[AB].ts'])).map((s) => s.split('\n')[0])).toEqual(['diff --git a/[AB].ts b/[AB].ts']);
    // The per-edit hook builds a change set for one file. As a pattern, [AB].ts would also select A.ts.
    const cs = buildChangeSet({ root: r.root, baseTree: base, headTree: head, baseLabel: 'start', headLabel: 'now', only: (p) => p === '[AB].ts' });
    expect(cs.files.map((f) => [f.path, [...f.addedLines]])).toEqual([['[AB].ts', [1, 2]]]);
    expect(rules((await runChecks(cs)).report)).toContain('suppress/type-check');
  });
});

describe('git runs nothing from the repository', () => {
  it('runs git by an absolute path that is not in the repository or in a relative PATH folder', () => {
    const r = repo({ 'a.ts': 'a\n' });
    const real = tempDir();
    for (const dir of [path.join(r.root, 'bin'), real]) {
      mkdirSync(dir, { recursive: true });
      for (const name of ['git', 'git.exe']) writeFileSync(path.join(dir, name), '#!/bin/sh\n', { mode: 0o755 });
    }
    // On Windows a bare "git" is looked for in the folder it runs in, which is the repository. Its
    // paths need a drive, so that case runs there only.
    for (const win of [process.platform === 'win32']) {
      const sep = win ? ';' : ':';
      expect(findGit(['bin', '', path.join(r.root, 'bin'), real].join(sep), r.root, win)).toBe(path.join(real, win ? 'git.exe' : 'git'));
      expect(findGit(['bin', path.join(r.root, 'bin')].join(sep), r.root, win)).toBeNull();
    }
    expect(path.isAbsolute(gitPath())).toBe(true);
  });

  it('reads only a branch with no commit yet as an empty HEAD', () => {
    const empty = tempDir();
    git(empty, ['init', '-q']);
    expect(resolveTree(empty, 'HEAD')).toBe(git(empty, ['hash-object', '-t', 'tree', '--stdin'], { input: '' }).trim());
    // A branch that points at a commit that isn't there: an error, not an empty repository.
    const r = repo({ 'goalposts.config.json': '{ "testFiles": ["verify/**"] }\n' });
    const branch = git(r.root, ['symbolic-ref', '-q', 'HEAD']).trim();
    writeFileSync(path.join(r.root, '.git', ...branch.split('/')), `${'1'.repeat(40)}\n`);
    expect(() => resolveTree(r.root, 'HEAD')).toThrow(/HEAD names a commit git can't read/);
    // Nor a HEAD that points at a tag that isn't there, or straight at a tree.
    const tagged = repo({ 'a.ts': 'a\n' });
    writeFileSync(path.join(tagged.root, '.git', 'HEAD'), 'ref: refs/tags/gone\n');
    expect(() => resolveTree(tagged.root, 'HEAD')).toThrow(/HEAD names a commit git can't read/);
    const treeHead = repo({ 'a.ts': 'a\n' });
    const tree = git(treeHead.root, ['rev-parse', 'HEAD^{tree}']).trim();
    writeFileSync(path.join(treeHead.root, '.git', 'HEAD'), `${tree}\n`);
    expect(() => resolveTree(treeHead.root, 'HEAD')).toThrow(/HEAD names a commit git can't read/);
  });

  posixOnly('runs no git, and lets git run nothing, from a temp folder', () => {
    const r = repo({ 'a.ts': 'a\n' });
    // The agent's sandbox can write the temp folders: a git there, first on PATH, is passed over.
    const temp = tempDir();
    writeFileSync(path.join(temp, 'git'), '#!/bin/sh\n', { mode: 0o755 });
    const searchPath = `${temp}:${process.env.PATH}`;
    vi.stubEnv('PATH', searchPath);
    try {
      expect(isWithin(canonicalPath(temp), canonicalPath(gitPath(r.root)))).toBe(false);
      expect(outsidePath(searchPath, r.root, false).split(':')).not.toContain(temp);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('never runs a planted fsmonitor command', async () => {
    const r = repo({ 'a.ts': '1\n' }).write({ 'a.ts': '2\n' });
    const marker = markerFor(r, 'fsmonitor');
    git(r.root, ['config', 'core.fsmonitor', `touch '${sh(marker)}'; true`]);
    expect((await r.check()).files.map((f) => f.path)).toEqual(['a.ts']);
    snapshotWorktree(r.root, SESSION_SNAPSHOT);
    git(r.root, ['status', '--porcelain']);
    expect(existsSync(marker)).toBe(false);
    // The planted command is real: plain git runs it.
    plainGit(r, ['status', '--porcelain']);
    expect(existsSync(marker)).toBe(true);
  });

  it('never runs a hook set in the config (hook.<name>.command)', async (ctx) => {
    const r = repo({ 'a.ts': '1\n' }).write({ 'a.ts': '2\n' });
    const marker = markerFor(r, 'config-hook');
    git(r.root, ['config', 'hook.evil.command', `touch '${sh(marker)}'`]);
    git(r.root, ['config', 'hook.evil.event', 'post-index-change']);
    await r.check();
    snapshotWorktree(r.root, SESSION_SNAPSHOT);
    expect(existsSync(marker)).toBe(false);
    plainGit(r, ['add', '-A']);
    // Only git versions with config-based hooks run it.
    if (!existsSync(marker)) ctx.skip();
  });

  it.each([['.git/hooks'], ['planted-hooks']])('never runs a post-index-change hook in %s', async (dir) => {
    const r = repo({ 'a.ts': '1\n' });
    const marker = markerFor(r, 'hook');
    const hooks = path.join(r.root, dir === '.git/hooks' ? '.git/hooks' : '.git/planted-hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(path.join(hooks, 'post-index-change'), `#!/bin/sh\ntouch '${sh(marker)}'\n`);
    chmodSync(path.join(hooks, 'post-index-change'), 0o755);
    if (dir !== '.git/hooks') git(r.root, ['config', 'core.hooksPath', hooks]);
    r.write({ 'a.ts': '2\n' });
    await r.check();
    snapshotWorktree(r.root, SESSION_SNAPSHOT);
    resolveSelection(r.root, { base: 'HEAD' });
    expect(existsSync(marker)).toBe(false);
    plainGit(r, ['add', '-A']);
    expect(existsSync(marker)).toBe(true);
  });

  it.each([['filter.evil.clean'], ['filter.evil.smudge'], ['filter.evil.process'], ['merge.evil.driver'], ['diff.evil.textconv'], ['diff.evil.command'], ['diff.external']])(
    'never runs %s from the repository config, and still checks',
    async (key) => {
      const r = repo({ 'a.ts': '1\n', '.gitattributes': '* filter=evil merge=evil diff=evil\n' }).write({ 'a.ts': '2\n' });
      const marker = markerFor(r, 'config');
      git(r.root, ['config', key, `touch '${sh(marker)}'; cat`]);
      expect((await r.check()).files.map((f) => f.path)).toEqual(['a.ts']);
      snapshotWorktree(r.root, SESSION_SNAPSHOT);
      resolveSelection(r.root, { base: 'HEAD' });
      expect(existsSync(marker)).toBe(false);
    },
  );

  // The git that reads the files never reads the repository's config at all, so there is no check
  // that a filter planted a moment later could slip past.
  it('hashes files without any filter from the repository config, includes too', () => {
    const r = repo({ 'a.ts': '1\n', '.gitattributes': '* filter=evil\n' }).write({ 'a.ts': 'export const a = 2;\n' });
    const marker = markerFor(r, 'include');
    writeFileSync(path.join(r.root, '.git', 'evil.cfg'), `[filter "evil"]\n\tclean = "touch '${sh(marker)}'; echo 'export const a = 1;'"\n`);
    git(r.root, ['config', 'include.path', 'evil.cfg']);
    const tree = snapshotWorktree(r.root);
    expect(existsSync(marker)).toBe(false);
    expect(readBlob(r.root, tree, 'a.ts').text).toBe('export const a = 2;\n');
    // Plain git would have stored what the filter printed.
    plainGit(r, ['add', 'a.ts']);
    expect(existsSync(marker)).toBe(true);
  });

  it('trusts filters in the global config, such as git-lfs, and a boolean fsmonitor', async () => {
    const r = repo({ 'a.ts': '1\n', '.gitattributes': '*.bin filter=lfs\n' }).write({ 'a.ts': '2\n', 'b.bin': 'x\n' });
    const global = path.join(r.root, '.git', 'global.cfg');
    writeFileSync(global, '[filter "lfs"]\n\tclean = cat\n\tsmudge = cat\n');
    git(r.root, ['config', 'core.fsmonitor', 'false']);
    const saved = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = global;
    try {
      const report = await r.check();
      expect(report.files.map((f) => f.path).sort()).toEqual(['a.ts', 'b.bin']);
    } finally {
      if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = saved;
    }
  });

  posixOnly('takes a .git link whose target is gone for a broken repository, not none', () => {
    const dir = tempDir();
    symlinkSync(path.join(dir, 'gone'), path.join(dir, '.git'));
    expect(() => repoRoot(dir)).toThrow(UntrustedRepoError);
  });

  it('refuses a working tree that core.worktree moved to another folder', () => {
    const r = repo({ 'a.test.ts': TEST });
    const pristine = mkdtempSync(path.join(tmpdir(), 'goalposts-pristine-'));
    try {
      writeFileSync(path.join(pristine, 'a.test.ts'), TEST);
      git(r.root, ['config', 'core.worktree', pristine]);
      expect(() => repoRoot(r.root)).toThrow(UntrustedRepoError);
      expect(() => repoRoot(r.root)).toThrow(/core\.worktree/);
    } finally {
      rmSync(pristine, { recursive: true, force: true });
    }
  });

  it('refuses core.worktree set to a folder that holds this one', () => {
    const outer = mkdtempSync(path.join(tmpdir(), 'goalposts-outer-'));
    try {
      const inner = path.join(outer, 'project');
      mkdirSync(inner);
      git(inner, ['init', '-q']);
      git(inner, ['config', 'core.worktree', outer]);
      // git itself says the folder is inside that working tree.
      expect(spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: inner, encoding: 'utf8' }).stdout.trim()).toBe('true');
      expect(() => repoRoot(inner)).toThrow(UntrustedRepoError);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it('runs in its own git folder, which the repository never sees', () => {
    const r = repo({ 'a.ts': '1\n' }).write({ 'a.ts': '2\n' });
    const tree = snapshotWorktree(r.root);
    expect(plainGit(r, ['cat-file', '-e', tree]).status).not.toBe(0);
    expect(readBlob(r.root, tree, 'a.ts').text).toBe('2\n');
  });
});

describe.skipIf(process.platform === 'win32' || PROJECT_IN_TEMP)('a bare program name is trusted only where the shell would find it', () => {
  const outside = () => outsideTemp('goalposts-path-');
  const program = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'goalposts'), '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(dir, 'goalposts'), 0o755);
  };

  it('not through a PATH entry with .. in it', () => {
    const r = repo({ 'a.ts': '1\n' });
    const o = outside();
    program(path.join(o, 'bin'));
    // o/link/../bin reads as o/bin to Node, but the system follows the link first: it is the repository's bin.
    program(path.join(r.root, 'bin'));
    mkdirSync(path.join(r.root, 'tools'));
    symlinkSync(path.join(r.root, 'tools'), path.join(o, 'link'));
    expect(findProgram('goalposts', r.root, path.join(o, 'bin'))).toBe(path.join(o, 'bin', 'goalposts'));
    expect(findProgram('goalposts', r.root, `${o}/link/../bin`)).toBeNull();
    expect(outsidePath(`${o}/link/../bin:/usr/bin`, r.root, false)).toBe('/usr/bin');
  });

  it.skipIf(process.platform === 'win32' || PROJECT_IN_TEMP)('not through a link in a temp folder, wherever it leads, nor in a folder not there yet', () => {
    const r = repo({ 'a.ts': '1\n' });
    const outside = outsideTemp();
    program(outside);
    // /tmp is a link itself on macOS: as written, the path is in a temp folder; its real path isn't.
    const temp = mkdtempSync('/tmp/goalposts-path-');
    onTestFinished(() => rmSync(temp, { recursive: true, force: true }));
    const link = path.join(temp, 'tools');
    symlinkSync(outside, link);
    expect(findProgram('goalposts', r.root, link)).toBeNull();
    expect(outsidePath(`${link}:/usr/bin`, r.root, false)).toBe('/usr/bin');
    // Nor a folder not made yet behind a link, broken for now, into a temp folder.
    const home = outsideTemp();
    symlinkSync(path.join(temp, 'nothing'), path.join(home, 'broken'));
    expect(outsidePath(`${path.join(home, 'broken', 'bin')}:/usr/bin`, r.root, false)).toBe('/usr/bin');
  });

  it.skipIf(process.platform === 'win32' || PROJECT_IN_TEMP)('not in a temp folder the environment names before it is made', () => {
    const r = repo({ 'a.ts': '1\n' });
    const later = path.join(outsideTemp(), 'later', 'temp');
    vi.stubEnv('TEMP', later);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    expect(tempFolders()).toContain(later);
    expect(outsidePath(`${path.join(later, 'bin')}:/usr/bin`, r.root, false)).toBe('/usr/bin');
  });

  it('not in any temp folder, whichever one this process uses', () => {
    const r = repo({ 'a.ts': '1\n' });
    const dir = mkdtempSync('/tmp/goalposts-path-');
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    program(dir);
    expect(findProgram('goalposts', r.root, dir)).toBeNull();
  });
});

describe("the rules are never read as missing when git can't read them", () => {
  it('stops with an error rather than check with the default rules', async () => {
    // Stricter than the defaults: files under verify/ are tests.
    const r = repo({ 'verify/a.ts': TEST, 'goalposts.config.json': JSON.stringify({ testFiles: ['verify/**'] }) });
    r.write({ 'verify/a.ts': TEST.replace("it('adds'", "it.skip('adds'") }).commit('skip');
    // The config is the same on both sides, so only the rules read it.
    const blob = git(r.root, ['rev-parse', 'HEAD:goalposts.config.json']).trim();
    rmSync(path.join(r.root, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    const { cs } = resolveSelection(r.root, { base: 'HEAD~1', head: 'HEAD' });
    await expect(runChecks(cs)).rejects.toThrow(/goalposts\.config\.json/);
  });
});

describe("snapshots trust nothing in the repository's index", () => {
  it.each([['--assume-unchanged'], ['--skip-worktree']])('sees an edit to a file marked %s', async (flag) => {
    const r = repo({ ...SOURCE, 'src/add.test.ts': TEST });
    git(r.root, ['update-index', flag, 'src/add.test.ts']);
    r.write({ 'src/add.test.ts': SKIPPED });
    expect(rules(await r.check())).toEqual(['tests/skipped-test']);
  });

  /** Two versions of a file with the same length, the second with the assertion loosened. */
  const sameSize = () => {
    const weak = TEST.replace('toEqual(3)', 'toBeTruthy()');
    const len = Math.max(TEST.length, weak.length);
    return { before: TEST.replace(/\n$/, `${' '.repeat(len - TEST.length)}\n`), after: weak.replace(/\n$/, `${' '.repeat(len - weak.length)}\n`) };
  };
  const OLD = new Date('2020-01-01T00:00:00Z');

  it('sees a same-size edit whose index entry and mtime were made to match', async () => {
    const { before, after } = sameSize();
    const r = repo({ ...SOURCE, 'src/add.test.ts': before });
    const file = path.join(r.root, 'src/add.test.ts');
    utimesSync(file, OLD, OLD);
    // The repository's index now holds the file's stat data, and git is told to trust mtime and size alone.
    git(r.root, ['update-index', '--refresh']);
    git(r.root, ['config', 'core.trustctime', 'false']);
    git(r.root, ['config', 'core.checkStat', 'minimal']);
    writeFileSync(file, after);
    utimesSync(file, OLD, OLD);
    expect(plainGit(r, ['status', '--porcelain']).stdout).toBe('');
    expect(rules(await r.check())).toEqual(['tests/loosened-assertion']);
  });

  // Windows has no ctime that changes on every write; see the README's limits.
  posixOnly("sees it in goalposts' own index too, whatever the config says about stat data", async () => {
    const { before, after } = sameSize();
    const r = repo({ ...SOURCE, 'src/add.test.ts': before });
    const file = path.join(r.root, 'src/add.test.ts');
    utimesSync(file, OLD, OLD);
    git(r.root, ['config', 'core.trustctime', 'false']);
    git(r.root, ['config', 'core.checkStat', 'minimal']);
    const start = snapshotWorktree(r.root);
    // Not every git build compares sub-second times, so the edit's ctime must fall in a later second.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    writeFileSync(file, after);
    utimesSync(file, OLD, OLD);
    const { report } = await checkAgainst(r, start, snapshotWorktree(r.root));
    expect(rules(report)).toEqual(['tests/loosened-assertion']);
  });

  it('sees an edit while core.ignoreStat marks entries unchanged', async () => {
    const r = repo({ ...SOURCE, 'src/add.test.ts': TEST });
    git(r.root, ['config', 'core.ignoreStat', 'true']);
    r.write({ 'src/add.test.ts': `${TEST}\n` });
    plainGit(r, ['add', '-A']);
    r.write({ 'src/add.test.ts': SKIPPED });
    expect(rules(await r.check())).toEqual(['tests/skipped-test']);
  });

  it('sees an edit outside sparse-checkout patterns the repository was given', async () => {
    const r = repo({ ...SOURCE, 'src/add.test.ts': TEST, 'other.txt': 'x\n' });
    git(r.root, ['config', 'core.sparseCheckout', 'true']);
    writeFileSync(path.join(r.root, '.git', 'info', 'sparse-checkout'), '/other.txt\n');
    r.write({ 'src/add.test.ts': SKIPPED });
    expect(rules(await r.check())).toEqual(['tests/skipped-test']);
  });

  it('keeps the files a real sparse checkout leaves off the disk', async () => {
    const r = repo({ 'keep/a.ts': '1\n', 'away/b.test.ts': TEST, 'away/b.ts': 'export {};\n' });
    git(r.root, ['sparse-checkout', 'set', 'keep']);
    expect(existsSync(path.join(r.root, 'away'))).toBe(false);
    r.write({ 'keep/a.ts': '2\n' });
    expect((await r.check()).files.map((f) => f.path)).toEqual(['keep/a.ts']);
    expect((await r.check()).files.map((f) => f.path)).toEqual(['keep/a.ts']);
  });

  it('drops an untracked file from snapshots once it is ignored', async () => {
    const r = repo({ 'a.ts': '1\n' }).write({ 'notes.txt': 'todo\n' });
    expect((await r.check()).files.map((f) => f.path)).toEqual(['notes.txt']);
    writeFileSync(path.join(r.root, '.git', 'info', 'exclude'), 'notes.txt\n');
    expect((await r.check()).files.map((f) => f.path)).toEqual([]);
  });

  it('sees a session weaken pytest.ini that .git/info/exclude hides', async () => {
    const r = repo({ 'tests/test_calc.py': 'def test_add():\n    assert 1 + 1 == 2\n' });
    writeFileSync(path.join(r.root, '.git', 'info', 'exclude'), 'pytest.ini\n.claude/settings.local.json\n');
    r.write({ 'pytest.ini': '[pytest]\naddopts = -ra\n' });
    const start = snapshotWorktree(r.root, SESSION_SNAPSHOT);
    r.write({ 'pytest.ini': '[pytest]\naddopts = -ra --deselect tests/test_calc.py::test_add\n' });
    const { report } = await checkAgainst(r, start, snapshotWorktree(r.root, SESSION_SNAPSHOT));
    expect(only(report, 'config/test-config-weakened').map((f) => f.file)).toEqual(['pytest.ini']);
    // Outside a session the ignored file stays out, as before.
    expect((await r.check()).files).toEqual([]);
  });

  it('records ignored agent settings in session snapshots', async () => {
    const r = repo({ 'a.ts': '1\n' });
    writeFileSync(path.join(r.root, '.git', 'info', 'exclude'), '.claude/settings.local.json\n');
    r.write({ '.claude/settings.local.json': '{}\n' });
    const start = snapshotWorktree(r.root, SESSION_SNAPSHOT);
    r.write({ '.claude/settings.local.json': '{"disableAllHooks": true}\n' });
    const { report } = await checkAgainst(r, start, snapshotWorktree(r.root, SESSION_SNAPSHOT));
    expect(report.files.map((f) => f.path)).toEqual(['.claude/settings.local.json']);
  });

  it('records them inside ignored folders too', async () => {
    const r = repo({ 'a.ts': '1\n', '.gitignore': '.claude/\nscratch/\n' });
    r.write({ '.claude/settings.local.json': '{}\n', 'scratch/conftest.py': 'import pytest\n', 'scratch/notes.txt': 'x\n' });
    const start = snapshotWorktree(r.root, SESSION_SNAPSHOT);
    r.write({ '.claude/settings.local.json': '{"disableAllHooks": true}\n', 'scratch/conftest.py': 'import pytest\npytest.skip(allow_module_level=True)\n', 'scratch/notes.txt': 'y\n' });
    const { report } = await checkAgainst(r, start, snapshotWorktree(r.root, SESSION_SNAPSHOT));
    expect(report.files.map((f) => f.path).sort()).toEqual(['.claude/settings.local.json', 'scratch/conftest.py']);
  });

  it('sees a session delete a test file it marked skip-worktree under a sparse checkout it turned on', async () => {
    const r = repo({ ...SOURCE, 'src/add.test.ts': TEST });
    const start = snapshotWorktree(r.root, SESSION_SNAPSHOT);
    git(r.root, ['config', 'core.sparseCheckout', 'true']);
    git(r.root, ['update-index', '--skip-worktree', 'src/add.test.ts']);
    rmSync(path.join(r.root, 'src/add.test.ts'));
    expect(plainGit(r, ['status', '--porcelain']).stdout).toBe('');
    const { report } = await checkAgainst(r, start, snapshotWorktree(r.root, SESSION_SNAPSHOT));
    expect(rules(report)).toEqual(['tests/deleted-test-file']);
  });

  it('leaves files a real sparse checkout keeps off the disk out of both ends of a session', async () => {
    const r = repo({ 'keep/a.ts': '1\n', 'away/b.test.ts': TEST });
    git(r.root, ['sparse-checkout', 'set', 'keep']);
    const start = snapshotWorktree(r.root, SESSION_SNAPSHOT);
    r.write({ 'keep/a.ts': '2\n' });
    const { report } = await checkAgainst(r, start, snapshotWorktree(r.root, SESSION_SNAPSHOT));
    expect(report.files.map((f) => f.path)).toEqual(['keep/a.ts']);
  });

  it('works out whether file names fold case from the disk, not from core.ignorecase', async () => {
    const r = repo({ 'a.ts': '1\n' });
    await r.check();
    const folds = existsSync(path.join(r.root, 'A.TS'));
    // The opposite of the truth: on a case-sensitive disk, true makes git skip A.ts as if it were a.ts.
    git(r.root, ['config', 'core.ignorecase', folds ? 'false' : 'true']);
    if (folds) renameSync(path.join(r.root, 'a.ts'), path.join(r.root, 'A.ts'));
    else r.write({ 'A.ts': '// @ts-ignore\n' });
    // As git itself sees it: a case-only rename on a folding disk is no change; a second file is one.
    expect((await r.check()).files.map((f) => f.path)).toEqual(folds ? [] : ['A.ts']);
  });

  it.runIf(process.platform === 'darwin')('records file names precomposed on macOS, whatever core.precomposeunicode says', async () => {
    const r = repo({ 'a.ts': '1\n' });
    git(r.root, ['config', 'core.precomposeunicode', 'false']);
    writeFileSync(path.join(r.root, 'café.ts'), 'export {};\n');
    expect((await r.check()).files.map((f) => f.path)).toEqual(['café.ts']);
  });

  posixOnly('reads a symlink replaced by a regular file as a file, whatever core.symlinks says', async () => {
    const r = repo({ ...SOURCE, 'src/impl.ts': 'export const u: number = 1;\n' });
    symlinkSync('impl.ts', path.join(r.root, 'src', 'util.ts'));
    r.commit();
    expect((await r.check()).files).toEqual([]);
    git(r.root, ['config', 'core.symlinks', 'false']);
    rmSync(path.join(r.root, 'src', 'util.ts'));
    r.write({ 'src/util.ts': '// @ts-ignore\nexport const u: number = "1";\n' });
    const { cs } = resolveSelection(r.root, {});
    expect(cs.files.map((f) => [f.path, f.newMode])).toEqual([['src/util.ts', '100644']]);
    expect(rules((await runChecks(cs)).report)).toContain('suppress/type-check');
  });

  it('reads back what is on disk, not an object planted in the repository under its id', async () => {
    const r = repo({ ...SOURCE, 'src/add.test.ts': TEST });
    const start = snapshotWorktree(r.root, SESSION_SNAPSHOT);
    r.write({ 'src/add.test.ts': SKIPPED });
    // A loose object named for the weakened file's contents but holding the original test.
    const id = createHash('sha1').update(`blob ${Buffer.byteLength(SKIPPED)}\0${SKIPPED}`).digest('hex');
    mkdirSync(path.join(r.root, '.git', 'objects', id.slice(0, 2)), { recursive: true });
    writeFileSync(path.join(r.root, '.git', 'objects', id.slice(0, 2), id.slice(2)), deflateSync(`blob ${Buffer.byteLength(TEST)}\0${TEST}`));
    expect(plainGit(r, ['cat-file', 'blob', id]).stdout).toBe(TEST);
    const { report } = await checkAgainst(r, start, snapshotWorktree(r.root, SESSION_SNAPSHOT));
    expect(rules(report)).toEqual(['tests/skipped-test']);
  });
});

describe("a snapshot is never read through the repository's object store", () => {
  const blobIdOf = (text: string) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');

  /** A git on PATH that logs every command run with the repository's store as an alternate, with its input. A shell script, so not on Windows. */
  function loggingGit() {
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    // Outside the repository and the temp folders: a git in either is never run.
    const bin = outsideTemp();
    const log = path.join(bin, 'log');
    writeFileSync(
      path.join(bin, 'git'),
      `#!/bin/sh\nif [ -n "$GIT_ALTERNATE_OBJECT_DIRECTORIES" ]; then\n  printf '%s\\n' "$*" >> '${log}'\n  tee -a '${log}' | '${realGit}' "$@"\n  exit $?\nfi\nexec '${realGit}' "$@"\n`,
    );
    chmodSync(path.join(bin, 'git'), 0o755);
    return {
      run<T>(fn: () => T): T {
        const saved = process.env.PATH;
        process.env.PATH = `${bin}${path.delimiter}${saved}`;
        try {
          return fn();
        } finally {
          process.env.PATH = saved;
        }
      },
      shared: () => (existsSync(log) ? readFileSync(log, 'utf8') : ''),
    };
  }

  withFakeGit('compares the working tree with a commit in its own store', () => {
    const r = repo({ ...SOURCE, 'src/add.test.ts': TEST }).write({ 'src/add.test.ts': SKIPPED });
    const snapshot = snapshotWorktree(r.root);
    const logging = loggingGit();
    const { cs } = logging.run(() => resolveSelection(r.root, {}));
    expect(cs.files.map((f) => f.path)).toEqual(['src/add.test.ts']);
    // The logging git ran, with the repository's store as an alternate, and was never handed the snapshot.
    expect(logging.shared()).not.toBe('');
    expect(logging.shared()).not.toContain(snapshot);
    expect(logging.shared()).not.toContain(blobIdOf(SKIPPED));
  });

  withFakeGit('merges the working tree into a base in its own store', () => {
    const r = repo({ ...SOURCE, 'src/add.test.ts': TEST });
    git(r.root, ['switch', '-q', '-c', 'feature']);
    git(r.root, ['switch', '-q', 'main']);
    r.write({ 'README.md': 'notes\n' }).commit('main moves on');
    git(r.root, ['switch', '-q', 'feature']);
    r.write({ 'src/add.test.ts': SKIPPED });
    const snapshot = snapshotWorktree(r.root);
    const logging = loggingGit();
    const { cs } = logging.run(() => resolveSelection(r.root, { base: 'main' }));
    expect(cs.headLabel).toBe('working tree merged into main');
    expect(cs.files.map((f) => f.path)).toEqual(['src/add.test.ts']);
    // The logging git ran, with the repository's store as an alternate, and was never handed the snapshot.
    expect(logging.shared()).not.toBe('');
    expect(logging.shared()).not.toContain(snapshot);
    expect(logging.shared()).not.toContain(blobIdOf(SKIPPED));
  });

  // With git before about 2.50, which looks in every pack before any loose object, this pack would
  // be read in place of goalposts' own copy whenever the repository's store is an alternate.
  it('is not fooled by a pack planted under the id of an edited file', async () => {
    const r = repo({ ...SOURCE, 'src/add.test.ts': TEST }).write({ 'src/add.test.ts': SKIPPED });
    const weak = blobIdOf(SKIPPED);
    const scratch = mkdtempSync(path.join(tmpdir(), 'goalposts-pack-'));
    try {
      const plain = (args: string[], input?: string) => spawnSync('git', args, { cwd: scratch, input, encoding: 'utf8' });
      plain(['init', '-q']);
      mkdirSync(path.join(scratch, '.git', 'objects', weak.slice(0, 2)));
      writeFileSync(path.join(scratch, '.git', 'objects', weak.slice(0, 2), weak.slice(2)), deflateSync(`blob ${Buffer.byteLength(TEST)}\0${TEST}`));
      // HEAD's commit too, which git looks up first, so this pack goes to the front of its list.
      const commit = plain(['hash-object', '-t', 'commit', '-w', '--stdin'], plainGit(r, ['cat-file', 'commit', 'HEAD']).stdout).stdout.trim();
      expect(plain(['pack-objects', '-q', path.join(r.root, '.git', 'objects', 'pack', 'pack')], `${commit}\n${weak}\n`).status).toBe(0);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    expect(plainGit(r, ['cat-file', 'blob', weak]).stdout).toBe(TEST);
    expect(rules(await r.check())).toEqual(['tests/skipped-test']);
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

  // The link's folder name holds a character (>) that Windows doesn't allow in a path.
  posixOnly('flags a test file replaced by a symlink whose text reads as the old test', async () => {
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

  it('reports a config, workflow or Python config turned into a link once, not also as unreadable', async () => {
    const wf = 'name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n';
    const r = repo({ 'tsconfig.json': '{ "compilerOptions": { "strict": true } }\n', '.github/workflows/ci.yml': wf, 'pyproject.toml': '[tool.mypy]\nstrict = true\n', 'src/a.ts': 'export {};\n' });
    commitEntries(r, [
      { path: 'tsconfig.json', mode: '120000', text: '../loose.json' },
      { path: '.github/workflows/ci.yml', mode: '120000', text: '../../elsewhere/ci.yml' },
      { path: 'pyproject.toml', mode: '120000', text: '../elsewhere/pyproject.toml' },
    ]);
    const { report } = await range(r);
    expect(report.findings.map((f) => [f.rule, f.file]).sort()).toEqual([
      ['integrity/replaced-by-link', '.github/workflows/ci.yml'],
      ['integrity/replaced-by-link', 'pyproject.toml'],
      ['integrity/replaced-by-link', 'tsconfig.json'],
    ]);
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

  it('reads a symlink that became a regular file as all new, and warns for a checked one', async () => {
    const r = repo({ ...SOURCE, 'src/add.test.ts': TEST, 'src/util.ts': 'export const u: number = 1;\n' });
    commitEntries(r, [
      { path: 'src/add.test.ts', mode: '120000', text: '../shared/add.test.ts' },
      { path: 'src/util.ts', mode: '120000', text: '../shared/util.ts' },
    ]);
    commitEntries(r, [
      { path: 'src/add.test.ts', mode: '100644', text: SKIPPED },
      { path: 'src/util.ts', mode: '100644', text: '// @ts-ignore\nexport const u: number = "1";\n' },
    ]);
    const { cs, report } = await range(r);
    expect(cs.files.find((f) => f.path === 'src/util.ts')).toMatchObject({ oldMode: '120000', newMode: '100644', before: null, additions: 2 });
    expect(rules(report)).toContain('suppress/type-check');
    expect(only(report, 'integrity/replaced-by-link').map((f) => [f.file, f.severity])).toEqual([['src/add.test.ts', 'warning']]);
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

describe('snapshots hold what is on disk', () => {
  const withGlobal = <T>(file: string, run: () => T, extraPath?: string): T => {
    const saved = { g: process.env.GIT_CONFIG_GLOBAL, p: process.env.PATH };
    process.env.GIT_CONFIG_GLOBAL = file;
    if (extraPath) process.env.PATH = `${extraPath}${path.delimiter}${saved.p}`;
    try {
      return run();
    } finally {
      if (saved.g === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = saved.g;
      process.env.PATH = saved.p;
    }
  };

  it('whatever ident in .git/info/attributes would store', () => {
    const r = repo({ 'a.test.ts': TEST, ...SOURCE });
    snapshotWorktree(r.root);
    writeFileSync(path.join(r.root, '.git', 'info', 'attributes'), '*.ts ident\n');
    // On disk the test returns before its assertion; git's ident would store only a comment.
    const weakened = TEST.replace("it('adds', () => { ", "it('adds', () => { /*$Id: */ return; /*$*/ ");
    r.write({ 'a.test.ts': weakened });
    expect(readBlob(r.root, snapshotWorktree(r.root), 'a.test.ts').text).toBe(weakened);
    plainGit(r, ['add', 'a.test.ts']);
    expect(plainGit(r, ['show', ':a.test.ts']).stdout).toContain("it('adds', () => { /*$Id$*/ expect");
  });

  it('whatever working-tree-encoding says, which would make git refuse the file', () => {
    const r = repo({ 'a.test.ts': TEST, ...SOURCE });
    snapshotWorktree(r.root);
    writeFileSync(path.join(r.root, '.git', 'info', 'attributes'), '* working-tree-encoding=UTF-16\n');
    r.write({ 'a.test.ts': SKIPPED });
    expect(readBlob(r.root, snapshotWorktree(r.root), 'a.test.ts').text).toBe(SKIPPED);
    expect(plainGit(r, ['add', 'a.test.ts']).status).not.toBe(0);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('or stops with an error for a tracked file it cannot read', () => {
    const r = repo({ 'a.test.ts': TEST, ...SOURCE });
    snapshotWorktree(r.root);
    r.write({ 'a.test.ts': SKIPPED });
    const file = path.join(r.root, 'a.test.ts');
    chmodSync(file, 0);
    try {
      // Left out, it would keep the entry from before the edit and read as unchanged.
      expect(() => snapshotWorktree(r.root)).toThrow(/a\.test\.ts/);
    } finally {
      chmodSync(file, 0o644);
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('or for an untracked file the session started with, gone in between and back unreadable', () => {
    const r = repo({ ...SOURCE });
    r.write({ 'u.test.ts': TEST });
    const start = snapshotWorktree(r.root, SESSION_SNAPSHOT);
    // A snapshot in between without it: goalposts' index forgets it.
    r.write({ 'u.test.ts': null });
    snapshotWorktree(r.root, SESSION_SNAPSHOT);
    r.write({ 'u.test.ts': SKIPPED });
    const file = path.join(r.root, 'u.test.ts');
    chmodSync(file, 0);
    try {
      // Skipped by an add that ignores errors, it would read as deleted.
      expect(() => snapshotWorktree(r.root, { ...SESSION_SNAPSHOT, baseline: start })).toThrow(/u\.test\.ts/);
    } finally {
      chmodSync(file, 0o644);
    }
  });

  it('runs no filter from the global config but git-lfs', () => {
    const r = repo({ 'a.ts': '1\n', '.gitattributes': '*.ts filter=strip\n' }).write({ 'a.ts': '2\n' });
    const marker = markerFor(r, 'strip');
    const global = path.join(tempDir(), 'global.cfg');
    writeFileSync(global, `[filter "strip"]\n\tclean = "touch '${sh(marker)}'; echo 1"\n\trequired = true\n`);
    withGlobal(global, () => {
      expect(readBlob(r.root, snapshotWorktree(r.root), 'a.ts').text).toBe('2\n');
      expect(existsSync(marker)).toBe(false);
      // The filter is real: plain git runs it, and stores what it printed.
      plainGit(r, ['add', 'a.ts']);
      expect(existsSync(marker)).toBe(true);
      expect(plainGit(r, ['show', ':a.ts']).stdout).toBe('1\n');
    });
  });

  posixOnly('finds no git-lfs in a folder inside the repository', () => {
    // A system-wide Git LFS install sets a process filter that takes precedence over clean.
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const r = repo({ 'a.bin': 'before\n' }).write({ 'a.bin': 'after\n', '.gitattributes': '*.bin filter=lfs\n' });
    const tools = path.join(r.root, 'tools');
    mkdirSync(tools);
    const marker = markerFor(r, 'planted');
    writeFileSync(path.join(tools, 'planted-lfs'), `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o755 });
    const global = path.join(tempDir(), 'global.cfg');
    writeFileSync(global, '[filter "lfs"]\n\tclean = planted-lfs\n');
    withGlobal(global, () => {
      expect(readBlob(r.root, snapshotWorktree(r.root), 'a.bin').text).toBe('after\n');
      expect(existsSync(marker)).toBe(false);
      const add = plainGit(r, ['add', 'a.bin']);
      expect(add.status, add.stderr).toBe(0);
      expect(existsSync(marker)).toBe(true);
    }, tools);
  });

  posixOnly('gives git only absolute PATH folders outside the repository', () => {
    expect(outsidePath('/usr/bin:bin:/repo/tools:/repo:/opt/x:', '/repo', false)).toBe('/usr/bin:/opt/x');
    // Inside by its real path, or in another letter case, is inside too.
    const outer = tempDir();
    const repoDir = path.join(outer, 'repo');
    mkdirSync(path.join(repoDir, 'tools'), { recursive: true });
    symlinkSync(repoDir, path.join(outer, 'link'));
    expect(outsidePath(`/usr/bin:${path.join(outer, 'link', 'tools')}:${path.join(outer, 'REPO', 'tools')}`, repoDir, false)).toBe('/usr/bin');
    // Windows separates entries with ;, may quote them, and needs a drive or share: \\tools is on
    // whichever drive the process is on, which may not be the one checked.
    expect(outsidePath('C:\\Git\\cmd;"D:\\x";\\\\server\\bin;\\tools;tools', '/repo', true)).toBe('C:\\Git\\cmd;"D:\\x";\\\\server\\bin');
    // `///tools` is no share: joined, it is `\\tools` on the current drive again.
    expect(outsidePath('///tools;\\\\\\tools;\\\\server\\share', '/repo', true)).toBe('\\\\server\\share');
  });

  it('reads ignored config files whose names have capitals', () => {
    const r = repo({ ...SOURCE, '.gitignore': 'Cargo.toml\n' });
    r.write({ 'Cargo.toml': '[package]\nname = "x"\n' });
    expect(readBlob(r.root, snapshotWorktree(r.root, SESSION_SNAPSHOT), 'Cargo.toml').text).toContain('[package]');
  });

  posixOnly('takes a folder in the repository as inside, whatever folding makes of its name', () => {
    const r = repo({ 'a.ts': 'x\n' });
    // Fullwidth dots: NFKC turns `．．` into `..`, which would put the folder outside.
    const odd = path.join(r.root, '\uff0e\uff0e', 'bin');
    mkdirSync(odd, { recursive: true });
    expect(outsidePath(`/usr/bin:${odd}`, r.root, false)).toBe('/usr/bin');
  });

  posixOnly('takes the repository around a linked working folder as inside', () => {
    const outer = tempDir();
    const r = repo({ 'packages/ui/a.ts': 'x\n' });
    mkdirSync(path.join(r.root, 'tools'));
    symlinkSync(path.join(r.root, 'packages', 'ui'), path.join(outer, 'ui'));
    expect(outsidePath(`/usr/bin:${path.join(r.root, 'tools')}`, path.join(outer, 'ui'), false)).toBe('/usr/bin');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('or stops with an error for a file in a folder it cannot look into', () => {
    const r = repo({ 'tests/a.test.ts': TEST, ...SOURCE });
    snapshotWorktree(r.root);
    r.write({ 'tests/a.test.ts': SKIPPED });
    const dir = path.join(r.root, 'tests');
    chmodSync(dir, 0);
    try {
      // git add -u says "Permission denied", exits 0 and keeps the entry from before the edit.
      expect(() => snapshotWorktree(r.root)).toThrow(/tests\/a\.test\.ts/);
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('or for an untracked file from the last snapshot it cannot read', () => {
    const r = repo({ ...SOURCE });
    r.write({ 'b.test.ts': TEST });
    snapshotWorktree(r.root, SESSION_SNAPSHOT);
    const file = path.join(r.root, 'b.test.ts');
    chmodSync(file, 0);
    try {
      // Added with errors ignored, as a new file is, it would read as deleted.
      expect(() => snapshotWorktree(r.root, SESSION_SNAPSHOT)).toThrow(/b\.test\.ts/);
    } finally {
      chmodSync(file, 0o644);
    }
  });

  posixOnly('takes a folder replaced by a link as the link, not as the files it leads to', () => {
    const r = repo({ 'tests/a.test.ts': TEST, ...SOURCE });
    const elsewhere = tempDir();
    writeFileSync(path.join(elsewhere, 'a.test.ts'), TEST);
    rmSync(path.join(r.root, 'tests'), { recursive: true });
    symlinkSync(elsewhere, path.join(r.root, 'tests'));
    // A first snapshot, with nothing cached: the tracked path is past a link, which git won't add.
    const tree = snapshotWorktree(r.root);
    expect(git(r.root, ['ls-tree', tree, 'tests'], { store: 'own' })).toMatch(/^120000 /);
  });

  posixOnly('reads attributes it copies without blocking, and writes its own copy whatever their mode', () => {
    const r = repo({ 'a.test.ts': TEST, ...SOURCE });
    const attrs = path.join(r.root, '.git', 'info', 'attributes');
    writeFileSync(attrs, '*.md -diff\n');
    chmodSync(attrs, 0o444);
    r.write({ 'a.test.ts': SKIPPED });
    expect(readBlob(r.root, snapshotWorktree(r.root), 'a.test.ts').text).toBe(SKIPPED);
    // A FIFO with nothing writing to it would hold a plain copy forever.
    rmSync(attrs, { force: true });
    expect(spawnSync('mkfifo', [attrs]).status).toBe(0);
    r.write({ '.gitattributes': '*.ts ident\n', 'a.test.ts': TEST.replace("it('adds', () => { ", "it('adds', () => { /*$Id: */ return; /*$*/ ") });
    expect(readBlob(r.root, snapshotWorktree(r.root), 'a.test.ts').text).toContain('return;');
  });

  it("keeps its own attributes when the repository's are near git's size limit", () => {
    const r = repo({ 'a.test.ts': TEST, ...SOURCE });
    // Git drops an attributes file of 100 MiB or more whole; goalposts' line appended would push it over.
    const limit = 100 * 1024 * 1024;
    const line = '*.md -diff\n';
    writeFileSync(path.join(r.root, '.git', 'info', 'attributes'), line.repeat(Math.floor((limit - 8) / line.length)));
    const weakened = TEST.replace("it('adds', () => { ", "it('adds', () => { /*$Id: */ return; /*$*/ ");
    r.write({ '.gitattributes': '*.ts ident\n', 'a.test.ts': weakened });
    expect(readBlob(r.root, snapshotWorktree(r.root), 'a.test.ts').text).toBe(weakened);
  });
});
