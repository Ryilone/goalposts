import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, constants as fsConstants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync, type BigIntStats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inert } from './output/inert.js';
import { SHARED_ACCEPT_FILE } from './config.js';
import type { Report, Severity } from './types.js';

/**
 * One spelling per folder. Windows has several (C:/x and C:\\x, short 8.3 names like RUNNER~1, any
 * letter case), and git and the hook payloads don't agree on which they use.
 */
export function canonicalPath(p: string): string {
  let key = path.resolve(p);
  try {
    key = realpathSync.native(key);
  } catch {
    try {
      key = realpathSync(key);
    } catch {
      // keep the resolved path
    }
  }
  return process.platform === 'win32' ? key.replace(/\//g, '\\').toLowerCase() : key;
}

/** Where per-user state lives: GOALPOSTS_STATE_HOME, else the platform's local state folder. */
export function stateHome(): string {
  // Resolved, which drops a trailing slash: with one, the checks below would look at a link's target, not the link.
  if (process.env.GOALPOSTS_STATE_HOME) return path.resolve(process.env.GOALPOSTS_STATE_HOME);
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'goalposts');
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'goalposts');
}

/**
 * Everything goalposts keeps for a repository lives outside it, one folder per working copy: what
 * it trusts (session records, accepted findings, the task scope) and its outputs (the last report,
 * the HTML review map, history). Nothing goes inside the repository or its .git folder, where an
 * agent could plant a link for an unsandboxed hook to write through. With Claude Code's sandbox on,
 * the agent's shell can only write inside the project and the temp folder, so it cannot edit these;
 * hooks run outside the sandbox and can. Without the sandbox this is only out of the way, not out
 * of reach.
 */
let privateHome: string | undefined;

/** A state folder goalposts won't keep snapshots in, and why. */
export class StateHomeError extends Error {}

/**
 * The state folder, made if it is missing and closed to everyone but its owner. It holds snapshots of
 * whole working trees, ignored .env files included, in a git store whose objects git makes readable
 * by anyone who can reach them, so the folder above them is what keeps other accounts out. Only the
 * group and other bits are cleared: a folder the owner can't write stays that way. A folder of
 * another account's, or a link to one others can open, is refused rather than written into: its
 * owner can read it whatever its mode, and closing the target of a link would change a folder the
 * user may share on purpose.
 */
export function privateStateHome(): string {
  const home = stateHome();
  if (privateHome === home) return home;
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const uid = process.getuid?.();
    if (process.platform !== 'win32' && uid !== undefined) {
      const link = lstatSync(home).isSymbolicLink();
      const st = statSync(home);
      const fix = 'set GOALPOSTS_STATE_HOME to a folder of your own that only you can open';
      if (!st.isDirectory()) throw new StateHomeError(`the state folder ${home} is not a folder; ${fix}`);
      if (st.uid !== uid) throw new StateHomeError(`the state folder ${home} belongs to another account, which could read the snapshots goalposts keeps there; ${fix}`);
      if (st.mode & 0o077) {
        if (link) throw new StateHomeError(`the state folder ${home} is a link to a folder other accounts can open; make that folder private (chmod 700) or ${fix}`);
        // Through the folder opened without following a link, once it is known to be the one checked.
        // A folder others can open that can't be closed (no read bit to open it by, or a sandbox
        // that can't change it) is refused, not used as it is: only a private one may be read-only.
        let fd: number;
        try {
          fd = openSync(home, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
        } catch (e) {
          throw new StateHomeError(`the state folder ${home} is open to other accounts and goalposts can't close it (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); make it private (chmod 700) or ${fix}`);
        }
        try {
          const now = fstatSync(fd);
          if (now.dev !== st.dev || now.ino !== st.ino) throw new StateHomeError(`the state folder ${home} changed while goalposts checked it; ${fix}`);
          try {
            fchmodSync(fd, now.mode & 0o700);
          } catch (e) {
            throw new StateHomeError(`the state folder ${home} is open to other accounts and goalposts can't close it (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); make it private (chmod 700) or ${fix}`);
          }
        } finally {
          closeSync(fd);
        }
      }
    }
    privateHome = home;
  } catch (e) {
    // A sandboxed shell can't write here. Reading still works, and a write says why it failed.
    if (e instanceof StateHomeError || !isReadOnlyError(e)) throw e;
  }
  return home;
}

