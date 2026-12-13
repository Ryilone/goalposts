import { anonymousId, checkEdit, checkStop, failureNote, findRoot, freshStart, parseJson, sessionRoot, startSession, type SessionRef } from './session.js';

/**
 * Codex hooks, installed in the trusted project's .codex/hooks.json. Docs:
 * https://developers.openai.com/codex/hooks (now served at https://learn.chatgpt.com/docs/hooks);
 * wire schemas: https://github.com/openai/codex/tree/main/codex-rs/hooks/schema/generated
 *
 * - Every hook gets session_id, transcript_path, cwd ("Commands run with the session cwd as their
 *   working directory"), hook_event_name and model.
 * - SessionStart: input source (startup | resume | clear | compact | fork); output
 *   hookSpecificOutput.additionalContext, "added as extra developer context".
 * - PostToolUse with matcher apply_patch (Codex's file edit tool): tool_input.command holds the
 *   patch text, so the edited paths come from its "*** Add/Update/Delete File:" and "*** Move to:"
 *   lines. Output hookSpecificOutput.additionalContext.
 * - Stop: input turn_id, stop_hook_active; output { decision: "block", reason } makes Codex continue
 *   with reason as a new user prompt; systemMessage is "surfaced as a warning in the UI". Codex has no
 *   cap on continuations of its own, so maxBlocksPerSession is the only limit.
 * - Output objects are checked strictly (additionalProperties: false), so only those keys are sent.
 */

interface CodexInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  source?: string;
  turn_id?: string;
  stop_hook_active?: boolean;
  tool_name?: string;
  tool_input?: { command?: unknown };
}

/**
 * Codex's cwd is the session's working directory, which Codex also runs the hook in. Unlike Claude
 * Code's, it does not follow the agent: each shell command names its own workdir, and a `cd` inside
 * one doesn't move the session.
 */
function refFor(input: Partial<CodexInput>, fresh = false): SessionRef | null {
  const id = input.session_id || anonymousId('codex', input.cwd);
  // The agent can still write in that folder: a repository it makes there isn't the session's (see sessionRoot).
  const root = sessionRoot('codex', id, input.cwd, () => findRoot(input.cwd), { fresh });
  return root ? { root, id, agent: 'codex', hostDir: input.cwd } : null;
}

export async function sessionStart(raw: string): Promise<string> {
  const input = parseJson<CodexInput>(raw);
  // Only a new session looks its repository up; /clear starts over in the one recorded.
  const fresh = freshStart(input.session_id || anonymousId('codex', input.cwd), input.source);
  const ref = refFor(input, fresh);
  if (!ref) return '';
  // Resumed, compacted and forked sessions keep their starting point; /clear starts over.
  const note = startSession(ref, { restart: input.source === 'clear', fresh });
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: note } });
}

export async function stop(raw: string): Promise<string> {
  const ref = refFor(parseJson<CodexInput>(raw));
  if (!ref) return '';
  const result = await checkStop(ref, 'codex-stop');
  const msg = result.notes.join('\n');
  if (!result.block && !msg) return '';
  return JSON.stringify({ ...(result.block ? { decision: 'block', reason: result.block } : {}), ...(msg ? { systemMessage: msg } : {}) });
}

/** Files an apply_patch patch adds, updates, deletes or moves to, as written in the patch. */
export function patchedFiles(patch: string): string[] {
  const files: string[] = [];
  for (const line of patch.split('\n')) {
    const m = /^\s*\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/.exec(line);
    if (m && !files.includes(m[1]!)) files.push(m[1]!);
  }
  return files;
}

export async function postEdit(raw: string): Promise<string> {
  const input = parseJson<CodexInput>(raw);
  if (input.tool_name !== undefined && input.tool_name !== 'apply_patch') return '';
  const ref = refFor(input);
  const patch = input.tool_input?.command;
  if (!ref || typeof patch !== 'string') return '';
  const found: string[] = [];
  for (const file of patchedFiles(patch).slice(0, 20)) {
    const text = await checkEdit(ref, file, input.cwd);
    if (text) found.push(text);
  }
  if (!found.length) return '';
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: found.join('\n\n') } });
}

/** Printed when the Stop hook crashed: Codex shows systemMessage to the user as a warning. */
export function stopFailed(message: string): string {
  return JSON.stringify({ systemMessage: failureNote(message) });
}
