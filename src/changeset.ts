import { blobSizes, comparable, diffBlobs, diffPatch, diffRaw, GITLINK_MODE, isLinkMode, readBlob, readBlobId, readLink, readPolicyBlob, type BlobRead, type RawChange, type Store } from './git.js';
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
 * The most a change can hold and still be checked: text read from both sides of its files together
 * (binary files hold none), and lines in its diff or files read whole, each of which becomes an
 * object. Past these, reading it all could run the hook out of memory, which kills it before it can
 * tell anyone the session went unchecked.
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

/** Lines in a patch section or a file's text, counted before they are turned into objects. */
function lineCount(text: string): number {
  let n = 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) n++;
  return text.length && !text.endsWith('\n') ? n + 1 : n;
}

const overLines = (limit: number) => tooLarge(`more than ${limit.toLocaleString('en-US')} lines changed`);

/** The most characters of paths named in one git command, well within Windows' 32,767 for the whole line. */
const MAX_PATH_CHARS = 16_000;

/** A path's characters on a Windows command line, at most: quoted, with a backslash before each " and \ in it. */
const argChars = (p: string) => p.length + 3 + (p.match(/["\\]/g)?.length ?? 0);

/**
 * A path that isn't UTF-8 (see decodeLossless), which no longer names its file when passed back to
 * git as text; or one with U+FFFD in it, kept to its blobs too.
 */
// With u, a range of lone surrogates doesn't match half of a pair (an emoji's).
const lossy = (p: string | undefined) => p !== undefined && /[\uFFFD\uDC80-\uDCFF]/u.test(p);

export function buildChangeSet(opts: BuildOptions): ChangeSet {
  const { root, baseTree, headTree } = opts;
  // With a snapshot on either side, everything is read from goalposts' store (see comparable).
  const store = comparable(root, baseTree, headTree);
  const all = diffRaw(root, baseTree, headTree, store);
  const entries = opts.only ? all.filter((e) => opts.only!(e.path) || (e.oldPath !== undefined && opts.only!(e.oldPath))) : all;
  const limits = { ...CHANGE_LIMITS, ...opts.limits };

  // Every side's size, links' included (git stores a link's target as a blob of any size), from
  // the object store's index before any of it is read.
  const ids = entries.flatMap((e) => {
    const status = statusOf(e);
    return [status !== 'added' && e.oldMode !== GITLINK_MODE ? e.oldId : undefined, status !== 'deleted' && e.newMode !== GITLINK_MODE ? e.newId : undefined].filter((x): x is string => !!x);
  });
  const sizes = blobSizes(root, ids, store);
  // Text is counted as it is read: whether a side is binary is known only once it is, and a binary
  // side is dropped then. Memory stays within the limit and one file (MAX_FILE_BYTES) over it.
  let textBytes = 0;
  const overText = () => tooLarge(`${entries.length} files with ${Math.round(textBytes / 1048576)} MiB of text, more than ${Math.round(limits.textBytes / 1048576)} MiB`);
  const read = (mode: string | undefined, id: string | undefined): BlobRead => {
    const r = readSide(root, mode, id, store, id ? sizes.get(id) : undefined);
    if (r.text !== null) {
      textBytes += Buffer.byteLength(r.text);
      if (textBytes > limits.textBytes) throw overText();
    }
    return r;
  };
  const sides = entries.map((e) => {
    const status = statusOf(e);
    return { status, before: status === 'added' ? NOTHING : read(e.oldMode, e.oldId), after: status === 'deleted' ? NOTHING : read(e.newMode, e.newId) };
  });
  // Only text files get a patch. Whether a file is binary comes from its contents, never from
  // .gitattributes, which the change itself can edit; a symlink or submodule has no lines to show.
  const textual = entries.map((e, i) => !sides[i]!.before.binary && !sides[i]!.after.binary && !isLinkMode(e.oldMode) && !isLinkMode(e.newMode));
  // A link that became a file: the link's text was never the file's, so all of the file is new.
  const unlinked = entries.map((e, i) => isLinkMode(e.oldMode) && e.newMode !== undefined && !isLinkMode(e.newMode) && sides[i]!.after.text !== null);
  const pathsOf = (e: RawChange) => (e.oldPath ? [e.oldPath, e.path] : [e.path]);
  // A path also selects what lies under it: a file that became a folder (or one that did) would
  // bring every changed file inside into the patch, binary ones too (--text). Those, and names
  // git couldn't give as they are, are diffed by their blobs instead.
  // Folders from the whole change, not just the files asked for: a file left out still lies under
  // a path that names its folder.
  const folders = new Set<string>();
  for (const e of all) for (const p of pathsOf(e)) for (let i = p.indexOf('/'); i > 0; i = p.indexOf('/', i + 1)) folders.add(p.slice(0, i));
  // And one whose paths alone are longer than a command line may name: no batch could hold it.
  const tooLong = (e: RawChange) => pathsOf(e).reduce((sum, p) => sum + argChars(p), 0) > MAX_PATH_CHARS;
  const byBlob = entries.map((e, i) => textual[i]! && (tooLong(e) || pathsOf(e).some((p) => folders.has(p) || lossy(p))));
  const patched = entries.filter((_, i) => textual[i] && !byBlob[i]);
  const everything = patched.length === entries.length && !opts.only;
  let diffLines = 0;
  /** Every patch section or whole text, counted before its lines become objects. */
  const charge = (text: string): string => {
    diffLines += lineCount(text);
    if (diffLines > limits.diffLines) throw overLines(limits.diffLines);
    return text;
  };
  // Each file's section of the patch, where the patch has one section per file in the same order.
  // Named paths go in batches whose command line every system allows (Windows: 32,767
  // characters), with both paths of a rename in the same one.
  const sectionOf = new Map<RawChange, string>();
  const patchFor = (batch: RawChange[], paths?: string[]) => {
    const sections = splitPatch(charge(diffPatch(root, baseTree, headTree, paths, store)));
    if (sections.length === batch.length) batch.forEach((e, j) => sectionOf.set(e, sections[j]!));
  };
  if (everything && patched.length) patchFor(patched);
  else if (patched.length) {
    let batch: RawChange[] = [];
    let chars = 0;
    for (const e of patched) {
      const n = pathsOf(e).reduce((sum, p) => sum + argChars(p), 0);
      if (batch.length && chars + n > MAX_PATH_CHARS) {
        patchFor(batch, batch.flatMap(pathsOf));
        batch = [];
        chars = 0;
      }
      batch.push(e);
      chars += n;
    }
    patchFor(batch, batch.flatMap(pathsOf));
  }
  /** The file's lines from its blobs, or all of its text as added or deleted. */
  const fromBlobs = (e: RawChange, status: FileStatus, before: BlobRead, after: BlobRead): Hunk[] => {
    if (e.oldId && e.newId && status !== 'added' && status !== 'deleted') return parseHunks(charge(diffBlobs(root, e.oldId, e.newId)));
    if (status === 'added' && after.text !== null) return allAdded(charge(after.text));
    if (status === 'deleted' && before.text !== null) return allDeleted(charge(before.text));
    return [];
  };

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
    const { status, before, after } = sides[i]!;
    if (status !== 'added') baseCache.set(e.oldPath ?? e.path, before.text);
    if (status !== 'deleted') headCache.set(e.path, after.text);
    let hunks: Hunk[] = [];
    if (byBlob[i]) {
      hunks = fromBlobs(e, status, before, after);
    } else if (textual[i]) {
      let section = sectionOf.get(e);
      if (section !== undefined && !isSectionFor(section, e)) section = undefined;
      // This file's patch alone, whose section must still be this file's. Counted again: a section
      // missing from the whole patch may not have been in its count.
      section ??= splitPatch(charge(diffPatch(root, baseTree, headTree, pathsOf(e), store))).find((s) => isSectionFor(s, e));
      // No section by its path: the blobs themselves are diffed, never left with no lines.
      hunks = section === undefined ? fromBlobs(e, status, before, after) : parseHunks(section);
    } else if (unlinked[i]) {
      hunks = allAdded(charge(after.text!));
    }
    const target = (mode: string, id: string) => readLink(root, mode, id, store, sizes.get(id));
    const link = status !== 'deleted' && e.newMode && e.newId && isLinkMode(e.newMode) ? { linkTarget: target(e.newMode, e.newId) } : {};
    const oldLink = status !== 'added' && e.oldMode && e.oldId && isLinkMode(e.oldMode) ? { oldLinkTarget: target(e.oldMode, e.oldId) } : {};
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
export function singleFileChange(
  root: string,
  filePath: string,
  baseBlob: string | null,
  headBlob: string | null,
  before: string | null,
  after: string | null,
  limits: Partial<typeof CHANGE_LIMITS> = {},
  modes: { oldMode?: string; newMode?: string } = {},
): FileChange | null {
  // The same contents under another mode is a change, as in a full check.
  if (baseBlob === headBlob && (!baseBlob || modes.oldMode === modes.newMode)) return null;
  const limit = limits.diffLines ?? CHANGE_LIMITS.diffLines;
  const counted = (text: string) => {
    if (lineCount(text) > limit) throw overLines(limit);
    return text;
  };
  let hunks: Hunk[] = [];
  // Lines only from sides read as text: one too large or binary (null) has none to show, and its
  // patch (--text) would be as large as the file.
  if (baseBlob && headBlob) {
    if (before !== null && after !== null) hunks = parseHunks(counted(diffBlobs(root, baseBlob, headBlob)));
  } else if (headBlob && after !== null) {
    hunks = allAdded(counted(after));
  } else if (baseBlob && before !== null) {
    hunks = allDeleted(counted(before));
  }
  const status: FileStatus = !baseBlob ? 'added' : !headBlob ? 'deleted' : 'modified';
  // With the modes a full check records, so a finding's digest is the same in both.
  const oldMode = baseBlob ? modes.oldMode : undefined;
  const newMode = headBlob ? modes.newMode : undefined;
  return { path: filePath, status, before, after, binary: false, ...(oldMode ? { oldMode } : {}), ...(newMode ? { newMode } : {}), ...(baseBlob ? { oldBlob: baseBlob } : {}), ...(headBlob ? { newBlob: headBlob } : {}), hunks, ...lineSets(hunks) };
}
