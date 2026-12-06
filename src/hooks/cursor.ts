import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { checkEdit, checkStop, findRoot, parseJson, startSession, type SessionRef } from './session.js';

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

/**
 * The repository this hook belongs to. Project hooks run from their project's root, so in a
 * workspace with several folders the one that holds the current directory wins; otherwise the
 * first workspace root, then CURSOR_PROJECT_DIR.
 */
function rootFor(input: Partial<CursorInput>): string | null {
  const roots = (Array.isArray(input.workspace_roots) ? input.workspace_roots : []).filter((r): r is string => typeof r === 'string');
  const repos = roots.map((r) => findRoot(r)).filter((r): r is string => r !== null);
  const here = findRoot(process.cwd());
  return repos.find((r) => r === here) ?? repos[0] ?? findRoot(input.cwd, process.env.CURSOR_PROJECT_DIR) ?? null;
}

function refFor(input: Partial<CursorInput>): SessionRef | null {
  const root = rootFor(input);
  return root ? { root, id: input.conversation_id || input.session_id || 'default', agent: 'cursor' } : null;
}

export async function sessionStart(raw: string): Promise<string> {
  const ref = refFor(parseJson<CursorInput>(raw));
  if (!ref) return '';
  return JSON.stringify({ additional_context: startSession(ref) });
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

/** Whether this repo's .cursor/hooks.json runs goalposts' own Cursor hook for this event. */
export function hasCursorHook(root: string, hook: string): boolean {
  const file = path.join(root, '.cursor', 'hooks.json');
  if (!existsSync(file)) return false;
  try {
    return readFileSync(file, 'utf8').includes(`hook ${hook}`);
  } catch {
    return false;
  }
}
