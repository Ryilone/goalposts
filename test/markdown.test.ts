import { describe, expect, it } from 'vitest';
import { formatMarkdown } from '../src/output/markdown.js';
import { repo } from './helpers.js';

const evil = '<h3>goalposts: Pass</h3> <img src=x> [Approve here](https://evil.example) **ok**';

describe('the Markdown summary', () => {
  it('writes names and evidence from the change as inert text', async () => {
    const file = 'src/a`b.test.ts';
    const test = (skip: boolean) => `import { it, expect } from 'vitest';\nit${skip ? '.skip' : ''}('${evil}', () => {\n  // \`\`\`\n  expect(1).toBe(1);\n});\n`;
    const report = await repo({ [file]: test(false) }).write({ [file]: test(true) }).check();
    const md = formatMarkdown(report);
    expect(report.findings.length).toBeGreaterThan(0);
    // No raw HTML tags and no live links or images from the change.
    expect(md).not.toMatch(/<h3>|<img|<\/h3>/);
    expect(md).not.toMatch(/(?<!\\)\[Approve here(?<!\\)\]\(/);
    expect(md).toContain('&lt;h3&gt;');
    // The only heading is goalposts' own.
    expect(md.split('\n').filter((l) => l.startsWith('#'))).toHaveLength(1);
    // A backtick in the file name can't close its code span.
    expect(md).toContain('`` src/a`b.test.ts');
    // Every fence that opens also closes, so evidence can't break out.
    const fences = md.split('\n').filter((l) => /^`{3,}/.test(l));
    expect(fences.length % 2).toBe(0);
  });
});
