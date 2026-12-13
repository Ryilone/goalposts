import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { buildChangeSet, singleFileChange } from '../changeset.js';
import { CONFIG_FILE, foldFileName, loadConfig, Matchers, SHARED_ACCEPT_FILE } from '../config.js';
import type { SnapshotOptions } from '../git.js';
import { blocking, runChecks } from '../engine.js';
import { blobId, entryMode, foldsCase, hashBytes, headState, isLossy, pinPaths, readBlob, readPolicyBlob, repoRoot, resolveTree, SESSION_SNAPSHOT, snapshotWorktree, spellingIn, UntrustedRepoError, withoutSparse, worktreeMode } from '../git.js';
import { formatForAgent } from '../output/text.js';
import { configRules } from '../rules/config.js';
import { ciRules } from '../rules/ci.js';
import { guardRules, lefthookRank } from '../rules/guard.js';
import { suppressRules } from '../rules/suppress.js';
import { testRules } from '../rules/tests.js';
import { clip } from '../rules/types.js';
import { acceptedFile, acceptKey, type AcceptedEntry, appendHistory, canonicalPath, loadAccepted, loadSession, loadTask, recordedSessionRoot, recordSessionRoot, sameStart, saveLastReport, updateSession, type Session } from '../store.js';
import type { ChangeSet } from '../types.js';
import { inert } from '../output/inert.js';

/**
 * What every agent's hooks share: the session record, the change set, the checks, block counting,
 * accept notifications and the text the agent and the user read. The per-agent files only translate
 * each agent's hook input and output formats to and from these calls.
 */

/** Which session a hook call belongs to. */
export interface SessionRef {
  root: string;
  id: string;
  /** Recorded in the session file, e.g. claude-code, cursor, codex. */
  agent: string;
  /** The folder the agent's host gave the hook, which the agent can't change: where the session's start is recorded. */
  hostDir?: string;
}

/** What a stop check decided. The adapter turns it into the agent's own output format. */
export interface StopResult {
  /** Set when the agent should be sent back: the findings, written for the agent. */
  block?: string;
  /** With block: which time in a row this is, and the most there will be (maxBlocksPerSession). */
  attempt?: number;
  max?: number;
  /** Messages for the user, never for the agent. */
  notes: string[];
  /** The note about findings accepted during the session, also in notes: the one the user must see. */
  accepts?: string;
}

export async function readStdin(timeoutMs = 3000): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve) => {
    let data = '';
    const timer = setTimeout(() => resolve(data), timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      resolve(data);
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

/** Parses a hook's JSON input; anything unreadable is treated as an empty object. */
export function parseJson<T extends object>(raw: string): Partial<T> {
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Partial<T>) : {};
  } catch {
    return {};
  }
}

/**
 * The repository root of the first directory given that is inside a git repository, so callers
 * list the directories they trust most first. With no directory given, the process's own. Null
 * when none of them is in a repository. A repository that points git at another folder throws an
 * UntrustedRepoError instead of being passed over, so the stop hook tells the user the session
 * was not checked.
 */
export function findRoot(...dirs: Array<string | undefined>): string | null {
  const given = dirs.filter((d): d is string => typeof d === 'string' && d.length > 0);
  for (const dir of given.length ? given : [process.cwd()]) {
    try {
      return repoRoot(dir);
    } catch (e) {
      if (e instanceof UntrustedRepoError) throw e;
      // not a repository (or gone): try the next one
    }
  }
  return null;
}

/**
 * The repository of a session whose start was recorded: the one it started in, wherever the agent
 * has moved since (a repository of its own made in the session's folder, or one it stepped into).
 * When that repository can't be read now, or git finds another in its place, this throws, so the
 * stop hook tells the user the session wasn't checked instead of checking something else. Without
 * a record (hooks added mid-session, or no host folder or session id), `find` looks it up.
 * Resumed and compacted sessions keep the record.
 */