export function trustedDir(root: string): string {
  // Keyed on the working copy's real path, not on anything inside .git that the agent could redirect.
  const key = canonicalPath(root);
  const dir = path.join(privateStateHome(), createHash('sha1').update(key).digest('hex').slice(0, 16));
  try {
    mkdirSync(dir, { recursive: true });
    const label = path.join(dir, 'repository.txt');
    if (!existsSync(label)) writeFileSync(label, `${key}\n`);
  } catch (e) {
    // A sandboxed shell can't write here. Reading still works, and a write says why it failed.
    if (!isReadOnlyError(e)) throw e;
  }
  return dir;
}

const READ_ONLY_CODES = new Set(['EPERM', 'EACCES', 'EROFS']);

/** The error a write gets in a folder this process may not write to, as from inside a sandbox. */
export function isReadOnlyError(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && READ_ONLY_CODES.has(code);
}

let toldReadOnly = false;

/**
 * Writes (or appends to) one of the outputs, the last report, history or the review map, in the
 * repository's state folder. Outputs are a convenience, so when that folder can't be written, as
 * from inside a sandbox, goalposts says so once and carries on. Returns the file's path, or null
 * when it was not saved.
 */
export function writeOutput(root: string, name: string, what: string, text: string, opts: { append?: boolean } = {}): string | null {
  const file = path.join(trustedDir(root), name);
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    if (opts.append) appendFileSync(file, text);
    else writeFileSync(file, text);
    return file;
  } catch (e) {
    if (!isReadOnlyError(e)) throw e;
    if (!toldReadOnly) {
      toldReadOnly = true;
      process.stderr.write(`goalposts: could not save ${what} in ${inert(stateHome())} (${(e as NodeJS.ErrnoException).code}); continuing without it. This is expected inside a sandbox.\n`);
    }
    return null;
  }
}

export class UnsafePathError extends Error {}

const linkRefusal = (target: string, link: string) =>
  `refusing to write ${target}: ${link === target ? 'it' : link} is a symbolic link, and goalposts does not write through links. Remove the link and run the command again.`;

/** What makes a file the same file wherever it is reached from: its device and inode. */
type FileId = { dev: bigint; ino: bigint };
const sameFile = (a: FileId, b: FileId) => a.dev === b.dev && a.ino === b.ino;

/**
 * Writes base/rel, where base is a folder the agent controls (the working copy, .git), without
 * following a link it may have planted. Every part of the path below base that exists must be a
 * real folder or file, and the content goes to a new temp file that is then renamed over the
 * target, so it lands at base/rel and nowhere else: not through a symbolic link, and not into a
 * file outside that is hard-linked in.
 *
 * Only for the few files that have to be in the repository (init's files, the shared accept file)
 * or where the user said (--out). Outputs go to the state folder, which the agent can't write.
 */
