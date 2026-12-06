import { readdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { UnsafePathError, writeInside } from '../src/store.js';
import { link, repo, tempDir } from './helpers.js';

/**
 * An agent racing goalposts: it swaps a folder writeInside has already checked for a link, at the
 * moment the temp file is created or written. node:fs is wrapped so the swap happens exactly there.
 */
const race = vi.hoisted(() => ({ onOpen: null as null | (() => void), onWrite: null as null | (() => void) }));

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
    expect(() => writeInside(r.root, '.claude/settings.json', '{}\n')).toThrow(UnsafePathError);
    expect(readdirSync(victim)).toEqual([]);
  });

  it('writes normally when nothing moves', () => {
    const r = repo({ '.claude/keep.txt': 'x\n' });
    writeInside(r.root, '.claude/settings.json', '{}\n');
    expect(readdirSync(path.join(r.root, '.claude')).sort()).toEqual(['keep.txt', 'settings.json']);
  });
});
