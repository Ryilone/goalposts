import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants as fsConstants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readlinkSync, readSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import picomatch from 'picomatch';
import { DEFAULT_PROTECTED, foldCase, isConfigFile } from './config.js';
import { canonicalPath, isWithin, tempFolders, trustedDir } from './store.js';

export class GitError extends Error {}

/**
 * The repository is set up so that git would check another folder than the one it is in: a
 * core.worktree that points elsewhere. Not "outside a repository": a caller that skips folders
 * without git must stop here instead, or the check is skipped exactly when it was steered away.
 */
export class UntrustedRepoError extends GitError {}

const MAX_BUFFER = 512 * 1024 * 1024;

/**
 * The longest one git call may take. The Stop hooks get 120 s; a git stuck on something the agent
 * set up, say an include of a pipe nobody writes to, would have the hook killed with nothing said.
 * Stopped here, it fails with a GitError, and the hook says the session wasn't checked.
 */
const GIT_TIMEOUT_MS = 90_000;


/**
 * Where git is, found on PATH (again when PATH changes). Run by its bare name, git is looked for
 * in the folder it runs in first on Windows, which is the repository, so a git.exe the agent put
 * there would run as the user; a relative PATH entry (`.`, or an empty one) does the same anywhere.
 * So only absolute PATH entries outside the folder goalposts started in are searched, and a git
 * that isn't on them is an error rather than a search of the repository.
 */
export function gitPath(cwd = process.cwd()): string {
  const searchPath = process.env.PATH ?? '';
  const key = `${searchPath}\0${cwd}`;
  const known = gitExes.get(key);
  if (known) return known;
  const win = process.platform === 'win32';
  // Not only the folder git runs in: a hook may run in a subfolder, with the repository's tools on PATH.
  const found = findGit(searchPath, untrustedFolders(cwd), win);
  // A bare name would be looked for in the folders this skipped, which are the repository's.
  if (!found) throw new GitError(`could not find ${win ? 'git.exe' : 'git'} in an absolute folder on PATH outside the repository and the temp folders`);
  gitExes.set(key, found);
  return found;
}
const gitExes = new Map<string, string>();

/** The first git on searchPath in an absolute folder outside cwd, or null. */
/**
 * Whether a PATH folder is in the repository: by its path as written or by where links in it lead,
 * in any letter case, since the file system may fold it. Dropping a folder too many only means a
 * program isn't looked for there.
 */
/** A folder that names its drive or share on Windows: `\\tools` is "absolute" to Node but means the current drive, which can differ between the check and the spawn. */
function fullyQualified(dir: string, win: boolean): boolean {
  return win ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)/.test(dir) : path.isAbsolute(dir);
}

function inRepository(bounds: string[], dir: string): boolean {
  const led = leadsTo(dir);
  if (!led) return true;
  // As written first: folding can make a path of its own, as with fullwidth dots, which NFKC turns into `..`.
  const within = (b: string, d: string) => isWithin(b, d) || isWithin(foldCase(b), foldCase(d));
  // Every folder and link on the way counts, not only the end: one the agent can replace changes where the path leads.
  return bounds.some((b) => within(b, dir) || led.some((p) => within(canonicalPath(b), p)));
}

/**
 * The folders a program must not come from when git runs in cwd: cwd, and every repository that
 * holds it. Not only the nearest: the agent can make a repository of its own in a subfolder. A
 * repository of dotfiles in the home folder doesn't count, or every program installed under it would.
 */
function boundsFor(cwd: string): string[] {
  const out = [cwd];
  const home = path.resolve(os.homedir());
  // Up from cwd as written and from where its links lead: /projects/ui can be /repo/packages/ui.
  for (const start of new Set([path.resolve(cwd), canonicalPath(cwd)])) {
    for (let d = start; d !== home && path.dirname(d) !== d; d = path.dirname(d)) {
      if (lstatSync(path.join(d, '.git'), { throwIfNoEntry: false })) out.push(d);
    }
  }
  return out;
}

/**
 * Where no program is run from when git runs in cwd: the repositories around it (boundsFor), and
 * every temp folder, which the agent's sandbox lets it write as well.
 */
function untrustedFolders(cwd: string): string[] {
  return [...boundsFor(cwd), os.tmpdir(), ...tempFolders()];
}

export function findGit(searchPath: string, cwd: string | string[], win: boolean): string | null {
  return findOnPath(win ? ['git.exe'] : ['git'], searchPath, Array.isArray(cwd) ? cwd : [cwd], win);
}

/**
 * What a shell would run for a command naming `name` bare, if that can be trusted: the first match
 * on PATH, as the shell takes it, has to be in an absolute folder outside the repository at cwd and
 * any around it, and outside the temp folders the agent's sandbox can write. A relative or empty
 * PATH entry before it could match in whatever folder the host runs the hook from, and one with a
 * `..` could name a folder other than the one checked, so either makes the answer null too. Windows is never trusted: cmd looks in the current folder first and tries every
 * PATHEXT extension.
 */
export function findProgram(name: string, cwd: string, searchPath = process.env.PATH ?? '', win = process.platform === 'win32'): string | null {
  if (win) return null;
  const bounds = untrustedFolders(cwd);
  for (const entry of searchPath.split(':')) {
    if (!path.isAbsolute(entry) || climbs(entry)) return null;
    const exe = path.join(entry, name);
    let found = false;
    try {
      found = statSync(exe).isFile();
      if (found) accessSync(exe, fsConstants.X_OK);
    } catch {
      found = false;
    }
    if (!found) continue;
    return inRepository(bounds, entry) || inRepository(bounds, exe) ? null : exe;
  }
  return null;
}

/**
 * A PATH entry with a `..` in it. Node folds `a/link/../bin` to `a/bin` before it looks, while the
 * system resolves `link` first, so the folder checked and the folder searched could differ.
 */
function climbs(dir: string): boolean {
  return dir.split(/[\\/]/).includes('..');
}

function findOnPath(names: string[], searchPath: string, bounds: string[], win: boolean): string | null {
  for (const entry of searchPath.split(win ? ';' : ':')) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!dir || !fullyQualified(dir, win) || climbs(dir) || inRepository(bounds, dir)) continue;
    for (const name of names) {
      const exe = path.join(dir, name);
      if (isProgram(exe, bounds, win)) return exe;
    }
  }
  return null;
}

