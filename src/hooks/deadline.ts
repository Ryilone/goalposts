import { Worker } from 'node:worker_threads';

/** The hook hosts allow 120 s for Stop and 30 s for PostToolUse. Leave room for shutdown. */
export const STOP_CHECK_DEADLINE_MS = 100_000;
export const POST_EDIT_CHECK_DEADLINE_MS = 20_000;

export type DeadlineHook = `${'claude' | 'codex' | 'cursor'}-${'stop' | 'post-edit'}`;
export interface HookTask { name: DeadlineHook; raw: string }

/** A deadline means no answer was produced: the caller must treat the session as unchecked. */
export class CheckDeadlineError extends Error {
  readonly code = 'ERR_GOALPOSTS_CHECK_DEADLINE';
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`goalposts check deadline exceeded after ${timeoutMs / 1000} s; check incomplete`);
    this.name = 'CheckDeadlineError';
    this.timeoutMs = timeoutMs;
  }
}

// The published CLI runs the compiled worker. Tests load TypeScript directly, so only they
// need the same .js to .ts import mapping as the source-based session tests.
const source = import.meta.url.endsWith('.ts');
const entry = new URL(source ? './deadlineWorker.ts' : './deadlineWorker.js', import.meta.url);

const sourceResolver = `
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('.js')) {
    try { return nextResolve(specifier, context); } catch {}
    const ts = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
    if (ts.protocol === 'file:' && existsSync(fileURLToPath(ts))) return nextResolve(ts.href, context);
  }
  return nextResolve(specifier, context);
}});
`;

interface WorkerSuccess {
  ok: true;
  value: string;
}

interface WorkerFailure {
  ok: false;
  error: { name?: string; message?: string; stack?: string };
}

function workerError(error: WorkerFailure['error']): Error {
  const out = new Error(error.message || 'trusted goalposts worker failed');
  out.name = error.name || 'Error';
  if (error.stack) out.stack = error.stack;
  return out;
}

// A timer in the same thread cannot interrupt a synchronous parser. The worker runs a fixed
// adapter bundled with the CLI, with the host event as its only input.
export function runHookInTrustedWorker(name: DeadlineHook, raw: string, timeoutMs: number): Promise<string> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('invalid trusted worker deadline');
  const execArgv = source ? ['--experimental-strip-types', '--import', 'data:text/javascript,' + encodeURIComponent(sourceResolver)] : [];
  const worker = new Worker(entry, { workerData: { name, raw } satisfies HookTask, execArgv });
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.unref();
      void worker.terminate().catch(() => {});
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new CheckDeadlineError(timeoutMs)));
    }, timeoutMs);
    worker.once('message', (message: WorkerSuccess | WorkerFailure) => {
      finish(() => {
        if (message && message.ok === true) resolve(message.value);
        else reject(workerError(message?.error ?? {}));
      });
    });
    worker.once('error', (error) => {
      finish(() => reject(error));
    });
    worker.once('exit', (code) => {
      finish(() => reject(new Error(`goalposts worker exited without a result, code ${code}`)));
    });
  });
}
