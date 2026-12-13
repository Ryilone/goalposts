import { parentPort, workerData } from 'node:worker_threads';
import type { DeadlineHook, HookTask } from './deadline.js';
import * as claude from './claude.js';
import * as cursor from './cursor.js';
import * as codex from './codex.js';

if (!parentPort) throw new Error('goalposts trusted worker has no parent');

const adapters: Record<DeadlineHook, (raw: string) => Promise<string>> = {
  'claude-stop': claude.stop,
  'claude-post-edit': claude.postEdit,
  'codex-stop': codex.stop,
  'codex-post-edit': codex.postEdit,
  'cursor-stop': cursor.stop,
  'cursor-post-edit': cursor.postEdit,
};
const { name, raw } = workerData as HookTask;
if (!Object.hasOwn(adapters, name)) throw new Error('unknown goalposts hook');
void adapters[name](raw).then(
  (value) => parentPort!.postMessage({ ok: true, value }),
  (error: unknown) => {
    const e = error instanceof Error ? error : new Error(String(error));
    parentPort!.postMessage({ ok: false, error: { name: e.name, message: e.message, stack: e.stack } });
  },
);
