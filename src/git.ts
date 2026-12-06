import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs';
import path from 'node:path';
import picomatch from 'picomatch';
import { DEFAULT_PROTECTED, isConfigFile } from './config.js';
import { canonicalPath, trustedDir } from './store.js';

export class GitError extends Error {}

/**
 * The repository is set up so that git would check another folder than the one it is in: a
 * core.worktree that points elsewhere. Not "outside a repository": a caller that skips folders
 * without git must stop here instead, or the check is skipped exactly when it was steered away.
 */
export class UntrustedRepoError extends GitError {}

const MAX_BUFFER = 512 * 1024 * 1024;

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
  input?: string;
  allowFail?: boolean;
  /** Runs against this index file (goalposts' own) instead of the repository's. */
  index?: string;
  /** Runs in goalposts' git folder, with these objects; without it, in the repository's. */
  store?: Store;
}

function spawnArgs(cwd: string, args: string[], opts: GitOptions) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...SAFE_ENV };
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
  const r = spawnSync('git', argv, { cwd, env, input: opts.input, encoding: 'utf8', maxBuffer: MAX_BUFFER });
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

function gitBuffer(cwd: string, args: string[], opts: GitOptions = {}): Buffer | null {
  const { argv, env } = spawnArgs(cwd, args, opts);
  const r = spawnSync('git', argv, { cwd, env, maxBuffer: MAX_BUFFER });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

/** The nearest folder at or above dir that holds a .git folder or file: where git found the repository. */
function repositoryFolder(dir: string): string | null {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return null;
  }
}

/**
 * The working tree that holds cwd. A repository's core.worktree can point git at another folder,
 * say a pristine copy in the temp folder or the folder above, which would then be checked in place
 * of the real one; that is refused with an UntrustedRepoError.
 */
export function repoRoot(cwd: string): string {
  const [inside, top] = git(cwd, ['rev-parse', '--is-inside-work-tree', '--show-toplevel'], { allowFail: true }).split('\n').map((l) => l.trim());
  if (!top) throw new GitError(`${cwd} is not inside a git repository`);
  const holder = repositoryFolder(cwd);
  if (inside !== 'true' || (holder !== null && canonicalPath(holder) !== canonicalPath(top))) {
    throw new UntrustedRepoError(
      `The git repository at ${holder ?? cwd} sets its working tree to ${top} (core.worktree), so git would check that folder instead of this one. ` +
        "goalposts won't check another folder in its place. Remove core.worktree from the repository's config.",
    );
  }
  return top;
}

export function gitDir(root: string): string {
  return git(root, ['rev-parse', '--absolute-git-dir']).trim();
}

let emptyTreeCache: string | undefined;
export function emptyTree(root: string): string {
  if (!emptyTreeCache) emptyTreeCache = git(root, ['hash-object', '-t', 'tree', '--stdin'], { input: '' }).trim();
  return emptyTreeCache;
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Resolves any tree-ish (commit, branch, tag, tree id) to a tree id. HEAD in an empty repo resolves to the empty tree. */
export function resolveTree(root: string, rev: string): string {
  const out = git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{tree}`], { allowFail: true }).trim();
  if (out) return out;
  // An id goalposts wrote to its own store, such as a snapshot.
  if (OBJECT_ID.test(rev)) {
    const own = git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{tree}`], { store: 'shared', allowFail: true }).trim();
    if (own) return own;
  }
  if (rev === 'HEAD') return emptyTree(root);
  throw new GitError(`unknown revision: ${rev}`);
}

// ---------------------------------------------------------------- goalposts' own git folder

interface ConfigEntry {
  scope: string;
  key: string;
  value: string | null;
}

/** The repository's config, read as data: reading config runs nothing. */
function configEntries(root: string): ConfigEntry[] {
  const parts = git(root, ['config', '--show-scope', '--includes', '--list', '-z']).split('\0');
  const out: ConfigEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const kv = parts[i + 1]!;
    const nl = kv.indexOf('\n');
    out.push({ scope: parts[i]!, key: (nl < 0 ? kv : kv.slice(0, nl)).toLowerCase(), value: nl < 0 ? null : kv.slice(nl + 1) });
  }
  return out;
}

