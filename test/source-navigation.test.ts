import { describe, expect, it, vi } from 'vitest';
import { quoted, readSource, type Syntax } from '../src/lang/source.js';

const syntax: Syntax = {
  lineComments: ['//'],
  blockComments: true,
  newlineEnds: true,
  literal: (src, i) => quoted(src, i, '"'),
};

// Count the work on a small input. A clock would also measure the load on the runner.
function readCountingSpaces(text: string, newlineEnds: boolean) {
  const test = RegExp.prototype.test;
  let probes = 0;
  const spy = vi.spyOn(RegExp.prototype, 'test').mockImplementation(function (this: RegExp, input: string) {
    if (this.source === '\\s') probes++;
    return test.call(this, input);
  });
  try {
    const source = readSource(text, { ...syntax, newlineEnds });
    return { source, probes };
  } finally {
    spy.mockRestore();
  }
}

describe('walking the lines of a statement', () => {
  it('looks past a run of blank lines once and keeps the original line numbers', () => {
    const read = (n: number) => readCountingSpaces(`int total =${'\n'.repeat(n)} 42;\nreturn total;`, false);
    const { source, probes } = read(80);
    expect(source.body.map((s) => [s.line, s.endLine])).toEqual([[1, 81], [82, 82]]);
    expect(probes).toBeLessThanOrEqual(3 * read(40).probes);
  });

  it('checks each annotation once and keeps the entire list with its declaration', () => {
    const tags = (n: number) => '@Tag("fast")\n'.repeat(n);
    const read = (n: number) => readCountingSpaces(`${tags(n)}fun sum() { run() }\nnext()`, true);
    const { source, probes } = read(80);
    expect(source.body.map((s) => s.code)).toEqual([`${tags(80)}fun sum() { run() }`, 'next()']);
    expect(probes).toBeLessThanOrEqual(3 * read(40).probes);
  });

  it('preserves comments, continued expressions and the start of the next annotation list', () => {
    const text = '@Suite\n\n// note\n@Test(\n  "case"\n)\nfun sum()\n{ run() }\n\n@Another\nfun more() { a\n\n  .b()\n  c() }';
    const source = readSource(text, syntax);
    expect(source.ok).toBe(true);
    expect(source.body.map((s) => [s.line, s.endLine])).toEqual([[1, 8], [10, 14]]);
    expect(source.body[1]?.blocks[0]?.body.map((s) => s.code)).toEqual(['a\n\n  .b()', 'c()']);
  });
});
