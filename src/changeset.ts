import { blobSizes, comparable, diffBlobs, diffPatch, diffRaw, isLinkMode, readBlob, readBlobId, readLink, readPolicyBlob, MAX_FILE_BYTES, type BlobRead, type RawChange, type Store } from './git.js';
import { parseHunks, splitPatch } from './diff.js';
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
  /** Lower limits than CHANGE_LIMITS, for tests. */
  limits?: Partial<typeof CHANGE_LIMITS>;
}

/**
 * The most a change can hold and still be checked: text read from both sides of its files, and lines
 * in its diff, each of which becomes an object. Past these, reading it all could run the hook out of
 * memory, which kills it before it can tell anyone the session went unchecked.
 */
export const CHANGE_LIMITS = { textBytes: 128 * 1024 * 1024, diffLines: 1_000_000 };

/** A change too large to check. Thrown, so the hook says the session wasn't checked. */
export class ChangeTooLargeError extends Error {}

function tooLarge(what: string): ChangeTooLargeError {
  return new ChangeTooLargeError(`the change is too large to check: ${what}. Look for files that were added to fill it`);
}

const NOTHING: BlobRead = { text: null, binary: false };

/** One side of a change. A symlink or submodule has no text: what its blob holds is not a file's contents. */
function readSide(root: string, mode: string | undefined, id: string | undefined, store: Store, size?: number): BlobRead {
  if (!mode || !id) return NOTHING;
  if (isLinkMode(mode)) return { text: null, binary: false, mode };
  return { ...readBlobId(root, id, store, size), mode };
}

const NEEDS_QUOTES = /["\\\x00-\x1f\x7f]/;
const ESCAPED: Record<string, string> = { '\x07': 'a', '\b': 'b', '\t': 't', '\n': 'n', '\v': 'v', '\f': 'f', '\r': 'r', '"': '"', '\\': '\\' };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(ESCAPED, null);

/** A path as git writes it in a patch header: C-quoted when it holds a quote, a backslash or a control character. */
function quoted(p: string): string {
  if (!NEEDS_QUOTES.test(p)) return p;
  return `"${p.replace(new RegExp(NEEDS_QUOTES.source, 'g'), (c) => `\\${ESCAPED[c] ?? c.charCodeAt(0).toString(8).padStart(3, '0')}`)}"`;
}

/** Whether a patch section is this change's: its header names exactly these paths. */
function isSectionFor(section: string, e: RawChange): boolean {
  const nl = section.indexOf('\n');
  return (nl < 0 ? section : section.slice(0, nl)) === `diff --git ${quoted(`a/${e.oldPath ?? e.path}`)} ${quoted(`b/${e.path}`)}`;
}

/** A file's whole text as added lines. */
function allAdded(text: string): Hunk[] {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (!lines.length) return [];
  return [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, header: '', lines: lines.map((t, i) => ({ kind: 'add' as const, text: t, newNo: i + 1 })) }];
}

/** A file's whole text as deleted lines. */
function allDeleted(text: string): Hunk[] {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (!lines.length) return [];
  return [{ oldStart: 1, oldLines: lines.length, newStart: 0, newLines: 0, header: '', lines: lines.map((t, i) => ({ kind: 'del' as const, text: t, oldNo: i + 1 })) }];
}

