import { createHash } from 'node:crypto';
import path from 'node:path';
import { blobId, findProgram, readPolicyBlob, resolveTree, spellingIn } from '../git.js';
import { CURSOR_HOOKS, isPinnedCli, parseHookCommand } from '../init.js';
import { matcherCovers } from '../rules/guard.js';
import { canonicalPath, loadSession } from '../store.js';
import { anonymousId, checkEdit, checkStop, cursorHooksFile, readRepoFile, failureNote, findRoot, parseJson, sessionRoot, startSession, type SessionRef } from './session.js';

/**
 * Cursor agent hooks, installed in the project's .cursor/hooks.json. Cursor's docs now live at
 * docs.grok.com (cursor.com/docs/agent/hooks redirects there):
 * https://docs.grok.com/build/agents-window/hooks
 *
 * - sessionStart: input session_id (same as conversation_id); output additional_context. It is
 *   fire-and-forget: the agent loop does not wait for it.
 * - postToolUse with matcher "Write" (the tool Cursor uses for file edits): input tool_name,
 *   tool_input, cwd; output additional_context, "injected into the conversation after the tool result".
 * - stop: input status ("completed" | "aborted" | "error") and loop_count; output followup_message,
 *   which Cursor "will automatically submit as the next user message". Cursor caps these follow-ups
 *   per script with loop_limit (default 5, null for no cap).
 * - Every hook also gets conversation_id, generation_id, hook_event_name, cursor_version and
 *   workspace_roots. Project hooks run from the project root.
 *
 * Cursor's stop hook has no way to show the user a message without sending the agent back, so what
 * goalposts tells the user in Claude Code goes into the follow-up here, worded for the agent to relay.
 */

export interface CursorInput {
  conversation_id?: string;
  session_id?: string;
  generation_id?: string;
  hook_event_name?: string;
  cursor_version?: string;
  workspace_roots?: string[];
  status?: string;
  loop_count?: number;
  tool_name?: string;
  tool_input?: unknown;
  cwd?: string;
}

/** True for input sent by Cursor: every Cursor hook gets cursor_version and workspace_roots. */
export function isCursorInput(input: object): boolean {
  const i = input as CursorInput;
  return typeof i.cursor_version === 'string' || Array.isArray(i.workspace_roots);
}

const workspaceRoots = (input: Partial<CursorInput>) => (Array.isArray(input.workspace_roots) ? input.workspace_roots : []).filter((r): r is string => typeof r === 'string' && r.length > 0);

/**
 * The workspace root a hook runs for: the innermost one that holds the hook's folder (project hooks
 * run from their project's root, so with /repo and /repo/sub open, sub's hooks are sub's), else the
 * first. Both come from Cursor, not from the agent. The session's start is recorded under it.
 */
export function hostRoot(input: Partial<CursorInput>): string | undefined {
  const roots = workspaceRoots(input);
  const here = canonicalPath(process.cwd());
  const depth = (r: string) => {
    const c = canonicalPath(r);
    return here === c || here.startsWith(c.endsWith(path.sep) ? c : c + path.sep) ? c.length : -1;
  };
  const holding = roots.filter((r) => depth(r) >= 0).sort((a, b) => depth(b) - depth(a));
  return holding[0] ?? roots[0] ?? process.env.CURSOR_PROJECT_DIR;
}

/**
 * The repository this hook belongs to: its own workspace root's. Only when that isn't a repository,
 * another workspace root's (one git can't read is passed over: it isn't this hook's), then
 * CURSOR_PROJECT_DIR, then the payload's cwd, which can follow the agent's `cd`.
 */
export function rootFor(input: Partial<CursorInput>): string | null {
  const mine = hostRoot(input);
  const roots = workspaceRoots(input);
  if (mine !== undefined && roots.includes(mine)) {
    const own = findRoot(mine);
    if (own) return own;
  }
  for (const r of roots) {
    if (r === mine) continue;
    try {
      const other = findRoot(r);
      if (other) return other;
    } catch {
      // another folder's repository, broken: not this hook's
    }
  }
  return findRoot(process.env.CURSOR_PROJECT_DIR, input.cwd);
}

