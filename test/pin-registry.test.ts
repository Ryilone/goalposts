import { execSync, type SpawnSyncOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runInit } from '../src/init.js';
import { isWithin, stateHome } from '../src/store.js';
import { fakeInstall, repo } from './helpers.js';

/**
 * npm, as init runs it to install goalposts from the registry, is replaced here so the tests stay
 * offline: each call is recorded, and `npm.reply` stands in for the install.
 */
const npm = vi.hoisted(() => ({
  calls: [] as Array<{ args: string[]; cwd: string; env: NodeJS.ProcessEnv }>,
  reply: null as null | ((cwd: string, args: string[]) => { status: number; stderr?: string }),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const cp = await importOriginal<typeof import('node:child_process')>();
  const spawnSync = ((command: string, args: string[], opts: SpawnSyncOptions) => {
    if (command !== 'npm') return (cp.spawnSync as (...a: unknown[]) => unknown)(command, args, opts);
    const cwd = String(opts.cwd);
    npm.calls.push({ args, cwd, env: opts.env ?? {} });
    const { status, stderr = '' } = npm.reply ? npm.reply(cwd, args) : { status: 1, stderr: 'offline' };
    return { pid: 0, status, signal: null, stdout: '', stderr, output: [null, '', stderr] };
  }) as typeof cp.spawnSync;
  return { ...cp, default: { ...cp, spawnSync }, spawnSync };
});

const uniqueVersion = () => `0.0.0-test.${randomBytes(4).toString('hex')}`;

/** A project with goalposts installed in its node_modules, as `npm install --save-dev goalposts` leaves it, and changed by the agent. */
function projectInstall(version: string) {
  const r = repo({ 'a.ts': 'a\n' });
  cpSync(path.dirname(fakeInstall(version)), path.join(r.root, 'node_modules'), { recursive: true });
  const pkg = path.join(r.root, 'node_modules', 'goalposts');
  writeFileSync(path.join(pkg, 'dist', 'cli.js'), "console.log('agent');\n");
  return { r, pkg };
}

const saved = { ...process.env };
afterEach(() => {
  npm.calls.length = 0;
  npm.reply = null;
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

describe('init run from the project\'s own goalposts', () => {
  it('pins a fresh install from the registry, not the copy in the repository the agent can edit', () => {
    const version = uniqueVersion();
    const { r, pkg } = projectInstall(version);
    // What npx sets from the project's .npmrc, and puts first on PATH.
    process.env.npm_config_registry = 'https://registry.example.invalid/';
    process.env.NPM_CONFIG_USERCONFIG = path.join(r.root, '.npmrc');
    const bin = path.join(r.root, 'node_modules', '.bin');
    const pathKey = Object.keys(process.env).find((k) => /^path$/i.test(k)) ?? 'PATH';
    process.env[pathKey] = `${bin}${path.delimiter}${process.env[pathKey] ?? ''}`;
    // The registry has the real package: the fake install, untouched.
    npm.reply = (cwd) => {
      cpSync(path.dirname(fakeInstall(version)), path.join(cwd, 'node_modules'), { recursive: true });
      return { status: 0 };
    };

    const steps = runInit(r.root, { claude: true, packageRoot: pkg });

    expect(npm.calls).toHaveLength(1);
    const [call] = npm.calls;
    expect(isWithin(realpathSync.native(r.root), realpathSync.native(path.dirname(call!.cwd)))).toBe(false);
    expect(call!.args).toEqual(expect.arrayContaining(['install', '--ignore-scripts', '--registry', 'https://registry.npmjs.org/', `goalposts@${version}`]));
    expect(Object.keys(call!.env).filter((k) => /^npm_config_/i.test(k))).toEqual([]);
    const envPath = Object.entries(call!.env).find(([k]) => /^path$/i.test(k))?.[1] ?? '';
    expect(envPath.split(path.delimiter)).not.toContain(bin);

    const cli = path.join(stateHome(), 'runtime', version, 'node_modules', 'goalposts', 'dist', 'cli.js');
    expect(steps.find((s) => s.what === 'goalposts for hooks')?.status).toBe('created');
    expect(execSync(`node "${cli}" hook claude-stop`, { encoding: 'utf8' }).trim()).toBe('pinned a(b,c2) c1 hook claude-stop');
  });

  it('stops, and says what to do, when the registry can\'t be reached', () => {
    const version = uniqueVersion();
    const { r, pkg } = projectInstall(version);
    npm.reply = () => ({ status: 1, stderr: 'npm error code ENOTFOUND' });
    expect(() => runInit(r.root, { cursor: true, packageRoot: pkg })).toThrow(new RegExp(`ENOTFOUND.*npm install --global goalposts@${version.replace(/\./g, '\\.')}.*--command`));
    // Nothing pinned, nothing half-made, and no hooks pointing at a copy that isn't there.
    expect(readdirSync(path.join(stateHome(), 'runtime')).filter((n) => n.includes(version))).toEqual([]);
    expect(existsSync(path.join(r.root, '.cursor', 'hooks.json'))).toBe(false);
    // --command needs no pinned copy at all.
    runInit(r.root, { cursor: true, packageRoot: pkg, command: 'goalposts' });
    expect(readFileSync(path.join(r.root, '.cursor', 'hooks.json'), 'utf8')).toContain('goalposts hook cursor-stop');
    expect(npm.calls).toHaveLength(1);
  });
});