const BOOLEAN = /^(true|false|yes|no|on|off|0|1)$/i;
const isTrue = (v: string | null) => v === null || /^(true|yes|on|-?[1-9]\d*)$/i.test(v.trim());

/**
 * Settings from the repository's own config that change what a file hashes to, so a snapshot
 * matches what git itself would record: line endings, symlinks, the executable bit, case and
 * Unicode folding. Only these, and only well-formed values; none can name a command.
 */
const FAITHFUL: Record<string, RegExp> = {
  'core.autocrlf': /^(true|false|input)$/i,
  'core.eol': /^(lf|crlf|native)$/i,
  'core.symlinks': BOOLEAN,
  'core.filemode': BOOLEAN,
  'core.ignorecase': BOOLEAN,
  'core.precomposeunicode': BOOLEAN,
};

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
 * the command. Global and system config apply as usual, so git-lfs still works.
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
    const env: NodeJS.ProcessEnv = { ...process.env, ...SAFE_ENV };
    for (const k of REDIRECTS) delete env[k];
    const args = [...HARDENING, 'init', '--bare', '--quiet', '--template=', ...(format && format !== 'sha1' ? [`--object-format=${format}`] : []), dir];
    const r = spawnSync('git', args, { env, encoding: 'utf8' });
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
  let sparse = false;
  for (const e of configEntries(root)) {
    if (e.scope === 'command') continue;
    if (e.key === 'core.sparsecheckout') sparse = isTrue(e.value);
    // Global and system config are read in goalposts' folder too.
    if (e.scope !== 'local' && e.scope !== 'worktree') continue;
    const valid = FAITHFUL[e.key];
    const value = e.value === null ? 'true' : e.value.trim();
    if (valid?.test(value)) settings.set(e.key, value);
  }
  s.settings = [...settings].flatMap(([k, v]) => ['-c', `${k}=${v}`]);
  s.sparseCheckout = sparse;
  const from = git(root, ['rev-parse', ...COPIED.flatMap((p) => ['--git-path', p])]).split('\n').map((l) => l.trim());
  COPIED.forEach((name, i) => {
    const to = path.join(s.dir, name);
    try {
      mkdirSync(path.dirname(to), { recursive: true });
      copyFileSync(path.resolve(root, from[i]!), to);
    } catch {
      rmSync(to, { force: true });
    }
  });
}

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
}

/** What the agent hooks pass for the session start and Stop snapshots. */
export const SESSION_SNAPSHOT: SnapshotOptions = { session: true };

const isProtectedByDefault = picomatch(DEFAULT_PROTECTED, { dot: true });

/** Ignored files a test, lint or type-check tool reads anyway. */
export function readEvenIfIgnored(p: string): boolean {
  return /(^|\/)conftest\.py$/.test(p) || isConfigFile(p) || isProtectedByDefault(p);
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
  const r = run(root, ['ls-files', '-z', '--stage', '-v'], opts);
  if (r.status !== 0) return null;
  const out: IndexEntry[] = [];
  for (const rec of r.stdout.split('\0')) {
    const m = /^(\S) (\d+) ([0-9a-f]+) (\d)\t(.*)$/s.exec(rec);
    if (m) out.push({ tag: m[1]!, mode: m[2]!, id: m[3]!, stage: m[4]!, path: m[5]! });
  }
  return out;
}

/** 'file' for anything but a folder (symlinks included), 'dir', or null when nothing is there. */
const onDisk = (root: string, p: string): 'file' | 'dir' | null => {
  try {
    return lstatSync(path.join(root, p)).isDirectory() ? 'dir' : 'file';
  } catch {
    return null;
  }
};

