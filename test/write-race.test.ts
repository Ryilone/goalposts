import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as claude from '../src/hooks/claude.js';
import { UnsafePathError, writeInside, writeUserFile } from '../src/store.js';
import { link, repo, tempDir } from './helpers.js';

/**
 * An agent racing goalposts: it swaps a folder writeInside has already checked for a link, at the
 * moment the temp file is created or written, or once a path has been looked at down to the file.
 * node:fs is wrapped so the swap happens exactly there.
 */
const race = vi.hoisted(() => ({
  onOpen: null as null | (() => void),
  onWrite: null as null | (() => void),
  onLstat: null as null | { name: string; then: () => void },
  onRealpath: null as null | { name: string; then: () => void },
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const once = (key: 'onOpen' | 'onWrite') => {
    const f = race[key];
    race[key] = null;
    f?.();
  };
  return {
    ...fs,
    default: fs,
    openSync: ((...args: Parameters<typeof fs.openSync>) => {
      once('onOpen');
      return fs.openSync(...args);
    }) as typeof fs.openSync,
    writeSync: ((...args: unknown[]) => {
      once('onWrite');
      return (fs.writeSync as (...a: unknown[]) => number)(...args);
    }) as typeof fs.writeSync,
    lstatSync: ((p: string, ...rest: unknown[]) => {
      const hook = race.onLstat;
      if (hook && path.basename(String(p)) === hook.name) {
        race.onLstat = null;
        hook.then();
      }
      return (fs.lstatSync as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.lstatSync,
    // After a path has been resolved, as when it is checked to be in the repository.
    realpathSync: Object.assign((...args: Parameters<typeof fs.realpathSync>) => fs.realpathSync(...args), {
      native: ((p: string, ...rest: unknown[]) => {
        const out = (fs.realpathSync.native as (...a: unknown[]) => unknown)(p, ...rest);
        const hook = race.onRealpath;
        if (hook && path.basename(String(p)) === hook.name) {
          race.onRealpath = null;
          hook.then();
        }
        return out;
      }) as typeof fs.realpathSync.native,
    }) as typeof fs.realpathSync,
  };
});

/** Moves the repository's .claude folder away and leaves a link to `victim` in its place. */
const swapForLink = (root: string, victim: string) => () => {
  renameSync(path.join(root, '.claude'), path.join(root, '.claude-moved'));
  link(victim, path.join(root, '.claude'), 'dir');
};

describe('writeInside against a folder swapped for a link mid-write', () => {
  it('drops the temp file when the folder was swapped before it was made', (ctx) => {
    if (!link(tempDir(), path.join(tempDir(), 'probe'), 'dir')) ctx.skip();
    const r = repo({ '.claude/keep.txt': 'x\n' });
    const victim = tempDir();
    race.onOpen = swapForLink(r.root, victim);
    expect(() => writeInside(r.root, '.claude/settings.json', '{}\n')).toThrow(/\.claude is a symbolic link/);
    expect(readdirSync(victim)).toEqual([]);
  });

  it('checks again just before the rename', (ctx) => {
    if (!link(tempDir(), path.join(tempDir(), 'probe'), 'dir')) ctx.skip();
    const r = repo({ '.claude/keep.txt': 'x\n' });
    const victim = tempDir();
    race.onWrite = swapForLink(r.root, victim);
    // Windows won't rename a folder while a file in it is open, so there the swap itself fails.
    expect(() => writeInside(r.root, '.claude/settings.json', '{}\n')).toThrow(process.platform === 'win32' ? /EPERM: operation not permitted, rename/ : UnsafePathError);
    expect(readdirSync(victim)).toEqual([]);
  });

  it('writes a file the user names (--out) where the path was checked, not where a swapped folder points', (ctx) => {
    if (!link(tempDir(), path.join(tempDir(), 'probe'), 'dir')) ctx.skip();
    const r = repo({ '.claude/keep.txt': 'x\n' });
    // The user's own link to the repository, so the path doesn't start in it as written. Outside the
    // temp folders, where a link would be refused at once.
    const outside = mkdtempSync(path.join(process.cwd(), '.goalposts-test-'));
    try {
      const mine = path.join(outside, 'project');
      if (!link(r.root, mine, 'dir')) ctx.skip();
      const victim = tempDir();
      // Once each folder has been looked at, down to the file itself, the agent swaps .claude for a link.
      race.onLstat = { name: 'report.html', then: swapForLink(r.root, victim) };
      expect(() => writeUserFile(r.root, path.join(mine, '.claude', 'report.html'), 'x')).toThrow(UnsafePathError);
      expect(race.onLstat).toBe(null);
      expect(readdirSync(victim)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('writes normally when nothing moves', () => {
    const r = repo({ '.claude/keep.txt': 'x\n' });
    writeInside(r.root, '.claude/settings.json', '{}\n');
    expect(readdirSync(path.join(r.root, '.claude')).sort()).toEqual(['keep.txt', 'settings.json']);
  });
});

describe('the edit check against a file swapped for a link mid-check', () => {
  const SECRET = "it('leaks', () => { expect(process.env.AWS_SECRET).toBe('do-not-read'); }); // as any\n";
  const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1).toBe(1); });\n";

  // The hook runs outside the agent's sandbox, which may deny the agent reads of that file.
  const edited = async (root: string, swap: () => void) => {
    await claude.sessionStart(JSON.stringify({ session_id: 'race', cwd: root, source: 'startup' }));
    // Swapped once the hook has found the edited path inside the repository.
    race.onRealpath = { name: 'a.test.ts', then: swap };
    const out = await claude.postEdit(JSON.stringify({ session_id: 'race', cwd: root, tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src', 'a.test.ts') } }));
    expect(race.onRealpath).toBe(null);
    return out;
  };

  it('does not read a file the edited one was swapped for a link to', async (ctx) => {
    const outside = tempDir();
    writeFileSync(path.join(outside, 'credentials'), SECRET);
    if (!link(path.join(outside, 'credentials'), path.join(tempDir(), 'probe'))) ctx.skip();
    const r = repo({ 'src/a.test.ts': TEST });
    const out = await edited(r.root, () => {
      rmSync(path.join(r.root, 'src', 'a.test.ts'));
      link(path.join(outside, 'credentials'), path.join(r.root, 'src', 'a.test.ts'));
    });
    expect(out).not.toContain('leaks');
    expect(out).not.toContain('as any');
  });

  it('does not read a file a folder on its path was swapped for a link to', async (ctx) => {
    const outside = tempDir();
    mkdirSync(path.join(outside, 'src'));
    writeFileSync(path.join(outside, 'src', 'a.test.ts'), SECRET);
    if (!link(outside, path.join(tempDir(), 'probe'), 'dir')) ctx.skip();
    const r = repo({ 'src/a.test.ts': TEST });
    const out = await edited(r.root, () => {
      renameSync(path.join(r.root, 'src'), path.join(r.root, 'src-moved'));
      link(path.join(outside, 'src'), path.join(r.root, 'src'), 'dir');
    });
    expect(out).not.toContain('leaks');
    expect(out).not.toContain('as any');
  });
});
