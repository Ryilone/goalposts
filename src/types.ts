export type Severity = 'error' | 'warning' | 'info';

export const SEVERITY_RANK: Record<Severity, number> = { error: 3, warning: 2, info: 1 };

export type FileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface DiffLine {
  kind: 'ctx' | 'add' | 'del';
  text: string;
  oldNo?: number;
  newNo?: number;
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
  lines: DiffLine[];
}

export interface FileChange {
  path: string;
  oldPath?: string;
  status: FileStatus;
  /** File contents before the change; null when added, binary, too large, a symlink or a submodule. */
  before: string | null;
  /** File contents after the change; null when deleted, binary, too large, a symlink or a submodule. */
  after: string | null;
  binary: boolean;
  /**
   * Git file modes ('100644', '100755', '120000' for a symlink, '160000' for a submodule), absent
   * on the side where the path doesn't exist and in single-file checks.
   */
  oldMode?: string;
  newMode?: string;
  /** For a symlink or submodule after the change: the link's target or the submodule's commit. Never read as the file's contents. */
  linkTarget?: string;
  /** The same for a symlink or submodule before the change. A link that became a file has all its lines as added. */
  oldLinkTarget?: string;
  /** The git blob ids of each side, where known: what an accept of a whole-file finding is bound to. */
  oldBlob?: string;
  newBlob?: string;
  hunks: Hunk[];
  /** New-side line numbers that were added. */
  addedLines: Set<number>;
  /** Old-side line numbers that were deleted. */
  deletedLines: Set<number>;
  additions: number;
  deletions: number;
}

export interface ChangeSet {
  root: string;
  baseLabel: string;
  headLabel: string;
  baseTree: string;
  headTree: string;
  files: FileChange[];
  /** Reads a file from the base tree (null when absent). */
  readBase(path: string): string | null;
  /** Reads a file from the head tree (null when absent). */
  readHead(path: string): string | null;
  /**
   * Reads the config and shared accepts. Usually the base tree; for `--base` on a branch that split
   * off earlier, the base as given, since an old branch point could carry looser rules.
   */
  readPolicy(path: string): string | null;
  /**
   * For a check of one edited file, which has no tree after it: the main lefthook configs on disk
   * now, each with its blob ('' when it can't be read), in the order lefthook looks for them.
   */
  lefthookNow?: [string, string][];
}

export interface Evidence {
  before?: string;
  after?: string;
}

export interface Finding {
  rule: string;
  severity: Severity;
  file: string;
  /** Line in the new version of the file (or old version when side is 'old'). */
  line?: number;
  side?: 'new' | 'old';
  message: string;
  evidence?: Evidence;
  /** What the agent (or person) should do about it. */
  hint?: string;
  /** For a check that slid down a scale (assertion strength, lint level): the scale, low to high, and both positions. */
  levels?: { scale: string[]; before: number; after: number };
  /** Short id shown to people and typed into `goalposts accept`. Filled in by the engine. */
  id: string;
  /** The full SHA-1 the short id is cut from, which an accept is matched on. Filled in by the engine. */
  digest?: string;
  /** Extra text folded into the id so two findings on one line stay distinct. */
  key?: string;
  accepted?: { reason: string; at: string };
}

export interface RuleMeta {
  id: string;
  title: string;
  severity: Severity;
  description: string;
}

export interface HunkRisk {
  file: string;
  hunkIndex: number;
  header: string;
  newStart: number;
  oldStart: number;
  score: number;
  reasons: string[];
  /** Short ids for readers of version 1 reports. Two findings can share an id. */
  findingIds: string[];
  /** Full digests in the same order. Reports from 0.2.0 and earlier have only the short ids. */
  findings?: string[];
}

export interface Report {
  version: 1;
  tool: { name: 'goalposts'; version: string };
  root: string;
  base: string;
  head: string;
  createdAt: string;
  scope: string[];
  task?: { description: string; scope: string[]; at: string };
  files: Array<{ path: string; oldPath?: string; status: FileStatus; additions: number; deletions: number; kind: FileKind }>;
  findings: Finding[];
  reviewMap: HunkRisk[];
  counts: Record<Severity, number>;
  accepted: number;
  verdict: 'pass' | 'warn' | 'fail';
}

export type FileKind = 'test' | 'snapshot' | 'config' | 'ci' | 'guard' | 'source' | 'docs' | 'other';

export const SYMLINK_MODE = '120000';
export const GITLINK_MODE = '160000';

/** A symlink or a submodule: the blob (or commit) is not the contents of a file. */
export function isLinkMode(mode: string | undefined): boolean {
  return mode === SYMLINK_MODE || mode === GITLINK_MODE;
}