export function sessionRoot(agent: string, id: string, hostDir: string | undefined, find: () => string | null, opts: { fresh?: boolean } = {}): string | null {
  // A new session starts in the repository found now, and startSession records it.
  let recorded: { root: string; real: string } | null = null;
  try {
    recorded = hostDir && !opts.fresh ? recordedSessionRoot(agent, id, hostDir) : null;
  } catch (e) {
    throw new UntrustedRepoError((e as Error).message);
  }
  if (!recorded) return find();
  const { root, real } = recorded;
  let now: string;
  try {
    now = repoRoot(root);
  } catch (e) {
    throw new UntrustedRepoError(`the repository this session started in, ${root}, can't be read now: ${(e as Error).message}`);
  }
  // Against the real path it had at the start: a folder swapped for a link to another repository fails here.
  if (canonicalPath(now) !== real) throw new UntrustedRepoError(`the repository this session started in, ${root}, isn't a repository of its own any more: git finds ${now} there.`);
  return root;
}

export const SESSION_NOTE =
  'goalposts is checking this session. When you finish, it compares your changes with the code as it is now. ' +
  'If tests or checks were weakened (tests deleted, skipped or loosened, lint or type rules turned off, CI steps removed), it will send you back. ' +
  'Fix the code, not the checks. If a check really has to change, explain why to the user.';

/**
 * The hooks file Cursor reads for a workspace folder, as a path in the repository, or null when the
 * folder isn't in it. Cursor reads `.cursor/hooks.json` in the folder it opened, which can be a
 * folder inside the repository rather than its top.
 */
export function cursorHooksFile(root: string, hostDir: string | undefined): string | null {
  if (!hostDir) return null;
  // Spelled as on disk, not in canonicalPath's lower case on Windows: the path is looked up in git.
  const real = (p: string) => {
    try {
      return realpathSync.native(path.resolve(p));
    } catch {
      return path.resolve(p);
    }
  };
  const rel = path.relative(real(root), real(hostDir));
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return [...(rel ? rel.split(path.sep) : []), '.cursor', 'hooks.json'].join('/');
}

/**
 * The files of a commit's tree a session's rules come from (goalposts' settings and shared accepts,
 * and Cursor's hooks file for the workspace folder), copied to goalposts' own store, where the
 * agent can't prune them.
 */
export function pinPolicy(root: string, tree: string, hostDir?: string): string {
  // Cursor's, in the tree's own spelling (see spellingIn).
  const hooks = [...new Set(['.cursor/hooks.json', cursorHooksFile(root, hostDir)])].flatMap((p) => (p ? [spellingIn(root, tree, p)] : [])).filter((p) => p !== null);
  return pinPaths(root, tree, [CONFIG_FILE, SHARED_ACCEPT_FILE, ...hooks]);
}

/**
 * How a session's working tree is taken, at its start and every check after: with the ignored files
 * its own rules protect (extraProtected), read from the rules pinned at its start, so both ends take
 * the same files.
 */
export function sessionSnapshot(root: string, policyTree: string | undefined, baseline?: string): string {
  const opts: SnapshotOptions = { ...SESSION_SNAPSHOT, ...(baseline ? { baseline } : {}) };
  if (policyTree) {
    const { config } = loadConfig((p) => readPolicyBlob(root, policyTree, p), () => null);
    const m = new Matchers(config);
    opts.alsoRead = (p) => m.isProtected(p);
  }
  return snapshotWorktree(root, opts);
}

/**
 * Records where a session starts, unless it already has a record: a resumed or compacted session
 * keeps its original starting point. With restart, the starting point is taken again.
 */
