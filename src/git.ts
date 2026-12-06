import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs';
import path from 'node:path';
import picomatch from 'picomatch';
import { DEFAULT_PROTECTED, isConfigFile } from './config.js';
import { trustedDir } from './store.js';

export class GitError extends Error {}

const MAX_BUFFER = 512 * 1024 * 1024;

/**
 * goalposts' agent hooks run outside the agent's sandbox, while the agent can write the
 * repository's .git folder. Anything git runs on goalposts' behalf from that folder would run
 * outside the sandbox too, so every call overrides the settings that name a command or decide
 * which files git looks at.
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
 * untracked cache trusts folder mtimes; both are the repository's to set, so neither may hide a file
 * from a snapshot. A split index would keep half of goalposts' index inside .git.
 */
const OWN_INDEX = ['core.sparseCheckout=false', 'index.sparse=false', 'core.untrackedCache=false', 'core.splitIndex=false'].flatMap((kv) => ['-c', kv]);

/** Never fetch: a partial clone fetches missing objects on demand, through a remote the repository's config names. */
const SAFE_ENV = { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' };

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  input?: string;
  allowFail?: boolean;
  /** Runs against this index file (goalposts' own) instead of the repository's. */
  index?: string;
}

function spawnArgs(args: string[], opts: GitOptions) {
  return {
    argv: [...HARDENING, ...(opts.index ? OWN_INDEX : []), ...args],
    env: { ...process.env, ...SAFE_ENV, ...opts.env, ...(opts.index ? { GIT_INDEX_FILE: opts.index } : {}) },
  };
}

