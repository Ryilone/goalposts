import { afterEach, describe, expect, it, vi } from 'vitest';
import { only, repo } from './helpers.js';

const PKG = (deps: Record<string, string>) => JSON.stringify({ name: 'app', dependencies: deps }, null, 2);
const DAY = 86_400_000;

/** A fake registry: name → null (404) or the package's creation time and version count. */
function registry(packages: Record<string, { created: number; versions: number } | null>) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { headers: { accept: string } }) => {
    const name = decodeURIComponent(url.replace('https://registry.npmjs.org/', ''));
    calls.push(`${name} ${init.headers.accept.includes('install-v1') ? 'short' : 'full'}`);
    const p = packages[name];
    if (p === undefined) throw new Error('network down');
    if (p === null) return new Response('{}', { status: 404 });
    const versions = Object.fromEntries(Array.from({ length: p.versions }, (_, i) => [`1.0.${i}`, {}]));
    const body = init.headers.accept.includes('install-v1') ? { name, versions } : { name, versions, time: { created: new Date(p.created).toISOString() } };
    return new Response(JSON.stringify(body), { status: 200 });
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('new dependencies with --online', () => {
  it('flags a name that does not exist on npm as an error', async () => {
    registry({ 'reqeusts-helper': null });
    const report = await repo({ 'package.json': PKG({}) }).write({ 'package.json': PKG({ 'reqeusts-helper': '^1.0.0' }) }).check({ online: true });
    const [f] = only(report, 'deps/new-dependency');
    expect(f?.severity).toBe('error');
    expect(f?.message).toContain('no package with that name exists');
  });

  it('warns about a package first published days ago, using the full record only for a young package', async () => {
    const calls = registry({ 'fresh-pkg': { created: Date.now() - 3 * DAY, versions: 2 } });
    const report = await repo({ 'package.json': PKG({}) }).write({ 'package.json': PKG({ 'fresh-pkg': '1.0.1' }) }).check({ online: true });
    const [f] = only(report, 'deps/new-dependency');
    expect(f?.severity).toBe('warning');
    expect(f?.message).toContain('first published 3 days ago');
    expect(calls).toEqual(['fresh-pkg short', 'fresh-pkg full']);
  });

  it('leaves an established package as a note without downloading its full record', async () => {
    const calls = registry({ '@scope/old': { created: Date.now() - 900 * DAY, versions: 40 } });
    const report = await repo({ 'package.json': PKG({}) }).write({ 'package.json': PKG({ '@scope/old': '^2.0.0' }) }).check({ online: true });
    expect(only(report, 'deps/new-dependency')[0]?.severity).toBe('info');
    expect(calls).toEqual(['@scope/old short']);
  });

  it('stays a note when the registry cannot be reached, and skips non-registry specs', async () => {
    const calls = registry({});
    const report = await repo({ 'package.json': PKG({}) })
      .write({ 'package.json': PKG({ offline: '^1.0.0', local: 'file:../local', fork: 'github:me/fork' }) })
      .check({ online: true });
    expect(only(report, 'deps/new-dependency').map((f) => f.severity)).toEqual(['info', 'info', 'info']);
    expect(calls).toEqual(['offline short']);
  });

  it('does not touch the network without --online', async () => {
    const calls = registry({});
    await repo({ 'package.json': PKG({}) }).write({ 'package.json': PKG({ anything: '^1.0.0' }) }).check();
    expect(calls).toEqual([]);
  });
});
