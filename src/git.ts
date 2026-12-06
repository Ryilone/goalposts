import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import path from 'node:path';

export class GitError extends Error {}

const MAX_BUFFER = 512 * 1024 * 1024;

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  input?: string;
  allowFail?: boolean;
}

export function git(cwd: string, args: string[], opts: GitOptions = {}): string {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    env: { ...process.env, ...opts.env },
    input: opts.input,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
  });
  if (r.error) throw new GitError(`could not run git: ${r.error.message}`);
  if (r.status !== 0 && !opts.allowFail) {
    throw new GitError(`git ${args.join(' ')} failed: ${(r.stderr || '').trim()}`);
  }
  return r.stdout ?? '';
}

function gitBuffer(cwd: string, args: string[]): Buffer | null {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, maxBuffer: MAX_BUFFER });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

export function repoRoot(cwd: string): string {
  const out = git(cwd, ['rev-parse', '--show-toplevel'], { allowFail: true }).trim();
  if (!out) throw new GitError(`${cwd} is not inside a git repository`);
  return out;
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

/**
 * Writes the working tree (tracked and untracked files, minus ignored ones) to the object store
 * and returns its tree id. Uses a throwaway index so the real index and working tree are untouched.
 */
export function snapshotWorktree(root: string): string {
  const dir = path.join(gitDir(root), 'goalposts');
  mkdirSync(dir, { recursive: true });
  const tmpIndex = path.join(dir, `index-${process.pid}-${Date.now()}`);
  const realIndex = path.join(gitDir(root), 'index');
  try {
    // Starting from a copy of the real index lets git skip re-hashing unchanged files. Git trusts a
    // file's size and mtime only when it is older than the index, so the copy keeps the original's
    // time, moved a second earlier: a same-size edit made just after a commit is still re-read.
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, tmpIndex);
      const t = statSync(realIndex).mtimeMs / 1000 - 1;
      utimesSync(tmpIndex, t, t);
    }
    const env = { GIT_INDEX_FILE: tmpIndex };
    git(root, ['add', '-A', '--ignore-errors'], { env, allowFail: true });
    return git(root, ['write-tree'], { env }).trim();
  } finally {
    rmSync(tmpIndex, { force: true });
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

export function hashFile(root: string, absPath: string): string {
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

/** The commit both revisions grew from, or null when either isn't a commit or history is missing. */
export function mergeBase(root: string, a: string, b: string): string | null {
  const commit = (rev: string) => git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { allowFail: true }).trim() || null;
  const ca = commit(a);
  const cb = commit(b);
  if (!ca || !cb) return null;
  return git(root, ['merge-base', ca, cb], { allowFail: true }).trim() || null;
}

export function headCommit(root: string): string | null {
  return git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFail: true }).trim() || null;
}

export function shortId(id: string): string {
  return id.slice(0, 8);
}
