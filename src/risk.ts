import type { Matchers } from './config.js';
import type { FileChange, Finding, HunkRisk } from './types.js';

const SEVERITY_WEIGHT = { error: 40, warning: 15, info: 5 } as const;
const SENSITIVE = /(auth|login|session|token|secret|password|crypto|payment|billing|invoice|permission|acl|security|migrat|schema)/i;

function within(f: Finding, start: number, count: number): boolean {
  if (f.line === undefined) return false;
  const end = start + Math.max(count, 1) - 1;
  return f.line >= start && f.line <= end;
}

/** Ranks every hunk of a change so a reviewer reads the riskiest ones first. */
export function reviewMap(files: FileChange[], findings: Finding[], m: Matchers): HunkRisk[] {
  const out: HunkRisk[] = [];
  // A finding goes with the file of its path, or with the file moved from it: some rules report a
  // file moved away by the path it was at.
  const paths = new Set(files.map((f) => f.path));
  for (const file of files) {
    const fileFindings = findings.filter((f) => !f.accepted && (f.file === file.path || (file.oldPath !== undefined && f.file === file.oldPath && !paths.has(f.file))));
    const kind = m.kind(file.path);
    const sensitive = SENSITIVE.exec(file.path)?.[1];
    const hunks = file.hunks.length ? file.hunks : null;
    // Assign each finding to the hunk that contains it, else the closest hunk.
    const assigned = new Map<number, Finding[]>();
    if (hunks) {
      for (const f of fileFindings) {
        let idx = hunks.findIndex((h) => (f.side === 'old' ? within(f, h.oldStart, h.oldLines) : within(f, h.newStart, h.newLines)));
        if (idx < 0) {
          let best = 0;
          let dist = Infinity;
          hunks.forEach((h, i) => {
            const d = Math.abs((f.line ?? 1) - (f.side === 'old' ? h.oldStart : h.newStart));
            if (d < dist) {
              dist = d;
              best = i;
            }
          });
          idx = best;
        }
        assigned.set(idx, [...(assigned.get(idx) ?? []), f]);
      }
    }
    const entries = hunks ? hunks.map((h, i) => ({ h, i })) : [{ h: null, i: -1 }];
    for (const { h, i } of entries) {
      const hf = hunks ? assigned.get(i) ?? [] : fileFindings;
      const adds = h ? h.lines.filter((l) => l.kind === 'add').length : file.additions;
      const dels = h ? h.lines.filter((l) => l.kind === 'del').length : file.deletions;
      let score = 0;
      const reasons: string[] = [];
      const errors = hf.filter((f) => f.severity === 'error').length;
      const warnings = hf.filter((f) => f.severity === 'warning').length;
      for (const f of hf) score += SEVERITY_WEIGHT[f.severity];
      if (errors || warnings) reasons.push([errors ? `${errors} error${errors === 1 ? '' : 's'}` : '', warnings ? `${warnings} warning${warnings === 1 ? '' : 's'}` : ''].filter(Boolean).join(', '));
      if (kind === 'test' && dels > 0) {
        score += 8 + (dels > adds ? 6 : 0);
        reasons.push(dels > adds ? 'removes more test code than it adds' : 'edits test code');
      }
      if (kind === 'config' || kind === 'ci' || kind === 'guard') {
        score += 12;
        reasons.push(kind === 'ci' ? 'CI config' : kind === 'guard' ? 'hooks or guard config' : 'tool config');
      }
      if (kind === 'snapshot') score += 4;
      if (sensitive && (kind === 'source' || kind === 'other')) {
        score += 10;
        reasons.push(`sensitive area (${sensitive.toLowerCase()})`);
      }
      if (file.status === 'deleted') {
        score += 6;
        reasons.push('file deleted');
      }
      const size = adds + dels;
      score += Math.min(12, Math.round(size / 8));
      if (size >= 60) reasons.push(`large hunk (+${adds} −${dels})`);
      if (kind === 'docs') score = Math.max(0, score - 5);
      out.push({
        file: file.path,
        hunkIndex: i,
        header: h?.header ?? '',
        newStart: h?.newStart ?? 0,
        oldStart: h?.oldStart ?? 0,
        score,
        reasons,
        findingIds: hf.map((f) => f.id),
        findings: hf.map((f) => f.digest ?? f.id),
      });
    }
  }
  return out.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.hunkIndex - b.hunkIndex);
}
