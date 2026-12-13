import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonText } from './rules/types.js';
import { CONFIG_FILE, foldLetters } from './config.js';
import { foldsCase, hooksFolder } from './git.js';
import { isWithin, privateStateHome, stateHome, writeInside } from './store.js';
import { VERSION } from './version.js';

export interface InitOptions {
  claude?: boolean;
  cursor?: boolean;
  codex?: boolean;
  gitHook?: boolean;
  githubAction?: boolean;
  agentsMd?: boolean;
  /** Command used to run goalposts in hooks. By default the agent hooks run a copy pinned outside the repository (see pinRuntime). */
  command?: string;
  /** The goalposts package the agent hooks pin; the one running by default. */
  packageRoot?: string;
}

export interface InitStep {
  what: string;
  path: string;
  status: 'created' | 'updated' | 'unchanged' | 'skipped';
  note?: string;
}

/**
 * How .husky/pre-commit calls goalposts: the project's own install if it has one, else this exact
 * build. That file is shared with the team, so it can't name a copy on this machine; the hook in
 * .git/hooks is this machine's own and runs the pinned copy (see pinRuntime), like the agent hooks.
 */
export function detectCommand(root: string): string {
  if (existsSync(path.join(root, 'node_modules', '.bin', 'goalposts'))) return 'npx --no-install goalposts';
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  return `node "${cli}"`;
}

// ---------------------------------------------------------------- the pinned copy

interface PackageJson {
  name?: unknown;
  version?: unknown;
  dependencies?: unknown;
  optionalDependencies?: unknown;
}

const readPackage = (dir: string) => JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as PackageJson;
const depNames = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v) : []);

/**
 * The pinned copy's layout under stateHome()/runtime: <version>/node_modules/goalposts/dist/cli.js.
 * Hooks that run anything else are not treated as goalposts' own (see the Cursor hooks).
 */
export const RUNTIME_CLI = ['node_modules', 'goalposts', 'dist', 'cli.js'];
const VERSION_NAME = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;

/** Whether cli is a pinned copy's cli.js: its real path is runtime/<version>/node_modules/goalposts/dist/cli.js in the state folder. */
export function isPinnedCli(cli: string): boolean {
  try {
    const runtime = realpathSync.native(path.join(stateHome(), 'runtime'));
    const parts = path.relative(runtime, realpathSync.native(cli)).split(path.sep);
    return parts.length === 1 + RUNTIME_CLI.length && VERSION_NAME.test(parts[0]!) && RUNTIME_CLI.every((p, i) => parts[i + 1] === p);
  } catch {
    return false;
  }
}

/** A package the pinned copy needs is inside the repository, where the agent can change it. */
class InsideRepo extends Error {}

const REGISTRY = 'https://registry.npmjs.org/';

/**
 * Installs goalposts@version from the public registry into stage, for when the goalposts init runs
 * from is inside the repository and can't be copied. npm runs in the stage folder, outside the
 * repository, so the project's .npmrc isn't read; with no npm_config_* variables, which npx sets
 * from it; with the registry pinned and install scripts off; and with no folder of the repository
 * on PATH, where npx puts node_modules/.bin, so it is not an `npm` the agent wrote.
 */
function installFromRegistry(stage: string, version: string, realRepo: string | undefined): void {
  // A folder's real path, through its nearest parent that exists if it doesn't (yet).
  const real = (p: string): string => {
    try {
      return realpathSync.native(p);
    } catch {
      const parent = path.dirname(p);
      return parent === p ? p : path.join(real(parent), path.basename(p));
    }
  };
  const inRepo = (dir: string) => realRepo !== undefined && isWithin(realRepo, real(path.resolve(dir)));
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^npm_config_/i.test(key)) continue;
    env[key] =
      /^path$/i.test(key) && value !== undefined
        ? value
            .split(path.delimiter)
            .filter((dir) => dir && !inRepo(dir))
            .join(path.delimiter)
        : value;
  }
  const args = ['install', '--prefix', '.', '--no-save', '--no-package-lock', '--ignore-scripts', '--no-audit', '--no-fund', '--registry', REGISTRY, `goalposts@${version}`];
  // npm is npm.cmd on Windows, which only a shell runs. No argument needs quoting: the path is the cwd.
  const r = spawnSync('npm', args, { cwd: stage, env, encoding: 'utf8', shell: process.platform === 'win32', timeout: 300_000 });
  if (r.error || r.status !== 0) {
    const why = r.error ? r.error.message : (r.stderr || r.stdout || `npm exited with ${r.status}`).trim().split('\n').slice(-3).join(' ');
    throw new Error(`npm install goalposts@${version} failed: ${why}`);
  }
}

