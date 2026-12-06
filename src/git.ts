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

export interface NameStatus {
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T';
  path: string;
  oldPath?: string;
}

export function diffNameStatus(root: string, a: string, b: string): NameStatus[] {
  const out = git(root, ['diff-tree', '-r', '-z', '-M', '--name-status', '--no-commit-id', a, b]);
  const parts = out.split('\0');
  const result: NameStatus[] = [];
  let i = 0;
  while (i < parts.length) {
    const code = parts[i];
    if (!code) {
      i++;
      continue;
    }
    const letter = code[0] as NameStatus['status'];
    if (letter === 'R' || letter === 'C') {
      const oldPath = parts[i + 1] ?? '';
      const newPath = parts[i + 2] ?? '';
      result.push({ status: letter, path: newPath, oldPath });
      i += 3;
    } else {
      result.push({ status: letter, path: parts[i + 1] ?? '' });
      i += 2;
    }
  }
  return result;
}

/** Unified diff for one path (and its old path on a rename) between two trees. */
export function diffPatch(root: string, a: string, b: string, paths: string[]): string {
  return git(root, ['diff-tree', '-r', '-p', '-M', '--no-color', '--no-ext-diff', '-U3', a, b, '--', ...paths]);
}

/** Unified diff between two blob ids. */
export function diffBlobs(root: string, a: string, b: string): string {
  return git(root, ['diff', '--no-color', '--no-ext-diff', '-U3', a, b]);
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
}

export function readBlob(root: string, tree: string, filePath: string): BlobRead {
  const r = spawnSync('git', ['cat-file', 'blob', `${tree}:${filePath}`], { cwd: root, maxBuffer: MAX_BUFFER });
  if (r.status !== 0 || !r.stdout) return { text: null, binary: false };
  const buf = r.stdout as Buffer;
  if (buf.length > MAX_FILE_BYTES) return { text: null, binary: true };
  const probe = buf.subarray(0, 8000);
  if (probe.includes(0)) return { text: null, binary: true };
  return { text: buf.toString('utf8'), binary: false };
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
