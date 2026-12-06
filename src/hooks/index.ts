import { GitError } from '../git.js';
import * as claude from './claude.js';
import * as codex from './codex.js';
import * as cursor from './cursor.js';
import { readStdin } from './session.js';

interface Hook {
  run(raw: string): Promise<string>;
  /** What to print when run threw, so the user hears that the session went unchecked. */
  failed?(message: string): string;
}

/** Every `goalposts hook <name>`. The names are written into each agent's config by init. */
export const HOOKS: Record<string, Hook> = {
  'claude-session-start': { run: claude.sessionStart },
  'claude-stop': { run: claude.stop, failed: claude.stopFailed },
  'claude-post-edit': { run: claude.postEdit },
  'cursor-session-start': { run: cursor.sessionStart },
  // Cursor's stop hook can only answer with a follow-up, which would send the agent back, so a
  // crash is reported on stderr only.
  'cursor-stop': { run: cursor.stop },
  'cursor-post-edit': { run: cursor.postEdit },
  'codex-session-start': { run: codex.sessionStart },
  'codex-stop': { run: codex.stop, failed: codex.stopFailed },
  'codex-post-edit': { run: codex.postEdit },
};

export async function runHook(name: string): Promise<number> {
  const raw = await readStdin();
  const hook = Object.hasOwn(HOOKS, name) ? HOOKS[name] : undefined;
  if (!hook) {
    process.stderr.write(`goalposts: unknown hook ${name}\n`);
    return 2;
  }
  try {
    const out = await hook.run(raw);
    if (out) process.stdout.write(`${out}\n`);
    return 0;
  } catch (err) {
    // A broken hook must never trap the agent: let it continue, but make sure the user knows
    // this session was not checked, since a crash could also be provoked on purpose.
    const msg = err instanceof GitError || err instanceof Error ? err.message : String(err);
    process.stderr.write(`goalposts hook ${name} failed: ${msg}\n`);
    const out = hook.failed?.(msg);
    if (out) process.stdout.write(`${out}\n`);
    return 0;
  }
}
