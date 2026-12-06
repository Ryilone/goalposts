import { hasCursorHook, isCursorInput } from './cursor.js';
import { checkEdit, checkStop, failureNote, findRoot, parseJson, startSession, type SessionRef } from './session.js';

/**
 * Claude Code hooks: SessionStart, PostToolUse (Edit|Write|MultiEdit) and Stop, installed in
 * .claude/settings.json. https://code.claude.com/docs/en/hooks
 *
 * Cursor also runs the hooks in .claude/settings.json, with its own input fields
 * (https://docs.grok.com/build/agents-window/reference/third-party-hooks). When the repo has the
 * goalposts Cursor hooks as well, these step aside under Cursor so each check runs once.
 */

interface HookInput {
  session_id?: string;
  cwd?: string;
  source?: string;
  stop_hook_active?: boolean;
  tool_name?: string;
  tool_input?: { file_path?: string };
  /** Sent by Cursor instead of session_id and cwd. */
  conversation_id?: string;
  workspace_roots?: string[];
}

/**
 * The repository a hook call is about. The payload's cwd follows the agent's `cd`, so an agent could
 * step into a repository of its own (`git init sub && cd sub`) and have that one checked instead.
 * CLAUDE_PROJECT_DIR is set by Claude Code to the folder the session was started in, so its
 * repository wins, and a cwd in another repository is ignored. Cursor's workspace_roots come from
 * the editor. The payload's cwd counts only when neither is a repository.
 */
function rootFor(input: Partial<HookInput>): string | null {
  const workspace = Array.isArray(input.workspace_roots) && typeof input.workspace_roots[0] === 'string' ? input.workspace_roots[0] : undefined;
  return findRoot(process.env.CLAUDE_PROJECT_DIR, workspace, input.cwd);
}

function refFor(input: Partial<HookInput>, cursorHook: string): SessionRef | null {
  const root = rootFor(input);
  if (!root) return null;
  const id = input.session_id || input.conversation_id || 'default';
  if (isCursorInput(input) && hasCursorHook(root, cursorHook, id)) return null;
  return { root, id, agent: 'claude-code' };
}

export async function sessionStart(raw: string): Promise<string> {
  const input = parseJson<HookInput>(raw);
  const ref = refFor(input, 'cursor-session-start');
  if (!ref) return '';
  // Keep the original starting point when a session is resumed or compacted.
  return startSession(ref, { restart: input.source === 'clear' });
}

export async function stop(raw: string): Promise<string> {
  const ref = refFor(parseJson<HookInput>(raw), 'cursor-stop');
  if (!ref) return '';
  const result = await checkStop(ref, 'claude-stop');
  const msg = result.notes.join('\n');
  if (!result.block && !msg) return '';
  return JSON.stringify({ ...(result.block ? { decision: 'block', reason: result.block } : {}), ...(msg ? { systemMessage: msg } : {}) });
}

export async function postEdit(raw: string): Promise<string> {
  const input = parseJson<HookInput>(raw);
  const ref = refFor(input, 'cursor-post-edit');
  const filePath = input.tool_input?.file_path;
  if (!ref || !filePath) return '';
  const text = await checkEdit(ref, filePath, input.cwd);
  return text ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } }) : '';
}

/** Printed when the Stop hook crashed: the agent goes on, and the user hears the session is unchecked (systemMessage). */
export function stopFailed(message: string): string {
  return JSON.stringify({ systemMessage: failureNote(message) });
}
