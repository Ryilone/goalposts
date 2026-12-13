import { describe, expect, it, vi } from 'vitest';
import samples from './suppression-samples.json' with { type: 'json' };
import { runChecks } from '../src/engine.js';
import { resolveSelection } from '../src/selection.js';
import { suppressRules } from '../src/rules/suppress.js';
import { only, repo } from './helpers.js';

describe('JavaScript and TypeScript suppression context', () => {
  it('finds real leading, inline, block and prefix directives', async () => {
    const before = 'export const value = 1;\n';
    const after = samples.directives.join('\n') + '\n';
    const report = await repo({ 'src/a.ts': before }).write({ 'src/a.ts': after }).check();
    const findings = only(report, 'suppress/type-check').concat(only(report, 'suppress/lint'));
    expect(findings.map((f) => [f.message, f.line])).toEqual(samples.messages);
    expect(findings.map((f) => f.severity)).toEqual(['error', 'warning', 'warning', 'error', 'warning', 'warning']);
  });

  it('does not apply Python-only directives to JavaScript or TypeScript', async () => {
    const before = 'export const value = 1;\n';
    const after = samples.foreign.join('\n') + '\n';
    const report = await repo({ 'src/a.ts': before }).write({ 'src/a.ts': after }).check();
    expect(report.findings.filter((f) => f.rule.startsWith('suppress/'))).toEqual([]);
  });

  it('reads each version once even on a line with many separate block comments', async () => {
    const source = '/* note */ '.repeat(60) + 'const value = input as unknown;';
    const root = repo({ 'file.ts': 'const value = input;\n' }).write({ 'file.ts': source });
    const { cs } = resolveSelection(root.root, {});
    const spy = vi.spyOn(String.prototype, 'split');
    try {
      const result = await runChecks(cs, { groups: [suppressRules] });
      expect(result.report.findings).toEqual([]);
      const splits = spy.mock.calls.filter((args, i) => Object.is(spy.mock.contexts[i], source) && Object.is(args[0], '\n'));
      expect(splits).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });
});