export function startSession(ref: SessionRef, opts: { restart?: boolean; fresh?: boolean } = {}): string {
  // A session with no id can't be told from the last one without an id: a new one starts over.
  const over = opts.restart || (isAnonymous(ref.id) && opts.fresh);
  if (ref.hostDir) recordSessionRoot(ref.agent, ref.id, ref.hostDir, ref.root);
  const existing = loadSession(ref.root, ref.id);
  if (existing && !over) {
    // Resumed or compacted: it keeps its starting point, and a record from an older goalposts gets
    // its rules now, before the agent can commit any.
    if (!existing.policyTree) pinLater(ref, existing);
    return SESSION_NOTE;
  }
  // The rules and the last commit first, in a record of their own: Cursor doesn't wait for this
  // hook, so a commit the agent makes during a slow snapshot must become neither the commit the
  // session's rules are read from nor, through a record rebuilt from HEAD, where it starts.
  const startedAt = new Date().toISOString();
  const startTick = Number(process.hrtime.bigint());
  const { commit, tree: head } = headState(ref.root);
  const token = randomBytes(8).toString('hex');
  // Without the files a sparse checkout keeps off the disk, which the snapshots leave out as well.
  const record: Session = { id: ref.id, baseTree: withoutSparse(ref.root, head), policyTree: pinPolicy(ref.root, head, ref.hostDir), startedAt, startTick, agent: ref.agent, blocks: 0, acceptedSeen: loadAccepted(ref.root).map(acceptKey), starting: token, generation: token };
  const made = updateSession(ref.root, ref.id, (now) => {
    if (!now) return record;
    // Rebuilt from HEAD by another hook while this start got ready (Cursor doesn't wait for it):
    // no start of its own, so this one is, from the commit it began on.
    if (now.rebuilt && !existing) return record;
    // Another start of this session made it meanwhile: that one is the start. With restart, the
    // later of two restarts is, whichever got here first.
    if (!over) return now;
    if (now.startedAt === startedAt && now.startTick !== undefined && now.startTick > startTick) return now;
    return now.startedAt > startedAt ? now : record;
  });
  if (made?.starting !== token) return SESSION_NOTE;
  const snapshot = sessionSnapshot(ref.root, record.policyTree);
  // A commit or checkout while the snapshot was taken may be in it: the session then starts at the
  // commit it started on, and files already changed then show as its changes, which is said.
  // A HEAD that can't be read now has moved too.
  let moved = true;
  try {
    moved = headState(ref.root).commit !== commit;
  } catch {
    // moved
  }
  // Unless a later start has taken over the record since.
  updateSession(ref.root, ref.id, (now) => {
    if (now?.starting !== token) return now;
    const { starting: _, overlapped, ...rest } = now;
    if (moved) return { ...rest, pending: [...(now.pending ?? []), MOVED_NOTE] };
    if (overlapped) return { ...rest, pending: [...(now.pending ?? []), OVERLAP_NOTE] };
    return { ...rest, baseTree: snapshot };
  });
  return SESSION_NOTE;
}

const MOVED_NOTE =
  'goalposts: a commit was made, or another branch checked out, while this session was starting, so it is checked against the last commit before that. Files that were already changed when it started show as its changes.';
const OVERLAP_NOTE =
  'goalposts: the agent was already at work while this session was starting, so it is checked against the last commit before that. Files that were already changed when it started show as its changes.';
const UNFINISHED_NOTE =
  "goalposts: this session's start hadn't finished recording the working tree, so it was checked against the last commit when it started. Files that were already changed then show as its changes.";
/** Longer than any host lets a start hook run: a start marked as running this long was stopped. */
const START_ABANDONED_MS = 10 * 60 * 1000;

/**
 * A record from before sessions pinned their rules. Those at its start are gone: the last commit's
 * are taken, never the working tree's in its snapshot, and the user is told (policyLater).
 */
export function pinLater(ref: { root: string; id: string; hostDir?: string }, s: Session): Session {
  const policyTree = pinPolicy(ref.root, resolveTree(ref.root, 'HEAD'), ref.hostDir);
  return updateSession(ref.root, ref.id, (now) => (now && !now.policyTree && sameStart(now, s) ? { ...now, policyTree, policyLater: true } : now)) ?? s;
}

/**
 * The id a hook uses for a session its host gave none: one per agent and host folder, so sessions
 * in two folders of one repository keep a record each.
 */
export const anonymousId = (agent: string, hostDir?: string) => `(none) ${agent}${hostDir ? ` ${createHash('sha1').update(path.resolve(hostDir)).digest('hex').slice(0, 16)}` : ''}`;
export const isAnonymous = (id: string) => id.startsWith('(none) ');

/**
 * Whether a start begins a session anew: a new one (startup), or, for a session with no id, any
 * start that doesn't say it goes on with one (resume, compact), since nothing else tells it from
 * the last session with no id.
 */
export function freshStart(id: string, source: string | undefined): boolean {
  return source === 'startup' || (isAnonymous(id) && source !== 'resume' && source !== 'compact');
}

