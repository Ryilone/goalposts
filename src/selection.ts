import { headCommit, mergeBase, resolveTree, SESSION_SNAPSHOT, shortId, snapshotWorktree, stagedTree } from './git.js';
import { buildChangeSet } from './changeset.js';
import { latestSession, loadSession, type Session } from './store.js';
import type { ChangeSet } from './types.js';

export interface Selection {
  base?: string;
  head?: string;
  staged?: boolean;
  /** true = latest session, string = that session id */
  session?: boolean | string;
}

export interface Resolved {
  cs: ChangeSet;
  mode: 'worktree' | 'staged' | 'range' | 'session';
  session?: Session;
}

export class SelectionError extends Error {}

export function resolveSelection(root: string, sel: Selection): Resolved {
  if (sel.session) {
    const session = typeof sel.session === 'string' ? loadSession(root, sel.session) : latestSession(root);
    if (!session) throw new SelectionError(typeof sel.session === 'string' ? `no recorded session ${sel.session}` : 'no recorded agent session yet (install the agent hooks with `goalposts init --claude`, `--cursor` or `--codex`)');
    const head = snapshotWorktree(root, SESSION_SNAPSHOT);
    return {
      mode: 'session',
      session,
      cs: buildChangeSet({ root, baseTree: session.baseTree, headTree: head, baseLabel: `session start (${session.startedAt.slice(0, 16).replace('T', ' ')})`, headLabel: 'working tree' }),
    };
  }
  const headLabelFor = (rev: string) => {
    const sha = resolveTree(root, rev);
    return `${rev}`.length >= 40 ? shortId(rev) : `${rev} (${shortId(sha)})`;
  };
  if (sel.staged) {
    const base = resolveTree(root, 'HEAD');
    const commit = headCommit(root);
    return { mode: 'staged', cs: buildChangeSet({ root, baseTree: base, headTree: stagedTree(root), baseLabel: commit ? `HEAD (${shortId(commit)})` : 'empty repository', headLabel: 'staged changes' }) };
  }
  const baseRev = sel.base ?? 'HEAD';
  const givenTree = resolveTree(root, baseRev);
  let baseTree = givenTree;
  const commit = baseRev === 'HEAD' ? headCommit(root) : null;
  let baseLabel = baseRev === 'HEAD' ? (commit ? `HEAD (${shortId(commit)})` : 'empty repository') : headLabelFor(baseRev);
  // Like a pull request's "Files changed": compare with where the branches split, so work that
  // landed on the base branch afterwards doesn't read as removed here. The rules still come from
  // the base as given (policyTree): a branch could split off before a rule was tightened.
  if (sel.base) {
    const fork = mergeBase(root, sel.base, sel.head ?? 'HEAD');
    if (fork && resolveTree(root, fork) !== baseTree) {
      baseTree = resolveTree(root, fork);
      baseLabel = `${baseRev} (branched at ${shortId(fork)})`;
    }
  }
  if (sel.head) {
    return { mode: 'range', cs: buildChangeSet({ root, baseTree, policyTree: givenTree, headTree: resolveTree(root, sel.head), baseLabel, headLabel: headLabelFor(sel.head) }) };
  }
  return { mode: sel.base ? 'range' : 'worktree', cs: buildChangeSet({ root, baseTree, policyTree: givenTree, headTree: snapshotWorktree(root), baseLabel, headLabel: 'working tree' }) };
}
