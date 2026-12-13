import { afterEach, describe, expect, it, vi } from 'vitest';
import { only, repo } from './helpers.js';

afterEach(() => vi.unstubAllGlobals());

describe('literal names in package.json', () => {
  it('keeps a top-level dotted key separate from the script it resembles', async () => {
    const file = 'package.json';
    const before = JSON.stringify({ scripts: { test: 'vitest run' } });
    const after = JSON.stringify({ 'scripts.test': 'vitest run' });
    const report = await repo({ [file]: before }).write({ [file]: after }).check();
    expect(only(report, 'config/script-weakened').map((f) => f.message)).toEqual(['Removed the "test" script (was: vitest run).']);
  });

  it('uses the original names of scripts in messages and line numbers', async () => {
    const scripts = { 'test.unit': 'vitest run', 'test[%2E]': 'jest' };
    const before = JSON.stringify({ scripts }, null, 2);
    const after = JSON.stringify({ scripts: { 'test.unit': 'true', 'test[%2E]': 'true' } }, null, 2);
    const report = await repo({ 'package.json': before }).write({ 'package.json': after }).check();
    const changed = only(report, 'config/script-weakened');
    expect(changed.map((f) => f.line)).toEqual([3, 4]);
    expect(changed[0]?.message).toContain('"test.unit"');
    expect(changed[1]?.message).toContain('"test[%2E]"');
  });

  it('checks the actual package name and keeps a dependency moved between sections', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(decodeURIComponent(url));
      return new Response('{}', { status: 404 });
    });
    const before = JSON.stringify({ dependencies: { 'stay.put': '^1' } });
    const after = JSON.stringify({ devDependencies: { 'stay.put': '^1', '@team/verify.js': '^2' }, 'dependencies.other': 'unused' }, null, 2);
    const report = await repo({ 'package.json': before }).write({ 'package.json': after }).check({ online: true });
    const added = only(report, 'deps/new-dependency');
    expect(calls).toEqual(['https://registry.npmjs.org/@team/verify.js']);
    expect(added.map((f) => [f.severity, f.line])).toEqual([['error', 4]]);
    expect(added[0]?.message).toContain('@team/verify.js');
  });
});