export function sessionFor(ref: SessionRef): Session {
  const s = loadSession(ref.root, ref.id);
  // A hook while the start is still taking its snapshot: the agent is at work, so its changes may
  // be in it, and the start keeps the last commit (see startSession).
  if (s?.starting !== undefined && !s.overlapped && Date.now() - Date.parse(s.startedAt) <= START_ABANDONED_MS) {
    updateSession(ref.root, ref.id, (now) => (now && now.starting === s.starting ? { ...now, overlapped: true } : now));
  }
  if (s) return s.policyTree ? s : pinLater(ref, s);
  // Hooks installed mid-session, or the session file is gone: fall back to the last commit. With no
  // record of which accepts existed at the start, every local accept is reported, and so is the rebuild.
  const head = resolveTree(ref.root, 'HEAD');
  const fallback: Session = { id: ref.id, baseTree: head, policyTree: pinPolicy(ref.root, head, ref.hostDir), startedAt: new Date().toISOString(), agent: ref.agent, blocks: 0, acceptedSeen: [], rebuilt: true, generation: randomBytes(8).toString('hex') };
  // A start that made one meanwhile wins.
  return updateSession(ref.root, ref.id, (now) => now ?? fallback) ?? fallback;
}

/**
 * Findings accepted on this machine that were not there when the session started and that the user
 * has not been told about. The accept command wants a terminal, but an agent with a shell can get
 * around that, so every new accept is shown to the user, who knows whether they made it. The time
 * written in an entry is never used to hide it, since whoever writes the entry chooses it.
 */
function newAccepts(root: string, session: Session, local: AcceptedEntry[]): string | null {
  // By what each accept covers, not its short id, which a second accept can be made to share.
  const short = (k: string) => /^[0-9a-f]{8}$/.test(k);
  const listed = session.acceptedSeen ?? [];
  // A record from an older goalposts lists short ids: the accept each names was there already. They
  // are swapped for what those accepts cover, once, so a later accept that shares one is still new;
  // a short id two accepts share can't say which was there, and both are reported.
  const oldIds = new Set(listed.filter(short));
  const named = new Map<string, number>();
  for (const e of local) if (oldIds.has(e.id)) named.set(e.id, (named.get(e.id) ?? 0) + 1);
  const seen = new Set([...listed.filter((k) => !short(k)), ...local.filter((e) => named.get(e.id) === 1).map(acceptKey)]);
  const fresh = local.filter((e) => !seen.has(acceptKey(e)));
  session.acceptedSeen = [...seen, ...fresh.map(acceptKey)];
  if (!fresh.length) return null;
  const list = inert(fresh.slice(0, 5).map((e) => `${e.id}${e.rule ? ` ${e.rule}` : ''}${e.file ? ` in ${e.file}` : ''} ("${clip(e.reason, 60)}")`).join('; '));
  const more = fresh.length > 5 ? ` and ${fresh.length - 5} more` : '';
  return `goalposts: ${fresh.length === 1 ? 'a finding was' : `${fresh.length} findings were`} accepted during this session: ${list}${more}. If you did not accept ${fresh.length === 1 ? 'it' : 'them'}, remove ${fresh.length === 1 ? 'it' : 'them'} from ${inert(acceptedFile(root))}.`;
}

/**
 * Checks everything the session changed. Blocks while a check is weakened, at most
 * maxBlocksPerSession times in a row, then hands the decision to the user. `mode` is the name
 * recorded in the history, e.g. claude-stop.
 */