export function writeInside(base: string, rel: string, content: string, opts: { mode?: number; baseId?: FileId; append?: boolean; retried?: boolean } = {}): void {
  const parts = rel.split(/[\\/]+/).filter((p) => p && p !== '.');
  const shown = parts.join('/');
  if (!parts.length || parts.includes('..')) throw new UnsafePathError(`refusing to write ${rel}: not a path inside ${base}`);
  // Git runs what is in there (hooks, config): nothing goalposts writes belongs in it.
  if (parts.some(isGitName)) throw gitRefusal(shown);
  const linkAt = (at: string) => new UnsafePathError(linkRefusal(shown, path.relative(base, at).split(path.sep).join('/')));
  const moved = () => new UnsafePathError(`refusing to write ${shown}: a folder on its path changed while it was being written. Check for links and run the command again.`);
  // base itself, as the caller found it (or now): the same folder must be there at the end.
  const baseId = opts.baseId ?? statSync(base, { bigint: true });
  let at = base;
  let existingMode: number | undefined;
  for (const part of parts) {
    at = path.join(at, part);
    let st;
    try {
      st = lstatSync(at);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw e;
    }
    if (st.isSymbolicLink()) throw linkAt(at);
    if (st.isDirectory() && isGitFolder(at)) throw gitRefusal(shown);
    if (st.isFile()) existingMode = st.mode & 0o777;
    // The file itself, there but a folder, a FIFO or a device: nothing to write to.
    else if (at === path.join(base, ...parts)) throw new UnsafePathError(`refusing to write ${shown}: it is there but is not a file`);
  }
  const dirs = parts.slice(0, -1);
  // Each folder below base still a real folder, and base the same one: checked again just before a write.
  const foldersInPlace = () => {
    if (!sameFile(statSync(base, { bigint: true }), baseId)) throw moved();
    let d = base;
    for (const part of dirs) {
      d = path.join(d, part);
      const st = lstatSync(d);
      if (st.isSymbolicLink()) throw linkAt(d);
      if (!st.isDirectory()) throw moved();
      if (isGitFolder(d)) throw gitRefusal(shown);
    }
  };
  // An existing file is appended to where it is, never read and copied: a folder swapped for a
  // moment can then at worst lead the write elsewhere, never copy another file's text into this
  // one. O_APPEND also keeps two runs appending at once from losing either's text. A missing file
  // is created in place, exclusively: written through a temp file and renamed, the second of two
  // runs creating it at once would replace the first one's text.
  if (opts.append) {
    const file = path.join(base, ...parts);
    const flags = fsConstants.O_WRONLY | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    let fd: number;
    let seen: BigIntStats | undefined;
    if (existingMode !== undefined) {
      seen = lstatSync(file, { bigint: true });
      if (seen.isSymbolicLink()) throw linkAt(file);
      fd = openSync(file, flags);
    } else {
      mkdirSync(path.join(base, ...dirs), { recursive: true });
      foldersInPlace();
      try {
        fd = openSync(file, flags | fsConstants.O_CREAT | fsConstants.O_EXCL, opts.mode ?? 0o666);
      } catch (e) {
        // Another run made it first: append to that one, once (whatever is there now is checked again).
        if ((e as NodeJS.ErrnoException).code === 'EEXIST' && !opts.retried) return writeInside(base, rel, content, { ...opts, baseId, retried: true });
        throw e;
      }
    }
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || (seen && !sameFile(opened, seen))) throw moved();
      // A hard link could be to any file of the user's, which this would add text to.
      if (opened.nlink > 1n) throw new UnsafePathError(`refusing to append to ${shown}: it is hard-linked to another file. Remove it and run the command again.`);
      foldersInPlace();
      if (!sameFile(lstatSync(file, { bigint: true }), opened)) throw moved();
      // A folder swapped and swapped back around the open passes the checks above; on Linux the
      // kernel says where the open file is. (Elsewhere closing that gap needs openat, which Node lacks.)
      if (process.platform === 'linux') {
        const where = readlinkSync(`/proc/self/fd/${fd}`);
        if (!isWithin(canonicalPath(base), where)) throw moved();
      }
      const bytes = Buffer.from(content);
      for (let off = 0; off < bytes.length; ) off += writeSync(fd, bytes, off);
    } finally {
      closeSync(fd);
    }
    return;
  }
  const dir = path.join(base, ...dirs);
  const file = path.join(dir, parts[parts.length - 1]!);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${parts[parts.length - 1]}.goalposts-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  // wx: a new file or an error, never an existing file or link at that name.
  const fd = openSync(tmp, 'wx', 0o666);
  const mode = opts.mode ?? existingMode;
  let placed = false;
  try {
    // The folders were checked before they were used, and an agent could swap one for a link in
    // between. So check again, once the temp file exists and just before it is renamed into place,
    // that each folder below base is still a real folder and the temp file found through them is
    // the one opened here. (Closing the gap entirely needs openat, which Node doesn't offer.)
    const opened = fstatSync(fd, { bigint: true });
    const stillInPlace = () => {
      foldersInPlace();
      let st;
      try {
        st = lstatSync(tmp, { bigint: true });
      } catch {
        throw moved();
      }
      if (!sameFile(st, opened)) throw moved();
    };
    try {
      stillInPlace();
      if (mode !== undefined && process.platform !== 'win32') fchmodSync(fd, mode);
      const bytes = Buffer.from(content);
      for (let off = 0; off < bytes.length; ) off += writeSync(fd, bytes, off);
    } finally {
      closeSync(fd);
    }
    stillInPlace();
    renameSync(tmp, file);
    placed = true;
  } finally {
    if (!placed) rmSync(tmp, { force: true });
  }
}

