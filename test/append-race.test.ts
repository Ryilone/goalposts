import * as fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/**
 * Another run creates the file between writeInside's look at the path and its exclusive create:
 * the first open that asks for O_EXCL on the target makes the file first, as that run would.
 */
const race = vi.hoisted(() => ({ target: '', text: '', fired: false }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const openSync = ((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
    if (!race.fired && race.target && path.basename(String(file)) === path.basename(race.target) && typeof flags === 'number' && flags & real.constants.O_EXCL) {
      race.fired = true;
      real.writeFileSync(String(file), race.text);
    }
    return real.openSync(file, flags, mode);
  }) as typeof fs.openSync;
  return { ...real, default: { ...real, openSync }, openSync };
});

const { writeUserFile } = await import('../src/store.js');
const { repo } = await import('./helpers.js');

describe('appending to a summary file another run creates at the same moment', () => {
  it('keeps both runs’ text', () => {
    const r = repo({ 'a.ts': '1\n' });
    race.target = path.join(r.root, 'summary.md');
    race.text = 'from the other run\n';
    writeUserFile(r.root, race.target, 'from this run\n', { append: true });
    expect(race.fired).toBe(true);
    expect(fs.readFileSync(race.target, 'utf8')).toBe('from the other run\nfrom this run\n');
  });
});
