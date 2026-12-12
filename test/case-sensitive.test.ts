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
    expect((await guard(true)).filter((m) => m.startsWith('Deleted'))).toEqual([]);
  });
});
