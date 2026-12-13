import { GitError, headCommit, mergeBase, mergeBases, mergeOnto, mergeTree, resolveCommit, resolveTree, SESSION_SNAPSHOT, shortId, snapshotWorktree, stagedTree } from './git.js';
import { buildChangeSet } from './changeset.js';
import { pinPolicy } from './hooks/session.js';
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
  /** For the user, about how the change was checked. */
  notes?: string[];
}

export class SelectionError extends Error {}

export function resolveSelection(root: string, sel: Selection): Resolved {
  if (sel.session) {
    const found = typeof sel.session === 'string' ? loadSession(root, sel.session) : latestSession(root);
    if (!found) throw new SelectionError(typeof sel.session === 'string' ? `no recorded session ${sel.session}` : 'no recorded agent session yet (install the agent hooks with `goalposts init --claude`, `--cursor` or `--codex`)');
    // A record from before policy pins is checked with the last commit's rules, never those in the
    // start's snapshot. Not kept: this run doesn't know the folder Cursor opened, whose hooks file
    // the session's next hook pins with the rest (pinLater).
    const session = found.policyTree ? found : { ...found, policyTree: pinPolicy(root, resolveTree(root, 'HEAD')) };
    const notes = found.policyTree ? [] : ['this session started under an older goalposts, which kept no copy of its rules, so they are read from the last commit. Rules committed during the session count.'];
    const head = snapshotWorktree(root, { ...SESSION_SNAPSHOT, baseline: session.baseTree });
    return {
      mode: 'session',
      session,
      notes,
      cs: buildChangeSet({ root, baseTree: session.baseTree, headTree: head, policyTree: session.policyTree ?? resolveTree(root, 'HEAD'), baseLabel: `session start (${session.startedAt.slice(0, 16).replace('T', ' ')})`, headLabel: 'working tree' }),
    };
  }
  const labelFor = (rev: string) => {
    const sha = resolveTree(root, rev);
    return `${rev}`.length >= 40 ? shortId(rev) : `${rev} (${shortId(sha)})`;
  };
  if (sel.staged) {
    const base = resolveTree(root, 'HEAD');
    const commit = headCommit(root);
    return { mode: 'staged', cs: buildChangeSet({ root, baseTree: base, headTree: stagedTree(root), baseLabel: commit ? `HEAD (${shortId(commit)})` : 'empty repository', headLabel: 'staged changes' }) };
  }
  if (!sel.base) {
    const baseTree = resolveTree(root, 'HEAD');
    const commit = headCommit(root);
    const baseLabel = commit ? `HEAD (${shortId(commit)})` : 'empty repository';
    if (sel.head) return { mode: 'range', cs: buildChangeSet({ root, baseTree, headTree: resolveTree(root, sel.head), baseLabel, headLabel: labelFor(sel.head) }) };
    return { mode: 'worktree', cs: buildChangeSet({ root, baseTree, headTree: snapshotWorktree(root), baseLabel, headLabel: 'working tree' }) };
  }

  // Against a base: what merging the change would do to the base. The rules always come from the
  // base as given (policyTree), since a branch could split off before a rule was tightened.
  const givenTree = resolveTree(root, sel.base);
  const headTree = sel.head ? resolveTree(root, sel.head) : snapshotWorktree(root);
  const headName = sel.head ? labelFor(sel.head) : 'working tree';
  const target = againstBase(root, sel.base, sel.head, headTree);
  return {
    mode: 'range',
    cs: buildChangeSet({
      root,
      baseTree: target.baseTree ?? givenTree,
      headTree: target.headTree ?? headTree,
      policyTree: givenTree,
      baseLabel: target.baseLabel ?? labelFor(sel.base),
      headLabel: target.merged ? `${headName} merged into ${sel.base}` : headName,
    }),
  };
}

interface Target {
  baseTree?: string;
  headTree?: string;
  baseLabel?: string;
  merged?: boolean;
}

/**
 * Which two trees to compare for a change against a base. Like a pull request's merge: the base as
 * given against what merging the change into it produces, so work that landed on the base after
 * the branch split doesn't read as removed, and history can't hide a removal. Comparing with the
 * merge base instead misses one: a branch that merges in, with `-s ours`, a commit the base also
 * merged, drops that commit's files, while the merge base it then shares with the base already
 * lacks them; merging the branch deletes them from the base.
 */
function againstBase(root: string, base: string, head: string | undefined, headTree: string): Target {
  const baseCommit = resolveCommit(root, base);
  if (!baseCommit) return {};
  const headCommitId = head ? resolveCommit(root, head) : headCommit(root);
  // No commit on this side (an empty repository): nothing to merge with.
  if (!headCommitId) return {};
  const fork = mergeBase(root, baseCommit, headCommitId);
  // Unrelated histories: nothing to merge with, so compare with the base as given.
  if (!fork) return {};
  // The commits are merged first. Changes in the working tree go on top of that, in a merge
  // computed in goalposts' store alone, so the snapshot is never read through the repository's.
  let merged = mergeTree(root, baseCommit, headCommitId);
  const committed = resolveTree(root, headCommitId);
  if (merged.kind === 'clean' && !head && committed !== headTree) merged = mergeOnto(root, committed, merged.tree, headTree);
  if (merged.kind === 'clean') return { headTree: merged.tree, merged: true };
  if (merged.kind === 'unsupported') {
    const bases = mergeBases(root, baseCommit, headCommitId);
    if (bases.length > 1) {
      throw new GitError(
        `${base} and ${head ?? 'the working tree'} have ${bases.length} merge bases, so comparing with one of them can miss what merging would remove, ` +
          "and this git can't compute the merge itself (that needs git 2.38, or 2.40 for a working tree). Update git and run the check again.",
      );
    }
  }
  // Conflicts (the change can't merge until it is updated, and is checked again then) or an old
  // git with one merge base: compare with where the branches split.
  const forkTree = resolveTree(root, fork);
  if (forkTree === resolveTree(root, base)) return {};
  return { baseTree: forkTree, baseLabel: `${base} (branched at ${shortId(fork)})` };
}