const gitRefusal = (shown: string) => new UnsafePathError(`refusing to write ${shown}: goalposts does not write inside a git folder.`);

/**
 * A path part that names a git folder as the file system reads it: any case, on Windows with
 * trailing dots and spaces dropped, or its short name (GIT~1). Other spellings that reach the same
 * folder, such as names with characters the file system ignores, are caught by isGitFolder.
 */
function isGitName(part: string): boolean {
  if (process.platform !== 'win32') return part.toLowerCase() === '.git';
  const name = part.replace(/[. ]+$/, '').toLowerCase();
  return name === '.git' || /^git~\d+$/.test(name);
}

/**
 * A folder that holds a git repository's own files, whatever name it was reached by. Git runs what
 * is in there (hooks, config), so goalposts writes nothing below one; the hooks folder of the
 * repository's git folder is written with that folder as the base, which isn't checked.
 */
function isGitFolder(dir: string): boolean {
  try {
    return statSync(path.join(dir, 'HEAD')).isFile() && statSync(path.join(dir, 'objects')).isDirectory() && statSync(path.join(dir, 'refs')).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Whether p is dir or inside it. A name that only starts with two dots (`..foo`) is inside: only
 * `..` itself, or `..` and a separator, climbs out.
 */
export function isWithin(dir: string, p: string): boolean {
  const rel = path.relative(dir, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Writes a file the user named (--out, --sarif-file, --summary-file) and returns where it went.
 * The path is resolved one part at a time, from the top. Links are followed, as the user's own,
 * only while the path so far is outside the repository and outside the temp folders. Once it reaches the repository's root folder (by
 * identity, so any spelling of it counts), the rest of the path goes to writeInside as written, so
 * every folder below the root is checked, before the write and again before the rename, and none
 * is a link. Nothing is resolved ahead of time for a folder the agent could swap.
 */
export function writeUserFile(root: string, file: string, content: string, opts: { append?: boolean } = {}): string {
  const abs = path.resolve(file);
  const temps = tempFolders();
  const realRoot = realpathSync.native(root);
  const rootId = statSync(realRoot, { bigint: true });
  // path.resolve has already dropped `.` and `..` from the path; a link's target keeps them, to be
  // taken one at a time from where the links before them led, as the system does.
  const split = (p: string) => p.slice(path.parse(p).root.length).split(process.platform === 'win32' ? /[\\/]/ : '/').filter(Boolean);
  let at = path.parse(abs).root;
  let atId = statSync(at, { bigint: true });
  let rest = split(abs);
  let links = 0;
  const done = (base: string, baseId: FileId) => {
    writeInside(base, rest.join(path.sep), content, { baseId, append: opts.append });
    return links ? path.join(base, ...rest) : abs;
  };
  while (!sameFile(atId, rootId)) {
    // The file itself is never followed: writeInside replaces whatever is at that name.
    if (rest.length <= 1) return done(at, atId);
    const [part, ...more] = rest as [string, ...string[]];
    if (part === '.' || part === '..') {
      if (part === '..') {
        at = path.dirname(at);
        atId = statSync(at, { bigint: true });
      }
      rest = more;
      continue;
    }
    const next = path.join(at, part);
    let st;
    try {
      st = lstatSync(next, { bigint: true });
    } catch (e) {
      // Not there yet: writeInside makes the folders below `at`, which is outside the repository.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return done(at, atId);
      throw e;
    }
    if (st.isSymbolicLink()) {
      // Anyone can make a link in a temp folder, the sandboxed agent included.
      if (temps.some((t) => isWithin(t, at))) throw new UnsafePathError(`${linkRefusal(file, next)} Links in a temp folder are not followed: anything on the machine could have made them.`);
      // Outside the repository, so the user's own: follow it, from the top of where it points.
      if (++links > 40) throw new UnsafePathError(`refusing to write ${file}: too many links on its path`);
      const target = readlinkSync(next);
      if (path.isAbsolute(target)) {
        at = path.parse(path.resolve(target)).root;
        atId = statSync(at, { bigint: true });
      }
      rest = [...split(target), ...more];
      continue;
    }
    at = next;
    atId = st;
    rest = more;
  }
  if (!rest.length) throw new UnsafePathError(`refusing to write ${file}: it is the repository's folder`);
  // In the repository: from here on, nothing is followed and every folder is checked.
  return done(at, atId);
}

/**
 * The temp folders, as written and as real paths: places where any process on the machine, an
 * agent in its sandbox included, can make a link or a program. Both, since a path through /tmp is
 * in a temp folder even when /tmp is a link (to /private/tmp on macOS) and what is under it leads
 * elsewhere.
 */
export function tempFolders(): string[] {
  const found = new Set<string>();
  for (const p of [os.tmpdir(), process.env.TMPDIR, process.env.TMP, process.env.TEMP, '/tmp', '/var/tmp']) {
    if (!p || !path.isAbsolute(p)) continue;
    // As written even when it isn't there yet: whoever makes it first owns what is under it.
    found.add(path.resolve(p));
    found.add(canonicalPath(p));
    // And where its nearest folder that is there leads, the rest as written.
    const tail: string[] = [];
    for (let at = path.resolve(p); path.dirname(at) !== at; at = path.dirname(at)) {
      if (lstatSync(at, { throwIfNoEntry: false })) {
        found.add(path.join(canonicalPath(at), ...tail));
        break;
      }
      tail.unshift(path.basename(at));
    }
  }
  return [...found];
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** Written whole or not at all: a reader never sees half a file, nor one a killed writer left half done. */
function writeJson(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

// ---------------------------------------------------------------- sessions

export interface Session {
  id: string;
  baseTree: string;
  startedAt: string;
  agent: string;
  blocks: number;
  /** Ids accepted on this machine when the session started, plus those the user has been told about since. */
  acceptedSeen?: string[];
  /** The session record was missing and was rebuilt from HEAD; the user has not been told yet. */
  rebuilt?: boolean;
  /** The working tree when the agent was last sent back, to tell whether it changed anything since. */
  lastBlockedTree?: string;
  /**
   * The last commit's tree when the session started, which goalposts' config and shared accepts are
   * read from: the working tree's are the agent's to change, and an earlier session's uncommitted
   * edit to them would otherwise set the rules for this one. Missing in records from before it.
   */
  policyTree?: string;
  /**
   * Set while the session start is still taking its snapshot, to the token of the start that wrote
   * the record: until then baseTree is the last commit's tree. Cursor doesn't wait for the start, so
   * a later hook can read the record before the snapshot is in.
   */
  starting?: string;
  /** The record came from an older goalposts with no policyTree, which was pinned from HEAD later; the user has not been told yet. */
  policyLater?: boolean;
  /**
   * Which start made the record: a later start (/clear) makes another, and a hook still working
   * from the earlier one must not write its counts into it. Missing in older records.
   */
  generation?: string;
  /** A reading of this machine's monotonic clock to order restarts within one millisecond. */
  startTick?: number;
  /** Notes for the user at the next stop, about how the session is checked. */
  pending?: string[];
  /**
   * Another hook of the session ran while its start was taking the snapshot: the agent was at work
   * then, and what it changed may be in the snapshot, so the start keeps the last commit instead.
   */
  overlapped?: boolean;
}

const safeId = (id: string) => id.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 100);

const sessionFile = (root: string, id: string) => path.join(trustedDir(root), 'sessions', `${safeId(id)}.json`);

/** Written whole or not at all: a hook reading the record while another writes it reads one or the other. */
export function saveSession(root: string, s: Session) {
  writeJson(sessionFile(root, s.id), s);
}

export function loadSession(root: string, id: string): Session | null {
  const file = sessionFile(root, id);
  return existsSync(file) ? readJson<Session | null>(file, null) : null;
}

/** A lock whose owner can't be told (not written yet, or from another machine) counts as left behind when this old. */
const LOCK_STALE_MS = 10_000;
/** One whose owner is still running, this old: its process id was taken by another since. No hook runs this long. */
const LOCK_OWNED_MS = 10 * 60 * 1000;
const LOCK_WAIT_MS = 15_000;

interface LockOwner {
  pid: number;
  host: string;
  token: string;
}

function lockOwner(lock: string): LockOwner | null {
  try {
    const o = JSON.parse(readFileSync(lock, 'utf8')) as Partial<LockOwner> | null;
    return typeof o?.pid === 'number' && typeof o.host === 'string' && typeof o.token === 'string' ? (o as LockOwner) : null;
  } catch {
    return null;
  }
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface FoundLock {
  token: string | null;
  ino: bigint;
  mtimeNs: bigint;
}

/** The lock as found, when it was left behind by a hook that is gone; null while its owner may still hold it. */
function leftBehind(lock: string): FoundLock | null {
  const st = statSync(lock, { bigint: true, throwIfNoEntry: false });
  if (!st) return null;
  const age = Date.now() - Number(st.mtimeMs);
  const owner = lockOwner(lock);
  const gone = owner && owner.host === os.hostname() ? !running(owner.pid) || age > LOCK_OWNED_MS : age > LOCK_STALE_MS;
  return gone ? { token: owner?.token ?? null, ino: st.ino, mtimeNs: st.mtimeNs } : null;
}

/**
 * Removes a lock left behind, under a lock of its own: two hooks that both found it gone could each
 * remove it, and the second would remove the new lock the first had taken by then. A breaker
 * removes it only while it is still the lock it found. Breaking takes a moment, so a breaker's lock
 * this old was left by one killed while it broke.
 */
function breakLock(lock: string, found: FoundLock): void {
  const breaker = `${lock}.break`;
  let fd: number;
  try {
    fd = openSync(breaker, 'wx', 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    const st = statSync(breaker, { throwIfNoEntry: false });
    if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) rmSync(breaker, { force: true });
    return;
  }
  try {
    const st = statSync(lock, { bigint: true, throwIfNoEntry: false });
    if (st && st.ino === found.ino && st.mtimeNs === found.mtimeNs && (lockOwner(lock)?.token ?? null) === found.token) rmSync(lock, { force: true });
  } finally {
    closeSync(fd);
    rmSync(breaker, { force: true });
  }
}

/**
 * Reads a session's record, changes it and writes it back as one step, under a lock. The hooks of
 * one session can run at once (Cursor doesn't wait for its start, and a /clear can overlap a stop),
 * and without it a hook writing the copy it read earlier would undo another's write. `change` gets
 * the record as it is now and returns it as it should be; returning it unchanged writes nothing.
 * The lock names its owner, and is taken from it only once that process is gone.
 */
export function updateSession(root: string, id: string, change: (now: Session | null) => Session | null): Session | null {
  const file = sessionFile(root, id);
  mkdirSync(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const token = randomBytes(8).toString('hex');
  const start = Date.now();
  let fd: number | undefined;
  while (fd === undefined) {
    let made: number;
    try {
      made = openSync(lock, 'wx', 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const found = leftBehind(lock);
      if (found) breakLock(lock, found);
      else if (Date.now() - start > LOCK_WAIT_MS) throw new Error(`the record of session ${id} stayed locked for ${LOCK_WAIT_MS / 1000} s`);
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      continue;
    }
    try {
      writeSync(made, JSON.stringify({ pid: process.pid, host: os.hostname(), token }));
    } catch (e) {
      closeSync(made);
      rmSync(lock, { force: true });
      throw e;
    }
    fd = made;
  }
  try {
    const now = loadSession(root, id);
    const next = change(now);
    if (next && next !== now) saveSession(root, next);
    return next;
  } finally {
    closeSync(fd);
    // This hook's own only: another that took over a lock it found left behind holds its own by now.
    if (lockOwner(lock)?.token === token) rmSync(lock, { force: true });
  }
}

/** Whether two copies of a record are from the same start. */
export function sameStart(a: Session, b: Session): boolean {
  return a.startedAt === b.startedAt && a.generation === b.generation;
}

/**
 * Where a session's repository was when it started, keyed on the agent, the session id and the
 * folder the agent's host gave the hook (the project folder, or the session's working folder). The
 * agent can't write the state folder, and the key is the host's text as given, not where links in
 * it lead now, so nothing the agent changes on disk makes a later hook miss the record.
 */
function sessionRootFile(agent: string, id: string, hostDir: string): string {
  const key = createHash('sha1').update(`${agent}\0${id}\0${path.resolve(hostDir)}`).digest('hex').slice(0, 24);
  return path.join(privateStateHome(), 'session-roots', `${key}.json`);
}

export function recordSessionRoot(agent: string, id: string, hostDir: string, root: string): void {
  // This record is part of starting a session. If it can't be saved, the next hook would have
  // to guess which repository to check, so the start must report the error.
  writeJson(sessionRootFile(agent, id, hostDir), { root, real: canonicalPath(root) });
}

/** The repository a session started in, and the real path it had then. */
/** Null when there is no record; throws when there is one that can't be read, which isn't the same as none. */
export function recordedSessionRoot(agent: string, id: string, hostDir: string): { root: string; real: string } | null {
  const file = sessionRootFile(agent, id, hostDir);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`can't read where this session started, in ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
  const r = ((): { root?: unknown; real?: unknown } | null => {
    try {
      return JSON.parse(text) as { root?: unknown; real?: unknown } | null;
    } catch {
      return null;
    }
  })();
  if (typeof r?.root === 'string' && r.root && typeof r.real === 'string' && r.real) return { root: r.root, real: r.real };
  throw new Error(`the record of where this session started is damaged; remove ${file} to have the session checked in the repository it is in now`);
}

export function latestSession(root: string): Session | null {
  const dir = path.join(trustedDir(root), 'sessions');
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ f, t: statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const { f } of files) {
    const s = readJson<Session | null>(path.join(dir, f), null);
    if (s) return s;
  }
  return null;
}

// ---------------------------------------------------------------- task scope

export interface Task {
  description: string;
  scope: string[];
  at: string;
}

export function loadTask(root: string): Task | null {
  return readJson<Task | null>(path.join(trustedDir(root), 'task.json'), null);
}

export function saveTask(root: string, task: Task | null) {
  const file = path.join(trustedDir(root), 'task.json');
  if (task === null) {
    if (existsSync(file)) writeFileSync(file, 'null\n');
    return;
  }
  writeJson(file, task);
}

// ---------------------------------------------------------------- accepted findings

/** This machine's accepted findings for the repository. */
export function acceptedFile(root: string): string {
  return path.join(trustedDir(root), 'accepted.json');
}

export interface AcceptedEntry {
  id: string;
  /** The finding's full digest, which the accept is matched on; missing in accepts made before it was kept. */
  digest?: string;
  reason: string;
  at: string;
  rule?: string;
  file?: string;
  message?: string;
}

/**
 * Keeps only well-formed entries, so a hand-edited file can't crash a hook. An entry with a digest
 * that isn't one, or whose id isn't the start of its digest, is dropped: read as an old entry
 * without a digest instead, it would be matched on its id.
 */
export function asEntries(v: unknown): AcceptedEntry[] {
  if (!Array.isArray(v)) return [];
  const out: AcceptedEntry[] = [];
  const str = (x: unknown) => (typeof x === 'string' ? x : undefined);
  for (const e of v as Record<string, unknown>[]) {
    if (!e || typeof e !== 'object' || typeof e.id !== 'string' || typeof e.reason !== 'string') continue;
    if (e.digest !== undefined && (typeof e.digest !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(e.digest) || e.digest.slice(0, 8) !== e.id)) continue;
    const digest = e.digest as string | undefined;
    out.push({ id: e.id, ...(digest ? { digest } : {}), reason: e.reason, at: str(e.at) ?? '', rule: str(e.rule), file: str(e.file), message: str(e.message) });
  }
  return out;
}

/**
 * What an accept covers, as a string to compare: its digest, or for an old entry its id with the
 * rule, file and message it is matched on. Two entries that share an 8-character id are two accepts.
 */
export function acceptKey(e: AcceptedEntry): string {
  return e.digest ?? JSON.stringify([e.id, e.rule ?? null, e.file ?? null, e.message ?? null]);
}

/**
 * Findings a person accepted: those on this machine, plus the shared file as it was at the BASE
 * of the change. Like the config, the shared file is never read from the change being checked,
 * so an agent cannot accept its own findings by editing it. Without readBase, only local ones.
 */
export function loadAccepted(root: string, readBase?: (p: string) => string | null, local: AcceptedEntry[] = asEntries(readJson<unknown>(acceptedFile(root), []))): AcceptedEntry[] {
  const text = readBase?.(SHARED_ACCEPT_FILE) ?? null;
  let shared: AcceptedEntry[] = [];
  if (text !== null) {
    try {
      shared = asEntries(JSON.parse(text));
    } catch {
      // an unreadable shared file accepts nothing
    }
  }
  return [...local, ...shared];
}

/**
 * Records accepts on this machine and, with shared, in the committed file too. That file is in the
 * working copy, so it is never written through a link, and a link there stops the accept before
 * anything is recorded.
 */
export function addAccepted(root: string, entries: AcceptedEntry[], shared: boolean) {
  const merged = (current: unknown) => {
    const byKey = new Map(asEntries(current).map((e) => [acceptKey(e), e]));
    for (const e of entries) byKey.set(acceptKey(e), e);
    return [...byKey.values()];
  };
  let sharedEntries: AcceptedEntry[] | undefined;
  if (shared) {
    const file = path.join(root, SHARED_ACCEPT_FILE);
    if (isLink(file)) throw new UnsafePathError(linkRefusal(SHARED_ACCEPT_FILE, SHARED_ACCEPT_FILE));
    sharedEntries = merged(readJson<unknown>(file, []));
  }
  writeJson(acceptedFile(root), merged(readJson<unknown>(acceptedFile(root), [])));
  if (sharedEntries) writeInside(root, SHARED_ACCEPT_FILE, `${JSON.stringify(sharedEntries, null, 2)}\n`);
}

function isLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- history

export interface HistoryEntry {
  at: string;
  mode: string;
  base: string;
  head: string;
  session?: string;
  files: number;
  counts: Record<Severity, number>;
  rules: Record<string, number>;
  verdict: Report['verdict'];
  blocked?: boolean;
}

export function appendHistory(root: string, report: Report, mode: string, extra: { session?: string; blocked?: boolean } = {}) {
  const rules: Record<string, number> = {};
  for (const f of report.findings) if (!f.accepted) rules[f.rule] = (rules[f.rule] ?? 0) + 1;
  const entry: HistoryEntry = {
    at: report.createdAt,
    mode,
    base: report.base,
    head: report.head,
    files: report.files.length,
    counts: report.counts,
    rules,
    verdict: report.verdict,
    ...extra,
  };
  writeOutput(root, 'history.jsonl', 'history', `${JSON.stringify(entry)}\n`, { append: true });
}

export function readHistory(root: string, sinceMs = 0): HistoryEntry[] {
  const file = path.join(trustedDir(root), 'history.jsonl');
  if (!existsSync(file)) return [];
  const out: HistoryEntry[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as HistoryEntry;
      if (Date.parse(e.at) >= sinceMs) out.push(e);
    } catch {
      // skip a damaged line
    }
  }
  return out;
}

// ---------------------------------------------------------------- last report

/**
 * The last report, which `accept` looks findings up in. It sits with the trusted state, so an agent
 * in the sandbox can't put words in it for the user to accept.
 */
export function saveLastReport(root: string, report: Report) {
  writeOutput(root, 'last-report.json', 'the report', `${JSON.stringify(report, null, 2)}\n`);
}

export function loadLastReport(root: string): Report | null {
  const r = readJson<Report | null>(path.join(trustedDir(root), 'last-report.json'), null);
  return r && typeof r === 'object' && Array.isArray(r.findings) ? r : null;
}
