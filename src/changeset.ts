import { diffBlobs, diffPatch, diffRaw, isLinkMode, readBlob, readBlobId, readLink, type BlobRead, type RawChange } from './git.js';
import { parseHunks, sectionNewPath, splitPatch } from './diff.js';
import type { ChangeSet, FileChange, FileStatus, Hunk } from './types.js';

function statusOf(ns: RawChange): FileStatus {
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

const NOTHING: BlobRead = { text: null, binary: false };

/** One side of a change. A symlink or submodule has no text: what its blob holds is not a file's contents. */
function readSide(root: string, mode: string | undefined, id: string | undefined): BlobRead {
  if (!mode || !id) return NOTHING;
  if (isLinkMode(mode)) return { text: null, binary: false, mode };
  return { ...readBlobId(root, id), mode };
}

export function buildChangeSet(opts: BuildOptions): ChangeSet {
  const { root, baseTree, headTree } = opts;
  let entries = diffRaw(root, baseTree, headTree);
  if (opts.only) entries = entries.filter((e) => opts.only!(e.path) || (e.oldPath !== undefined && opts.only!(e.oldPath)));

  const sides = entries.map((e) => {
    const status = statusOf(e);
    return {
      status,
      before: status === 'added' ? NOTHING : readSide(root, e.oldMode, e.oldId),
      after: status === 'deleted' ? NOTHING : readSide(root, e.newMode, e.newId),
    };
  });
  // Only text files get a patch. Whether a file is binary comes from its contents, never from
  // .gitattributes, which the change itself can edit; a symlink or submodule has no lines to show.
  const textual = entries.map((e, i) => !sides[i]!.before.binary && !sides[i]!.after.binary && !isLinkMode(e.oldMode) && !isLinkMode(e.newMode));
  const patched = entries.filter((_, i) => textual[i]);
  const pathsOf = (e: RawChange) => (e.oldPath ? [e.oldPath, e.path] : [e.path]);
  const everything = patched.length === entries.length && !opts.only;
  const sections = patched.length ? splitPatch(diffPatch(root, baseTree, headTree, everything ? undefined : patched.flatMap(pathsOf))) : [];
  const aligned = sections.length === patched.length;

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

  let k = 0;
  const files: FileChange[] = entries.map((e, i) => {
    const { status, before, after } = sides[i]!;
    if (status !== 'added') baseCache.set(e.oldPath ?? e.path, before.text);
    if (status !== 'deleted') headCache.set(e.path, after.text);
    let hunks: Hunk[] = [];
    if (textual[i]) {
      let section = aligned ? sections[k] : undefined;
      k++;
      if (section !== undefined) {
        const named = sectionNewPath(section);
        if (named !== null && named !== e.path && e.status !== 'D') section = undefined;
      }
      if (section === undefined) section = splitPatch(diffPatch(root, baseTree, headTree, pathsOf(e)))[0] ?? '';
      hunks = parseHunks(section);
    }
    const link = status !== 'deleted' && e.newMode && e.newId && isLinkMode(e.newMode) ? { linkTarget: readLink(root, e.newMode, e.newId) } : {};
    return {
      path: e.path,
      oldPath: status === 'renamed' ? e.oldPath : undefined,
      status,
      before: before.text,
      after: after.text,
      binary: before.binary || after.binary,
      ...(e.oldMode ? { oldMode: e.oldMode } : {}),
      ...(e.newMode ? { newMode: e.newMode } : {}),
      ...link,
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
