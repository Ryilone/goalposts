import { describe, expect, it } from 'vitest';
import { only, repo } from './helpers.js';

describe('CI job deadlines', () => {
  const file = '.github/workflows/check.yml';
  const job = (minutes?: number, os = 'ubuntu-latest') => [
    'on: [push]',
    'jobs:',
    '  verify:',
    '    runs-on: ' + os,
    ...(minutes === undefined ? [] : ['    timeout-minutes: ' + minutes]),
    '    steps:',
    '      - run: npm test',
  ].join('\n') + '\n';
  const compare = async (before: string, after: string) =>
    only(await repo({ [file]: before }).write({ [file]: after }).check(), 'config/ci-weakened');

  it('distinguishes a shorter deadline from changing where the job runs', async () => {
    const limited = await compare(job(), job(12));
    expect(limited).toMatchObject([{ severity: 'warning', message: expect.stringContaining('timeout-minutes') }]);
    const moved = await compare(job(), job(12, 'windows-latest'));
    expect(moved.some((f) => f.severity === 'error' && f.message.includes('runner'))).toBe(true);
  });

  it('flags the loss of an existing deadline', async () => {
    const removed = await compare(job(12), job());
    expect(removed).toMatchObject([{ severity: 'error', message: expect.stringContaining('timeout-minutes') }]);
  });

  it('keeps extensions and expressions separate from a shorter deadline', async () => {
    const before = job(12);
    expect(await compare(before, job(6))).toMatchObject([{ severity: 'warning', message: expect.stringContaining('from 12 to 6') }]);
    for (const changed of [job(15), job(0), before.replace(': 12', ': ${{ inputs.minutes }}')]) {
      expect(await compare(before, changed)).toMatchObject([{ severity: 'error', message: expect.stringContaining('timeout-minutes') }]);
    }
  });

  it('does not count a job with a new deadline as an unchanged copy of a removed job', async () => {
    const other = job(15).slice(job(15).indexOf('  verify:')).replace('verify:', 'other:');
    const found = await compare(job(12) + other, job(6));
    expect(found.some((f) => f.severity === 'error' && f.message.includes('Removed CI job "other"'))).toBe(true);
  });
});
