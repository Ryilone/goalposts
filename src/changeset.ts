import { diffBlobs, diffNameStatus, diffPatch, readBlob, type NameStatus } from './git.js';
import { isBinarySection, parseHunks, sectionNewPath, splitPatch } from './diff.js';
import type { ChangeSet, FileChange, FileStatus, Hunk } from './types.js';

function statusOf(ns: NameStatus): FileStatus {
  switch (ns.status) {
    case 'A':
    case 'C':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    default:
      return 'modified';
  }
}

export function lineSets(hunks: Hunk[]): { addedLines: Set<number>; deletedLines: Set<number>; additions: number; deletions: number } {
  const addedLines = new Set<number>();
  const deletedLines = new Set<number>();
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.kind === 'add' && l.newNo !== undefined) addedLines.add(l.newNo);
      if (l.kind === 'del' && l.oldNo !== undefined) deletedLines.add(l.oldNo);
    }
  }
  return { addedLines, deletedLines, additions: addedLines.size, deletions: deletedLines.size };
}

export interface BuildOptions {
  root: string;
  baseTree: string;
  headTree: string;
  baseLabel: string;
  headLabel: string;
  /** Only keep these paths (used by the per-edit hook). */
  only?: (path: string) => boolean;
  /** Where the config and shared accepts are read from, when not the base tree. */
  policyTree?: string;
}

export function buildChangeSet(opts: BuildOptions): ChangeSet {
  const { root, baseTree, headTree } = opts;
  let entries = diffNameStatus(root, baseTree, headTree);
  if (opts.only) entries = entries.filter((e) => opts.only!(e.path) || (e.oldPath !== undefined && opts.only!(e.oldPath)));

  const sections = entries.length ? splitPatch(diffPatch(root, baseTree, headTree, entries.flatMap((e) => (e.oldPath ? [e.oldPath, e.path] : [e.path])))) : [];
  const aligned = sections.length === entries.length;

  const baseCache = new Map<string, string | null>();
  const headCache = new Map<string, string | null>();
  const readBase = (p: string) => {
    if (!baseCache.has(p)) baseCache.set(p, readBlob(root, baseTree, p).text);
    return baseCache.get(p) ?? null;
  };
  const readHead = (p: string) => {
    if (!headCache.has(p)) headCache.set(p, readBlob(root, headTree, p).text);
    return headCache.get(p) ?? null;
  };

  const files: FileChange[] = entries.map((e, i) => {
    let section = aligned ? sections[i]! : undefined;
    if (section !== undefined) {
      const named = sectionNewPath(section);
      if (named !== null && named !== e.path && e.status !== 'D') section = undefined;
    }
    if (section === undefined) {
      section = splitPatch(diffPatch(root, baseTree, headTree, e.oldPath ? [e.oldPath, e.path] : [e.path]))[0] ?? '';
    }
    const status = statusOf(e);
    const oldPath = status === 'renamed' ? e.oldPath : undefined;
    const beforeRead = status === 'added' ? { text: null, binary: false } : readBlob(root, baseTree, e.oldPath ?? e.path);
    const afterRead = status === 'deleted' ? { text: null, binary: false } : readBlob(root, headTree, e.path);
    const binary = isBinarySection(section) || beforeRead.binary || afterRead.binary;
    const hunks = binary ? [] : parseHunks(section);
    return {
      path: e.path,
      oldPath,
      status,
      before: beforeRead.text,
      after: afterRead.text,
      binary,
      hunks,
      ...lineSets(hunks),
    };
  });

  return {
    root,
    baseLabel: opts.baseLabel,
    headLabel: opts.headLabel,
    baseTree,
    headTree,
    files,
    readBase,
    readHead,
    readPolicy: opts.policyTree && opts.policyTree !== baseTree ? (p: string) => readBlob(root, opts.policyTree!, p).text : readBase,
  };
}

/** A one-file change between two blobs, for the per-edit hook. */
export function singleFileChange(root: string, filePath: string, baseBlob: string | null, headBlob: string | null, before: string | null, after: string | null): FileChange | null {
  if (baseBlob === headBlob) return null;
  let hunks: Hunk[] = [];
  if (baseBlob && headBlob) {
    hunks = parseHunks(diffBlobs(root, baseBlob, headBlob));
  } else if (headBlob && after !== null) {
    const lines = after.split('\n');
    if (lines.at(-1) === '') lines.pop();
    hunks = [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, header: '', lines: lines.map((text, i) => ({ kind: 'add' as const, text, newNo: i + 1 })) }];
  } else if (baseBlob && before !== null) {
    const lines = before.split('\n');
    if (lines.at(-1) === '') lines.pop();
    hunks = [{ oldStart: 1, oldLines: lines.length, newStart: 0, newLines: 0, header: '', lines: lines.map((text, i) => ({ kind: 'del' as const, text, oldNo: i + 1 })) }];
  }
  const status: FileStatus = !baseBlob ? 'added' : !headBlob ? 'deleted' : 'modified';
  return { path: filePath, status, before, after, binary: false, hunks, ...lineSets(hunks) };
}