function isProgram(exe: string, bounds: string[], win: boolean): boolean {
  try {
    // A program outside reached by a link into the repository is the repository's.
    if (!statSync(exe).isFile() || inRepository(bounds, exe)) return false;
    if (!win) accessSync(exe, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * goalposts' agent hooks run outside the agent's sandbox, while the agent can write the
 * repository's .git folder. Anything git runs on goalposts' behalf from that folder would run
 * outside the sandbox too. Commands that read the working tree or could run a configured command
 * therefore run in goalposts' own git folder (see shadowGit), and every call overrides the settings
 * that name a command or decide which files git looks at.
 *
 * The hooks folder is a path under the node binary, a file, so it can't exist: a post-index-change
 * hook (run on every index write) or any other hook in .git/hooks never runs from goalposts' calls.
 */
const NO_HOOKS = path.join(process.execPath, 'no-hooks');

const HARDENING = [
  'core.quotePath=false',
  'core.fsmonitor=false',
  `core.hooksPath=${NO_HOOKS}`,
  // Stat data decides whether git reads a file again. A file can be touched back to its old mtime,
  // but its ctime can't be set from user space, so an edited file is always read again.
  'core.trustctime=true',
  'core.checkStat=default',
  'core.ignoreStat=false',
  // An attribute the agent sets (eol=crlf on a file with mixed line endings) can't make git refuse a file.
  'core.safecrlf=false',
].flatMap((kv) => ['-c', kv]);

/**
 * For goalposts' own index only. Sparse patterns make `git add` skip paths outside them, and the
 * untracked cache trusts folder mtimes; neither may hide a file from a snapshot. A split index
 * would keep half of the index in another file.
 */
const OWN_INDEX = ['core.sparseCheckout=false', 'index.sparse=false', 'core.untrackedCache=false', 'core.splitIndex=false'].flatMap((kv) => ['-c', kv]);

/**
 * Never fetch: a partial clone fetches missing objects on demand, through a remote the repository's
 * config names. Paths are paths: a file named `[ab].ts` or `:(exclude)x` is not a pattern. And
 * refs/replace, which the agent can write, doesn't swap one object for another.
 */
const SAFE_ENV = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1', GIT_NO_REPLACE_OBJECTS: '1' };

/** Variables that would point a command in goalposts' git folder at another repository's files. */
const REDIRECTS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_INDEX_FILE', 'GIT_NAMESPACE', 'GIT_SHALLOW_FILE', 'GIT_CONFIG'];

/**
 * Where a command in goalposts' git folder reads objects. 'own': only goalposts' object store,
 * where snapshots are written and which the agent can't write. 'shared': that store, then the
 * repository's, for commits and other trees.
 */
export type Store = 'own' | 'shared';

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  allowFail?: boolean;
  /** Runs against this index file (goalposts' own) instead of the repository's. */
  index?: string;
  /** Runs in goalposts' git folder, with these objects; without it, in the repository's. */
  store?: Store;
}

/**
 * The PATH that git and what it starts (git-lfs, a shell for a filter) search: absolute folders
 * outside the repository and the temp folders only, as for git itself (see findGit). Git runs filters in the working
 * tree, where a relative entry would find a program the agent put there.
 */
export function outsidePath(searchPath: string, cwd: string, win: boolean): string {
  const key = `${win}\0${cwd}\0${searchPath}`;
  const known = outsidePaths.get(key);
  if (known !== undefined) return known;
  const sep = win ? ';' : ':';
  const bounds = untrustedFolders(cwd);
  const out = searchPath
    .split(sep)
    .filter((entry) => {
      const dir = entry.replace(/^"(.*)"$/, '$1');
      return dir.length > 0 && fullyQualified(dir, win) && !climbs(dir) && !inRepository(bounds, dir);
    })
    .join(sep);
  outsidePaths.set(key, out);
  return out;
}
const outsidePaths = new Map<string, string>();

/**
 * Every place a path goes through on its way, as the system resolves it now, ending where it leads:
 * each folder and link by its real path, a `..` in a link's target taken from where the links before
 * it led. A path whose end isn't there yet continues as written from the last part that is: a folder
 * not made yet, behind a link into a temp folder or a broken link to one, is in the temp folder.
 * Null where that can't be told: a `..` after a part that isn't there yet, which the system would
 * take from whatever is made there later, too many links, or a part that can't be looked at.
 */
function leadsTo(p: string): string[] | null {
  const real = (at: string, ...more: string[]) => {
    const j = more.length ? path.join(canonicalPath(at), ...more) : canonicalPath(at);
    return process.platform === 'win32' ? j.toLowerCase() : j;
  };
  // A backslash is a name's own character on POSIX, a separator on Windows.
  const parts = (s: string) => s.split(process.platform === 'win32' ? /[\\/]/ : '/').filter(Boolean);
  const abs = path.resolve(p);
  let at = path.parse(abs).root;
  let rest = parts(abs.slice(at.length));
  const passed: string[] = [];
  for (let links = 0; rest.length; ) {
    const [part, ...more] = rest as [string, ...string[]];
    rest = more;
    if (part === '.') continue;
    if (part === '..') {
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, part);
    let link: string | null;
    try {
      link = lstatSync(next).isSymbolicLink() ? readlinkSync(next) : null;
    } catch (e) {
      if (!GONE.has((e as NodeJS.ErrnoException).code ?? '') || rest.includes('..')) return null;
      return [...passed, real(at, part, ...rest)];
    }
    passed.push(real(at, part));
    if (link === null) {
      at = next;
      continue;
    }
    if (++links > 40) return null;
    // From the top for a target that names it, else from the link's folder; its `..` taken one at a time.
    if (path.isAbsolute(link)) at = path.parse(path.resolve(link)).root;
    rest = [...parts(link.slice(path.parse(link).root.length)), ...rest];
  }
  return [...passed, real(at)];
}

/**
 * The environment every git command gets: PATH without the repository's folders, and no
 * GIT_EXEC_PATH, which git searches ahead of PATH for its helpers.
 */
function gitEnv(cwd: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...SAFE_ENV };
  for (const k of Object.keys(env)) if (k.toUpperCase() === 'GIT_EXEC_PATH') delete env[k];
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = outsidePath(env[pathKey] ?? '', cwd, process.platform === 'win32');
  return env;
}

function spawnArgs(cwd: string, args: string[], opts: GitOptions) {
  const env = gitEnv(cwd);
  const pre = [...HARDENING];
  if (opts.store) {
    const s = shadowGit(cwd);
    for (const k of REDIRECTS) delete env[k];
    pre.push(`--git-dir=${s.dir}`, `--work-tree=${cwd}`, ...s.settings);
    if (opts.store === 'shared') env.GIT_ALTERNATE_OBJECT_DIRECTORIES = alternatePath(s.objects);
  }
  Object.assign(env, opts.env);
  if (opts.index) {
    pre.push(...OWN_INDEX);
    env.GIT_INDEX_FILE = opts.index;
  }
  return { argv: [...pre, ...args], env };
}

/** An alternate object folder for GIT_ALTERNATE_OBJECT_DIRECTORIES, quoted when it holds the list separator. */
function alternatePath(p: string): string {
  return p.includes(path.delimiter) || p.startsWith('"') ? `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : p;
}

function run(cwd: string, args: string[], opts: GitOptions = {}) {
  const { argv, env } = spawnArgs(cwd, args, opts);
  const r = spawnSync(gitPath(cwd), argv, { cwd, env, input: opts.input, encoding: 'utf8', maxBuffer: MAX_BUFFER, timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL' });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') throw new GitError(`git ${args.join(' ')} took longer than ${GIT_TIMEOUT_MS / 1000} s`);
  if (r.error) throw new GitError(`could not run git: ${r.error.message}`);
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

export function git(cwd: string, args: string[], opts: GitOptions = {}): string {
  const r = run(cwd, args, opts);
  if (r.status !== 0 && !opts.allowFail) {
    throw new GitError(`git ${args.join(' ')} failed: ${r.stderr.trim()}`);
  }
  return r.stdout;
}

/**
 * Text git printed, decoded so that no two byte strings read the same. A path is bytes to git, and
 * one that isn't UTF-8 decodes with U+FFFD in it, the same as a real name with U+FFFD in it
 * (x<FF>.ts and x\uFFFD.ts). Each byte that isn't part of valid UTF-8 becomes a lone surrogate,
 * U+DC80 + the byte (Python's surrogateescape), which no real name decodes to.
 */
export function decodeLossless(buf: Buffer): string {
  try {
    // A byte order mark at the start is the first character of a name, not a mark to drop.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    // Some byte isn't UTF-8: the runs that are decoded whole, each other byte as its surrogate.
  }
  const parts: string[] = [];
  let run = 0;
  let i = 0;
  while (i < buf.length) {
    const b = buf[i]!;
    if (b < 0x80) {
      i++;
      continue;
    }
    const n = b >= 0xc2 && b <= 0xdf ? 2 : b >= 0xe0 && b <= 0xef ? 3 : b >= 0xf0 && b <= 0xf4 ? 4 : 0;
    let ok = n > 0 && i + n <= buf.length;
    for (let k = 1; ok && k < n; k++) ok = (buf[i + k]! & 0xc0) === 0x80;
    // Overlong forms, UTF-16 surrogates and code points past U+10FFFF aren't UTF-8 either.
    if (ok && n === 3) ok = !(b === 0xe0 && buf[i + 1]! < 0xa0) && !(b === 0xed && buf[i + 1]! >= 0xa0);
    if (ok && n === 4) ok = !(b === 0xf0 && buf[i + 1]! < 0x90) && !(b === 0xf4 && buf[i + 1]! >= 0x90);
    if (ok) {
      i += n;
      continue;
    }
    if (run < i) parts.push(buf.toString('utf8', run, i));
    parts.push(String.fromCharCode(0xdc00 + b));
    i++;
    run = i;
  }
  if (run < buf.length) parts.push(buf.toString('utf8', run, buf.length));
  return parts.join('');
}

/** Lone surrogates from decodeLossless, back to the bytes they stand for: a path as git and the file system know it. */
export function encodeLossless(s: string): Buffer {
  if (!isLossy(s)) return Buffer.from(s, 'utf8');
  const parts: Buffer[] = [];
  let last = 0;
  for (const m of s.matchAll(/[\udc80-\udcff]/gu)) {
    parts.push(Buffer.from(s.slice(last, m.index), 'utf8'), Buffer.from([m[0].charCodeAt(0) - 0xdc00]));
    last = m.index + m[0].length;
  }
  parts.push(Buffer.from(s.slice(last), 'utf8'));
  return Buffer.concat(parts);
}

/** A path with a byte that isn't UTF-8 in it (see decodeLossless). With u, half of an emoji isn't one. */
export const isLossy = (s: string) => /[\udc80-\udcff]/u.test(s);

/** Paths for git's NUL-separated input, each as its own bytes. */
function nulPaths(paths: string[], trailing = true): Buffer {
  return Buffer.concat(paths.flatMap((p, i) => (trailing || i < paths.length - 1 ? [encodeLossless(p), Buffer.from([0])] : [encodeLossless(p)])));
}

/** A path in the working tree, as bytes where its name isn't UTF-8, for the file system calls. */
function diskPath(root: string, p: string): string | Buffer {
  if (!isLossy(p)) return path.join(root, p);
  return Buffer.concat([Buffer.from(root, 'utf8'), Buffer.from(path.sep), encodeLossless(p.split('/').join(path.sep))]);
}

/** Like run, with the output decoded losslessly (see decodeLossless), for output that names paths. */
function runPaths(cwd: string, args: string[], opts: GitOptions = {}): { status: number | null; stdout: string; stderr: string } {
  const { argv, env } = spawnArgs(cwd, args, opts);
  const r = spawnSync(gitPath(cwd), argv, { cwd, env, input: opts.input, maxBuffer: MAX_BUFFER, timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL' });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') throw new GitError(`git ${args.join(' ')} took longer than ${GIT_TIMEOUT_MS / 1000} s`);
  if (r.error) throw new GitError(`could not run git: ${r.error.message}`);
  return { status: r.status, stdout: decodeLossless(r.stdout ?? Buffer.alloc(0)), stderr: (r.stderr ?? Buffer.alloc(0)).toString('utf8') };
}

/** git's output decoded losslessly (see decodeLossless), for output that names paths. */
function gitPaths(cwd: string, args: string[], opts: GitOptions = {}): string {
  const r = runPaths(cwd, args, opts);
  if (r.status !== 0 && !opts.allowFail) throw new GitError(`git ${args.join(' ')} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

/** Runs git with its input or output on an open file, for data too large to hold in memory. */
function runWithFile(cwd: string, args: string[], opts: GitOptions, fd: { stdin?: number; stdout?: number }): { status: number | null; stderr: string } {
  const { argv, env } = spawnArgs(cwd, args, opts);
  const r = spawnSync(gitPath(cwd), argv, { cwd, env, input: opts.input, stdio: [fd.stdin ?? 'pipe', fd.stdout ?? 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: MAX_BUFFER, timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL' });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') throw new GitError(`git ${args.join(' ')} took longer than ${GIT_TIMEOUT_MS / 1000} s`);
  if (r.error) throw new GitError(`could not run git: ${r.error.message}`);
  return { status: r.status, stderr: r.stderr ?? '' };
}

function gitBuffer(cwd: string, args: string[], opts: GitOptions = {}): Buffer | null {
  const { argv, env } = spawnArgs(cwd, args, opts);
  const r = spawnSync(gitPath(cwd), argv, { cwd, env, input: opts.input, maxBuffer: MAX_BUFFER, timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL' });
  // A read that ran out of time says nothing about the file: it isn't read as missing.
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') throw new GitError(`git ${args.join(' ')} took longer than ${GIT_TIMEOUT_MS / 1000} s`);
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

/** The nearest folder at or above dir that holds a .git folder or file: where git found the repository. */
function repositoryFolder(dir: string): string | null {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    // lstat, not exists: a .git link whose target is gone is a repository broken, not none there.
    if (lstatSync(path.join(d, '.git'), { throwIfNoEntry: false })) return d;
    if (path.dirname(d) === d) return null;
  }
}

/**
 * For a folder git can't find a repository for although one is there: the agent can break .git
 * (a bad HEAD or config) so that git calls it no repository. Passing over it, as over a folder
 * without one, would skip the check exactly when it was broken, so it is an UntrustedRepoError.
 */
function unreadable(cwd: string, why: string): UntrustedRepoError | null {
  const holder = repositoryFolder(cwd);
  if (holder === null) return null;
  return new UntrustedRepoError(`git can't read the repository in ${holder} (${why.trim().split('\n')[0]}). goalposts won't pass over it. Repair it (git status shows what is wrong).`);
}

/**
 * The working tree that holds cwd. A repository's core.worktree can point git at another folder,
 * say a pristine copy in the temp folder or the folder above, which would then be checked in place
 * of the real one; that is refused with an UntrustedRepoError.
 */
export function repoRoot(cwd: string): string {
  let out: string;
  try {
    out = git(cwd, ['rev-parse', '--is-inside-work-tree', '--show-toplevel'], { allowFail: true });
  } catch (e) {
    throw unreadable(cwd, (e as Error).message) ?? e;
  }
  const [inside, top] = out.split('\n').map((l) => l.trim());
  if (!top) throw unreadable(cwd, 'git does not read it as a repository') ?? new GitError(`${cwd} is not inside a git repository`);
  const holder = repositoryFolder(cwd);
  if (inside !== 'true' || (holder !== null && canonicalPath(holder) !== canonicalPath(top))) {
    throw new UntrustedRepoError(
      `core.worktree in the repository's config points git at ${top}, not ${holder ?? cwd}, so git would check that folder instead of this one. ` +
        "goalposts won't check another folder in its place. Remove core.worktree from the repository's config.",
    );
  }
  return top;
}

export function gitDir(root: string): string {
  return git(root, ['rev-parse', '--absolute-git-dir']).trim();
}

/**
 * Where git looks for this repository's hooks: the folder that all its worktrees share, or, when
 * core.hooksPath is set, that setting as written (null when unset).
 */
export function hooksFolder(root: string): { shared: string; hooksPath: string | null } {
  const common = git(root, ['rev-parse', '--git-common-dir']).trim();
  // goalposts' own calls set core.hooksPath on the command line, so that one isn't the user's.
  const set = configEntries(root).filter((e) => e.key === 'core.hookspath' && e.scope !== 'command' && e.value);
  return { shared: path.resolve(root, common), hooksPath: set.at(-1)?.value ?? null };
}

let emptyTreeCache: string | undefined;
export function emptyTree(root: string): string {
  if (!emptyTreeCache) emptyTreeCache = git(root, ['hash-object', '-t', 'tree', '--stdin'], { input: '' }).trim();
  return emptyTreeCache;
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Resolves any tree-ish (commit, branch, tag, tree id) to a tree id. HEAD in an empty repo resolves to the empty tree. */
export function resolveTree(root: string, rev: string): string {
  // HEAD as a commit: a HEAD that names a tree, or anything else, is broken, not the last commit.
  const out = git(root, ['rev-parse', '--verify', '--quiet', rev === 'HEAD' ? 'HEAD^{commit}^{tree}' : `${rev}^{tree}`], { allowFail: true }).trim();
  if (out) return out;
  // An id goalposts wrote to its own store, such as a snapshot.
  if (OBJECT_ID.test(rev)) {
    const own = git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{tree}`], { store: 'shared', allowFail: true }).trim();
    if (own) return own;
  }
  if (rev === 'HEAD' && unbornHead(root)) return emptyTree(root);
  throw new GitError(rev === 'HEAD' ? "HEAD names a commit git can't read; run git fsck to find out more" : `unknown revision: ${rev}`);
}

/**
 * HEAD's commit and that commit's tree, from one read of HEAD: read apart, a commit made between
 * the two would pair one commit with another's tree. The commit is null on a branch with none yet.
 */
export function headState(root: string): { commit: string | null; tree: string } {
  const commit = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowFail: true }).trim();
  if (commit) return { commit, tree: resolveTree(root, commit) };
  if (unbornHead(root)) return { commit: null, tree: emptyTree(root) };
  throw new GitError("HEAD names a commit git can't read; run git fsck to find out more");
}

/**
 * Whether HEAD is a branch with no commit yet, the one case where it has no tree. A branch that
 * points at a missing or broken commit is not: read as empty, every committed rule would be lost.
 */
function unbornHead(root: string): boolean {
  if (git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFail: true }).trim()) return false;
  // Followed to the end of a chain of symbolic refs; only a branch can be unborn.
  const ref = git(root, ['symbolic-ref', '-q', 'HEAD'], { allowFail: true }).trim();
  if (!ref.startsWith('refs/heads/')) return false;
  // Listed, or warned about as broken: the branch is there.
  const listed = run(root, ['for-each-ref', '--format=%(refname)', ref]);
  return listed.status === 0 && !listed.stdout.split('\n').includes(ref) && !listed.stderr.includes(ref);
}

// ---------------------------------------------------------------- goalposts' own git folder

interface ConfigEntry {
  scope: string;
  /** Lowercased. */
  key: string;
  /** As written: a subsection name keeps its case. */
  name: string;
  value: string | null;
}

/** The repository's config, read as data: reading config runs nothing. */
function configEntries(root: string): ConfigEntry[] {
  const parts = git(root, ['config', '--show-scope', '--includes', '--list', '-z']).split('\0');
  const out: ConfigEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const kv = parts[i + 1]!;
    const nl = kv.indexOf('\n');
    const name = nl < 0 ? kv : kv.slice(0, nl);
    out.push({ scope: parts[i]!, key: name.toLowerCase(), name, value: nl < 0 ? null : kv.slice(nl + 1) });
  }
  return out;
}

const BOOLEAN = /^(true|false|yes|no|on|off|0|1)$/i;
const isTrue = (v: string | null) => v === null || /^(true|yes|on|-?[1-9]\d*)$/i.test(v.trim());

/**
 * Settings from the repository's own config that change what a file hashes to, so a snapshot
 * matches what git itself would record: line endings and the executable bit. Only these, and only
 * well-formed values; none can name a command, and none can make git skip or misread a file.
 * Symlinks count only on Windows, where git may not be able to create them; elsewhere
 * core.symlinks=false would let a link swapped for a regular file keep reading as a link.
 */
const FAITHFUL: Record<string, RegExp> = {
  'core.autocrlf': /^(true|false|input)$/i,
  'core.eol': /^(lf|crlf|native)$/i,
  'core.filemode': BOOLEAN,
  ...(process.platform === 'win32' ? { 'core.symlinks': BOOLEAN } : {}),
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(FAITHFUL, null);

const flipCase = (s: string) => s.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));

/**
 * Whether the working tree's file system folds case, found on disk rather than taken from
 * core.ignorecase, which the agent can set: true on a case-sensitive disk makes git add skip a new
 * file named like a tracked one but for case. A folder looked up under its name with the case
 * flipped is the same folder only when case is folded; folders can't be hard-linked to fake that.
 * Nothing is written.
 */
export function foldsCase(root: string): boolean {
  for (const p of [path.join(root, '.git'), root]) {
    const flipped = path.join(path.dirname(p), flipCase(path.basename(p)));
    if (flipped === p) continue;
    let real;
    try {
      real = lstatSync(p, { bigint: true });
    } catch {
      continue;
    }
    if (!real.isDirectory()) continue;
    try {
      const other = lstatSync(flipped, { bigint: true });
      return other.isDirectory() && other.ino === real.ino && other.dev === real.dev;
    } catch {
      return false;
    }
  }
  return process.platform === 'win32' || process.platform === 'darwin';
}

interface Shadow {
  dir: string;
  /** The repository's object folder. */
  objects: string;
  /** `-c` pairs for the FAITHFUL settings the repository's own config sets. */
  settings: string[];
  /** core.sparseCheckout is on in the repository (any scope). */
  sparseCheckout: boolean;
}

const shadows = new Map<string, Shadow>();

/** Files copied from the repository's git folder: data only, read the same way git would. */
const COPIED = ['info/exclude', 'info/attributes', 'shallow'];

/**
 * goalposts' own git folder for a working copy, in its trusted folder: an object store, its index,
 * and copies of info/exclude, info/attributes and the shallow list. Commands that read the working
 * tree (git add, hash-object) or could run a command named in config (merge-tree, diffs) run there,
 * with --work-tree set to the working copy. The repository's config, hooks and core.worktree are
 * never read by them, so there is nothing to plant in .git and nothing to swap between a check and
 * the command. Global and system config apply, but of their filters only git-lfs runs (see refreshShadow).
 *
 * Snapshots write to this store only. Git skips writing an object it already has, and the
 * repository's store is the agent's to fill: a planted object under the id of a weakened file,
 * holding the original text, would otherwise be what goalposts reads back.
 */
function shadowGit(root: string): Shadow {
  const dir = path.join(trustedDir(root), 'git');
  const known = shadows.get(root);
  if (known && known.dir === dir && existsSync(path.join(dir, 'HEAD'))) return known;
  const [format, objects] = git(root, ['rev-parse', '--show-object-format', '--git-path', 'objects']).split('\n').map((l) => l.trim());
  if (!existsSync(path.join(dir, 'HEAD'))) {
    const env = gitEnv(root);
    for (const k of REDIRECTS) delete env[k];
    const args = [...HARDENING, 'init', '--bare', '--quiet', '--template=', ...(format && format !== 'sha1' ? [`--object-format=${format}`] : []), dir];
    const r = spawnSync(gitPath(root), args, { env, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL' });
    if (r.error || r.status !== 0) throw new GitError(`could not set up goalposts' git folder in ${dir}: ${r.error?.message ?? r.stderr.trim()}`);
  }
  const s: Shadow = { dir, objects: path.resolve(root, objects!), settings: [], sparseCheckout: false };
  shadows.set(root, s);
  refreshShadow(root, s);
  return s;
}

/** Takes the repository's current settings and info files into goalposts' git folder. */
function refreshShadow(root: string, s: Shadow): void {
  const settings = new Map<string, string>();
  const stopped = new Set<string>();
  let sparse = false;
  for (const e of configEntries(root)) {
    // The repository's own config is never read in goalposts' folder; any other filter would run,
    // outside the sandbox, on whatever files the agent's .gitattributes name. Only git-lfs runs.
    const filter = /^filter\.(.+)\.(?:clean|smudge|process|required)$/i.exec(e.name);
    if (filter && filter[1] !== 'lfs' && e.scope !== 'local' && e.scope !== 'worktree') stopped.add(filter[1]!);
    if (e.scope === 'command') continue;
    if (e.key === 'core.sparsecheckout') sparse = isTrue(e.value);
    // Global and system config are read in goalposts' folder too.
    if (e.scope !== 'local' && e.scope !== 'worktree') continue;
    const valid = FAITHFUL[e.key];
    const value = e.value === null ? 'true' : e.value.trim();
    if (valid?.test(value)) settings.set(e.key, value);
  }
  settings.set('core.ignorecase', String(foldsCase(root)));
  // What git init sets on macOS, whose file names may come back decomposed.
  settings.set('core.precomposeunicode', String(process.platform === 'darwin'));
  if (process.platform !== 'win32') settings.set('core.symlinks', 'true');
  for (const name of stopped) {
    for (const k of ['clean', 'smudge', 'process']) settings.set(`filter.${name}.${k}`, '');
    settings.set(`filter.${name}.required`, 'false');
  }
  s.settings = [...settings].flatMap(([k, v]) => ['-c', `${k}=${v}`]);
  s.sparseCheckout = sparse;
  const from = git(root, ['rev-parse', ...COPIED.flatMap((p) => ['--git-path', p])]).split('\n').map((l) => l.trim());
  COPIED.forEach((name, i) => {
    const to = path.join(s.dir, name);
    mkdirSync(path.dirname(to), { recursive: true });
    const bytes = readMetadata(path.resolve(root, from[i]!));
    // Git drops an attributes file of 100 MiB or more whole, goalposts' own line with it; a larger
    // one of the repository's is left out instead.
    if (name === 'info/attributes') replaceFile(to, Buffer.concat([bytes ?? Buffer.alloc(0), Buffer.from(OWN_ATTRIBUTES)]));
    else if (bytes) replaceFile(to, bytes);
    else rmSync(to, { force: true });
  });
}

/** Above this, a file copied from the repository's git folder is left out. */
const MAX_METADATA_BYTES = 32 * 1024 * 1024;

/**
 * A metadata file of the repository's, or null when it is missing, not a regular file or too
 * large. Opened without blocking, so a FIFO there can't hold the hook before git's time limit applies.
 */
function readMetadata(file: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_METADATA_BYTES) return null;
    const buf = Buffer.alloc(st.size);
    let n = 0;
    while (n < buf.length) {
      const got = readSync(fd, buf, n, buf.length - n, n);
      if (!got) break;
      n += got;
    }
    return buf.subarray(0, n);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Puts a whole file in goalposts' git folder at once: another hook for the same repository may be
 * reading it, and a copy half written, or one without goalposts' own attributes yet, would let the
 * repository's .gitattributes through. Written fresh, so it is goalposts' to change whatever the
 * mode of the file it came from.
 */
function replaceFile(to: string, bytes: Buffer): void {
  const tmp = `${to}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, to);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Added to the end of the copy of info/attributes, which outranks every .gitattributes and every
 * line above it. No attribute the agent writes may make git store other text than the file holds
 * (`ident`, `working-tree-encoding`), or make a merge conflict, or run a driver, where git's own
 * text merge wouldn't (`merge`). Line endings (`text`, `eol`) are still converted as git would.
 */
// `merge` set, not merge=text: a driver of that name in the user's config would win over git's own.
/**
 * Last, so they win over the repository's. A bare `merge` asks for git's own merge (merge=text
 * would run a user's driver named text), but setting an attribute also expands a macro of that
 * name, and the repository can define `[attr]merge ident filter=lfs`: an empty definition here,
 * which wins over the repository's, keeps it from expanding to anything.
 */
const OWN_ATTRIBUTES = '\n[attr]merge\n* -ident -working-tree-encoding merge\n';

const ownObjects = new Set<string>();
const notOwnObjects = new Set<string>();

/** goalposts wrote to its store: what it lacked before may be there now. */
function wroteObjects(): void {
  notOwnObjects.clear();
}

function ownHas(root: string, id: string): boolean {
  const key = `${root}\0${id}`;
  if (ownObjects.has(key)) return true;
  if (notOwnObjects.has(key)) return false;
  const yes = OBJECT_ID.test(id) && run(root, ['cat-file', '-e', id], { store: 'own' }).status === 0;
  (yes ? ownObjects : notOwnObjects).add(key);
  return yes;
}

/**
 * 'own' when goalposts' store holds every one of these objects, as it does for two session
 * snapshots: then nothing is read from the repository's store, where a planted pack could shadow
 * one of them. 'shared' otherwise, such as for a commit.
 */
export function storeFor(root: string, ...ids: string[]): Store {
  return ids.every((id) => ownHas(root, id)) ? 'own' : 'shared';
}

/** Of these ids, those goalposts' store lacks. */
function ownMissing(root: string, ids: string[]): string[] {
  const unknown = [...new Set(ids)].filter((id) => !ownObjects.has(`${root}\0${id}`));
  if (!unknown.length) return [];
  const out = git(root, ['cat-file', '--batch-check'], { store: 'own', input: unknown.map((id) => `${id}\n`).join('') });
  const missing: string[] = [];
  for (const line of out.split('\n')) {
    const [id, kind] = line.split(' ');
    if (!id) continue;
    if (kind === 'missing') missing.push(id);
    else ownObjects.add(`${root}\0${id}`);
  }
  return missing;
}

/**
 * Copies objects from the repository's store into goalposts' own. git unpack-objects names each
 * object by hashing what it receives, so one whose contents don't match its id never arrives under
 * that id, and the copy is refused.
 */
function importObjects(root: string, ids: string[]): void {
  const missing = ownMissing(root, ids);
  if (!missing.length) return;
  // Through a file, never held in memory: a changed file can be larger than any buffer, and is
  // copied before anything knows its size (a staged 600 MiB file, say).
  const file = path.join(shadowGit(root).dir, `import-${process.pid}-${randomBytes(6).toString('hex')}.pack`);
  try {
    const out = openSync(file, 'wx', 0o600);
    let packed: number | null;
    try {
      packed = runWithFile(root, ['pack-objects', '--stdout', '-q'], { store: 'shared', input: missing.map((id) => `${id}\n`).join('') }, { stdout: out }).status;
    } finally {
      closeSync(out);
    }
    if (packed !== 0) throw new GitError(`can't read ${missing.length} object${missing.length === 1 ? '' : 's'} from the repository, such as ${missing[0]}`);
    const input = openSync(file, 'r');
    let r: { status: number | null; stderr: string };
    try {
      r = runWithFile(root, ['unpack-objects', '-q'], { store: 'own' }, { stdin: input });
    } finally {
      closeSync(input);
    }
    wroteObjects();
    if (r.status !== 0) throw new GitError(`git unpack-objects failed: ${r.stderr.trim()}`);
  } finally {
    rmSync(file, { force: true });
  }
  const still = ownMissing(root, missing);
  if (still.length) {
    throw new GitError(
      `The repository's object store holds ${still.length === 1 ? 'an object' : `${still.length} objects`} whose contents don't match ${still.length === 1 ? 'its id' : 'their ids'} (${still[0]}). ` +
        "goalposts won't compare with it. Run git fsck to find out more.",
    );
  }
}

const completeTrees = new Set<string>();

/** Makes a tree, and every tree under it, readable from goalposts' own store. Blobs are copied separately, as needed. */
function importTree(root: string, tree: string): void {
  const key = `${root}\0${tree}`;
  if (completeTrees.has(key)) return;
  const list = ['ls-tree', '-r', '-t', '-z', '--full-tree', tree];
  if (run(root, list, { store: 'own' }).status !== 0) {
    const subtrees = git(root, list, { store: 'shared' })
      .split('\0')
      .map((rec) => /^\d+ tree ([0-9a-f]+)\t/.exec(rec)?.[1])
      .filter((id): id is string => id !== undefined);
    importObjects(root, [tree, ...subtrees]);
    if (run(root, list, { store: 'own' }).status !== 0) throw new GitError(`can't copy tree ${tree} from the repository's object store`);
  }
  completeTrees.add(key);
}

/**
 * The store to compare these trees in. Commits alone are read from the repository's store, which
 * the agent controls anyway. With a snapshot on either side, everything is read from goalposts'
 * own, after copying the other trees there: through the repository's store, a pack planted in
 * .git/objects/pack could stand in for a snapshot's objects, since git before 2.50 or so looks in
 * every pack before any loose object.
 */
export function comparable(root: string, ...trees: string[]): Store {
  if (!trees.some((t) => ownHas(root, t))) return 'shared';
  for (const t of trees) importTree(root, t);
  return 'own';
}

/** Copies the blobs of these changes that goalposts' store lacks (from the commit side), so own-store diffs can read them. */
function importChangedBlobs(root: string, changes: RawChange[]): void {
  importObjects(
    root,
    changes.flatMap((e) => [e.oldMode !== GITLINK_MODE ? e.oldId : undefined, e.newMode !== GITLINK_MODE ? e.newId : undefined]).filter((id): id is string => id !== undefined),
  );
}

/** A tree-ish as an object id: names (HEAD, main) are resolved in the repository, which holds the refs. */
function treeId(root: string, rev: string): string | null {
  if (OBJECT_ID.test(rev)) return rev;
  return git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{tree}`], { allowFail: true }).trim() || null;
}

// ---------------------------------------------------------------- snapshots

export interface SnapshotOptions {
  /**
   * A snapshot for an agent session, compared only with another session snapshot, so both ends of
   * a session must set it. It also records ignored files that test tools read anyway (conftest.py,
   * pytest.ini, tsconfig.json, ESLint, Vitest and Jest configs, and the like) and ignored protected
   * files such as .claude/settings.local.json, so a weakening hidden behind .git/info/exclude still
   * shows. And it takes nothing from the repository's index but the list of tracked files: a file a
   * sparse checkout keeps off the disk is left out at both ends, rather than taken as unchanged.
   */
  session?: boolean;
  /**
   * The snapshot this one is compared with, such as the session's start. A file in it that is on
   * disk now but that git couldn't read (new files are added with errors ignored, as if not there
   * yet) is an error, not a deletion, even when an earlier snapshot in between didn't have it.
   */
  baseline?: string;
  /** Ignored files to record as well, as the default protected ones are: those the session's own rules protect. */
  alsoRead?: (p: string) => boolean;
}

/** What the agent hooks pass for the session start and Stop snapshots. */
export const SESSION_SNAPSHOT: SnapshotOptions = { session: true };

const isProtectedByDefault = picomatch([...DEFAULT_PROTECTED, ...DEFAULT_PROTECTED.map(foldCase)], { dot: true });

/** Ignored files a test, lint or type-check tool reads anyway. */
export function readEvenIfIgnored(p: string): boolean {
  // As written, and folded as the tools may open them: an ignored `.claude/Settings.local.json` is
  // the settings file on macOS, and `Cargo.toml` is only that as written.
  const f = foldCase(p);
  return /(^|\/)conftest\.py$/.test(f) || isConfigFile(p) || isConfigFile(f) || isProtectedByDefault(p) || isProtectedByDefault(f);
}

interface IndexEntry {
  /** ls-files -v tag: H cached, S skip-worktree, M unmerged...; lower case when marked assume-unchanged. */
  tag: string;
  mode: string;
  id: string;
  stage: string;
  path: string;
}

/** The entries of an index: goalposts' own with opts.index, else the repository's. Null when it can't be read. */
function listIndex(root: string, opts: GitOptions): IndexEntry[] | null {
  const r = runPaths(root, ['ls-files', '-z', '--stage', '-v'], opts);
  if (r.status !== 0) return null;
  const out: IndexEntry[] = [];
  for (const rec of r.stdout.split('\0')) {
    const m = /^(\S) (\d+) ([0-9a-f]+) (\d)\t(.*)$/s.exec(rec);
    if (m) out.push({ tag: m[1]!, mode: m[2]!, id: m[3]!, stage: m[4]!, path: m[5]! });
  }
  return out;
}

/** 'file' for anything but a folder (symlinks included), 'dir', or null when nothing is there. */
const GONE = new Set(['ENOENT', 'ENOTDIR']);

/**
 * What is at a path in the working tree, as git sees it: null when nothing is, 'beyond-link' when a
 * folder on the way is a symbolic link, which git doesn't follow, so the path counts as gone. Any
 * other error is thrown: git skips a file it can't look at and keeps its old entry, so `chmod 000`
 * on the folder of an edited test would leave the edit out. `folders` caches the folders on the way.
 */
/** 'special': a FIFO, socket or device, which git can't record. A link counts as a file. */
function onDisk(root: string, p: string, folders = new Map<string, 'dir' | 'link' | null>()): 'file' | 'dir' | 'special' | 'beyond-link' | null {
  const parts = p.split('/');
  for (let i = 1; i < parts.length; i++) {
    const dir = parts.slice(0, i).join('/');
    let kind = folders.get(dir);
    if (kind === undefined) {
      const st = lstatOrNull(root, dir);
      kind = !st ? null : st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : null;
      folders.set(dir, kind);
    }
    if (kind === null) return null;
    if (kind === 'link') return 'beyond-link';
  }
  const st = lstatOrNull(root, p);
  return !st ? null : st.isDirectory() ? 'dir' : st.isFile() || st.isSymbolicLink() ? 'file' : 'special';
}

function lstatOrNull(root: string, p: string) {
  try {
    return lstatSync(diskPath(root, p));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? '';
    if (GONE.has(code)) return null;
    throw new GitError(`can't read ${p} in the working tree (${code || (e as Error).message})`);
  }
}

/** Throws unless a file in the working tree can be opened for reading. */
function assertReadable(root: string, p: string): void {
  let fd: number;
  try {
    // Windows has no O_NOFOLLOW: a link is known by its own entry, and git never reads through it.
    if (!fsConstants.O_NOFOLLOW && lstatSync(diskPath(root, p)).isSymbolicLink()) return;
    fd = openSync(diskPath(root, p), fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? '';
    // Gone since, or a link, which git reads as one and never through.
    if (GONE.has(code) || code === 'ELOOP') return;
    throw new GitError(`can't read ${p} in the working tree (${code || (e as Error).message})`);
  }
  closeSync(fd);
}


/** Folders no test tool looks into for its own config, and that can hold a great many files. */
const NOT_SEARCHED = [':(exclude)node_modules', ':(exclude,glob)**/node_modules/**'];

/**
 * Writes the working tree (tracked and untracked files, minus ignored ones) to goalposts' own
 * object store and returns its tree id. The repository's index and working tree are untouched.
 *
 * Git skips re-reading a file whose stat data matches its index entry, and the repository's index
 * is the agent's to edit: an entry marked assume-unchanged or skip-worktree, or given the stat data
 * of the edited file, would hide the edit. So goalposts keeps its own index, and takes only the
 * list of tracked paths from the repository's: leaving a file out of that list makes it read as
 * deleted or new, never as unchanged.
 */
export function snapshotWorktree(root: string, opts: SnapshotOptions = {}): string {
  const s = shadowGit(root);
  refreshShadow(root, s);
  const cache = path.join(s.dir, 'index');
  const index = path.join(s.dir, `index-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  const at: GitOptions = { store: 'own', index };
  try {
    let own: IndexEntry[] = [];
    if (existsSync(cache)) {
      // Git trusts a file's size and mtime only when it is older than the index, so the copy keeps
      // the original's time, moved a second earlier: a same-size edit made just after the last
      // snapshot is still read again.
      copyFileSync(cache, index);
      const t = statSync(cache).mtimeMs / 1000 - 1;
      utimesSync(index, t, t);
      const listed = listIndex(root, at);
      if (listed) own = listed;
      else rmSync(index, { force: true });
    }
    // With no index yet, git add reads every file once, writing each to goalposts' store.
    const tracked = listIndex(root, {});
    if (!tracked) throw new GitError("can't read the repository's index");
    const trackedPaths = new Set(tracked.map((e) => e.path));
    const ownPaths = new Set(own.map((e) => e.path));

    // Paths the repository no longer tracks are dropped (git add puts them back unless ignored).
    const untracked = [...ownPaths].filter((p) => !trackedPaths.has(p));
    if (untracked.length) git(root, ['update-index', '-z', '--force-remove', '--stdin'], { ...at, input: nulPaths(untracked) });

    // Flags that tell git not to look at a file are cleared, whatever set them.
    const kept = own.filter((e) => trackedPaths.has(e.path));
    const assumed = kept.filter((e) => e.tag !== e.tag.toUpperCase()).map((e) => e.path);
    if (assumed.length) git(root, ['update-index', '-z', '--no-assume-unchanged', '--stdin'], { ...at, input: nulPaths(assumed) });
    const skipped = kept.filter((e) => e.tag.toUpperCase() === 'S').map((e) => e.path);
    if (skipped.length) git(root, ['update-index', '-z', '--no-skip-worktree', '--stdin'], { ...at, input: nulPaths(skipped) });

    // A sparse checkout leaves files outside its patterns off the disk, marked skip-worktree in the
    // repository's index. Outside a session those entries are taken from there, or they would read
    // as deleted from HEAD; the repository's index is the agent's to edit, so a session leaves them out.
    const folders = new Map<string, 'dir' | 'link' | null>();
    const away = !opts.session && s.sparseCheckout ? tracked.filter((e) => e.stage === '0' && e.tag.toUpperCase() === 'S' && !onDisk(root, e.path, folders)) : [];
    if (away.length) {
      git(root, ['update-index', '-z', '--index-info'], { ...at, input: Buffer.concat(away.flatMap((e) => [Buffer.from(`${e.mode} ${e.id}\t`), encodeLossless(e.path), Buffer.from([0])])) });
      git(root, ['update-index', '-z', '--skip-worktree', '--stdin'], { ...at, input: nulPaths(away.map((e) => e.path)) });
    }

    // Tracked files goalposts' index lacks, ignored ones included, then everything else. A tracked
    // path that is now a folder is left to `add -A`, which skips the ignored files inside it.
    // A file goalposts' index holds, or the repository tracks, that git can't read is an error: left
    // out, it would keep its old entry and read as unchanged (`chmod 000` on an edited test).
    // Every path either index holds is looked at first, since `add -u` passes over one it can't
    // look at. A file only goalposts' index held, untracked at the last snapshot, is added below
    // with errors ignored, as new files are, so that one has to open as well, or it would read as deleted.
    // A tracked file now a FIFO, socket or device holds nothing git can record, and `add -u` would
    // fail on it (and the check with it): it reads as deleted.
    const toForce: string[] = [];
    const special: string[] = [];
    for (const p of trackedPaths) {
      const kind = onDisk(root, p, folders);
      if (!ownPaths.has(p) && kind === 'file') toForce.push(p);
      if (kind === 'special') special.push(p);
    }
    for (const p of untracked) if (onDisk(root, p, folders) === 'file') assertReadable(root, p);
    if (special.length) git(root, ['update-index', '-z', '--force-remove', '--stdin'], { ...at, input: nulPaths(special) });
    git(root, ['add', '-u'], at);
    if (toForce.length) git(root, ['add', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'], { ...at, input: nulPaths(toForce, false) });
    // New files: one git can't read is left out, as a file not there yet.
    git(root, ['add', '-A', '--ignore-errors'], { ...at, allowFail: true });
    if (opts.session) {
      // Every ignored file, not ignored folders as one entry: .claude/ may be ignored as a whole.
      const ignored = gitPaths(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', '.', ...NOT_SEARCHED], { ...at, env: { GIT_LITERAL_PATHSPECS: '0' } }).split('\0');
      const read = ignored.filter((p) => p && (readEvenIfIgnored(p) || opts.alsoRead?.(p)));
      if (read.length) git(root, ['add', '--force', '--ignore-errors', '--pathspec-from-file=-', '--pathspec-file-nul'], { ...at, input: nulPaths(read, false), allowFail: true });
    }
    if (opts.baseline) {
      const now = new Set(gitPaths(root, ['ls-files', '-z'], at).split('\0'));
      const was = gitPaths(root, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', opts.baseline], { store: storeFor(root, opts.baseline) }).split('\0');
      for (const p of was) if (p && !now.has(p) && onDisk(root, p, folders) === 'file') assertReadable(root, p);
    }
    // Entries taken from a sparse checkout point at objects only the repository's store holds.
    const tree = git(root, ['write-tree', ...(away.length ? ['--missing-ok'] : [])], at).trim();
    wroteObjects();
    completeTrees.add(`${root}\0${tree}`);
    try {
      renameSync(index, cache);
    } catch {
      // Another run's copy is as good a cache as this one.
    }
    return tree;
  } finally {
    rmSync(index, { force: true });
  }
}

/** Tree id of what is currently staged. */
/**
 * A tree without the files a sparse checkout keeps off the disk (skip-worktree in the repository's
 * index, and not there): a session's snapshots leave those out, so a commit's tree standing in for
 * a session's start (see startSession) has to leave them out too, or every one would read as deleted.
 */
export function withoutSparse(root: string, tree: string): string {
  const s = shadowGit(root);
  refreshShadow(root, s);
  if (!s.sparseCheckout) return tree;
  const tracked = listIndex(root, {});
  if (!tracked) throw new GitError("can't read the repository's index");
  // The repository's index is the agent's to edit: a test it deletes and marks skip-worktree would
  // pass for one the checkout keeps away. So a file goalposts' own index held as there at its last
  // snapshot is kept, whatever the repository's index says now. A file outside the checkout's
  // patterns was never there, or was held as kept away (a snapshot outside a session).
  const cache = path.join(s.dir, 'index');
  const seen = new Set((existsSync(cache) ? (listIndex(root, { store: 'own', index: cache }) ?? []) : []).filter((e) => e.tag.toUpperCase() !== 'S').map((e) => e.path));
  const folders = new Map<string, 'dir' | 'link' | null>();
  const gone = new Set(tracked.filter((e) => e.stage === '0' && e.tag.toUpperCase() === 'S' && !seen.has(e.path) && !onDisk(root, e.path, folders)).map((e) => e.path));
  if (!gone.size) return tree;
  // ls-tree's lines are what --index-info reads, each path as its own bytes.
  const kept = gitPaths(root, ['ls-tree', '-r', '-z', '--full-tree', tree], { store: storeFor(root, tree) })
    .split('\0')
    .filter((l) => l && !gone.has(l.slice(l.indexOf('\t') + 1)));
  const index = path.join(s.dir, `sparse-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  try {
    const at: GitOptions = { store: 'own', index };
    if (kept.length) git(root, ['update-index', '-z', '--add', '--index-info'], { ...at, input: nulPaths(kept) });
    const out = git(root, ['write-tree', '--missing-ok'], at).trim();
    wroteObjects();
    completeTrees.add(`${root}\0${out}`);
    return out;
  } finally {
    rmSync(index, { force: true });
  }
}

export function stagedTree(root: string): string {
  // As the bytes git listed, which are what --index-info reads: a name that isn't UTF-8, decoded
  // and written back, would be another name, and could become the same as one beside it.
  const entries = gitBuffer(root, ['ls-files', '-z', '--stage']);
  if (!entries) throw new GitError("can't read the repository's index");
  const index = path.join(shadowGit(root).dir, `staged-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  try {
    // Every tree is written to goalposts' store; the staged blobs stay in the repository's and are
    // copied when a diff needs them.
    const at: GitOptions = { store: 'own', index };
    git(root, ['update-index', '-z', '--index-info'], { ...at, input: entries });
    const tree = git(root, ['write-tree', '--missing-ok'], at).trim();
    wroteObjects();
    completeTrees.add(`${root}\0${tree}`);
    return tree;
  } finally {
    rmSync(index, { force: true });
  }
}

// ---------------------------------------------------------------- diffs

import { GITLINK_MODE, isLinkMode, SYMLINK_MODE } from './types.js';
export { GITLINK_MODE, isLinkMode, SYMLINK_MODE };

export interface RawChange {
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T';
  path: string;
  oldPath?: string;
  /** Absent on the side where the path doesn't exist. */
  oldMode?: string;
  newMode?: string;
  oldId?: string;
  newId?: string;
}

const ABSENT_MODE = '000000';
const ABSENT_ID = /^0+$/;

/** Tree pairs whose changed blobs are all in goalposts' store. */
const blobsCopied = new Set<string>();

/**
 * Every changed path between two trees, with its modes and object ids on each side. In goalposts'
 * store, the changed blobs a commit side brings are copied there first: rename detection reads
 * them, and so do patches.
 */
export function diffRaw(root: string, a: string, b: string, store: Store = comparable(root, a, b)): RawChange[] {
  if (store === 'shared') return parseRaw(gitPaths(root, ['diff-tree', '-r', '-z', '-M', '--raw', '--no-abbrev', '--no-commit-id', a, b], { store }));
  const plain = parseRaw(gitPaths(root, ['diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-commit-id', a, b], { store }));
  importChangedBlobs(root, plain);
  blobsCopied.add(`${root}\0${a}\0${b}`);
  // A rename needs a deletion and an addition to pair.
  if (!plain.some((e) => e.status === 'A') || !plain.some((e) => e.status === 'D')) return plain;
  return parseRaw(gitPaths(root, ['diff-tree', '-r', '-z', '-M', '--raw', '--no-abbrev', '--no-commit-id', a, b], { store }));
}

function parseRaw(out: string): RawChange[] {
  const parts = out.split('\0');
  const result: RawChange[] = [];
  let i = 0;
  while (i < parts.length) {
    const meta = parts[i];
    if (!meta || !meta.startsWith(':')) {
      i++;
      continue;
    }
    const [oldMode, newMode, oldId, newId, code] = meta.slice(1).split(' ');
    const status = (code ?? 'M')[0] as RawChange['status'];
    const sides = {
      oldMode: oldMode === ABSENT_MODE ? undefined : oldMode,
      newMode: newMode === ABSENT_MODE ? undefined : newMode,
      oldId: !oldId || ABSENT_ID.test(oldId) ? undefined : oldId,
      newId: !newId || ABSENT_ID.test(newId) ? undefined : newId,
    };
    if (status === 'R' || status === 'C') {
      result.push({ status, path: parts[i + 2] ?? '', oldPath: parts[i + 1] ?? '', ...sides });
      i += 3;
    } else {
      result.push({ status, path: parts[i + 1] ?? '', ...sides });
      i += 2;
    }
  }
  return result;
}

/**
 * Patch options that ignore the repository's .gitattributes and diff config: `-diff` or `binary`
 * would print "Binary files differ" and hide every line, and a textconv or external diff driver
 * would run a command. Whether a file is binary is decided from its contents (readBlob).
 */
const PATCH = ['--text', '--no-textconv', '--no-ext-diff', '--no-color', '-U3'];

/** Unified diff between two trees, for exactly these paths (old and new on a rename), or all when paths is omitted. */
export function diffPatch(root: string, a: string, b: string, paths?: string[], store: Store = comparable(root, a, b)): string {
  if (store === 'own' && !blobsCopied.has(`${root}\0${a}\0${b}`)) diffRaw(root, a, b, store);
  return git(root, ['diff-tree', '-r', '-p', '-M', ...PATCH, a, b, ...(paths ? ['--', ...paths] : [])], { store });
}

/** Unified diff between two blob ids; read from goalposts' store when it holds either. */
export function diffBlobs(root: string, a: string, b: string): string {
  if (!ownHas(root, a) && !ownHas(root, b)) return git(root, ['diff', ...PATCH, a, b], { store: 'shared' });
  importObjects(root, [a, b]);
  return git(root, ['diff', ...PATCH, a, b], { store: 'own' });
}

export function blobId(root: string, tree: string, filePath: string): string | null {
  const id = treeId(root, tree);
  if (!id) return null;
  if (notArgument(filePath)) return treeEntry(root, id, filePath, storeFor(root, id)).entry?.blob ?? null;
  const out = git(root, ['rev-parse', '--verify', '--quiet', `${id}:${filePath}`], { store: storeFor(root, id), allowFail: true }).trim();
  return out || null;
}

/** A path's mode in a tree ('100644', '100755', '120000', '160000'), or null when it isn't there. */
export function entryMode(root: string, tree: string, filePath: string): string | null {
  const id = treeId(root, tree);
  if (!id) return null;
  return treeEntry(root, id, filePath, storeFor(root, id)).entry?.mode ?? null;
}

type TreeEntry = NonNullable<ReturnType<typeof parseLong>>;

/**
 * A path's `ls-tree -l` entry in a tree, and whether git could list it (status 0). A path whose
 * name isn't UTF-8 can't be named to git as text, since an argument goes out as UTF-8 (see
 * decodeLossless): it is found folder by folder in the tree's own listing instead.
 */
function treeEntry(root: string, id: string, filePath: string, store: Store): { status: number | null; stderr: string; entry: TreeEntry | null } {
  if (!notArgument(filePath)) {
    const r = runPaths(root, ['ls-tree', '-l', '-z', '--full-tree', id, '--', filePath], { store });
    return { ...r, entry: r.status === 0 ? parseLong(r.stdout.split('\0')[0] ?? '', filePath) : null };
  }
  const parts = filePath.split('/');
  let at = id;
  for (let i = 0; i < parts.length; i++) {
    const r = listFolder(root, store, at);
    if (r.status !== 0) return { ...r, entry: null };
    const e = r.entries.find((x) => x.path === parts[i]);
    if (!e) return { ...r, entry: null };
    // Sized later, by sizeOf, for this entry alone.
    if (i === parts.length - 1) return { ...r, entry: { ...e, path: filePath } };
    if (e.type !== 'tree') return { ...r, entry: null };
    at = e.blob;
  }
  return { status: 0, stderr: '', entry: null };
}

/** The longest path given to git as an argument: a command line has room for 32,767 characters on Windows. */
const MAX_ARG_PATH = 16_000;

/**
 * A path git can't be given as an argument: one that isn't UTF-8, since an argument goes out as
 * UTF-8 (see decodeLossless), or one longer than a command line holds, counting the backslash
 * Windows puts before each " and \ in it. It is found folder by folder.
 */
const notArgument = (p: string) => isLossy(p) || p.length + (p.match(/["\\]/g)?.length ?? 0) > MAX_ARG_PATH;

/**
 * A folder's entries by its tree id, unsized: a tree never changes, and a lookup folder by folder
 * lists the same folders again for each file near another (a tool's configs, both ends of a change).
 */
const folderListings = new Map<string, TreeEntry[]>();
function listFolder(root: string, store: Store, tree: string): { status: number | null; stderr: string; entries: TreeEntry[] } {
  const key = `${root}\0${store}\0${tree}`;
  const known = folderListings.get(key);
  if (known) return { status: 0, stderr: '', entries: known };
  const r = runPaths(root, ['ls-tree', '-z', tree], { store });
  if (r.status !== 0) return { status: r.status, stderr: r.stderr, entries: [] };
  const entries = r.stdout.split('\0').flatMap((l): TreeEntry[] => {
    const m = /^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/s.exec(l);
    return m ? [{ mode: m[1]!, type: m[2]!, blob: m[3]!, size: null, path: m[4]! }] : [];
  });
  if (folderListings.size >= 1024) folderListings.clear();
  folderListings.set(key, entries);
  return { status: 0, stderr: '', entries };
}

/**
 * The mode a snapshot records for a regular file: from its executable bit, unless git doesn't track
 * that bit here (core.filemode false, or Windows), where the mode it had is kept, and a new file's is 100644.
 */
export function worktreeMode(root: string, executable: boolean, was: string | null): string {
  const tracked = process.platform !== 'win32' && !shadowGit(root).settings.some((x) => /^core\.filemode=(?:false|no|off|0)$/i.test(x));
  if (!tracked) return was === '100755' ? '100755' : '100644';
  return executable ? '100755' : '100644';
}

/** Writes a file's contents, read by the caller, to goalposts' store as a snapshot would record it at rel. */
export function hashBytes(root: string, rel: string, bytes: Buffer): string {
  const id = git(root, ['hash-object', '-w', '--stdin', `--path=${rel}`], { store: 'own', input: bytes }).trim();
  wroteObjects();
  return id;
}

export const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface BlobRead {
  text: string | null;
  binary: boolean;
  /** The entry's mode, when known. A symlink's or submodule's text is never returned. */
  mode?: string;
}

/**
 * A blob's size, from git's listing when it gave one, else asked of each store: a listing in
 * goalposts' store says `BAD` for a blob only the repository's holds. Null when neither has it.
 */
function sizeOf(root: string, id: string, store: Store, listed?: number | null): number | null {
  return listed ?? blobSizes(root, [id], store).get(id) ?? null;
}

/** An object's bytes, from goalposts' store first when it has them. */
function catBlob(root: string, id: string, store: Store): Buffer | null {
  const buf = gitBuffer(root, ['cat-file', 'blob', id], { store });
  // A tree from a sparse checkout can point at blobs only the repository holds.
  return buf ?? (store === 'own' ? gitBuffer(root, ['cat-file', 'blob', id], { store: 'shared' }) : null);
}

/** Reads a blob by id. Binary (a NUL byte near the start) and oversized blobs have no text. */
export function readBlobId(root: string, id: string, store: Store = storeFor(root, id), size?: number): BlobRead {
  // Too large to read as text: not read at all.
  const known = sizeOf(root, id, store, size);
  if (known === null) return { text: null, binary: false };
  if (known > MAX_FILE_BYTES) return { text: null, binary: true };
  const buf = catBlob(root, id, store);
  return buf ? decodeBlob(buf) : { text: null, binary: false };
}

function decodeBlob(buf: Buffer): BlobRead {
  if (buf.length > MAX_FILE_BYTES) return { text: null, binary: true };
  if (buf.subarray(0, 8000).includes(0)) return { text: null, binary: true };
  return { text: buf.toString('utf8'), binary: false };
}

/**
 * An `ls-tree -l` line, if it is for filePath (any path when none is given). The size is null when
 * git gives none: `-` for a tree or a submodule, `BAD` for an object it can't read, which the read
 * that follows then reports.
 */
function parseLong(line: string, filePath?: string): { mode: string; type: string; blob: string; size: number | null; path: string } | null {
  const m = /^(\d+) (\w+) ([0-9a-f]+) +(\S+)\t(.*)$/s.exec(line);
  if (!m || (filePath !== undefined && m[5] !== filePath)) return null;
  return { mode: m[1]!, type: m[2]!, blob: m[3]!, size: /^\d+$/.test(m[4]!) ? Number(m[4]) : null, path: m[5]! };
}

/** The raw text of a symlink blob (its target) or a submodule's commit id. */
/** The longest link target a file system makes (PATH_MAX on Linux; macOS allows 1024 bytes). */
const MAX_LINK_BYTES = 4096;

/**
 * A link's target, or a submodule's commit. git stores a link's target as a blob of any size, which no
 * checkout can make into a link: one longer than any file system allows is named by its size, unread.
 */
export function readLink(root: string, mode: string, id: string, store: Store = storeFor(root, id), size?: number): string {
  if (mode === GITLINK_MODE) return id;
  const tooLong = (n: number) => `(a link target of ${n} bytes, longer than any file system allows)`;
  const known = sizeOf(root, id, store, size);
  if (known !== null && known > MAX_LINK_BYTES) return tooLong(known);
  const buf = catBlob(root, id, store);
  return buf && buf.length > MAX_LINK_BYTES ? tooLong(buf.length) : (buf?.toString('utf8') ?? '');
}

/**
 * A path as a tree spells it. Where the file system folds case, a program asking for
 * `.cursor/hooks.json` opens `.Cursor/Hooks.json`, which git only finds by that name: each part is
 * matched in any case, and a part two entries match is refused (null). Elsewhere, the path as given.
 */
export function spellingIn(root: string, tree: string, rel: string): string | null {
  if (!foldsCase(root)) return rel;
  let at = '';
  for (const part of rel.split('/')) {
    const want = foldCase(at ? `${at}/${part}` : part);
    const found = filesIn(root, tree, at).filter((p) => foldCase(p) === want);
    if (found.length > 1) return null;
    if (!found.length) return rel;
    at = found[0]!;
  }
  return at;
}

/** The paths of the files directly in a folder of a tree-ish ('' for its top), as git stores them. */
export function filesIn(root: string, tree: string, dir: string): string[] {
  const id = treeId(root, tree);
  if (!id) return [];
  const store = storeFor(root, id);
  if (dir && notArgument(dir)) {
    // Named by its own listing, as treeEntry finds it.
    const folder = treeEntry(root, id, dir, store).entry;
    if (folder?.type !== 'tree') return [];
    return gitPaths(root, ['ls-tree', '-z', '--name-only', folder.blob], { store, allowFail: true }).split('\0').filter(Boolean).map((n) => `${dir}/${n}`);
  }
  const listed = gitPaths(root, ['ls-tree', '-z', '--name-only', '--full-tree', id, ...(dir ? ['--', `${dir}/`] : [])], { store, allowFail: true });
  return listed.split('\0').filter(Boolean);
}

/**
 * The sizes of blobs, from one git call: what a change would hold in memory is known before any of
 * it is read. A blob neither store has is left out.
 */
export function blobSizes(root: string, ids: string[], store: Store): Map<string, number> {
  const out = new Map<string, number>();
  const want = [...new Set(ids)];
  if (!want.length) return out;
  const listed = git(root, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { store, input: `${want.join('\n')}\n`, allowFail: true });
  for (const line of listed.split('\n')) {
    const m = /^([0-9a-f]+) blob (\d+)$/.exec(line.trim());
    if (m) out.set(m[1]!, Number(m[2]));
  }
  // A tree from a sparse checkout can point at blobs only the repository holds.
  const missing = want.filter((id) => !out.has(id));
  if (store === 'own' && missing.length) for (const [id, size] of blobSizes(root, missing, 'shared')) out.set(id, size);
  return out;
}

/** A file in a tree-ish. Symlinks and submodules have no text: what they hold is not the file's contents. */
export function readBlob(root: string, tree: string, filePath: string): BlobRead {
  const id = treeId(root, tree);
  if (!id) return { text: null, binary: false };
  const store = storeFor(root, id);
  const e = treeEntry(root, id, filePath, store).entry;
  if (!e) return { text: null, binary: false };
  if (e.type !== 'blob' || isLinkMode(e.mode)) return { text: null, binary: false, mode: e.mode };
  // By its size first: a blob too large to be text isn't read.
  return { ...readBlobId(root, e.blob, store, e.size ?? undefined), mode: e.mode };
}

/**
 * A policy file in a tree-ish, such as goalposts.config.json. Like readBlob, except that a tree or a
 * listed blob git can't read is an error: read as no file, it would put the default rules in place
 * of the user's stricter ones.
 */
export function readPolicyBlob(root: string, tree: string, filePath: string): string | null {
  const id = treeId(root, tree);
  if (!id) throw new GitError(`can't read the rules from ${tree}`);
  const store = storeFor(root, id);
  const r = treeEntry(root, id, filePath, store);
  if (r.status !== 0) throw new GitError(`can't read the rules from ${shortId(id)}: ${r.stderr.trim() || `git exited with ${r.status}`}`);
  const e = r.entry;
  if (!e || e.type !== 'blob' || isLinkMode(e.mode)) return null;
  // Too large to be text: no text, as readBlobId would say, without reading it.
  const size = sizeOf(root, e.blob, store, e.size);
  if (size !== null && size > MAX_FILE_BYTES) return null;
  const buf = catBlob(root, e.blob, store);
  if (!buf) throw new GitError(`can't read ${filePath} (${shortId(e.blob)}) from ${shortId(id)}`);
  return decodeBlob(buf).text;
}

/**
 * A tree in goalposts' own store with only these paths of a tree-ish, under the same blob ids: what
 * a session reads its rules from. The repository's store is the agent's to prune, and a policy file
 * gone from it later must not read as no file at all.
 */
export function pinPaths(root: string, tree: string, paths: string[]): string {
  const id = treeId(root, tree);
  if (!id) throw new GitError(`can't read ${tree}`);
  const store = storeFor(root, id);
  const failed = (r: { status: number | null; stderr: string }) => new GitError(`can't read ${shortId(id)}: ${r.stderr.trim() || `git exited with ${r.status}`}`);
  // Named to git where it can take them, else found folder by folder (see notArgument).
  const named = paths.filter((p) => !notArgument(p));
  const found: TreeEntry[] = [];
  if (named.length) {
    const r = runPaths(root, ['ls-tree', '-l', '-z', '--full-tree', id, '--', ...named], { store });
    if (r.status !== 0) throw failed(r);
    for (const line of r.stdout.split('\0')) {
      const e = parseLong(line);
      if (e) found.push(e);
    }
  }
  for (const p of paths.filter(notArgument)) {
    const r = treeEntry(root, id, p, store);
    if (r.status !== 0) throw failed(r);
    if (r.entry) found.push(r.entry);
  }
  const entries: { mode: string; id: string; path: string }[] = [];
  for (const e of found) {
    if (e.type !== 'blob' || !paths.includes(e.path)) continue;
    // Only what readPolicyBlob would read: a link, or a blob too large to be text, reads as no
    // file there, as it does when left out, so it is neither read nor copied.
    if (isLinkMode(e.mode)) continue;
    const size = sizeOf(root, e.blob, store, e.size);
    if (size !== null && size > MAX_FILE_BYTES) continue;
    const bytes = catBlob(root, e.blob, store);
    if (!bytes) throw new GitError(`can't read ${e.path} (${shortId(e.blob)}) from ${shortId(id)}`);
    const copied = git(root, ['hash-object', '-w', '--stdin', '--no-filters'], { store: 'own', input: bytes }).trim();
    if (copied !== e.blob) throw new GitError(`copying ${e.path} gave ${shortId(copied)}, not ${shortId(e.blob)}`);
    entries.push({ mode: e.mode, id: e.blob, path: e.path });
  }
  const index = path.join(shadowGit(root).dir, `policy-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  try {
    const at: GitOptions = { store: 'own', index };
    if (entries.length) git(root, ['update-index', '-z', '--add', '--index-info'], { ...at, input: Buffer.concat(entries.flatMap((e) => [Buffer.from(`${e.mode} ${e.id} 0\t`), encodeLossless(e.path), Buffer.from([0])])) });
    const pinned = git(root, ['write-tree'], at).trim();
    wroteObjects();
    return pinned;
  } finally {
    rmSync(index, { force: true });
  }
}

// ---------------------------------------------------------------- history

/** The commit a revision names, or null when it names a tree or nothing. */
export function resolveCommit(root: string, rev: string): string | null {
  const out = git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { allowFail: true }).trim();
  if (out || !OBJECT_ID.test(rev)) return out || null;
  // A commit goalposts made for a working tree lives in its own store.
  return git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { store: 'shared', allowFail: true }).trim() || null;
}

/** The commit both revisions grew from, or null when either isn't a commit or history is missing. */
export function mergeBase(root: string, a: string, b: string): string | null {
  return mergeBases(root, a, b)[0] ?? null;
}

/** Every best common ancestor; more than one after criss-cross merges. */
export function mergeBases(root: string, a: string, b: string): string[] {
  const ca = resolveCommit(root, a);
  const cb = resolveCommit(root, b);
  if (!ca || !cb) return [];
  return git(root, ['merge-base', '--all', ca, cb], { store: 'shared', allowFail: true }).split('\n').map((l) => l.trim()).filter(Boolean);
}

export type MergeResult = { kind: 'clean'; tree: string } | { kind: 'conflict' } | { kind: 'unsupported' };

/**
 * The tree that merging head into base produces, without touching any ref, index or file
 * (`git merge-tree --write-tree`, git 2.38 and later). Runs in goalposts' git folder, so no merge
 * driver from the repository's config runs.
 */
export function mergeTree(root: string, base: string, head: string): MergeResult {
  const cb = resolveCommit(root, base);
  const ch = resolveCommit(root, head);
  if (!cb || !ch) throw new GitError(`can't merge ${cb ? head : base}: not a commit`);
  return mergeResult(root, run(root, ['merge-tree', '--write-tree', '--no-messages', cb, ch], { store: 'shared' }));
}

function mergeResult(root: string, r: ReturnType<typeof run>): MergeResult {
  wroteObjects();
  const tree = r.stdout.split('\n')[0]?.trim() ?? '';
  if (r.status === 0 && /^[0-9a-f]+$/.test(tree)) return { kind: 'clean', tree };
  if (r.status === 1) return { kind: 'conflict' };
  if (r.status === 129 || /usage: git merge-tree/.test(r.stderr)) return { kind: 'unsupported' };
  throw new GitError(`git merge-tree failed (in ${root}): ${r.stderr.trim()}`);
}

/** A commit object for a tree, with no parents, in goalposts' store only. */
function ownCommit(root: string, tree: string): string {
  const who = { GIT_AUTHOR_NAME: 'goalposts', GIT_AUTHOR_EMAIL: 'goalposts@localhost', GIT_COMMITTER_NAME: 'goalposts', GIT_COMMITTER_EMAIL: 'goalposts@localhost', GIT_AUTHOR_DATE: '1700000000 +0000', GIT_COMMITTER_DATE: '1700000000 +0000' };
  const id = git(root, ['commit-tree', '--no-gpg-sign', '-m', 'goalposts', tree], { env: who, store: 'own' }).trim();
  wroteObjects();
  return id;
}

/**
 * The three-way merge of two trees over a base tree, computed in goalposts' store alone (`git
 * merge-tree --merge-base`, git 2.40 and later). For a working tree snapshot, which must never be
 * read through the repository's store: the other trees, and the blobs that changed against the
 * base on either side, are copied in first.
 */
export function mergeOnto(root: string, base: string, ours: string, theirs: string): MergeResult {
  for (const t of [base, ours, theirs]) importTree(root, t);
  diffRaw(root, base, ours, 'own');
  diffRaw(root, base, theirs, 'own');
  const [cb, co, ct] = [base, ours, theirs].map((t) => ownCommit(root, t));
  const merged = mergeResult(root, run(root, ['merge-tree', '--write-tree', '--no-messages', `--merge-base=${cb}`, co!, ct!], { store: 'own' }));
  if (merged.kind === 'clean') completeTrees.add(`${root}\0${merged.tree}`);
  return merged;
}

export function headCommit(root: string): string | null {
  return git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFail: true }).trim() || null;
}

export function shortId(id: string): string {
  return id.slice(0, 8);
}