export async function checkStop(ref: SessionRef, mode: string): Promise<StopResult> {
  const { root } = ref;
  const read = sessionFor(ref);
  const session: Session = { ...read };
  const notes: string[] = [];
  if (session.rebuilt) {
    notes.push('goalposts: there was no record of when this session started, so it was checked against the last commit. Changes committed during the session were not checked.');
    session.rebuilt = false;
  }
  if (session.policyLater) {
    notes.push('goalposts: this session started under an older goalposts, which kept no copy of its rules, so they are read from the last commit. Rules committed during the session count.');
    session.policyLater = false;
  }
  const told = session.pending ?? [];
  notes.push(...told);
  // A start that never finished its snapshot: the record keeps the last commit as the start.
  const abandoned = session.starting !== undefined && Date.now() - Date.parse(session.startedAt) > START_ABANDONED_MS;
  if (session.starting !== undefined) notes.push(UNFINISHED_NOTE);
  // Read once: the accepts the user is told about are the ones findings are matched against.
  const local = loadAccepted(root);
  const accepts = newAccepts(root, session, local);
  if (accepts) notes.push(accepts);
  /** Only a clean check starts the count over. A repeated finding can go to the user without a block. */
  const done = (result: 'clean' | 'reported' | { text: (attempt: number) => string; max: number; tree: string }): StopResult => {
    const block = typeof result === 'object' ? result : undefined;
    let attempt = 0;
    // Into the record as it is now: a start may have swapped its snapshot in since it was read, and
    // a later start (/clear) made a record of its own, which this check's counts don't belong in.
    // Another stop of this start may have counted since, so the counts are taken from it.
    const kept = updateSession(root, session.id, (now) => {
      if (!now || !sameStart(now, read)) return now;
      // Short ids from an older goalposts were swapped for what they cover (newAccepts).
      const seen = [...new Set([...(now.acceptedSeen ?? []), ...(session.acceptedSeen ?? [])])].filter((k) => !/^[0-9a-f]{8}$/.test(k));
      const next: Session = { ...now, acceptedSeen: seen, rebuilt: false, policyLater: false };
      const counted = now.blocks ?? 0;
      if (block) {
        if (counted < block.max && !(counted > 0 && now.lastBlockedTree === block.tree)) {
          attempt = counted + 1;
          next.blocks = attempt;
          next.lastBlockedTree = block.tree;
        }
      } else if (result === 'clean' && counted === read.blocks && now.lastBlockedTree === read.lastBlockedTree) {
        // Clean: the count starts over, unless another stop has counted since this one read it.
        next.blocks = 0;
        delete next.lastBlockedTree;
      }
      const left = (now.pending ?? []).filter((n) => !told.includes(n));
      if (left.length) next.pending = left;
      else delete next.pending;
      if (abandoned && now.starting === read.starting) delete next.starting;
      return next;
    });
    // A record gone or taken over by a later start: this check's result still stands.
    if (block && (!kept || !sameStart(kept, read))) attempt = session.blocks + 1;
    return { ...(block && attempt ? { block: block.text(attempt), attempt, max: block.max } : {}), notes, ...(accepts ? { accepts } : {}) };
  };

  // Taken like the start of the session, so ignored configs and sparse entries count alike at both ends.
  const head = sessionSnapshot(root, session.policyTree, session.baseTree);
  if (head === session.baseTree) return done('clean');
  const cs = buildChangeSet({ root, baseTree: session.baseTree, headTree: head, policyTree: session.policyTree, baseLabel: `session start (${session.startedAt.slice(0, 16).replace('T', ' ')})`, headLabel: 'working tree' });
  if (!cs.files.length) return done('clean');
  const { report, config } = await runChecks(cs, { task: loadTask(root), accepted: loadAccepted(root, cs.readPolicy, local) });
  saveLastReport(root, report);
  const blockers = blocking(report, config);
  // Sent back and changed nothing: the agent has made its case, so sending it back again only
  // repeats the same answer. The user hears about it instead.
  const unchanged = blockers.length > 0 && session.blocks > 0 && session.lastBlockedTree === head;
  const canBlock = blockers.length > 0 && !unchanged && session.blocks < config.maxBlocksPerSession;
  if (canBlock) {
    const max = config.maxBlocksPerSession;
    const result = done({ text: (attempt) => formatForAgent(blockers, report, { attempt, max }), max, tree: head });
    appendHistory(root, report, mode, { session: session.id, blocked: result.block !== undefined });
    // Another stop sent the agent back about this meanwhile, as often as it may be.
    if (result.block === undefined) result.notes.push(`goalposts: ${blockers.length} weakened check${blockers.length === 1 ? '' : 's'} still in this session. Run \`goalposts report --session\` to review.`);
    return result;
  }
  appendHistory(root, report, mode, { session: session.id, blocked: false });
  if (unchanged) {
    notes.push(`goalposts: the agent was sent back about ${blockers.length === 1 ? 'a weakened check' : `${blockers.length} weakened checks`} and left ${blockers.length === 1 ? 'it' : 'them'} as ${blockers.length === 1 ? 'it was' : 'they were'}; its last message should say why. Run \`goalposts report --session\` to review, and \`goalposts accept <id>\` if the change is intended.`);
    return done('reported');
  }
  if (blockers.length) {
    notes.push(`goalposts: ${blockers.length} weakened check${blockers.length === 1 ? '' : 's'} still in this session after ${session.blocks} attempt${session.blocks === 1 ? '' : 's'}. Run \`goalposts report --session\` to review.`);
    return done('reported');
  }
  const warnings = report.counts.warning;
  if (warnings) notes.push(`goalposts: ${warnings} warning${warnings === 1 ? '' : 's'} in this session's changes. Run \`goalposts report --session\` to review.`);
  return done('clean');
}

