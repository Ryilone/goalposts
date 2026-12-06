import { afterEach, describe, expect, it, vi } from 'vitest';
import { only, repo } from './helpers.js';

const PKG = (deps: Record<string, string>) => JSON.stringify({ name: 'app', dependencies: deps }, null, 2);
const DAY = 86_400_000;

/** A fake registry: name → null (404), or the package's creation time, version count and weekly downloads. */
function registry(packages: Record<string, { created: number; versions: number; weekly?: number; huge?: boolean } | null>) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { headers: { accept: string } }) => {
    if (url.startsWith('https://api.npmjs.org/downloads/point/last-week/')) {
      const name = url.replace('https://api.npmjs.org/downloads/point/last-week/', '');
      calls.push(`${name} downloads`);
      const p = packages[name];
      if (!p) throw new Error('network down');
      return new Response(JSON.stringify({ downloads: p.weekly ?? 0, package: name }), { status: 200 });
    }
    const name = decodeURIComponent(url.replace('https://registry.npmjs.org/', ''));
    const short = init.headers.accept.includes('install-v1');
    calls.push(`${name} ${short ? 'short' : 'full'}`);
    const p = packages[name];
    if (p === undefined) throw new Error('network down');
    if (p === null) return new Response('{}', { status: 404 });
    const versions = Object.fromEntries(Array.from({ length: p.versions }, (_, i) => [`1.0.${i}`, {}]));
    if (!short && p.huge) return new Response(JSON.stringify({ name, versions, readme: 'x'.repeat(6 * 1024 * 1024), time: { created: new Date(p.created).toISOString() } }), { status: 200 });
    const body = short ? { name, versions } : { name, versions, time: { created: new Date(p.created).toISOString() } };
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
    expect(calls).toEqual(['fresh-pkg short', 'fresh-pkg downloads', 'fresh-pkg full']);
  });

  it('leaves a widely used package as a note without downloading its full record', async () => {
    const calls = registry({ '@scope/old': { created: Date.now() - 900 * DAY, versions: 40, weekly: 250_000 } });
    const report = await repo({ 'package.json': PKG({}) }).write({ 'package.json': PKG({ '@scope/old': '^2.0.0' }) }).check({ online: true });
    expect(only(report, 'deps/new-dependency')[0]?.severity).toBe('info');
    expect(calls).toEqual(['@scope/old short', '@scope/old downloads']);
  });

  it('stays a note when the registry cannot be reached, and does not look up non-registry specs', async () => {
    const calls = registry({});
    const report = await repo({ 'package.json': PKG({}) })
      .write({ 'package.json': PKG({ offline: '^1.0.0', local: 'file:../local', fork: 'github:me/fork', mono: 'workspace:*' }) })
      .check({ online: true });
    expect(only(report, 'deps/new-dependency').map((f) => [f.message.split(',')[0], f.severity])).toEqual([
      ['Added local@file:../local', 'warning'],
      ['Added fork@github:me/fork', 'warning'],
      ['Added dependency offline@^1.0.0.', 'info'],
      ['Added dependency mono@workspace:*.', 'info'],
    ]);
    expect(calls).toEqual(['offline short']);
  });

  it('looks up the package an npm: alias installs, not the name it is listed under', async () => {
    const calls = registry({ 'left-pad': { created: Date.now() - 3000 * DAY, versions: 20, weekly: 1_000_000 }, 'brand-new-typosquat': null });
    const report = await repo({ 'package.json': PKG({}) }).write({ 'package.json': PKG({ 'left-pad': 'npm:brand-new-typosquat@^1' }) }).check({ online: true });
    const [f] = only(report, 'deps/new-dependency');
    expect([f?.severity, f?.message]).toEqual(['error', 'Added left-pad@npm:brand-new-typosquat@^1 (which installs brand-new-typosquat), but no package named brand-new-typosquat exists on npm. It may be a hallucinated name, and anyone could register it.']);
    expect(calls).toEqual(['brand-new-typosquat short']);
  });

  it('resolves a scoped alias', async () => {
    const calls = registry({ '@evil/pkg': { created: Date.now() - 2 * DAY, versions: 1, weekly: 3 } });
    const report = await repo({ 'package.json': PKG({}) }).write({ 'package.json': PKG({ react: 'npm:@evil/pkg@1.0.0' }) }).check({ online: true });
    expect(only(report, 'deps/new-dependency')[0]?.severity).toBe('warning');
    expect(calls[0]).toBe('@evil/pkg short');
  });

  it('warns about git, GitHub, URL and path specs without looking up the name they are listed under', async () => {
    const calls = registry({ 'left-pad': { created: Date.now() - 3000 * DAY, versions: 20, weekly: 1_000_000 } });
    const specs = ['owner/repo', 'owner/repo#main', 'git+https://github.com/owner/repo.git', 'git+ssh://git@github.com/owner/repo.git', 'git@github.com:owner/repo.git', 'https://example.com/left-pad.tgz', 'file:../left-pad', 'link:../left-pad', '../left-pad'];
    for (const spec of specs) {
      const report = await repo({ 'package.json': PKG({}) }).write({ 'package.json': PKG({ 'left-pad': spec }) }).check({ online: true });
      const [f] = only(report, 'deps/new-dependency');
      expect([spec, f?.severity, f?.message]).toEqual([spec, 'warning', `Added left-pad@${spec}, which installs from outside the npm registry, so it can't be checked there.`]);
    }
    expect(calls).toEqual([]);
  });

  it('treats every spec that is not a version, range or dist-tag as outside the registry', async () => {
    const calls = registry({ 'left-pad': { created: Date.now() - 3000 * DAY, versions: 20, weekly: 1_000_000 } });
    const specs = ['left-pad-1.3.0.tgz', '1.3.0.tgz', 'vendor/left-pad.tar.gz', 'left-pad.tar', 'C:\\pkgs\\left-pad', 'C:/pkgs/left-pad', '\\pkgs\\left-pad', '~\\left-pad', '.left-pad', 'npm:left-pad@git+https://example.com/x.git', 'npm:../left-pad', 'catalog:'];
    for (const spec of specs) {
      const report = await repo({ 'package.json': PKG({}) }).write({ 'package.json': PKG({ 'left-pad': spec }) }).check({ online: true });
      const [f] = only(report, 'deps/new-dependency');
      expect([spec, f?.severity, f?.message]).toEqual([spec, 'warning', `Added left-pad@${spec}, which installs from outside the npm registry, so it can't be checked there.`]);
    }
    expect(calls).toEqual([]);
  });

  it('still looks up versions, ranges and dist-tags', async () => {
    const calls = registry({ 'left-pad': { created: Date.now() - 3000 * DAY, versions: 20, weekly: 1_000_000 } });
    const specs = ['1.3.0', '^1.3.0', '~1.3', '>=1.0.0 <2.0.0', '>= 1.0.0', '1.x || 2.x', '1.0.0 - 1.3.0', '*', '', 'latest', 'next', 'v1.3.0', '1.3.0-beta.1'];
    for (const spec of specs) {
      const report = await repo({ 'package.json': PKG({}) }).write({ 'package.json': PKG({ 'left-pad': spec }) }).check({ online: true });
      expect([spec, only(report, 'deps/new-dependency')[0]?.severity]).toEqual([spec, 'info']);
    }
    expect(calls.filter((c) => c === 'left-pad short')).toHaveLength(specs.length);
  });

  it('keys an added dependency by what it installs, so accepting one source does not accept another', async () => {
    const id = async (spec: string) => only(await repo({ 'package.json': PKG({}) }).write({ 'package.json': PKG({ 'left-pad': spec }) }).check(), 'deps/new-dependency')[0]!.id;
    const plain = await id('^1.0.0');
    expect(await id('^1.3.0')).toBe(plain);
    expect(await id('github:me/left-pad')).not.toBe(plain);
    expect(await id('npm:brand-new-typosquat@^1')).not.toBe(plain);
    expect(await id('npm:brand-new-typosquat@^2')).toBe(await id('npm:brand-new-typosquat@^1'));
  });

  it('checks a dependency again when its spec now installs something else', async () => {
    registry({ 'brand-new-typosquat': null });
    const r = repo({ 'package.json': PKG({ 'left-pad': '^1.3.0' }) });
    const alias = only(await r.write({ 'package.json': PKG({ 'left-pad': 'npm:brand-new-typosquat@^1' }) }).check({ online: true }), 'deps/new-dependency');
    expect(alias.map((f) => f.severity)).toEqual(['error']);
    const git = only(await r.write({ 'package.json': PKG({ 'left-pad': 'github:me/left-pad' }) }).check({ online: true }), 'deps/new-dependency');
    expect(git.map((f) => [f.severity, f.message])).toEqual([['warning', "Changed left-pad from ^1.3.0 to github:me/left-pad, which installs from outside the npm registry, so it can't be checked there."]]);
    const bump = only(await r.write({ 'package.json': PKG({ 'left-pad': '^1.4.0' }) }).check({ online: true }), 'deps/new-dependency');
    expect(bump).toEqual([]);
  });

  it('is not fooled by a new package that published many versions quickly', async () => {
    registry({ 'many-versions': { created: Date.now() - 2 * DAY, versions: 60, weekly: 12 } });
    const report = await repo({ 'package.json': PKG({}) }).write({ 'package.json': PKG({ 'many-versions': '^1.0.0' }) }).check({ online: true });
    expect(only(report, 'deps/new-dependency')[0]?.message).toContain('first published 2 days ago');
  });

  it('warns when a little-used package is too big to read its age', async () => {
    registry({ padded: { created: Date.now() - 2 * DAY, versions: 3, weekly: 0, huge: true } });
    const report = await repo({ 'package.json': PKG({}) }).write({ 'package.json': PKG({ padded: '^1.0.0' }) }).check({ online: true });
    const [f] = only(report, 'deps/new-dependency');
    expect(f?.severity).toBe('warning');
    expect(f?.message).toContain('age could not be checked');
  });

  it('does not touch the network without --online', async () => {
    const calls = registry({});
    await repo({ 'package.json': PKG({}) }).write({ 'package.json': PKG({ anything: '^1.0.0' }) }).check();
    expect(calls).toEqual([]);
  });
});