/** Lines in a patch section, counted before it is turned into objects. */
function lineCount(text: string): number {
  let n = 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

export function buildChangeSet(opts: BuildOptions): ChangeSet {
  const { root, baseTree, headTree } = opts;
  // With a snapshot on either side, everything is read from goalposts' store (see comparable).
  const store = comparable(root, baseTree, headTree);
  let entries = diffRaw(root, baseTree, headTree, store);
  if (opts.only) entries = entries.filter((e) => opts.only!(e.path) || (e.oldPath !== undefined && opts.only!(e.oldPath)));
  const limits = { ...CHANGE_LIMITS, ...opts.limits };

  // What reading the change would take, before any of it is read.
  const textIds = entries.flatMap((e) => {
    const status = statusOf(e);
    return [status !== 'added' && e.oldId && !isLinkMode(e.oldMode) ? e.oldId : null, status !== 'deleted' && e.newId && !isLinkMode(e.newMode) ? e.newId : null].filter((x): x is string => !!x);
  });
  const sizes = blobSizes(root, textIds, store);
  let textBytes = 0;
  for (const id of textIds) {
    const size = sizes.get(id) ?? 0;
    // A side too large to read as text is never read, so it doesn't count.
    if (size <= MAX_FILE_BYTES) textBytes += size;
  }
  if (textBytes > limits.textBytes) throw tooLarge(`${entries.length} files with ${Math.round(textBytes / 1048576)} MiB of text, more than ${Math.round(limits.textBytes / 1048576)} MiB`);

  const sides = entries.map((e) => {
    const status = statusOf(e);
    return {
      status,
      before: status === 'added' ? NOTHING : readSide(root, e.oldMode, e.oldId, store, e.oldId ? sizes.get(e.oldId) : undefined),
      after: status === 'deleted' ? NOTHING : readSide(root, e.newMode, e.newId, store, e.newId ? sizes.get(e.newId) : undefined),
    };
  });
  // Only text files get a patch. Whether a file is binary comes from its contents, never from
  // .gitattributes, which the change itself can edit; a symlink or submodule has no lines to show.
  const textual = entries.map((e, i) => !sides[i]!.before.binary && !sides[i]!.after.binary && !isLinkMode(e.oldMode) && !isLinkMode(e.newMode));
  // A link that became a file: the link's text was never the file's, so all of the file is new.
  const unlinked = entries.map((e, i) => isLinkMode(e.oldMode) && e.newMode !== undefined && !isLinkMode(e.newMode) && sides[i]!.after.text !== null);
  const patched = entries.filter((_, i) => textual[i]);
  const pathsOf = (e: RawChange) => (e.oldPath ? [e.oldPath, e.path] : [e.path]);
  const everything = patched.length === entries.length && !opts.only;
  const patch = patched.length ? diffPatch(root, baseTree, headTree, everything ? undefined : patched.flatMap(pathsOf), store) : '';
  let diffLines = lineCount(patch);
  const overLines = () => tooLarge(`more than ${limits.diffLines.toLocaleString('en-US')} lines changed`);
  if (diffLines > limits.diffLines) throw overLines();
  const sections = patch ? splitPatch(patch) : [];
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
      if (section !== undefined && !isSectionFor(section, e)) section = undefined;
      // This file's patch alone. Its paths are literal, but a path also selects what lies under it,
      // so the section taken must still be this file's.
      section ??= splitPatch(diffPatch(root, baseTree, headTree, pathsOf(e), store)).find((s) => isSectionFor(s, e));
      if (section === undefined) {
        // No section by its path: a name that isn't UTF-8 comes back from git with U+FFFD in it,
        // which then names no file. The blobs themselves are diffed instead, never left with no lines.
        section = e.oldId && e.newId && status !== 'added' && status !== 'deleted' ? diffBlobs(root, e.oldId, e.newId) : '';
        diffLines += lineCount(section);
        if (diffLines > limits.diffLines) throw overLines();
        hunks = section ? parseHunks(section) : status === 'added' && after.text !== null ? allAdded(after.text) : status === 'deleted' && before.text !== null ? allDeleted(before.text) : [];
      } else hunks = parseHunks(section);
    } else if (unlinked[i]) {
      hunks = allAdded(after.text!);
    }
    const link = status !== 'deleted' && e.newMode && e.newId && isLinkMode(e.newMode) ? { linkTarget: readLink(root, e.newMode, e.newId, store) } : {};
    const oldLink = status !== 'added' && e.oldMode && e.oldId && isLinkMode(e.oldMode) ? { oldLinkTarget: readLink(root, e.oldMode, e.oldId, store) } : {};
    return {
      path: e.path,
      oldPath: status === 'renamed' ? e.oldPath : undefined,
      status,
      before: before.text,
      after: after.text,
      binary: before.binary || after.binary,
      ...(e.oldMode ? { oldMode: e.oldMode } : {}),
      ...(e.newMode ? { newMode: e.newMode } : {}),
      ...(status !== 'added' && e.oldId ? { oldBlob: e.oldId } : {}),
      ...(status !== 'deleted' && e.newId ? { newBlob: e.newId } : {}),
      ...link,
      ...oldLink,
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
    // A rules file git can't read is an error, never read as no file (and the default rules).
    readPolicy: (p: string) => readPolicyBlob(root, opts.policyTree ?? baseTree, p),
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
  return { path: filePath, status, before, after, binary: false, ...(baseBlob ? { oldBlob: baseBlob } : {}), ...(headBlob ? { newBlob: headBlob } : {}), hunks, ...lineSets(hunks) };
}