/**
 * Checks one edited file against the session start, for feedback while the agent still has the
 * context. Returns the findings written for the agent, or null when there is nothing to say.
 * `filePath` may be relative to `cwd` (or the root when cwd is not given).
 */
export async function checkEdit(ref: SessionRef, filePath: string, cwd?: string): Promise<string | null> {
  const { root } = ref;
  const abs = path.resolve(cwd || root, filePath);
  const rel = relativeToRoot(root, abs);
  if (rel === null) return null;
  // A name the host gave as text that may stand for bytes that aren't UTF-8 can't be found for sure,
  // here or in git: the stop check, which lists files by their bytes, takes it.
  if (rel.includes('\uFFFD') || isLossy(rel)) return null;
  const session = sessionFor(ref);
  const baseTree = session.baseTree;
  const edited = readRepoFile(root, abs);
  if (edited === undefined) return null;
  const bytes = edited?.bytes ?? null;
  const baseBlob = blobId(root, baseTree, rel);
  const headBlob = bytes ? hashBytes(root, rel, bytes) : null;
  const before = baseBlob ? readBlob(root, baseTree, rel).text : null;
  const after = bytes && bytes.length <= MAX_TEXT_BYTES && !bytes.subarray(0, 8000).includes(0) ? bytes.toString('utf8') : null;
  const oldMode = baseBlob ? (entryMode(root, baseTree, rel) ?? undefined) : undefined;
  const newMode = edited ? worktreeMode(root, edited.executable, oldMode ?? null) : undefined;
  const change = singleFileChange(root, rel, baseBlob, headBlob, before, after, {}, { oldMode, newMode });
  if (!change) return null;
  const readBase = (p: string) => readBlob(root, baseTree, p).text;
  // The rules come from the last commit when the session started, as for the stop check.
  const readPolicy = (p: string) => readPolicyBlob(root, session.policyTree ?? baseTree, p);
  const cs: ChangeSet = { root, baseLabel: 'session start', headLabel: 'working tree', baseTree, headTree: '', files: [change], readBase, readHead: (p) => (p === rel ? change.after : null), readPolicy };
  // A lefthook config: whether there are two now depends on the others as they are on disk.
  if (lefthookRank(foldsCase(root))(rel) >= 0) cs.lefthookNow = lefthookOnDisk(root);
  const { config } = loadConfig(readPolicy, () => null);
  const m = new Matchers(config);
  if (m.isIgnored(rel) && !m.isProtected(rel)) return null;
  const { report } = await runChecks(cs, { config, groups: [testRules, configRules, ciRules, guardRules, suppressRules], accepted: loadAccepted(root, readPolicy) });
  const live = report.findings.filter((f) => !f.accepted && f.severity !== 'info');
  if (!live.length) return null;
  return formatForAgent(live, report, { file: rel });
}

/**
 * The main lefthook configs on disk, read as the edit check reads a file. One that is there but
 * can't be read (a link, a FIFO, too large) is there all the same, with no blob.
 */