function refFor(input: Partial<CursorInput>, fresh = false): SessionRef | null {
  const hostDir = hostRoot(input);
  const id = input.conversation_id || input.session_id || anonymousId('cursor', hostDir);
  const root = sessionRoot('cursor', id, hostDir, () => rootFor(input), { fresh });
  return root ? { root, id, agent: 'cursor', hostDir } : null;
}

export async function sessionStart(raw: string): Promise<string> {
  // Cursor sends sessionStart once, when a conversation begins.
  const ref = refFor(parseJson<CursorInput>(raw), true);
  if (!ref) return '';
  return JSON.stringify({ additional_context: startSession(ref, { fresh: true }) });
}

const FOR_USER = 'goalposts has a message for the user. Repeat it to the user word for word, then stop; do not change any files because of it:';

export async function stop(raw: string): Promise<string> {
  const input = parseJson<CursorInput>(raw);
  // The user stopped the agent, or it failed: sending it back would override that.
  if (input.status && input.status !== 'completed') return '';
  const ref = refFor(input);
  if (!ref) return '';
  const result = await checkStop(ref, 'cursor-stop');
  const parts: string[] = [];
  if (result.block) {
    parts.push(result.block);
    if (result.attempt !== undefined && result.attempt >= (result.max ?? 0)) {
      parts.push('This is the last time goalposts sends you back in this session. If you cannot fix these without weakening the checks, stop and tell the user which checks you changed and why.');
    }
  }
  // Accepts made during the session must reach the user. Other notes (the session was rebuilt,
  // goalposts gave up, warnings) are not worth another agent turn here; `goalposts report --session` has them.
  if (result.accepts) parts.push(`${FOR_USER}\n${result.accepts}`);
  const quiet = result.notes.filter((n) => n !== result.accepts);
  if (quiet.length) process.stderr.write(`${quiet.join('\n')}\n`);
  return parts.length ? JSON.stringify({ followup_message: parts.join('\n\n') }) : '';
}

/**
 * Printed when the stop hook crashed. Cursor's only answer is a follow-up, which sends the agent
 * back, so it goes out on the first stop of a run of follow-ups only (loop_count 0): it asks the
 * agent to tell the user the session went unchecked, and a crash that keeps happening can't keep
 * the agent going. A crash could be provoked on purpose, so it must not pass in silence.
 */
export function stopFailed(message: string, raw: string): string {
  const input = parseJson<CursorInput>(raw);
  if (input.status && input.status !== 'completed') return '';
  if (input.loop_count !== 0) return '';
  return JSON.stringify({ followup_message: `${FOR_USER}\n${failureNote(message)}` });
}

/** The edited file's path from a Write tool call. Cursor documents tool_input as an object; a JSON string is also read. */
function editedPath(toolInput: unknown): string | null {
  let v = toolInput;
  if (typeof v === 'string') v = parseJson<{ file_path?: unknown }>(v);
  const p = (v as { file_path?: unknown } | null)?.file_path;
  return typeof p === 'string' && p ? p : null;
}

export async function postEdit(raw: string): Promise<string> {
  const input = parseJson<CursorInput>(raw);
  if (input.tool_name !== undefined && input.tool_name !== 'Write') return '';
  const ref = refFor(input);
  const filePath = editedPath(input.tool_input);
  if (!ref || !filePath) return '';
  const text = await checkEdit(ref, filePath, input.cwd);
  return text ? JSON.stringify({ additional_context: text }) : '';
}

const CURSOR_EVENT: Record<string, string> = { 'cursor-session-start': 'sessionStart', 'cursor-post-edit': 'postToolUse', 'cursor-stop': 'stop' };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(CURSOR_EVENT, null);

/**
 * A goalposts hook command in a form `goalposts init` writes that runs code out of the agent's reach:
 * the bare name, or node with the pinned copy's cli.js, which is in the state folder. `npx
 * goalposts` runs node_modules/.bin/goalposts, and any other cli.js could be one the agent wrote
 * (in the repository, or in $TMPDIR, which the sandbox lets it write too), so with those Cursor's
 * hook could run the agent's code and nothing would check.
 */
