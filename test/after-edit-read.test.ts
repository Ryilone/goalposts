import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { readRepoFile } from '../src/hooks/session.js';
import { tempDir } from './helpers.js';

// Make each read short, as it can be when another process is still writing the file.
const buffers = vi.hoisted(() => new Set<Uint8Array>());
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null) {
      buffers.add(buffer);
      return fs.readSync(fd, buffer, offset, Math.min(1, length), position);
    },
  };
});

it('reuses one buffer for short reads after an edit and keeps each byte it read', () => {
  const root = tempDir();
  const file = path.join(root, 'edited.txt');
  const text = 'first line\nsecond line\n';
  writeFileSync(file, text);
  buffers.clear();
  // Each read overwrites the previous byte. The file must still come back whole.
  expect(readRepoFile(root, file)?.bytes.toString()).toBe(text);
  expect(buffers.size).toBe(1);
});
