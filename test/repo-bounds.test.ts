import { mkdirSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The repository's bounds alone: with no temp folders, a folder these tests make in one is refused
 * only for being in a repository, and one beside it is kept. Elsewhere the temp-folder rule would
 * refuse both, and hide a bounds check that stopped working.
 */
vi.mock('../src/store.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/store.js')>()), tempFolders: () => [] }));

const { findProgram, outsidePath } = await import('../src/git.js');
const { program, repo, tempDir } = await import('./helpers.js');

const posixOnly = it.skipIf(process.platform === 'win32');

/** No system temp folder either, for the calls under test only: the fixtures are made in it. */
const noTemp = () => vi.spyOn(os, 'tmpdir').mockReturnValue(path.join(path.parse(process.cwd()).root, 'no-such-temp-folder'));
afterEach(() => vi.restoreAllMocks());

describe('the folders git and its helpers are never run from, by the repository alone', () => {
  posixOnly('are the repository, by its real path or in another letter case', () => {
    const outer = tempDir();
    const root = path.join(outer, 'repo');
    mkdirSync(path.join(root, '.git'), { recursive: true });
    mkdirSync(path.join(root, 'tools'));
    const beside = path.join(outer, 'other', 'bin');
    program(beside);
    symlinkSync(root, path.join(outer, 'link'));
    program(path.join(root, 'tools'));
    noTemp();
    expect(outsidePath(`/usr/bin:${beside}:${path.join(outer, 'link', 'tools')}:${path.join(outer, 'REPO', 'tools')}`, root, false)).toBe(`/usr/bin:${beside}`);
    expect(findProgram('goalposts', root, beside)).toBe(path.join(beside, 'goalposts'));
    expect(findProgram('goalposts', root, path.join(outer, 'link', 'tools'))).toBeNull();
  });

  posixOnly('take a folder in the repository as inside, whatever folding makes of its name', () => {
    const r = repo({ 'a.ts': 'x\n' });
    const beside = tempDir();
    // Fullwidth dots: NFKC turns `．．` into `..`, which would put the folder outside.
    const odd = path.join(r.root, '．．', 'bin');
    mkdirSync(odd, { recursive: true });
    noTemp();
    expect(outsidePath(`/usr/bin:${beside}:${odd}`, r.root, false)).toBe(`/usr/bin:${beside}`);
  });

  posixOnly('take the repository around a linked working folder as inside', () => {
    const outer = tempDir();
    const r = repo({ 'packages/ui/a.ts': 'x\n' });
    mkdirSync(path.join(r.root, 'tools'));
    symlinkSync(path.join(r.root, 'packages', 'ui'), path.join(outer, 'ui'));
    noTemp();
    expect(outsidePath(`/usr/bin:${outer}:${path.join(r.root, 'tools')}`, path.join(outer, 'ui'), false)).toBe(`/usr/bin:${outer}`);
  });
});
