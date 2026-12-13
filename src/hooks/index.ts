import { GitError } from '../git.js';
import { inert } from '../output/inert.js';
import * as claude from './claude.js';
import * as codex from './codex.js';
import * as cursor from './cursor.js';
import { POST_EDIT_CHECK_DEADLINE_MS, runHookInTrustedWorker, STOP_CHECK_DEADLINE_MS, type DeadlineHook } from './deadline.js';
import { readStdin } from './session.js';

interface Hook {
  run(raw: string): Promise<string>;
  /** What to print when run threw, so the user hears that the session went unchecked. Gets the hook's input too. */
  failed?(message: string, raw: string): string;
}

// Give each check its own worker so the deadline can interrupt a synchronous reader.
function checked(name: DeadlineHook): Hook['run'] {
  const limit = name.endsWith('-stop') ? STOP_CHECK_DEADLINE_MS : POST_EDIT_CHECK_DEADLINE_MS;
  return (raw) => runHookInTrustedWorker(name, raw, limit);
}

/** Every `goalposts hook <name>`. The names are written into each agent's config by init. */
export const HOOKS: Record<string, Hook> = {
  'claude-session-start': { run: claude.sessionStart },
  'claude-stop': { run: checked('claude-stop'), failed: claude.stopFailed },
  'claude-post-edit': { run: checked('claude-post-edit') },
  'cursor-session-start': { run: cursor.sessionStart },
  // Cursor's stop hook can only answer with a follow-up, which sends the agent back, so a crash is
  // passed on once per run of follow-ups (loop_count 0), for the agent to tell the user.
  'cursor-stop': { run: checked('cursor-stop'), failed: cursor.stopFailed },
  'cursor-post-edit': { run: checked('cursor-post-edit') },
  'codex-session-start': { run: codex.sessionStart },
  'codex-stop': { run: checked('codex-stop'), failed: codex.stopFailed },
  'codex-post-edit': { run: checked('codex-post-edit') },
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(HOOKS, null);

export interface HookResult {
  code: number;
  /** What goes to stdout, for the agent to read; empty for nothing. */
  out: string;
  /** What goes to stderr. */
  err: string;
}

/** Runs one hook on its input. Never throws: a hook that fails lets the agent go on. */
export async function callHook(name: string, raw: string): Promise<HookResult> {
  const hook = Object.hasOwn(HOOKS, name) ? HOOKS[name] : undefined;
  if (!hook) return { code: 2, out: '', err: `goalposts: unknown hook ${inert(name)}\n` };
  try {
    return { code: 0, out: await hook.run(raw), err: '' };
  } catch (err) {
    // A broken hook must never trap the agent: let it continue, but make sure the user knows
    // this session was not checked, since a crash could also be provoked on purpose.
    const msg = err instanceof GitError || err instanceof Error ? err.message : String(err);
    let out = '';
    try {
      out = hook.failed?.(msg, raw) ?? '';
    } catch {
      // nothing more to say
    }
    // The message can name a file from the repository: inert, as the agent's harness shows it.
    return { code: 0, out, err: `goalposts hook ${name} failed: ${inert(msg)}\n` };
  }
}

export async function runHook(name: string): Promise<number> {
  const { code, out, err } = await callHook(name, await readStdin());
  if (err) process.stderr.write(err);
  if (out) process.stdout.write(`${out}\n`);
  return code;
}