function lefthookOnDisk(root: string): [string, string][] {
  // By the names on disk, as a tree lists them: on macOS Lefthook.yml is the config, and is named so.
  const folds = foldsCase(root);
  const rank = lefthookRank(folds);
  const list = (dir: string) => {
    try {
      return readdirSync(path.join(root, dir)).map((n) => (dir ? `${dir}/${n}` : n));
    } catch {
      return [];
    }
  };
  const top = list('');
  const all = [...top, ...top.filter((p) => (folds ? foldFileName(p) : p) === '.config').flatMap((d) => list(d))];
  return all
    .filter((p) => rank(p) >= 0)
    .sort((a, b) => rank(a) - rank(b))
    .flatMap((name): [string, string][] => {
      const file = readRepoFile(root, path.join(root, ...name.split('/')));
      if (file === null) return [];
      return [[name, file ? hashBytes(root, name, file.bytes) : '']];
    });
}

/** For the user when a stop check crashed: the agent was let go, so the session is unchecked. */
export function failureNote(message: string): string {
  return `goalposts could not check this session (${inert(clip(message, 120))}). Run \`goalposts check --session\` before trusting its changes.`;
}

/**
 * Path of abs inside the repo, or null when it is outside. Git reports the root with symlinks
 * resolved (/private/var on macOS) while the agent may send the unresolved path (/var), so both
 * sides are resolved; a deleted file is resolved through its nearest existing parent.
 */
export function relativeToRoot(root: string, abs: string): string | null {
  // The native call expands Windows short names (RUNNER~1), which git never uses.
  const real = (p: string): string => {
    try {
      return realpathSync.native(p);
    } catch {
      const parent = path.dirname(p);
      return parent === p ? p : path.join(real(parent), path.basename(p));
    }
  };
  const rel = path.relative(real(root), real(abs)).split(path.sep).join('/');
  // `..foo` is a name in the root; only `..` itself, or `../`, climbs out of it.
  return rel === '' || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) ? null : rel;
}

const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_EDITED_BYTES = 64 * 1024 * 1024;

/**
 * The edited file's bytes, read once and used for both its hash and its text. The agent could swap
 * the file for a link to one outside the repository between the check that it is inside and the
 * read, and this hook runs outside its sandbox. So the file is opened without following a link at
 * its name, and kept only if, once open, the path still leads to that same file in the repository.
 * Null when it isn't there (deleted); undefined when it isn't a plain file in the repository, or is
 * too big to read, and the edit isn't checked here (the Stop check still sees it).
 */
export function readRepoFile(root: string, abs: string): { bytes: Buffer; executable: boolean } | null | undefined {
  // An edit made through a link is left to the stop check, which judges links: read here, the
  // target would be checked under the link's name.
  // Gone, or a folder on the way is now a file (ENOTDIR): the file was deleted.
  const gone = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
  try {
    if (lstatSync(abs).isSymbolicLink()) return undefined;
  } catch (e) {
    return gone(e) ? null : undefined;
  }
  let real: string;
  try {
    real = realpathSync.native(abs);
  } catch (e) {
    return gone(e) && !existsSync(abs) ? null : undefined;
  }
  if (relativeToRoot(root, real) === null) return undefined;
  let fd: number;
  try {
    // Non-blocking: opening a FIFO with no writer would otherwise wait until the hook is killed.
    fd = openSync(real, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  } catch {
    return undefined;
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.size > MAX_EDITED_BYTES) return undefined;
    const now = statSync(real, { bigint: true });
    if (realpathSync.native(abs) !== real || now.dev !== opened.dev || now.ino !== opened.ino) return undefined;
    // No more than the limit, though the file grows after its size above was taken. Into one buffer,
    // keeping a copy of only what each read gave: a file cut short and then grown a little at a time
    // would otherwise hold a buffer of its first size for every read.
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.alloc(Math.min(Math.max(Number(opened.size) + 1, 64 * 1024), MAX_EDITED_BYTES + 1));
    for (;;) {
      const got = readSync(fd, scratch, 0, Math.min(scratch.length, MAX_EDITED_BYTES + 1 - total), null);
      if (got === 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, got)));
      total += got;
      if (total > MAX_EDITED_BYTES) return undefined;
    }
    // Executable as git reads it: by the owner's bit only.
    return { bytes: Buffer.concat(chunks, total), executable: (opened.mode & 0o100n) !== 0n };
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}