/** The package this code runs from: the folder above dist/ (or above src/ when run from source). */
function runningPackage(): string {
  return fileURLToPath(new URL('..', import.meta.url));
}

/** Finds an installed package the way Node does: node_modules/<name> in each folder from `from` up. */
function findPackage(from: string, name: string): string | null {
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (path.basename(dir) !== 'node_modules') {
      const candidate = path.join(dir, 'node_modules', name);
      if (existsSync(path.join(candidate, 'package.json'))) return realpathSync.native(candidate);
    }
    if (path.dirname(dir) === dir) return null;
  }
}

/**
 * Copies a package and everything it needs at run time into stage/node_modules. Each dependency is
 * found from the package that needs it, as Node would, and goes to the top level unless another
 * version is already there, in which case it goes under the package that needs it.
 */
function copyPackageTree(src: string, name: string, stage: string, realRepo: string | undefined) {
  const inside = (dir: string) => {
    if (realRepo !== undefined && isWithin(realRepo, dir)) throw new InsideRepo(dir);
  };
  inside(src);
  const top = path.join(stage, 'node_modules');
  const self = path.join(top, name);
  mkdirSync(self, { recursive: true });
  cpSync(path.join(src, 'package.json'), path.join(self, 'package.json'));
  cpSync(path.join(src, 'dist'), path.join(self, 'dist'), { recursive: true, dereference: true });
  const atTop = new Map<string, string>([[name, src]]);
  const queue: Array<{ from: string; dest: string }> = [{ from: src, dest: self }];
  while (queue.length) {
    const { from, dest } = queue.shift()!;
    const pkg = readPackage(from);
    const optional = new Set(depNames(pkg.optionalDependencies));
    for (const dep of new Set([...depNames(pkg.dependencies), ...optional])) {
      const found = findPackage(from, dep);
      if (!found) {
        if (optional.has(dep)) continue;
        throw new Error(`can't find ${dep}, which ${String(pkg.name)} needs, from ${from}. Reinstall goalposts, or pass --command.`);
      }
      inside(found);
      const there = atTop.get(dep);
      if (there === found) continue;
      const target = there === undefined ? path.join(top, dep) : path.join(dest, 'node_modules', dep);
      if (there === undefined) atTop.set(dep, found);
      if (existsSync(target)) continue;
      // Its own node_modules is not copied whole: what it needs is found and copied like the rest.
      const nested = path.join(found, 'node_modules');
      cpSync(found, target, { recursive: true, dereference: true, filter: (p) => !isWithin(nested, p) });
      queue.push({ from: found, dest: target });
    }
  }
}

export interface PinnedRuntime {
  /** The pinned cli.js. */
  cli: string;
  /** stateHome()/runtime/<version>. */
  dir: string;
  created: boolean;
}

/**
 * Pins a private copy of goalposts for the agent hooks, outside the repository:
 * stateHome()/runtime/<version>/node_modules/goalposts, with the packages it needs. Agent hooks run
 * outside Claude Code's sandbox, while the project's node_modules is in the agent's reach, so a hook
 * that ran the project's own goalposts would run whatever the agent put there.
 *
 * The goalposts init runs from is copied, with its packages, when it is outside the repository
 * (repoRoot): a global install or npx's cache. When it, or a package it needs, is inside, as with
 * `npm install --save-dev goalposts` and `npx goalposts init`, the agent could have changed it, so
 * the same version is installed fresh from the registry instead (see installFromRegistry). The copy
 * is made once per version, in a temp folder that is renamed into place, so a hook never sees half
 * a copy.
 */