const nul = (paths: string[]) => paths.map((p) => `${p}\0`).join('');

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
    if (untracked.length) git(root, ['update-index', '-z', '--force-remove', '--stdin'], { ...at, input: nul(untracked) });

    // Flags that tell git not to look at a file are cleared, whatever set them.
    const kept = own.filter((e) => trackedPaths.has(e.path));
    const assumed = kept.filter((e) => e.tag !== e.tag.toUpperCase()).map((e) => e.path);
    if (assumed.length) git(root, ['update-index', '-z', '--no-assume-unchanged', '--stdin'], { ...at, input: nul(assumed) });
    const skipped = kept.filter((e) => e.tag.toUpperCase() === 'S').map((e) => e.path);
    if (skipped.length) git(root, ['update-index', '-z', '--no-skip-worktree', '--stdin'], { ...at, input: nul(skipped) });

    // A sparse checkout leaves files outside its patterns off the disk, marked skip-worktree in the
    // repository's index. Outside a session those entries are taken from there, or they would read
    // as deleted from HEAD; the repository's index is the agent's to edit, so a session leaves them out.
    const away = !opts.session && s.sparseCheckout ? tracked.filter((e) => e.stage === '0' && e.tag.toUpperCase() === 'S' && !onDisk(root, e.path)) : [];
    if (away.length) {
      git(root, ['update-index', '-z', '--index-info'], { ...at, input: away.map((e) => `${e.mode} ${e.id}\t${e.path}\0`).join('') });
      git(root, ['update-index', '-z', '--skip-worktree', '--stdin'], { ...at, input: nul(away.map((e) => e.path)) });
    }

    // Tracked files goalposts' index lacks, ignored ones included, then everything else. A tracked
    // path that is now a folder is left to `add -A`, which skips the ignored files inside it.
    const toForce = [...trackedPaths].filter((p) => !ownPaths.has(p) && onDisk(root, p) === 'file');
    git(root, ['add', '-A', '--ignore-errors'], { ...at, allowFail: true });
    if (opts.session) {
      // Every ignored file, not ignored folders as one entry: .claude/ may be ignored as a whole.
      const ignored = git(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', '.', ...NOT_SEARCHED], { ...at, env: { GIT_LITERAL_PATHSPECS: '0' } }).split('\0');
      toForce.push(...ignored.filter((p) => p && readEvenIfIgnored(p)));
    }
    if (toForce.length) {
      git(root, ['add', '--force', '--ignore-errors', '--pathspec-from-file=-', '--pathspec-file-nul'], { ...at, input: toForce.join('\0'), allowFail: true });
    }
    // Entries taken from a sparse checkout point at objects only the repository's store holds.
    const tree = git(root, ['write-tree', ...(away.length ? ['--missing-ok'] : [])], at).trim();
    wroteObjects();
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
export function stagedTree(root: string): string {
  const entries = listIndex(root, {});
  if (!entries) throw new GitError("can't read the repository's index");
  const index = path.join(shadowGit(root).dir, `staged-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  try {
    const at: GitOptions = { store: 'shared', index };
    git(root, ['update-index', '-z', '--index-info'], { ...at, input: entries.map((e) => `${e.mode} ${e.id} ${e.stage}\t${e.path}\0`).join('') });
    const tree = git(root, ['write-tree'], at).trim();
    wroteObjects();
    return tree;
  } finally {
    rmSync(index, { force: true });
  }
}

// ---------------------------------------------------------------- diffs

export const SYMLINK_MODE = '120000';
export const GITLINK_MODE = '160000';

/** A symlink or a submodule: the blob (or commit) is not the contents of a file. */
export function isLinkMode(mode: string | undefined): boolean {
  return mode === SYMLINK_MODE || mode === GITLINK_MODE;
}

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

/** Every changed path between two trees, with its modes and object ids on each side. */
export function diffRaw(root: string, a: string, b: string, store: Store = storeFor(root, a, b)): RawChange[] {
  const out = git(root, ['diff-tree', '-r', '-z', '-M', '--raw', '--no-abbrev', '--no-commit-id', a, b], { store });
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
export function diffPatch(root: string, a: string, b: string, paths?: string[], store: Store = storeFor(root, a, b)): string {
  return git(root, ['diff-tree', '-r', '-p', '-M', ...PATCH, a, b, ...(paths ? ['--', ...paths] : [])], { store });
}

/** Unified diff between two blob ids. */
export function diffBlobs(root: string, a: string, b: string): string {
  return git(root, ['diff', ...PATCH, a, b], { store: storeFor(root, a, b) });
}

export function blobId(root: string, tree: string, filePath: string): string | null {
  const id = treeId(root, tree);
  if (!id) return null;
  const out = git(root, ['rev-parse', '--verify', '--quiet', `${id}:${filePath}`], { store: storeFor(root, id), allowFail: true }).trim();
  return out || null;
}

/** Writes a file's contents to goalposts' store, as a snapshot would record it. */
export function hashFile(root: string, absPath: string): string {
  const id = git(root, ['hash-object', '-w', '--', absPath], { store: 'own' }).trim();
  wroteObjects();
  return id;
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface BlobRead {
  text: string | null;
  binary: boolean;
  /** The entry's mode, when known. A symlink's or submodule's text is never returned. */
  mode?: string;
}

/** An object's bytes, from goalposts' store first when it has them. */
function catBlob(root: string, id: string, store: Store): Buffer | null {
  const buf = gitBuffer(root, ['cat-file', 'blob', id], { store });
  // A tree from a sparse checkout can point at blobs only the repository holds.
  return buf ?? (store === 'own' ? gitBuffer(root, ['cat-file', 'blob', id], { store: 'shared' }) : null);
}

/** Reads a blob by id. Binary (a NUL byte near the start) and oversized blobs have no text. */
export function readBlobId(root: string, id: string, store: Store = storeFor(root, id)): BlobRead {
  const buf = catBlob(root, id, store);
  if (!buf) return { text: null, binary: false };
  if (buf.length > MAX_FILE_BYTES) return { text: null, binary: true };
  if (buf.subarray(0, 8000).includes(0)) return { text: null, binary: true };
  return { text: buf.toString('utf8'), binary: false };
}

/** The raw text of a symlink blob (its target) or a submodule's commit id. */
export function readLink(root: string, mode: string, id: string, store: Store = storeFor(root, id)): string {
  if (mode === GITLINK_MODE) return id;
  return catBlob(root, id, store)?.toString('utf8') ?? '';
}

/** A file in a tree-ish. Symlinks and submodules have no text: what they hold is not the file's contents. */
export function readBlob(root: string, tree: string, filePath: string): BlobRead {
  const id = treeId(root, tree);
  if (!id) return { text: null, binary: false };
  const store = storeFor(root, id);
  const listed = git(root, ['ls-tree', '-z', '--full-tree', id, '--', filePath], { store, allowFail: true });
  const m = /^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/s.exec(listed.split('\0')[0] ?? '');
  if (!m || m[4] !== filePath) return { text: null, binary: false };
  const [, mode, type, blob] = m;
  if (type !== 'blob' || isLinkMode(mode)) return { text: null, binary: false, mode };
  return { ...readBlobId(root, blob!, store), mode };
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
  const r = run(root, ['merge-tree', '--write-tree', '--no-messages', cb, ch], { store: 'shared' });
  wroteObjects();
  const tree = r.stdout.split('\n')[0]?.trim() ?? '';
  if (r.status === 0 && /^[0-9a-f]+$/.test(tree)) return { kind: 'clean', tree };
  if (r.status === 1) return { kind: 'conflict' };
  if (r.status === 129 || /usage: git merge-tree/.test(r.stderr)) return { kind: 'unsupported' };
  throw new GitError(`git merge-tree failed: ${r.stderr.trim()}`);
}

/** A commit object for a tree, in goalposts' store with no ref pointing at it: lets a working tree snapshot take part in a merge. */
export function commitTree(root: string, tree: string, parent: string | null): string {
  const who = { GIT_AUTHOR_NAME: 'goalposts', GIT_AUTHOR_EMAIL: 'goalposts@localhost', GIT_COMMITTER_NAME: 'goalposts', GIT_COMMITTER_EMAIL: 'goalposts@localhost', GIT_AUTHOR_DATE: '1700000000 +0000', GIT_COMMITTER_DATE: '1700000000 +0000' };
  const id = git(root, ['commit-tree', '--no-gpg-sign', ...(parent ? ['-p', parent] : []), '-m', 'goalposts: working tree', tree], { env: who, store: 'shared' }).trim();
  wroteObjects();
  return id;
}

export function headCommit(root: string): string | null {
  return git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFail: true }).trim() || null;
}

export function shortId(id: string): string {
  return id.slice(0, 8);
}
