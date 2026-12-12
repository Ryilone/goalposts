import { describe, expect, it } from 'vitest';
import { AcceptError, findToAccept } from '../src/accept.js';
import type { Finding, Report } from '../src/types.js';
import { repo } from './helpers.js';

const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";

describe('looking up the findings to accept', () => {
  it('finds one by its id or more of its digest, and refuses an id that names two', async () => {
    const r = repo({ 'a.test.ts': TEST }).write({ 'a.test.ts': TEST.replace("it('works'", "it.skip('works'") });
    const report = await r.check();
    const f = report.findings[0]!;
    expect(findToAccept(report, [f.id])[0]!.f).toBe(f);
    expect(findToAccept(report, [f.digest!.slice(0, 20).toUpperCase()])[0]!.f).toBe(f);
    expect(findToAccept(report, ['00000000'])[0]!.f).toBeUndefined();
    const twin: Finding = { ...f, digest: `${f.id}${'1'.repeat(32)}` };
    expect(() => findToAccept({ ...report, findings: [f, twin] }, [f.id])).toThrow(/names 2 findings/);
    expect(() => findToAccept(report, ['not-an-id'])).toThrow(AcceptError);
  });

  it('refuses a finding from a report an older goalposts saved, whose accept would cover nothing', async () => {
    const r = repo({ 'goalposts.config.json': '{ "blockOn": "error" }\n' }).write({ 'goalposts.config.json': '{ "blockOn": "warning" }\n' });
    const report = await r.check();
    // As 0.2.0 saved it: ids, no digests.
    const old: Report = { ...report, findings: report.findings.map(({ digest: _, ...f }) => f as Finding) };
    expect(() => findToAccept(old, [old.findings[0]!.id])).toThrow(/saved by an older goalposts/);
  });
});