export function pinRuntime(packageRoot: string = runningPackage(), repoRoot?: string): PinnedRuntime {
  const src = realpathSync.native(packageRoot);
  const realRepo = repoRoot === undefined ? undefined : realpathSync.native(repoRoot);
  const pkg = readPackage(src);
  const name = 'goalposts';
  const version = String(pkg.version);
  if (!VERSION_NAME.test(version)) throw new Error(`unexpected version "${version}" in ${path.join(src, 'package.json')}`);
  if (!existsSync(path.join(src, 'dist', 'cli.js'))) throw new Error(`there is no dist/cli.js in ${src} to pin. Build goalposts first (npm run build), or pass --command.`);
  const runtime = path.join(privateStateHome(), 'runtime');
  const dir = path.join(runtime, version);
  const cliIn = (d: string) => path.join(d, ...RUNTIME_CLI);
  if (existsSync(cliIn(dir))) return { cli: cliIn(dir), dir, created: false };
  mkdirSync(runtime, { recursive: true });
  const stage = mkdtempSync(path.join(runtime, `.${version}-`));
  try {
    try {
      copyPackageTree(src, name, stage, realRepo);
    } catch (e) {
      if (!(e instanceof InsideRepo)) throw e;
      rmSync(stage, { recursive: true, force: true });
      mkdirSync(stage);
      try {
        installFromRegistry(stage, version, realRepo);
        if (!existsSync(cliIn(stage))) throw new Error(`npm installed no ${RUNTIME_CLI.join('/')}`);
      } catch (failed) {
        throw new Error(
          `the goalposts init runs from is inside this repository (${e.message}), where an agent can change it, so the agent hooks get ` +
            `a fresh install of goalposts@${version} from ${REGISTRY} instead, and that failed: ${(failed as Error).message}. ` +
            `Install goalposts globally (npm install --global goalposts@${version}) and run goalposts init from that, or pass --command.`,
        );
      }
    }
    // A folder without the cli is a damaged copy: move it out of the way first. One with the cli was
    // just pinned by another init, and is as good as this one.
    if (existsSync(dir) && !existsSync(cliIn(dir))) {
      const old = `${stage}-old`;
      renameSync(dir, old);
      rmSync(old, { recursive: true, force: true });
    }
    try {
      renameSync(stage, dir);
    } catch (e) {
      if (!existsSync(cliIn(dir))) throw e;
      rmSync(stage, { recursive: true, force: true });
      return { cli: cliIn(dir), dir, created: false };
    }
  } catch (e) {
    rmSync(stage, { recursive: true, force: true });
    throw e;
  }
  return { cli: cliIn(dir), dir, created: true };
}