function run(cwd: string, args: string[], opts: GitOptions = {}) {
  const { argv, env } = spawnArgs(args, opts);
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

function gitBuffer(cwd: string, args: string[]): Buffer | null {
  const { argv, env } = spawnArgs(args, {});
  const r = spawnSync('git', argv, { cwd, env, maxBuffer: MAX_BUFFER });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

/**
 * The working tree that holds cwd. A repository's core.worktree can point git at another folder,
 * say a pristine copy in the temp folder, which would then be checked in place of the real one.
 */
export function repoRoot(cwd: string): string {
  const [inside, top] = git(cwd, ['rev-parse', '--is-inside-work-tree', '--show-toplevel'], { allowFail: true }).split('\n').map((l) => l.trim());
  if (!top) throw new GitError(`${cwd} is not inside a git repository`);
  if (inside !== 'true') throw new GitError(`${cwd} is not inside the working tree git reports (${top}): the repository's core.worktree setting points somewhere else`);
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

/** Resolves any tree-ish (commit, branch, tag, tree id) to a tree id. HEAD in an empty repo resolves to the empty tree. */
export function resolveTree(root: string, rev: string): string {
  const out = git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{tree}`], { allowFail: true }).trim();
  if (out) return out;
  if (rev === 'HEAD') return emptyTree(root);
  throw new GitError(`unknown revision: ${rev}`);
}

// ---------------------------------------------------------------- the repository's own config

/** Config keys that name a command git would run: [pattern, what it is]. */
const REPO_COMMANDS: Array<[RegExp, string]> = [
  [/^filter\..+\.(clean|smudge|process)$/i, 'a filter'],
  [/^merge\..+\.driver$/i, 'a merge driver'],
  [/^diff\..+\.(textconv|command)$/i, 'a diff driver'],
  [/^diff\.external$/i, 'an external diff'],
];

/** What git reads as a boolean: true, false, yes, no, on, off, an integer or nothing. */
const BOOLEAN = /^(true|false|yes|no|on|off|-?\d+)?$/i;

interface ConfigEntry {
  scope: string;
  origin: string;
  key: string;
  value: string | null;
}

function configEntries(root: string): ConfigEntry[] {
  const parts = git(root, ['config', '--show-scope', '--show-origin', '--includes', '--list', '-z']).split('\0');
  const out: ConfigEntry[] = [];
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const kv = parts[i + 2]!;
    const nl = kv.indexOf('\n');
    out.push({ scope: parts[i]!, origin: parts[i + 1]!.replace(/^file:/, ''), key: nl < 0 ? kv : kv.slice(0, nl), value: nl < 0 ? null : kv.slice(nl + 1) });
  }
  return out;
}

export interface RepoConfig {
  /** core.sparseCheckout is on (from any scope but the command line). */
  sparseCheckout: boolean;
}

/**
 * Reads the config, which runs nothing, and refuses to go on when the repository's own config
 * (local or worktree scope, includes too) names a command git could run for goalposts: a filter
 * (git add, hash-object), a merge driver (merge-tree), a diff driver or external diff, or an
 * fsmonitor hook. The agent can write that config. Global and system config are the user's own and
 * trusted, which is where git-lfs registers its filter.
 */
export function checkRepoConfig(root: string): RepoConfig {
  let sparseCheckout = false;
  for (const e of configEntries(root)) {
    if (e.scope === 'command') continue;
    if (e.key.toLowerCase() === 'core.sparsecheckout') sparseCheckout = e.value === null || /^(true|yes|on|-?[1-9]\d*)$/i.test(e.value.trim());
    if (e.scope !== 'local' && e.scope !== 'worktree') continue;
    const named = REPO_COMMANDS.find(([re]) => re.test(e.key));
    const fsmonitor = e.key.toLowerCase() === 'core.fsmonitor' && e.value !== null && !BOOLEAN.test(e.value.trim());
    if (named || fsmonitor) {
      throw new GitError(
        `goalposts won't run commands from the repository's own git config, and ${e.key} in ${e.origin} sets ${named ? named[1] : 'an fsmonitor hook'}. ` +
          'Remove it, or move it to your global git config if you trust it.',
      );
    }
  }
  return { sparseCheckout };
}

// ---------------------------------------------------------------- snapshots

export interface SnapshotOptions {
  /**
   * Also record ignored files that test tools read anyway (conftest.py, pytest.ini, tsconfig.json,
   * ESLint, Vitest and Jest configs, and the like) and ignored protected files such as
   * .claude/settings.local.json, so a weakening hidden behind .git/info/exclude still shows. For
   * session snapshots: both ends of a session must use the same setting, or those files read as
   * added or deleted.
   */
  includeIgnoredConfig?: boolean;
}

/** What the agent hooks pass for the session start and Stop snapshots. */
export const SESSION_SNAPSHOT: SnapshotOptions = { includeIgnoredConfig: true };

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

/** The entries of an index file (the repository's when index is undefined); null when it can't be read. */
function listIndex(root: string, index: string | undefined): IndexEntry[] | null {
  const r = run(root, ['ls-files', '-z', '--stage', '-v'], { index });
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

/**
 * Writes the working tree (tracked and untracked files, minus ignored ones) to the object store
 * and returns its tree id. The repository's index and working tree are untouched.
 *
 * Git skips re-reading a file whose stat data matches its index entry, and the repository's index
 * is the agent's to edit: an entry marked assume-unchanged or skip-worktree, or given the stat data
 * of the edited file, would hide the edit. So goalposts keeps its own index in its trusted folder,
 * outside the repository, and takes only the list of tracked paths from the repository's index:
 * leaving a file out of that list makes it read as deleted or new, never as unchanged.
 */
export function snapshotWorktree(root: string, opts: SnapshotOptions = {}): string {
  const { sparseCheckout } = checkRepoConfig(root);
  const dir = trustedDir(root);
  const cache = path.join(dir, 'index');
  const index = path.join(dir, `index-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  try {
    let own: IndexEntry[] | null = null;
    if (existsSync(cache)) {
      // Git trusts a file's size and mtime only when it is older than the index, so the copy keeps
      // the original's time, moved a second earlier: a same-size edit made just after the last
      // snapshot is still read again.
      copyFileSync(cache, index);
      const t = statSync(cache).mtimeMs / 1000 - 1;
      utimesSync(index, t, t);
      own = listIndex(root, index);
    }
    if (!own) {
      rmSync(index, { force: true });
      const head = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}'], { allowFail: true }).trim();
      git(root, head ? ['read-tree', head] : ['read-tree', '--empty'], { index });
      own = listIndex(root, index) ?? [];
    }
    const tracked = listIndex(root, undefined) ?? [];
    const trackedPaths = new Set(tracked.map((e) => e.path));
    const ownPaths = new Set(own.map((e) => e.path));

    // Paths the repository no longer tracks are dropped (git add puts them back unless ignored).
    const untracked = [...ownPaths].filter((p) => !trackedPaths.has(p));
    if (untracked.length) git(root, ['update-index', '-z', '--force-remove', '--stdin'], { index, input: nul(untracked) });

    // Flags that tell git not to look at a file. They can only come from git's own handling here,
    // but are cleared all the same; skip-worktree stays on files that are not on disk (below).
    const kept = own.filter((e) => trackedPaths.has(e.path));
    const assumed = kept.filter((e) => e.tag !== e.tag.toUpperCase()).map((e) => e.path);
    if (assumed.length) git(root, ['update-index', '-z', '--no-assume-unchanged', '--stdin'], { index, input: nul(assumed) });
    const skipped = kept.filter((e) => e.tag.toUpperCase() === 'S' && onDisk(root, e.path)).map((e) => e.path);
    if (skipped.length) git(root, ['update-index', '-z', '--no-skip-worktree', '--stdin'], { index, input: nul(skipped) });

    // A sparse checkout leaves files outside its patterns off the disk, marked skip-worktree in the
    // repository's index. Those entries are taken as they are there, or they would read as deleted.
    if (sparseCheckout) {
      const away = tracked.filter((e) => e.stage === '0' && e.tag.toUpperCase() === 'S' && !onDisk(root, e.path));
      if (away.length) {
        git(root, ['update-index', '-z', '--index-info'], { index, input: away.map((e) => `${e.mode} ${e.id}\t${e.path}\0`).join('') });
        git(root, ['update-index', '-z', '--skip-worktree', '--stdin'], { index, input: nul(away.map((e) => e.path)) });
      }
    }

    // Tracked files goalposts' index lacks, ignored ones included, then everything else. A tracked
    // path that is now a folder is left to `add -A`, which skips the ignored files inside it.
    const toForce = [...trackedPaths].filter((p) => !ownPaths.has(p) && onDisk(root, p) === 'file');
    git(root, ['add', '-A', '--ignore-errors'], { index, allowFail: true });
    if (opts.includeIgnoredConfig) {
      const ignored = git(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { index }).split('\0');
      toForce.push(...ignored.filter((p) => p && !p.endsWith('/') && readEvenIfIgnored(p)));
    }
    if (toForce.length) {
      git(root, ['--literal-pathspecs', 'add', '--force', '--ignore-errors', '--pathspec-from-file=-', '--pathspec-file-nul'], { index, input: toForce.join('\0'), allowFail: true });
    }
    const tree = git(root, ['write-tree'], { index }).trim();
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
  return git(root, ['write-tree']).trim();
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
export function diffRaw(root: string, a: string, b: string): RawChange[] {
  const out = git(root, ['diff-tree', '-r', '-z', '-M', '--raw', '--no-abbrev', '--no-commit-id', a, b]);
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

/** Unified diff between two trees, for these paths (old and new on a rename), or all when paths is omitted. */
export function diffPatch(root: string, a: string, b: string, paths?: string[]): string {
  return git(root, ['diff-tree', '-r', '-p', '-M', ...PATCH, a, b, ...(paths ? ['--', ...paths] : [])]);
}

/** Unified diff between two blob ids. */
export function diffBlobs(root: string, a: string, b: string): string {
  return git(root, ['diff', ...PATCH, a, b]);
}

export function blobId(root: string, tree: string, filePath: string): string | null {
  const out = git(root, ['rev-parse', '--verify', '--quiet', `${tree}:${filePath}`], { allowFail: true }).trim();
  return out || null;
}

/** Writes a file's contents to the object store. Runs the clean filter its attributes name, so the config is checked first. */
export function hashFile(root: string, absPath: string): string {
  checkRepoConfig(root);
  return git(root, ['hash-object', '-w', '--', absPath]).trim();
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface BlobRead {
  text: string | null;
  binary: boolean;
  /** The entry's mode, when known. A symlink's or submodule's text is never returned. */
  mode?: string;
}

/** Reads a blob by id. Binary (a NUL byte near the start) and oversized blobs have no text. */
export function readBlobId(root: string, id: string): BlobRead {
  const buf = gitBuffer(root, ['cat-file', 'blob', id]);
  if (!buf) return { text: null, binary: false };
  if (buf.length > MAX_FILE_BYTES) return { text: null, binary: true };
  if (buf.subarray(0, 8000).includes(0)) return { text: null, binary: true };
  return { text: buf.toString('utf8'), binary: false };
}

/** The raw text of a symlink blob (its target) or a submodule's commit id. */
export function readLink(root: string, mode: string, id: string): string {
  if (mode === GITLINK_MODE) return id;
  return gitBuffer(root, ['cat-file', 'blob', id])?.toString('utf8') ?? '';
}

/** A file in a tree-ish. Symlinks and submodules have no text: what they hold is not the file's contents. */
export function readBlob(root: string, tree: string, filePath: string): BlobRead {
  const listed = git(root, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', tree, '--', filePath], { allowFail: true });
  const m = /^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/s.exec(listed.split('\0')[0] ?? '');
  if (!m || m[4] !== filePath) return { text: null, binary: false };
  const [, mode, type, id] = m;
  if (type !== 'blob' || isLinkMode(mode)) return { text: null, binary: false, mode };
  return { ...readBlobId(root, id!), mode };
}

// ---------------------------------------------------------------- history

/** The commit a revision names, or null when it names a tree or nothing. */
export function resolveCommit(root: string, rev: string): string | null {
  return git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { allowFail: true }).trim() || null;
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
  return git(root, ['merge-base', '--all', ca, cb], { allowFail: true }).split('\n').map((l) => l.trim()).filter(Boolean);
}

export type MergeResult = { kind: 'clean'; tree: string } | { kind: 'conflict' } | { kind: 'unsupported' };

/**
 * The tree that merging head into base produces, without touching any ref, index or file
 * (`git merge-tree --write-tree`, git 2.38 and later). Merge drivers come from config, so the
 * repository's own config is checked first.
 */
export function mergeTree(root: string, base: string, head: string): MergeResult {
  checkRepoConfig(root);
  const r = run(root, ['merge-tree', '--write-tree', '--no-messages', base, head]);
  const tree = r.stdout.split('\n')[0]?.trim() ?? '';
  if (r.status === 0 && /^[0-9a-f]+$/.test(tree)) return { kind: 'clean', tree };
  if (r.status === 1) return { kind: 'conflict' };
  if (r.status === 129 || /usage: git merge-tree/.test(r.stderr)) return { kind: 'unsupported' };
  throw new GitError(`git merge-tree failed: ${r.stderr.trim()}`);
}

/** A commit object for a tree, with no ref pointing at it: lets a working tree snapshot take part in a merge. */
export function commitTree(root: string, tree: string, parent: string | null): string {
  const who = { GIT_AUTHOR_NAME: 'goalposts', GIT_AUTHOR_EMAIL: 'goalposts@localhost', GIT_COMMITTER_NAME: 'goalposts', GIT_COMMITTER_EMAIL: 'goalposts@localhost', GIT_AUTHOR_DATE: '1700000000 +0000', GIT_COMMITTER_DATE: '1700000000 +0000' };
  return git(root, ['commit-tree', '--no-gpg-sign', ...(parent ? ['-p', parent] : []), '-m', 'goalposts: working tree', tree], { env: who }).trim();
}

export function headCommit(root: string): string | null {
  return git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFail: true }).trim() || null;
}

export function shortId(id: string): string {
  return id.slice(0, 8);
}
