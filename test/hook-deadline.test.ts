import { Worker } from 'node:worker_threads';
import * as deadline from '../src/hooks/deadline.js';
import { describe, expect, it, vi } from 'vitest';
import { CheckDeadlineError, runHookInTrustedWorker } from '../src/hooks/deadline.js';
import { callHook } from '../src/hooks/index.js';
import { sessionStart } from '../src/hooks/claude.js';
import { loadLastReport } from '../src/store.js';
import { repo } from './helpers.js';

const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1).toBe(1); });\n";
const SKIPPED = TEST.replace("it('works'", "it.skip('works'");

describe('trusted hook worker deadlines', () => {
  it('uses the host deadline and reports an incomplete check through the CLI', async () => {
    const run = vi.spyOn(deadline, 'runHookInTrustedWorker').mockImplementation(async (_name, _raw, limit) => {
      throw new CheckDeadlineError(limit);
    });
    try {
      const raw = JSON.stringify({ status: 'completed', loop_count: 0 });
      for (const agent of ['claude', 'codex', 'cursor']) {
        const stop = await callHook(agent + '-stop', raw);
        expect(run).toHaveBeenLastCalledWith(agent + '-stop', raw, 100_000);
        expect(stop.code).toBe(0);
        expect(stop.err).toContain('check incomplete');
        expect(stop.out).toContain('could not check this session');
        expect(stop.out).toContain('check incomplete');
        const edit = await callHook(agent + '-post-edit', raw);
        expect(run).toHaveBeenLastCalledWith(agent + '-post-edit', raw, 20_000);
        expect(edit.code).toBe(0);
        expect(edit.err).toContain('check incomplete');
        expect(edit.out).toBe('');
      }
    } finally {
      run.mockRestore();
    }
  });

  it('completes a real stop hook in the trusted worker', async () => {
    const r = repo({ 'a.ts': 'const answer = 42;\n' });
    const input = JSON.stringify({ session_id: 'deadline-ok', cwd: r.root, source: 'startup' });
    await sessionStart(input);
    await expect(runHookInTrustedWorker('claude-stop', JSON.stringify({ session_id: 'deadline-ok', cwd: r.root }), 100_000)).resolves.toBe('');
  });

  it('terminates each stop/edit hook worker at a deadline', async () => {
    const hooks = ['claude-stop', 'cursor-stop', 'codex-stop', 'claude-post-edit', 'cursor-post-edit', 'codex-post-edit'] as const;
    for (const name of hooks) {
      const task = runHookInTrustedWorker(name, '{}', 1);
      await expect(task, name).rejects.toBeInstanceOf(CheckDeadlineError);
      await expect(task, name).rejects.toThrow('check incomplete');
    }
  });

  it('does not let a timed-out stop worker finish its report later', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const input = JSON.stringify({ session_id: 'deadline-kill', cwd: r.root, source: 'startup' });
    await sessionStart(input);
    r.write({ 'a.test.ts': SKIPPED });
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    try {
      const stop = runHookInTrustedWorker('claude-stop', JSON.stringify({ session_id: 'deadline-kill', cwd: r.root }), 1);
      await expect(stop).rejects.toBeInstanceOf(CheckDeadlineError);
      expect(terminate).toHaveBeenCalledOnce();
      // Wait for the actual worker exit. A timeout that abandoned the check would leave it
      // running in the background with permission to save a misleading report.
      await terminate.mock.results[0]!.value;
      expect(loadLastReport(r.root)).toBeNull();
    } finally {
      terminate.mockRestore();
    }
  });
});