/** `node "<cli>"`, quoted so sh, bash, cmd and PowerShell all read the path as one word. */
export function nodeCommand(cli: string): string {
  // Windows paths can't hold a double quote, and node takes forward slashes in every shell there.
  if (process.platform === 'win32') return `node "${cli.replace(/\\/g, '/')}"`;
  if (!/["$`\\\n]/.test(cli)) return `node "${cli}"`;
  if (!/['\n]/.test(cli)) return `node '${cli}'`;
  throw new Error(`can't write a hook command that runs ${cli}. Set GOALPOSTS_STATE_HOME to a plainer folder, or pass --command.`);
}

/**
 * A hook command in one of the forms init writes, `<runner> hook <name>`: the bare name, npx, or
 * node with the path to a cli.js (the pinned copy). Null for anything else.
 */
export function parseHookCommand(command: string): { hook: string; runner: 'bare' | 'npx' | 'node'; cli?: string } | null {
  const m = /^(?:(goalposts)|(npx(?: --no-install)? goalposts)|node (?:"([^"]+)"|'([^']+)')) hook ([a-z-]+)$/.exec(command.trim());
  if (!m) return null;
  const cli = m[3] ?? m[4];
  if (cli !== undefined) return /[\\/]cli\.js$/.test(cli) ? { hook: m[5]!, runner: 'node', cli } : null;
  return { hook: m[5]!, runner: m[1] ? 'bare' : 'npx' };
}

/**
 * Points an agent's existing goalposts hook at `command`. Only hooks in a form init writes are
 * repointed, so one that ran `npx goalposts` from the project now runs the pinned copy; a wrapper of
 * the user's own is left alone. Returns whether a goalposts hook for `hook` is there, and whether
 * one was changed.
 */
function repoint(entries: Array<{ command?: unknown }>, hook: string, command: string): { present: boolean; changed: boolean } {
  let present = false;
  let changed = false;
  for (const e of entries) {
    const c = e?.command;
    if (typeof c !== 'string' || !c.includes('goalposts') || !c.includes(hook)) continue;
    present = true;
    if (c !== command && parseHookCommand(c)?.hook === hook) {
      e.command = command;
      changed = true;
    }
  }
  return { present, changed };
}

const DEFAULT_CONFIG = {
  $comment: 'goalposts reads this file from the base of each change, so edits made in the same change do not take effect until they are committed.',
  blockOn: 'error',
  maxBlocksPerSession: 3,
  scope: [],
  extraProtected: [],
  ignore: [],
  rules: {},
};

function writeConfig(root: string, steps: InitStep[]) {
  const file = path.join(root, CONFIG_FILE);
  if (existsSync(file)) {
    steps.push({ what: 'config', path: CONFIG_FILE, status: 'unchanged' });
    return;
  }
  writeInside(root, CONFIG_FILE, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`);
  steps.push({ what: 'config', path: CONFIG_FILE, status: 'created' });
}

type HookEntry = { type: 'command'; command: string; timeout?: number };
type HookGroup = { matcher?: string; hooks: HookEntry[] };

function installClaude(root: string, cmd: string, steps: InitStep[]) {
  const rel = '.claude/settings.json';
  const file = path.join(root, rel);
  let settings: Record<string, unknown> = {};
  const existed = existsSync(file);
  if (existed) {
    const errors: unknown[] = [];
    const parsed = parseJsonText(readFileSync(file, 'utf8'), errors, { allowTrailingComma: true });
    if (errors.length || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      steps.push({ what: 'Claude Code hooks', path: rel, status: 'skipped', note: 'could not parse the existing file; add the hooks by hand (see README)' });
      return;
    }
    settings = parsed as Record<string, unknown>;
  }
  const hooks = (settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {}) as Record<string, HookGroup[]>;
  const wanted: Array<[string, string, string | undefined, number]> = [
    ['SessionStart', 'claude-session-start', undefined, 30],
    ['Stop', 'claude-stop', undefined, 120],
    ['PostToolUse', 'claude-post-edit', 'Edit|Write|MultiEdit', 30],
  ];
  let changed = false;
  for (const [event, hook, matcher, timeout] of wanted) {
    const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
    const found = repoint(groups.flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : [])), hook, `${cmd} hook ${hook}`);
    changed ||= found.changed;
    if (found.present) continue;
    groups.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: `${cmd} hook ${hook}`, timeout }] });
    hooks[event] = groups;
    changed = true;
  }
  if (!changed) {
    steps.push({ what: 'Claude Code hooks', path: rel, status: 'unchanged' });
    return;
  }
  settings.hooks = hooks;
  writeInside(root, rel, `${JSON.stringify(settings, null, 2)}\n`);
  steps.push({ what: 'Claude Code hooks', path: rel, status: existed ? 'updated' : 'created' });
}

/** Reads a JSON settings file: {} when there is none, null when it cannot be parsed (so it is never overwritten). */
function readSettings(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return {};
  const errors: unknown[] = [];
  const parsed = parseJsonText(readFileSync(file, 'utf8'), errors, { allowTrailingComma: true });
  return !errors.length && parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

type CursorHook = { command: string; matcher?: string; timeout?: number; loop_limit?: number | null };

/**
 * Cursor project hooks: { version: 1, hooks: { <event>: [{ command, matcher?, timeout?, loop_limit? }] } }.
 * https://docs.grok.com/build/agents-window/hooks (cursor.com/docs/agent/hooks redirects there)
 */
/**
 * The Cursor hooks `goalposts init` writes: event, hook, and the options it sets. Cursor's own hook
 * stands in for the Claude-format one only while its entry asks no less than these.
 */
export const CURSOR_HOOKS: ReadonlyArray<readonly [string, string, Readonly<Omit<CursorHook, 'command'>>]> = [
  ['sessionStart', 'cursor-session-start', { timeout: 30 }],
  ['postToolUse', 'cursor-post-edit', { matcher: 'Write', timeout: 30 }],
  // loop_limit null: goalposts counts its own follow-ups (maxBlocksPerSession) and resets after a clean stop.
  ['stop', 'cursor-stop', { timeout: 120, loop_limit: null }],
];

function installCursor(root: string, cmd: string, steps: InitStep[]) {
  const rel = '.cursor/hooks.json';
  const file = path.join(root, rel);
  const existed = existsSync(file);
  const config = readSettings(file);
  if (!config) {
    steps.push({ what: 'Cursor hooks', path: rel, status: 'skipped', note: 'could not parse the existing file; add the hooks by hand (see README)' });
    return;
  }
  const hooks = (config.hooks && typeof config.hooks === 'object' ? config.hooks : {}) as Record<string, CursorHook[]>;
  let changed = false;
  for (const [event, hook, options] of CURSOR_HOOKS) {
    const list = Array.isArray(hooks[event]) ? hooks[event] : [];
    const found = repoint(list, hook, `${cmd} hook ${hook}`);
    changed ||= found.changed;
    if (found.present) continue;
    list.push({ command: `${cmd} hook ${hook}`, ...options });
    hooks[event] = list;
    changed = true;
  }
  if (!changed) {
    steps.push({ what: 'Cursor hooks', path: rel, status: 'unchanged' });
    return;
  }
  const out = { version: typeof config.version === 'number' ? config.version : 1, ...config, hooks };
  writeInside(root, rel, `${JSON.stringify(out, null, 2)}\n`);
  steps.push({ what: 'Cursor hooks', path: rel, status: existed ? 'updated' : 'created' });
}

/**
 * Codex project hooks: { hooks: { <Event>: [{ matcher?, hooks: [{ type, command, timeout }] }] } }.
 * Codex rejects any other top-level key but description, so none is added.
 * https://developers.openai.com/codex/hooks (now served at https://learn.chatgpt.com/docs/hooks)
 */
function installCodex(root: string, cmd: string, steps: InitStep[]) {
  const rel = '.codex/hooks.json';
  const file = path.join(root, rel);
  const existed = existsSync(file);
  const config = readSettings(file);
  if (!config) {
    steps.push({ what: 'Codex hooks', path: rel, status: 'skipped', note: 'could not parse the existing file; add the hooks by hand (see README)' });
    return;
  }
  const hooks = (config.hooks && typeof config.hooks === 'object' ? config.hooks : {}) as Record<string, HookGroup[]>;
  const wanted: Array<[string, string, string | undefined, number]> = [
    ['SessionStart', 'codex-session-start', undefined, 30],
    ['PostToolUse', 'codex-post-edit', 'apply_patch', 30],
    ['Stop', 'codex-stop', undefined, 120],
  ];
  let changed = false;
  for (const [event, hook, matcher, timeout] of wanted) {
    const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
    // Repointed in place: Codex keys its trust in a hook by its position, and asks again for a changed command.
    const found = repoint(groups.flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : [])), hook, `${cmd} hook ${hook}`);
    changed ||= found.changed;
    if (found.present) continue;
    // Appended, never inserted: Codex keys its trust in a hook by its position, so existing hooks keep theirs.
    groups.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: `${cmd} hook ${hook}`, timeout }] });
    hooks[event] = groups;
    changed = true;
  }
  if (!changed) {
    steps.push({ what: 'Codex hooks', path: rel, status: 'unchanged' });
    return;
  }
  config.hooks = hooks;
  writeInside(root, rel, `${JSON.stringify(config, null, 2)}\n`);
  steps.push({ what: 'Codex hooks', path: rel, status: existed ? 'updated' : 'created', note: 'they run in a trusted project once you review them in Codex with /hooks' });
}

const HUSKY_NOTE = "a commit runs the goalposts in the project's node_modules, which an agent can change: look over that folder before committing after an agent session";

/** What to say about the command a Husky hook runs, which is committed and runs for everyone. */
function huskyNote(cmd: string): string | undefined {
  if (/^(?:npx(?: --no-install)? )?goalposts$/.test(cmd.trim())) return HUSKY_NOTE;
  // An absolute path to a cli.js is this machine's; a relative one (a copy committed with the
  // project) or another command of the user's own (pnpm exec goalposts) may well run anywhere.
  const c = parseHookCommand(`${cmd} hook x`);
  if (c?.runner !== 'node' || !c.cli || !path.isAbsolute(c.cli)) return undefined;
  return `it runs ${cmd}, which is on this machine only: add goalposts to the project's devDependencies and use \`npx --no-install goalposts\` there (--command) so the hook runs for everyone`;
}

/** The command a Husky hook already runs goalposts with, as written in it. */
function huskyCommand(text: string): string | undefined {
  return text.split('\n').map((l) => /^(.*\S)\s+check\b/.exec(l.trim())?.[1]).find((c) => c !== undefined && c.includes('goalposts'));
}
const GIT_HOOK_HEAD = '#!/bin/sh\n# Added by goalposts init: blocks commits that weaken tests or checks.\n';

/**
 * Whether git runs Husky's hooks here, or will once the project's install sets Husky up: there is a
 * .husky folder and core.hooksPath is unset or is the folder Husky sets (.husky/_ from Husky 9,
 * .husky before), compared as folders, so `.HUSKY/_` on macOS counts. Set to any other folder, even
 * one inside .husky, git runs that folder's hooks and .husky/pre-commit would never run.
 */
function huskyInUse(root: string): boolean {
  const husky = path.join(root, '.husky');
  try {
    // A folder: not a file, or a link, by that name.
    if (!lstatSync(husky).isDirectory()) return false;
  } catch {
    return false;
  }
  const { hooksPath } = hooksFolder(root);
  if (hooksPath === null) return true;
  const target = path.resolve(root, hooksPath);
  return [husky, path.join(husky, '_')].some((d) => sameFolder(root, d, target));
}

/**
 * Whether two paths name one folder: by the folder itself when both are there (one there and the
 * other not can't be the same, and a file or anything else there is no folder at all); by name when
 * neither is, in another letter case only where this file system folds it, as macOS and Windows
 * volumes need not.
 */
function sameFolder(root: string, a: string, b: string): boolean {
  const id = (p: string): string | 'missing' | 'other' => {
    try {
      const st = statSync(p);
      return st.isDirectory() ? `${st.dev}:${st.ino}` : 'other';
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return 'other';
      // A link to nothing is there, and no folder git can use.
      return lstatSync(p, { throwIfNoEntry: false }) ? 'other' : 'missing';
    }
  };
  const [ia, ib] = [id(a), id(b)];
  if (ia === 'other' || ib === 'other') return false;
  if (ia !== 'missing' || ib !== 'missing') return ia === ib;
  const [ra, rb] = [path.resolve(a), path.resolve(b)];
  return ra === rb || (foldsCase(root) && foldLetters(ra) === foldLetters(rb));
}

function installGitHook(root: string, cmd: string, husky: boolean, steps: InitStep[]) {
  const line = `${cmd} check --staged`;
  // The hooks folder every worktree shares: a linked worktree's own git folder has none that runs.
  const { shared: git, hooksPath } = hooksFolder(root);
  if (husky) {
    const file = path.join(root, '.husky', 'pre-commit');
    const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (current.includes('goalposts')) {
      // Said of the command the hook runs, which may not be the one init would write today.
      const note = huskyNote(huskyCommand(current) ?? cmd);
      steps.push({ what: 'pre-commit hook', path: '.husky/pre-commit', status: 'unchanged', ...(note ? { note } : {}) });
      return;
    }
    writeInside(root, '.husky/pre-commit', `${current}${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`, { mode: 0o755 });
    const note = huskyNote(cmd);
    steps.push({ what: 'pre-commit hook', path: '.husky/pre-commit', status: current ? 'updated' : 'created', ...(note ? { note } : {}) });
    return;
  }
  if (hooksPath !== null) {
    steps.push({ what: 'pre-commit hook', path: hooksPath, status: 'skipped', note: `git runs hooks from ${hooksPath} (core.hooksPath), not .git/hooks; add this line to the pre-commit hook there: ${line}` });
    return;
  }
  const file = path.join(git, 'hooks', 'pre-commit');
  const content = `${GIT_HOOK_HEAD}${line}\n`;
  if (existsSync(file)) {
    const current = readFileSync(file, 'utf8');
    // One init wrote, perhaps running the project's install, is pointed at the pinned copy; a hook of
    // the user's own is left alone.
    const ours = current.startsWith(GIT_HOOK_HEAD) && /^[^\n]+ check --staged\n$/.test(current.slice(GIT_HOOK_HEAD.length));
    const runner = ours ? parseHookCommand(current.slice(GIT_HOOK_HEAD.length).replace(/ check --staged\n$/, ' hook x')) : null;
    if (runner && current !== content) {
      writeInside(git, 'hooks/pre-commit', content, { mode: 0o755 });
      steps.push({ what: 'pre-commit hook', path: '.git/hooks/pre-commit', status: 'updated' });
    } else if (current.includes('goalposts')) steps.push({ what: 'pre-commit hook', path: '.git/hooks/pre-commit', status: 'unchanged' });
    else steps.push({ what: 'pre-commit hook', path: '.git/hooks/pre-commit', status: 'skipped', note: `a pre-commit hook already exists; add this line to it: ${line}` });
    return;
  }
  writeInside(git, 'hooks/pre-commit', content, { mode: 0o755 });
  steps.push({ what: 'pre-commit hook', path: '.git/hooks/pre-commit', status: 'created' });
}

/**
 * The pull request gate. It runs on pull_request_target, so GitHub takes this file from the base
 * branch and a pull request can't edit the check that judges it. goalposts is installed, pinned,
 * before the pull request is checked out, and it only reads the pull request's commits as data.
 */
export function workflowFor(version: string): string {
  return `name: goalposts

# Fails a pull request that weakens tests or checks, unless a person with write access approved
# the pull request at its current commit. Bots and the pull request's author don't count, and any
# new push needs a new approval. After approving, re-run this check.
#
# pull_request_target runs this file as it is on the base branch, so a pull request can't change
# the check that judges it. goalposts is installed before the pull request is checked out and only
# reads its commits; nothing from the pull request is installed or run. Don't add steps that run
# the pull request's code (npm install, its scripts, its tests) to this workflow.
#
# On public repositories GitHub blocks pull_request_target unless an Actions policy allows it for
# this workflow; see "In a pull request" in the goalposts README.
on:
  pull_request_target:
    # edited covers a pull request moved to another base branch. A required check belongs to the
    # commit, so without it a pass earned against a looser branch would carry over. Don't add a
    # job-level if: to skip other edits; a skipped job counts as passing.
    types: [opened, synchronize, reopened, edited]

permissions:
  contents: read
  pull-requests: read
  security-events: write

jobs:
  goalposts:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Install goalposts
        working-directory: \${{ runner.temp }}
        run: npm install --global --ignore-scripts --userconfig /dev/null --registry https://registry.npmjs.org/ goalposts@${version}
      - uses: actions/checkout@v4
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false
          # Needed for pull requests from forks. Safe here only because the checkout is read as
          # data: no step builds, installs or runs anything from it.
          allow-unsafe-pr-checkout: true
      - name: Check for weakened tests and checks
        env:
          BASE_SHA: \${{ github.event.pull_request.base.sha }}
          HEAD_SHA: \${{ github.event.pull_request.head.sha }}
        run: >-
          goalposts check
          --base "$BASE_SHA"
          --head "$HEAD_SHA"
          --format json
          --fail-on never
          --sarif-file "$RUNNER_TEMP/goalposts.sarif"
          --summary-file "$GITHUB_STEP_SUMMARY"
          > "$RUNNER_TEMP/goalposts.json"
      - name: Upload findings to code scanning
        if: always()
        continue-on-error: true
        working-directory: \${{ runner.temp }}
        env:
          GH_TOKEN: \${{ github.token }}
          REPO: \${{ github.repository }}
          PR: \${{ github.event.pull_request.number }}
          HEAD_SHA: \${{ github.event.pull_request.head.sha }}
        # Sent to the pull request's own ref, so findings never land on the base branch.
        run: |
          [ -s goalposts.sarif ] || exit 0
          gzip -c goalposts.sarif | base64 -w0 > goalposts.sarif.b64
          gh api "repos/$REPO/code-scanning/sarifs" --silent \\
            -f commit_sha="$HEAD_SHA" -f ref="refs/pull/$PR/head" -f tool_name=goalposts -F sarif=@goalposts.sarif.b64
      - name: Pass only if nothing was weakened, or a person approved this commit
        working-directory: \${{ runner.temp }}
        env:
          GH_TOKEN: \${{ github.token }}
          REPO: \${{ github.repository }}
          PR: \${{ github.event.pull_request.number }}
          HEAD_SHA: \${{ github.event.pull_request.head.sha }}
          BASE_REF: \${{ github.event.pull_request.base.ref }}
          AUTHOR: \${{ github.event.pull_request.user.login }}
        run: |
          # A re-run replays its original event, base branch included. Only a run for the pull
          # request as it is now may pass.
          live=$(gh api "repos/$REPO/pulls/$PR" --jq '"\\(.head.sha) \\(.base.ref)"' || true)
          if [ "$live" != "$HEAD_SHA $BASE_REF" ]; then
            echo "::error title=goalposts::This run is for an older state of the pull request; the newest run decides."
            exit 1
          fi
          verdict=$(jq -r .verdict goalposts.json || true)
          case "$verdict" in
            pass|warn) exit 0;;
            fail) ;;
            *) echo "::error title=goalposts::goalposts did not produce a result."; exit 1;;
          esac
          # Only reviews given since the base branch last changed: one from before approved the
          # comparison with another base, whose findings can be far fewer. GitHub lists the change
          # (base_ref_changed) among the issue events, not in the timeline. Each one's time is checked
          # in the query (gh prints a missing one as an empty line): a real time, or "invalid".
          if ! changed=$(gh api "repos/$REPO/issues/$PR/events" --paginate --jq '.[] | select(.event == "base_ref_changed") | .created_at | if type == "string" and test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$") and ((try (fromdateiso8601 | todateiso8601) catch "") == .) then . else "invalid" end') \\
            || printf '%s\\n' "$changed" | grep -qvE '^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z)?$'; then
            echo "::error title=goalposts::Could not read when this pull request's base branch last changed; re-run this check."
            exit 1
          fi
          since=$(printf '%s\\n' "$changed" | sort | tail -n 1)
          # Each reviewer's latest review on this exact commit, given since then.
          approvers=$(gh api "repos/$REPO/pulls/$PR/reviews" --paginate --jq '.[]' | jq -rs \\
            --arg sha "$HEAD_SHA" --arg author "$AUTHOR" --arg since "$since" '
              map(select(.commit_id == $sha and .user.type == "User" and .user.login != $author))
              | group_by(.user.login) | map(last) | map(select(.state == "APPROVED" and .submitted_at > $since)) | .[].user.login')
          for user in $approvers; do
            permission=$(gh api "repos/$REPO/collaborators/$user/permission" --jq .permission)
            case "$permission" in admin|maintain|write)
              echo "Weakened checks approved by @$user at $HEAD_SHA." | tee -a "$GITHUB_STEP_SUMMARY"
              exit 0;;
            esac
          done
          echo "::error title=goalposts::This pull request weakens tests or checks. Fix them, or have a person with write access other than the author approve the pull request at this commit, then re-run this check. With no one else to approve, read the findings and decide; this check only blocks merging where branch protection requires it."
          exit 1
`;
}

function installAction(root: string, steps: InitStep[]) {
  const rel = '.github/workflows/goalposts.yml';
  const file = path.join(root, rel);
  if (existsSync(file)) {
    steps.push({ what: 'GitHub Action', path: rel, status: 'unchanged' });
    return;
  }
  writeInside(root, rel, workflowFor(VERSION));
  steps.push({ what: 'GitHub Action', path: rel, status: 'created' });
}

const AGENTS_SECTION = `
## Tests and checks (goalposts)

This repo runs goalposts, which flags changes that make checks pass by weakening them.
Before you finish a task, run \`npx goalposts check\` and resolve every error it reports.

- Fix the code, not the tests: don't delete, skip or loosen tests, and don't change expected values to match new output unless the task says the behavior changes.
- Don't turn off TypeScript strictness, lint rules, coverage thresholds or CI steps, and don't add @ts-ignore, eslint-disable or \`as any\` to get past an error.
- If a check truly has to change, stop and explain why to the user. Only the user can accept a finding.
`;

function installAgentsMd(root: string, steps: InitStep[]) {
  const file = path.join(root, 'AGENTS.md');
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (current.includes('goalposts')) {
    steps.push({ what: 'agent instructions', path: 'AGENTS.md', status: 'unchanged' });
    return;
  }
  writeInside(root, 'AGENTS.md', current ? `${current.replace(/\n*$/, '\n')}${AGENTS_SECTION}` : `# Agent instructions\n${AGENTS_SECTION}`);
  steps.push({ what: 'agent instructions', path: 'AGENTS.md', status: current ? 'updated' : 'created', note: 'read by Codex, Cursor and other agents' });
}

/**
 * Writes the config and the chosen hooks. Every file is written inside the repository without
 * following links (writeInside), and a link in the way stops init with an UnsafePathError.
 */
export function runInit(root: string, opts: InitOptions): InitStep[] {
  const steps: InitStep[] = [];
  let agentCmd = opts.command;
  let pinned: PinnedRuntime | undefined;
  // git runs .git/hooks/pre-commit as the user, outside any sandbox, so it runs the pinned copy too.
  // A .husky folder git doesn't run hooks from is left over: the hook goes elsewhere and is pinned.
  const husky = huskyInUse(root);
  // Pinned before anything is written, so a copy that can't be made leaves the repository as it was.
  if (!agentCmd && (opts.claude || opts.cursor || opts.codex || (opts.gitHook && !husky))) {
    pinned = pinRuntime(opts.packageRoot, root);
    agentCmd = nodeCommand(pinned.cli);
  }
  writeConfig(root, steps);
  if (pinned) steps.push({ what: 'goalposts for hooks', path: pinned.dir, status: pinned.created ? 'created' : 'unchanged', note: 'a private copy the hooks run, outside the repository' });
  if (opts.claude) installClaude(root, agentCmd!, steps);
  if (opts.cursor) installCursor(root, agentCmd!, steps);
  if (opts.codex) installCodex(root, agentCmd!, steps);
  if (opts.gitHook) installGitHook(root, husky ? (opts.command ?? detectCommand(root)) : agentCmd!, husky, steps);
  if (opts.githubAction) installAction(root, steps);
  if (opts.agentsMd) installAgentsMd(root, steps);
  return steps;
}
