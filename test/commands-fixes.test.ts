import { afterEach, describe, expect, it, vi } from 'vitest';
import { only, repo } from './helpers.js';
import { specSource } from '../src/rules/deps.js';

afterEach(() => vi.unstubAllGlobals());

describe('check script control flow', () => {
  const pkg = (script: string) => JSON.stringify({ name: 'app', scripts: { test: script } }, null, 2);

  it.each(['vitest run || :', 'vitest run; true', 'vitest run | cat'])('reports a successful shell suffix: %s', async (script) => {
    const report = await repo({ 'package.json': pkg('vitest run') }).write({ 'package.json': pkg(script) }).check();
    expect(only(report, 'config/script-weakened')).not.toHaveLength(0);
  });

  it('does not treat an informational tool invocation as the old check', async () => {
    const report = await repo({ 'package.json': pkg('eslint') }).write({ 'package.json': pkg('eslint --version') }).check();
    expect(only(report, 'config/script-weakened')).not.toHaveLength(0);
  });

  it('does not call a later real check an echo-only script', async () => {
    const report = await repo({ 'package.json': pkg('vitest run') }).write({ 'package.json': pkg('echo setup && vitest run') }).check();
    expect(only(report, 'config/script-weakened')).toEqual([]);
  });

  it('distinguishes shell operators from a quoted argument', async () => {
    const run = (script: string) => repo({ 'package.json': pkg('vitest run') }).write({ 'package.json': pkg(script) }).check();
    expect(only(await run('vitest run "a || true | cat"'), 'config/script-weakened')).toEqual([]);
    expect(only(await run('vitest run | tee result'), 'config/script-weakened')).toHaveLength(1);
    expect(only(await run('vitest run || node -e "process.exit(0)"'), 'config/script-weakened')).toHaveLength(1);
  });

  it('compares memory sizes even when a unit ends in B', async () => {
    const run = (limit: string) => repo({ 'package.json': pkg('phpstan analyse --memory-limit=1GB') })
      .write({ 'package.json': pkg(`phpstan analyse --memory-limit=${limit}`) }).check();
    expect(only(await run('1024MB'), 'config/script-weakened')).toEqual([]);
    expect(only(await run('256M'), 'config/script-weakened')).toHaveLength(1);
  });

  it('reports the comparison limit once for a script with too many commands', async () => {
    const before = Array.from({ length: 520 }, (_, i) => `eslint src/${i}`).join(' && ');
    const report = await repo({ 'package.json': pkg(before) }).write({ 'package.json': pkg(before + ' && tsc') }).check();
    expect(only(report, 'config/script-weakened').map((f) => f.message)).toEqual([expect.stringContaining('too many commands')]);
  });
});

describe('common source suppressions', () => {
  it('recognizes case variants and inline configuration comments', async () => {
    const before = {
      'src/a.ts': 'export const value = 1;\n',
      'src/b.py': 'value = 1\n',
      'src/c.js': 'module.exports = 1;\n',
    };
    const after = {
      'src/a.ts': '// @TS-NOCHECK\n// @ts-ignoreX\nexport const value = 1;\n',
      'src/b.py': '# pylint: skip-file\n# mypy: disable-error-code="arg-type"\n# flake8=NOQA\nvalue = 1\n',
      'src/c.js': '/* eslint no-console: off */\nmodule.exports = 1;\n',
    };
    const report = await repo(before).write(after).check();
    const findings = only(report, 'suppress/type-check').concat(only(report, 'suppress/lint'));
    // Both directives have to apply to the right source line, at their own severity.
    expect(only(report, 'suppress/type-check').filter((f) => f.file === 'src/a.ts')
      .map((f) => [f.line, f.severity])).toEqual([[1, 'error'], [2, 'warning']]);
    expect(findings.some((f) => f.message.includes('pylint'))).toBe(true);
    expect(findings.some((f) => f.message.includes('mypy'))).toBe(true);
    expect(findings.some((f) => f.message.includes('noqa'))).toBe(true);
    expect(findings.some((f) => f.message.includes('eslint inline'))).toBe(true);
  });
});

