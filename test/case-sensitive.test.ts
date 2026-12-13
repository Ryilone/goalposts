import { describe, expect, it, vi } from 'vitest';

/** Whether the file system folds letter case, as this test says, not as the machine running it does. */
const fs = vi.hoisted(() => ({ folds: false }));
vi.mock('../src/git.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/git.js')>();
  return { ...real, foldsCase: () => fs.folds };
});

const { buildChangeSet } = await import('../src/changeset.js');
const { runChecks } = await import('../src/engine.js');
const { objects, repo } = await import('./helpers.js');

const LEFTHOOK = 'pre-commit:\n  commands:\n    test:\n      run: npm test\n';

describe('a lefthook config renamed to another letter case', () => {
  const guard = async (folds: boolean) => {
    fs.folds = folds;
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const config = blob(LEFTHOOK);
    const cs = buildChangeSet({ root: r.root, baseTree: tree([['100644', config, 'lefthook.yml']]), headTree: tree([['100644', config, 'LEFTHOOK.yml']]), baseLabel: 'a', headLabel: 'b' });
    const { report } = await runChecks(cs);
    return report.findings.filter((f) => f.rule === 'config/guard-tampered').map((f) => f.message);
  };

  it('is the config deleted where the file system keeps case: lefthook no longer finds it', async () => {
    expect(await guard(false)).toContain('Deleted git hook config lefthook.yml, which ran: npm test.');
  });

  it('is the same config where it folds case', async () => {
    fs.folds = true;
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const config = blob(LEFTHOOK);
    const cs = buildChangeSet({ root: r.root, baseTree: tree([['100644', config, 'lefthook.yml']]), headTree: tree([['100644', config, 'LEFTHOOK.yml']]), baseLabel: 'a', headLabel: 'b' });
    expect(cs.files.map((f) => [f.status, f.oldPath, f.path])).toEqual([['renamed', 'lefthook.yml', 'LEFTHOOK.yml']]);
    // Only that a protected file was touched: no deletion, and no guard that failed (which would say so in a finding too).
    expect((await runChecks(cs)).report.findings.map((f) => f.rule)).toEqual(['scope/protected-file']);
  });

  it('is deleted when renamed to a name only some file systems take for it', async () => {
    fs.folds = true;
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const config = blob(LEFTHOOK);
    const cs = buildChangeSet({ root: r.root, baseTree: tree([['100644', config, 'lefthook.yml']]), headTree: tree([['040000', tree([['100644', config, 'lefthook.yml']]), '.conf\u0131g']]), baseLabel: 'a', headLabel: 'b' });
    expect((await runChecks(cs)).report.findings.map((f) => f.message)).toContain('Deleted git hook config lefthook.yml, which ran: npm test.');
  });

  it('is deleted when renamed to a look-alike no file system takes for it', async () => {
    fs.folds = true;
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const config = blob(LEFTHOOK);
    // A fullwidth l: NFKC makes it an l, the file system doesn't.
    const cs = buildChangeSet({ root: r.root, baseTree: tree([['100644', config, 'lefthook.yml']]), headTree: tree([['100644', config, '\uff4cefthook.yml']]), baseLabel: 'a', headLabel: 'b' });
    expect((await runChecks(cs)).report.findings.map((f) => f.message)).toContain('Deleted git hook config lefthook.yml, which ran: npm test.');
  });
});

describe('lefthook configs side by side', () => {
  const second = async (folds: boolean, base: [string, string][], head: [string, string][]) => {
    fs.folds = folds;
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    // A file in a folder, .config's, as a tree of its own.
    const t = (files: [string, string][]) => tree(files.map(([name, text]) => {
      const [dir, file] = name.split('/');
      return file === undefined ? ['100644', blob(text), name] : ['040000', tree([['100644', blob(text), file]]), dir!];
    }));
    const { report } = await runChecks(buildChangeSet({ root: r.root, baseTree: t(base), headTree: t(head), baseLabel: 'a', headLabel: 'b' }));
    return report.findings.filter((f) => /lefthook configs now/.test(f.message));
  };

  it('are only those lefthook reads: on a file system that keeps case, LEFTHOOK.yml is none', async () => {
    expect(await second(false, [['LEFTHOOK.yml', LEFTHOOK]], [['LEFTHOOK.yml', LEFTHOOK], ['lefthook.toml', '[pre-commit]\n']])).toEqual([]);
    expect(await second(true, [['LEFTHOOK.yml', LEFTHOOK]], [['LEFTHOOK.yml', LEFTHOOK], ['lefthook.toml', '[pre-commit]\n']])).toHaveLength(1);
  });

  it('checks the spelling of the folder and file when a second config is added', async () => {
    for (const name of ['.config/Lefthook.toml', '.Config/Lefthook.toml']) {
      const existing: [string, string] = [name, '[pre-commit.commands.lint]\nrun = "npm run lint"\n'];
      const added: [string, string] = ['lefthook.yml', LEFTHOOK];
      expect(await second(false, [existing], [existing, added]), name).toEqual([]);
      expect(await second(true, [existing], [existing, added]), name).toHaveLength(1);
    }
  });

  it('take in every name a file system that folds case may read as one, not only another case of its ASCII letters', async () => {
    const toml: [string, string] = ['lefthook.toml', '[pre-commit.commands.test]\nrun = "npm test"\n'];
    // The Kelvin sign, a K to macOS; a long s, an s to macOS and Windows; a dotless i, an i to Windows.
    for (const name of ['lefthoo\u212A.yml', 'lefthook.j\u017Fon', '.conf\u0131g/lefthook.yml']) {
      expect(await second(true, [toml], [toml, [name, 'pre-commit:\n  commands: {}\n']]), name).toHaveLength(1);
      expect(await second(false, [toml], [toml, [name, 'pre-commit:\n  commands: {}\n']]), name).toEqual([]);
    }
  });

  it('are bound to the config the change deleted as well as to those left', async () => {
    const yaml: [string, string] = ['lefthook.yaml', 'pre-push:\n  commands:\n    lint:\n      run: npm run lint\n'];
    const head: [string, string][] = [['lefthook.toml', '[pre-commit]\n'], yaml];
    const [a] = await second(false, [['lefthook.yml', LEFTHOOK], yaml], head);
    const [b] = await second(false, [['lefthook.yml', LEFTHOOK.replace('npm test', 'npm run test:all')], yaml], head);
    expect(a?.digest).toBeDefined();
    expect(b?.digest).toBeDefined();
    expect(a!.digest).not.toBe(b!.digest);
  });
});
