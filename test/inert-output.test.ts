import { describe, expect, it } from 'vitest';
import { failureNote } from '../src/hooks/session.js';
import { inert } from '../src/output/inert.js';
import { formatMarkdown } from '../src/output/markdown.js';
import { formatForAgent, formatPretty } from '../src/output/text.js';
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
});
