import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { runChecks, type CheckOptions } from '../src/engine.js';
import { git } from '../src/git.js';
import { resolveSelection } from '../src/selection.js';
import type { Finding, Report } from '../src/types.js';

const made: string[] = [];

// Trusted state goes to a per-run folder, never the real ~/.local/state.
process.env.GOALPOSTS_STATE_HOME ??= mkdtempSync(path.join(tmpdir(), 'goalposts-state-'));
// Hooks fall back to these when the payload has no usable folder; a test run inside an agent must not inherit them.
delete process.env.CLAUDE_PROJECT_DIR;
delete process.env.CURSOR_PROJECT_DIR;
afterEach(() => {
  while (made.length) rmSync(made.pop()!, { recursive: true, force: true });
});

export class Repo {
  constructor(readonly root: string) {}

  /** Writes files; null deletes one. */
  write(files: Record<string, string | null>): this {
    for (const [rel, text] of Object.entries(files)) {
      const abs = path.join(this.root, rel);
      if (text === null) rmSync(abs, { force: true });
      else {
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, text);
      }
    }
    return this;
  }

  commit(message = 'commit'): this {
    git(this.root, ['add', '-A']);
    git(this.root, ['commit', '-q', '--no-verify', '-m', message]);
    return this;
  }

  /** Checks the working tree against HEAD. */
  async check(opts: CheckOptions = {}): Promise<Report> {
    const { cs } = resolveSelection(this.root, {});
    return (await runChecks(cs, opts)).report;
  }
}

/** A repo whose first commit holds these files. */
export function repo(files: Record<string, string>): Repo {
  const root = mkdtempSync(path.join(tmpdir(), 'goalposts-test-'));
  made.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'test']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  return new Repo(root).write(files).commit('base');
}

/** A folder removed after the test. */
export function tempDir(prefix = 'goalposts-tmp-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

export const rules = (r: Report) => r.findings.map((f) => f.rule).sort();
export const only = (r: Report, rule: string): Finding[] => r.findings.filter((f) => f.rule === rule);