function isOurCommand(command: string, hook: string, root: string): boolean {
  const c = parseHookCommand(command);
  if (!c || c.hook !== hook || c.runner === 'npx') return false;
  // The bare name counts only if what the shell would run for it is a program outside the
  // repository: with the documented install (a devDependency run through npx) it isn't on PATH,
  // and Cursor's hook would run nothing.
  if (c.runner === 'bare') return findProgram('goalposts', root) !== null;
  return c.cli !== undefined && path.isAbsolute(c.cli) && isPinnedCli(c.cli);
}

const ENTRY_KEYS = new Set(['command', 'matcher', 'timeout', 'loop_limit']);

/** A day: past this a timeout is no longer a plain number to Node's timers either. */
const LONGEST = 86_400;

/**
 * An entry that asks no less than the one init writes, judged against init's own entry rather than
 * the guard's looser warning limits: at least as long to finish, a matcher that covers as much, the
 * same loop_limit (none: goalposts counts its own follow-ups), and no field Cursor might read as a
 * way to turn it off. Claude's hooks step aside for it, so anything less would let the agent through.
 */
function asksNoLess(entry: Record<string, unknown>, hook: string): boolean {
  const wanted = CURSOR_HOOKS.find(([, h]) => h === hook)?.[2];
  if (!wanted || Object.keys(entry).some((k) => !ENTRY_KEYS.has(k))) return false;
  const t = entry.timeout;
  if (typeof t !== 'number' || !Number.isFinite(t) || t < (wanted.timeout ?? 0) || t > LONGEST) return false;
  if (!matcherCovers(wanted.matcher, entry.matcher)) return false;
  return !('loop_limit' in wanted) || entry.loop_limit === wanted.loop_limit;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Whether bytes are a blob's, by the id git would give them (SHA-1, or SHA-256 in a repository that
 * uses it). Not by its text: a byte that isn't UTF-8 decodes as U+FFFD, the same as U+FFFD itself.
 */
function sameBlob(id: string | null, bytes: Buffer): boolean {
  if (!id) return false;
  return createHash(id.length === 64 ? 'sha256' : 'sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === id;
}

/**
 * Whether Cursor will run goalposts' own hook for this event, so the Claude-format hooks can step
 * aside. The agent can edit and commit files, so the hooks file is read from the last commit when
 * the session started (copied outside the repo), or from HEAD before a session exists; the working copy has to
 * be unchanged, and the hook has to be one goalposts installs, under the right event.
 */
export function hasCursorHook(root: string, hook: string, sessionId: string | undefined, hostDir: string | undefined): boolean {
  // The file Cursor reads for the folder it opened, which can be inside the repository.
  const rel = cursorHooksFile(root, hostDir);
  const event = CURSOR_EVENT[hook];
  if (!event || !rel) return false;
  try {
    const session = sessionId ? loadSession(root, sessionId) : null;
    if (sessionId && hook !== 'cursor-session-start' && !session) return false;
    // From the last commit when the session started: a hooks file left uncommitted then is the agent's as much as any.
    // A record from before policy pins: the last commit's file, never the working tree's in its snapshot.
    // HEAD resolved once, so the blob compared with the working file is the one parsed below.
    const rules = session?.policyTree ?? resolveTree(root, 'HEAD');
    const spelled = spellingIn(root, rules, rel);
    const trusted = spelled === null ? null : readPolicyBlob(root, rules, spelled);
    if (trusted === null) return false;
    // A plain file in the repository, byte for byte the same: not a link, a FIFO (which would hang
    // the hook), or more than the edit check reads.
    const working = readRepoFile(root, path.join(root, rel));
    if (!working || !sameBlob(blobId(root, rules, spelled!), working.bytes)) return false;
    // Cursor requires a schema version; a document without one may not be read at all.
    const doc = JSON.parse(trusted) as unknown;
    if (!isRecord(doc) || !Number.isInteger(doc.version) || (doc.version as number) < 1 || !isRecord(doc.hooks)) return false;
    const entries = doc.hooks[event];
    if (!Array.isArray(entries)) return false;
    return entries.some((entry) => isRecord(entry) && typeof entry.command === 'string' && isOurCommand(entry.command, hook, root) && asksNoLess(entry, hook));
  } catch {
    return false;
  }
}