describe('CI command identity', () => {
  const workflow = (job: string) => `on: [push]\njobs:\n${job}`;

  it('reports changed conditions, shells and no-op check commands', async () => {
    const before = workflow(`  test:\n    runs-on: ubuntu-latest\n    steps:\n      - name: checks\n        run: npm run ci\n`);
    const after = workflow(`  test:\n    runs-on: ubuntu-latest\n    steps:\n      - name: checks\n        if: always()\n        shell: bash\n        run: echo npm run ci\n`);
    expect(only(await repo({ '.github/workflows/ci.yml': before }).write({ '.github/workflows/ci.yml': after }).check(), 'config/ci-weakened')).not.toHaveLength(0);
  });

  it('does not label an echo followed by a real check as a no-op', async () => {
    const before = workflow(`  test:\n    runs-on: ubuntu-latest\n    steps:\n      - name: checks\n        run: npm run ci\n`);
    const after = workflow(`  test:\n    runs-on: ubuntu-latest\n    steps:\n      - name: checks\n        run: echo setup && npm run ci\n`);
    const findings = only(await repo({ '.github/workflows/ci.yml': before }).write({ '.github/workflows/ci.yml': after }).check(), 'config/ci-weakened');
    expect(findings.some((f) => f.message.includes('no-op command'))).toBe(false);
  });

  it('reports reusable workflow target and input changes', async () => {
    const before = workflow(`  ci:\n    uses: ./.github/workflows/checks.yml\n    with:\n      mode: strict\n    secrets:\n      TOKEN: inherit\n`);
    const after = workflow(`  ci:\n    uses: ./.github/workflows/build.yml\n    with:\n      mode: quick\n    secrets:\n      TOKEN: inherit\n`);
    expect(only(await repo({ '.github/workflows/ci.yml': before }).write({ '.github/workflows/ci.yml': after }).check(), 'config/ci-weakened')).not.toHaveLength(0);
  });

  it('reports removal of a job using common check entry points', async () => {
    const before = workflow(`  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make\n  python:\n    runs-on: ubuntu-latest\n    steps:\n      - run: tox\n  node:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run ci\n`);
    const after = workflow(`  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make\n`);
    expect(only(await repo({ '.github/workflows/ci.yml': before }).write({ '.github/workflows/ci.yml': after }).check(), 'config/ci-weakened').some((f) => f.message.includes('python'))).toBe(true);
  });

  it('fails closed when a workflow exceeds the comparison step limit', async () => {
    const steps = Array.from({ length: 257 }, (_, i) => `      - run: echo ${i}\n`).join('');
    const before = workflow(`  test:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`);
    const after = before.replace('echo 256', 'echo changed');
    expect(only(await repo({ '.github/workflows/ci.yml': before }).write({ '.github/workflows/ci.yml': after }).check(), 'config/ci-weakened').some((f) => f.message.includes('not fully verified'))).toBe(true);
  });
});

describe('bounded online dependency checks', () => {
  it('deduplicates names and reports lookup overflow', async () => {
    const deps: Record<string, string> = {};
    for (let i = 0; i < 40; i++) deps[`package-${i}`] = '^1.0.0';
    deps.shared = '^1.0.0';
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url);
      return new Response(JSON.stringify({ downloads: 100000, name: 'package' }), { status: 200 });
    });
    const report = await repo({ 'package.json': JSON.stringify({ dependencies: {} }, null, 2) }).write({ 'package.json': JSON.stringify({ dependencies: deps, devDependencies: { shared: '^2.0.0' } }, null, 2) }).check({ online: true });
    expect(only(report, 'deps/new-dependency').some((f) => f.message.includes('limited to'))).toBe(true);
    expect(calls.filter((url) => url.includes('registry.npmjs.org')).length).toBeLessThanOrEqual(32);
  });

  it('treats npm tarball suffixes outside the registry', () => {
    expect(specSource('pkg', 'local.tarXgz').kind).toBe('outside');
    expect(specSource('pkg', 'local.tgz').kind).toBe('outside');
  });

  it('keeps a changed dependency late in a large manifest', async () => {
    const existing: Record<string, string> = {};
    for (let i = 0; i < 600; i++) existing[`old-${i}`] = '^1.0.0';
    const before = JSON.stringify({ dependencies: existing }, null, 2);
    const afterDeps = { ...existing, late: '^1.0.0' };
    const report = await repo({ 'package.json': before }).write({ 'package.json': JSON.stringify({ dependencies: afterDeps }, null, 2) }).check();
    expect(only(report, 'deps/new-dependency').some((f) => f.message.includes('Added dependency late@'))).toBe(true);
  });

  it('does not attach lookup overflow to an unrelated manifest', async () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 40; i++) many[`many-${i}`] = '^1.0.0';
    vi.stubGlobal('fetch', async (_url: string) => new Response(JSON.stringify({ downloads: 100000 }), { status: 200 }));
    const report = await repo({
      'a/package.json': JSON.stringify({ dependencies: {} }, null, 2),
      'b/package.json': JSON.stringify({ dependencies: { old: '^1.0.0' }, private: false }, null, 2),
    }).write({
      'a/package.json': JSON.stringify({ dependencies: many }, null, 2),
      'b/package.json': JSON.stringify({ dependencies: { old: '^1.0.0' }, private: true }, null, 2),
    }).check({ online: true });
    expect(only(report, 'deps/new-dependency').filter((f) => f.file === 'b/package.json' && f.message.includes('limited to'))).toEqual([]);
  });

  it('reports an online lookup deadline instead of waiting indefinitely', async () => {
    const changes = repo({ 'package.json': '{"dependencies":{}}' }).write({ 'package.json': '{"dependencies":{"hanging":"^1.0.0"}}' });
    const aborted: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { signal: AbortSignal }) => await new Promise<Response>((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        aborted.push(_url);
        reject(new Error('aborted'));
      }, { once: true });
    }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = changes.check({ online: true });
      await vi.advanceTimersByTimeAsync(4999);
      expect(aborted).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(aborted).toEqual(['https://registry.npmjs.org/hanging']);
      expect(only(await pending, 'deps/new-dependency')).toContainEqual(expect.objectContaining({
        severity: 'error', message: expect.stringContaining('deadline'),
      }));
    } finally {
      vi.useRealTimers();
    }
  });
});
