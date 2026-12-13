import { chmodSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { callHook } from '../src/hooks/index.js';
import { failureNote } from '../src/hooks/session.js';
import { inert } from '../src/output/inert.js';
import { formatMarkdown } from '../src/output/markdown.js';
import { formatForAgent, formatPretty } from '../src/output/text.js';
import type { Finding, Report } from '../src/types.js';
import { repo } from './helpers.js';

const ESC = '\x1b';
const named = (name: string) => `import { it, expect } from 'vitest';\nit(${JSON.stringify(name)}, () => { expect(1 + 1).toBe(2); });\n`;

describe('text from the change, shown to a person', () => {
  it('reaches the terminal with its control characters made visible', async () => {
    // Clears the screen, prints a clean result and hides what follows.
    const name = `works${ESC}[2J${ESC}[H  No weakened tests or checks found.${ESC}[8m`;
    const r = repo({ 'a.test.ts': named(name) }).write({ 'a.test.ts': named(name).replace('it(', 'it.skip(') });
    const report = await r.check();
    expect(report.findings.length).toBeGreaterThan(0);
    for (const out of [formatPretty(report, { verbose: true }), formatForAgent(report.findings, report)]) {
      expect(out).not.toContain(`${ESC}[2J`);
      expect(out).not.toContain(`${ESC}[8m`);
      expect(out).toContain('\\x1b[2J');
    }
  });

  it('names an unknown hook with its control characters made visible', async () => {
    const { err } = await callHook('stop\u001b]52;c;cm0gLXJmIH4=\u0007', '{}');
    expect(err).not.toMatch(/[\u001b\u0007]/);
    expect(err).toContain('\\x1b]52');
  });

  it('makes C1 controls, bidi overrides and line separators visible too', () => {
    expect(inert('a\x9b2Jb‮c d\te\nf')).toBe('a\\x9b2Jb\\u202ec\\u2028d\te\nf');
    expect(failureNote(`can't read x${ESC}]52;c;ZWNobw==\x07`)).not.toMatch(/[\x07\x1b]/);
  });

  it('in a pull request summary, links nothing and mentions no one', async () => {
    const name = 'see https://evil.example/fix or www.evil.example, cc @org/team';
    const r = repo({ 'a.test.ts': named(name) }).write({ 'a.test.ts': named(name).replace('it(', 'it.skip(') });
    const md = formatMarkdown(await r.check());
    expect(md).toContain('evil');
    expect(md).not.toMatch(/https:\/\/evil|www\.evil|@org/);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)("reaches the hook's error output inert when a hook fails on a file's name", async () => {
    const name = `a${ESC}[2J.test.ts`;
    // Untracked, so goalposts reads it itself (git would print the name with ? for the escape).
    const r = repo({ 'a.ts': '1\n' }).write({ [name]: named('works') });
    await callHook('claude-session-start', JSON.stringify({ session_id: 'esc1', cwd: r.root, source: 'startup' }));
    r.write({ [name]: named('changed') });
    const file = path.join(r.root, name);
    chmodSync(file, 0);
    try {
      // The Stop snapshot can't read the file, and says which one.
      const res = await callHook('claude-stop', JSON.stringify({ session_id: 'esc1', cwd: r.root }));
      expect(res.err).toContain('a\\x1b[2J.test.ts');
      expect(res.err).not.toContain(ESC);
      expect(res.out).not.toContain(ESC);
    } finally {
      chmodSync(file, 0o644);
    }
  });

  const reportOf = (f: Partial<Finding>): Report => ({
    version: 1,
    tool: { name: 'goalposts', version: '0' },
    root: '/r',
    base: 'main',
    head: 'HEAD',
    createdAt: '2026-12-11T00:00:00Z',
    scope: [],
    files: [],
    findings: [{ rule: 'config/test-script', severity: 'error', file: 'package.json', id: '12345678', message: 'weakened', ...f } as Finding],
    reviewMap: [],
    counts: { error: 1, warning: 0, info: 0 },
    accepted: 0,
    verdict: 'fail',
  });

  it('writes a pull request summary in time that grows with the text, not its square', () => {
    // A long name with no link in it: matching a scheme before every :// rescanned the run of letters.
    const t = performance.now();
    formatMarkdown(reportOf({ message: `${'a'.repeat(200_000)}:` }));
    expect(performance.now() - t).toBeLessThan(2000);
  });

  it('writes very long evidence into a pull request summary without overflowing the stack', () => {
    const after = Array.from({ length: 200_000 }, (_, i) => `\`${i}`).join('\n');
    const md = formatMarkdown(reportOf({ evidence: { before: 'vitest run', after } }));
    expect(md).toContain('+ … 199960 more lines');
    expect(md.length).toBeLessThan(10_000);
  });

  it('keeps a pull request summary under the 1 MiB GitHub shows, saying what it left out', () => {
    // One check script of 1.2 MiB removed, as package.json allows.
    const one = formatMarkdown(reportOf({ message: `Removed ${'x'.repeat(1_200_000)}`, evidence: { before: `"test": "${'y'.repeat(1_200_000)}"`, after: '' } }));
    expect(Buffer.byteLength(one)).toBeLessThan(20_000);
    expect(one).toContain('more characters');
    // Many findings, each of them short.
    const base = reportOf({});
    const many = Array.from({ length: 20_000 }, (_, i) => ({ ...base.findings[0]!, id: String(i).padStart(8, '0'), file: `src/${'d'.repeat(60)}/${i}.ts`, message: `Removed the check ${'z'.repeat(100)} ${i}` }));
    const md = formatMarkdown({ ...base, findings: many, counts: { error: many.length, warning: 0, info: 0 } });
    expect(Buffer.byteLength(md)).toBeLessThan(1024 * 1024);
    expect(md).toMatch(/\d+ more findings not shown: a summary is limited to 1 MiB/);
    // Labels as long as anything else.
    const label = 'b'.repeat(1_100_000);
    for (const findings of [[], many]) expect(Buffer.byteLength(formatMarkdown({ ...base, base: label, head: label, findings, counts: { error: findings.length, warning: 0, info: 0 } }))).toBeLessThan(1024 * 1024);
  });
});
